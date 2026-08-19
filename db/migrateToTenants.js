"use strict";

// Tek-firmalı eski şemadan (company_id yok, tekil PK'lar) çoklu-firma şemasına
// (her tabloda company_id, molds/work_orders/users/mold_parts'ta (company_id,id)
// bileşik PK) bir seferlik, idempotent göç. Mevcut TÜM veri, göç anında
// DEFAULT_COMPANY_ID altında toplanır — canlı üretim verisi kaybolmaz.
//
// Tetiklenme koşulu: `users` tablosu VAR ama `company_id` kolonu YOK. Bu durumda
// tek transaction içinde tüm ilgili tablolara company_id eklenir, mevcut satırlar
// DEFAULT_COMPANY_ID'ye atanır, PK'lar bileşik hale getirilir. Tablo hiç yoksa
// (taze kurulum) hiçbir şey yapılmaz — pgStore.js'teki CREATE TABLE IF NOT EXISTS
// zaten yeni (company_id'li) şemayı sıfırdan oluşturur.
const DEFAULT_COMPANY_ID = "C001";

async function tableExists(pool, table) {
  const r = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = $1) AS e`,
    [table]
  );
  return r.rows[0].e;
}
async function columnExists(pool, table, column) {
  const r = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = $1 AND column_name = $2) AS e`,
    [table, column]
  );
  return r.rows[0].e;
}

async function migrateIfNeeded(pool) {
  // companies tablosu her durumda gerekli — legacy göçü buraya INSERT yapacak.
  await pool.query(`CREATE TABLE IF NOT EXISTS companies (
    id TEXT PRIMARY KEY,
    slug TEXT UNIQUE,
    name TEXT NOT NULL,
    login_code TEXT UNIQUE NOT NULL,
    settings JSONB NOT NULL DEFAULT '{}'::jsonb,
    active BOOLEAN NOT NULL DEFAULT true,
    created_at TEXT
  )`);

  const usersExists = await tableExists(pool, "users");
  if (!usersExists) return; // taze kurulum — CREATE TABLE IF NOT EXISTS yeni şemayı zaten kuracak

  const usersHasCompany = await columnExists(pool, "users", "company_id");
  if (usersHasCompany) return; // zaten göç edilmiş

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    await client.query(
      `INSERT INTO companies (id, slug, name, login_code, settings, active, created_at)
       VALUES ($1,$2,$3,$4,'{}'::jsonb,true,$5)
       ON CONFLICT (id) DO NOTHING`,
      [DEFAULT_COMPANY_ID, "default", "Varsayılan Firma", "DEFAULT01", new Date().toISOString()]
    );

    // users — (company_id, id) bileşik PK + (company_id, lower(username)) unique index
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS company_id TEXT`);
    await client.query(`UPDATE users SET company_id = $1 WHERE company_id IS NULL`, [DEFAULT_COMPANY_ID]);
    await client.query(`ALTER TABLE users ALTER COLUMN company_id SET NOT NULL`);
    await client.query(`ALTER TABLE users DROP CONSTRAINT IF EXISTS users_pkey`);
    await client.query(`ALTER TABLE users ADD PRIMARY KEY (company_id, id)`);
    await client.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS users_company_username_idx ON users (company_id, lower(username))`
    );

    // molds — önce mold_parts'ın FK'sini serbest bırak, sonra molds PK'sini değiştir
    if (await tableExists(pool, "mold_parts")) {
      await client.query(`ALTER TABLE mold_parts DROP CONSTRAINT IF EXISTS mold_parts_mold_id_fkey`);
    }
    await client.query(`ALTER TABLE molds ADD COLUMN IF NOT EXISTS company_id TEXT`);
    await client.query(`UPDATE molds SET company_id = $1 WHERE company_id IS NULL`, [DEFAULT_COMPANY_ID]);
    await client.query(`ALTER TABLE molds ALTER COLUMN company_id SET NOT NULL`);
    await client.query(`ALTER TABLE molds DROP CONSTRAINT IF EXISTS molds_pkey`);
    await client.query(`ALTER TABLE molds ADD PRIMARY KEY (company_id, id)`);

    // mold_parts — kendi company_id'si + molds'a bileşik FK
    if (await tableExists(pool, "mold_parts")) {
      await client.query(`ALTER TABLE mold_parts ADD COLUMN IF NOT EXISTS company_id TEXT`);
      await client.query(`UPDATE mold_parts SET company_id = $1 WHERE company_id IS NULL`, [DEFAULT_COMPANY_ID]);
      await client.query(`ALTER TABLE mold_parts ALTER COLUMN company_id SET NOT NULL`);
      await client.query(`ALTER TABLE mold_parts DROP CONSTRAINT IF EXISTS mold_parts_pkey`);
      await client.query(`ALTER TABLE mold_parts ADD PRIMARY KEY (company_id, id)`);
      await client.query(
        `ALTER TABLE mold_parts ADD CONSTRAINT mold_parts_mold_fkey
         FOREIGN KEY (company_id, mold_id) REFERENCES molds (company_id, id) ON DELETE CASCADE`
      );
    }

    // work_orders
    await client.query(`ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS company_id TEXT`);
    await client.query(`UPDATE work_orders SET company_id = $1 WHERE company_id IS NULL`, [DEFAULT_COMPANY_ID]);
    await client.query(`ALTER TABLE work_orders ALTER COLUMN company_id SET NOT NULL`);
    await client.query(`ALTER TABLE work_orders DROP CONSTRAINT IF EXISTS work_orders_pkey`);
    await client.query(`ALTER TABLE work_orders ADD PRIMARY KEY (company_id, id)`);

    // audit_log — BIGSERIAL id zaten global tekil, sadece company_id eklenir
    await client.query(`ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS company_id TEXT`);
    await client.query(`UPDATE audit_log SET company_id = $1 WHERE company_id IS NULL`, [DEFAULT_COMPANY_ID]);
    await client.query(`ALTER TABLE audit_log ALTER COLUMN company_id SET NOT NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS audit_log_company_idx ON audit_log (company_id)`);

    // state_extra — tekil satır (id=1) yerine company_id PK'lı çoklu satır
    if (await tableExists(pool, "state_extra")) {
      await client.query(`ALTER TABLE state_extra ADD COLUMN IF NOT EXISTS company_id TEXT`);
      await client.query(`UPDATE state_extra SET company_id = $1 WHERE company_id IS NULL`, [DEFAULT_COMPANY_ID]);
      await client.query(`ALTER TABLE state_extra ALTER COLUMN company_id SET NOT NULL`);
      await client.query(`ALTER TABLE state_extra DROP CONSTRAINT IF EXISTS state_extra_pkey`);
      await client.query(`ALTER TABLE state_extra DROP COLUMN IF EXISTS id`);
      await client.query(`ALTER TABLE state_extra ADD PRIMARY KEY (company_id)`);
    }

    await client.query("COMMIT");
    console.log(`🏢 Çoklu firma göçü tamamlandı — mevcut tüm veri "${DEFAULT_COMPANY_ID}" firmasına atandı`);
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

module.exports = { migrateIfNeeded, DEFAULT_COMPANY_ID };
