"use strict";

// Eski tek-JSONB-blob formatından (cmms_store tablosu, id=1) yeni ilişkisel
// tablolara bir seferlik, idempotent göç. Yeni tablolar zaten doluysa (users
// tablosunda satır varsa) hiçbir şey yapmaz — hem "zaten göç edilmiş" hem
// "taze kurulum, ensureDemoUsers() halledecek" durumlarını güvenle kapsar.
// Eski cmms_store tablosu SİLİNMEZ (rollback güvenliği için birkaç sürüm
// boyunca tutulur, sonra elle temizlenebilir).
async function migrateIfNeeded(pool, store) {
  const { DEFAULT_COMPANY_ID } = require("./migrateToTenants");
  const countR = await pool.query("SELECT COUNT(*)::int AS c FROM users");
  if (countR.rows[0].c > 0) return;

  const legacyExists = await pool.query(
    `SELECT EXISTS (SELECT FROM information_schema.tables WHERE table_name = 'cmms_store') AS exists`
  );
  if (!legacyExists.rows[0].exists) return;

  const r = await pool.query("SELECT data FROM cmms_store WHERE id = 1");
  if (r.rows.length === 0 || !r.rows[0].data) return;

  // Bu göç yolu, company_id kolonlarının zaten var olduğu (Faz 7 sonrası) bir
  // şemaya karşı çalışır — bu yüzden tüm satırlar tek bir varsayılan firmaya
  // (DEFAULT_COMPANY_ID) yazılır. Bu firma migrateToTenants.js tarafından ya da
  // (hiç firma yoksa) burada oluşturulur.
  const existingCompany = await store.getCompanyById(DEFAULT_COMPANY_ID);
  if (!existingCompany) {
    await store.createCompany({
      id: DEFAULT_COMPANY_ID, slug: "default", name: "Varsayılan Firma", login_code: "DEFAULT01",
    });
  }

  const legacy = r.rows[0].data;
  const users = legacy.users || [];
  const auditLog = legacy.auditLog || [];
  const state = legacy.state || {};
  const molds = state.molds || [];
  const wos = state.wos || [];
  const { molds: _m, wos: _w, ...stateExtra } = state;

  if (users.length) await store.saveUsers(DEFAULT_COMPANY_ID, users);
  for (const m of molds) await store.upsertMold(DEFAULT_COMPANY_ID, m);
  for (const w of wos) await store.upsertWorkOrder(DEFAULT_COMPANY_ID, w);
  for (const a of auditLog) await store.appendAudit(DEFAULT_COMPANY_ID, a);
  // legacy.state hiç POST /api/state almamış eski kurulumlarda null'dur —
  // bu durumda saveStateExtra ÇAĞRILMAZ, hasState() orijinal "DB.state===null" ile aynı şekilde false döner.
  if (legacy.state != null) {
    await store.saveStateExtra(DEFAULT_COMPANY_ID, stateExtra);
  }

  console.log(
    `🔁 Eski JSONB blob'dan yeni ilişkisel tablolara göç edildi ` +
    `(${users.length} kullanıcı, ${molds.length} kalıp, ${wos.length} iş emri, ${auditLog.length} audit kaydı)`
  );
}

module.exports = { migrateIfNeeded };
