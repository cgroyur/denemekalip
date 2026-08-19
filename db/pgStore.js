"use strict";
const { shouldOverwriteWo } = require("./shared");

const MOLD_CORE_FIELDS = [
  "id", "part_name", "status", "location", "pm_counter", "pm_interval",
  "last_pm_date", "is_regular", "regular_days", "regular_updated", "total_shots",
];
const WO_CORE_FIELDS = [
  "id", "mold_id", "type", "status", "assigned", "priority", "description",
  "cavity_no", "created_at", "started_at", "closed_at", "updated_at", "reported_by",
];

function omit(obj, keys) {
  const out = {};
  for (const k of Object.keys(obj || {})) if (!keys.includes(k)) out[k] = obj[k];
  return out;
}

// node-pg, taşma/hassasiyet kaybını önlemek için NUMERIC kolonlarını varsayılan
// olarak STRING döndürür (ör. pm_counter: "0"). Orijinal JSON-blob depolamada bu
// alanlar hep gerçek JS number'dı ve frontend üzerlerinde doğrudan aritmetik
// yapıyor (pm_counter+1 vb.) — string kalırsa "0"+1 = "01" gibi sessiz bir
// bozulmaya yol açar. Bu yüzden okurken açıkça Number'a çeviriyoruz.
function toNum(v) { return v === null || v === undefined ? null : Number(v); }

function rowToMold(row) {
  return {
    ...row.extra,
    id: row.id, part_name: row.part_name, status: row.status, location: row.location,
    pm_counter: toNum(row.pm_counter), pm_interval: toNum(row.pm_interval), last_pm_date: row.last_pm_date,
    is_regular: row.is_regular, regular_days: toNum(row.regular_days), regular_updated: row.regular_updated,
    total_shots: toNum(row.total_shots),
    parts: row.parts || [],
  };
}

function rowToWo(row) {
  return {
    ...row.extra,
    id: row.id, mold_id: row.mold_id, type: row.type, status: row.status, assigned: row.assigned,
    priority: row.priority, description: row.description, cavity_no: row.cavity_no,
    created_at: row.created_at, started_at: row.started_at, closed_at: row.closed_at,
    updated_at: row.updated_at, reported_by: row.reported_by,
  };
}

function rowToAudit(row) {
  return {
    ts: row.ts, user_id: row.user_id, user_name: row.user_name, role: row.role,
    action: row.action, entity_type: row.entity_type, entity_id: row.entity_id, detail: row.detail,
  };
}

function rowToCompany(row) {
  return {
    id: row.id, slug: row.slug, name: row.name, login_code: row.login_code,
    settings: row.settings || {}, active: !!row.active, created_at: row.created_at,
  };
}

// "Çekirdek kolonlar + JSONB taşma" hibrit şema: molds/work_orders sık sorgulanan
// alanları gerçek kolon olarak tutar (indexlenebilir, satır bazlı yazılabilir),
// geri kalan geniş/organik alan seti `extra` JSONB'de saklanır. mold_parts ayrı
// gerçek tablo çünkü GlobalSparePartsPage kalıplar arası sorgu/rapor yapıyor.
//
// Çoklu firma: her tablo bir `company_id` taşır; molds/work_orders/users/mold_parts
// (company_id, id) bileşik PRIMARY KEY kullanır (aynı id'nin farklı firmalarda
// bağımsız var olabilmesi için — id'ler kullanıcı/entegrasyon tarafından atanıyor,
// firmalar arası global tekillik garantisi yok). audit_log'ta BIGSERIAL zaten
// global tekil olduğundan sadece filtre kolonu olarak company_id eklenir.
function createPgStore(pool) {
  const store = {
    async init() {
      // Eski (company_id'siz) şema varsa önce ALTER ile göç et — yeni CREATE TABLE
      // IF NOT EXISTS ifadeleri zaten var olan tabloları hiç görmez.
      await require("./migrateToTenants").migrateIfNeeded(pool);

      await pool.query(`CREATE TABLE IF NOT EXISTS companies (
        id TEXT PRIMARY KEY, slug TEXT UNIQUE, name TEXT NOT NULL,
        login_code TEXT UNIQUE NOT NULL, settings JSONB NOT NULL DEFAULT '{}'::jsonb,
        active BOOLEAN NOT NULL DEFAULT true, created_at TEXT
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS users (
        id TEXT NOT NULL, company_id TEXT NOT NULL REFERENCES companies(id),
        name TEXT NOT NULL, role TEXT NOT NULL, username TEXT NOT NULL,
        password_hash TEXT NOT NULL, active BOOLEAN NOT NULL DEFAULT true,
        must_change_password BOOLEAN NOT NULL DEFAULT true,
        PRIMARY KEY (company_id, id)
      )`);
      await pool.query(
        `CREATE UNIQUE INDEX IF NOT EXISTS users_company_username_idx ON users (company_id, lower(username))`
      );
      await pool.query(`CREATE TABLE IF NOT EXISTS audit_log (
        id BIGSERIAL PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id),
        ts TEXT, user_id TEXT, user_name TEXT, role TEXT,
        action TEXT, entity_type TEXT, entity_id TEXT, detail TEXT
      )`);
      await pool.query(`CREATE INDEX IF NOT EXISTS audit_log_company_idx ON audit_log (company_id)`);
      await pool.query(`CREATE TABLE IF NOT EXISTS molds (
        id TEXT NOT NULL, company_id TEXT NOT NULL REFERENCES companies(id),
        part_name TEXT, status TEXT, location TEXT,
        pm_counter NUMERIC, pm_interval NUMERIC, last_pm_date TEXT, is_regular BOOLEAN,
        regular_days NUMERIC, regular_updated TEXT, total_shots NUMERIC,
        extra JSONB NOT NULL DEFAULT '{}'::jsonb,
        PRIMARY KEY (company_id, id)
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS mold_parts (
        id TEXT NOT NULL, company_id TEXT NOT NULL, mold_id TEXT NOT NULL,
        code TEXT, name TEXT, unit TEXT, critical BOOLEAN, stock NUMERIC, min_stock NUMERIC,
        PRIMARY KEY (company_id, id),
        FOREIGN KEY (company_id, mold_id) REFERENCES molds (company_id, id) ON DELETE CASCADE
      )`);
      await pool.query(`CREATE INDEX IF NOT EXISTS mold_parts_company_mold_idx ON mold_parts (company_id, mold_id)`);
      await pool.query(`CREATE TABLE IF NOT EXISTS work_orders (
        id TEXT NOT NULL, company_id TEXT NOT NULL REFERENCES companies(id),
        mold_id TEXT, type TEXT, status TEXT, assigned TEXT,
        priority TEXT, description TEXT, cavity_no TEXT, created_at TEXT, started_at TEXT,
        closed_at TEXT, updated_at TEXT, reported_by TEXT, extra JSONB NOT NULL DEFAULT '{}'::jsonb,
        PRIMARY KEY (company_id, id)
      )`);
      await pool.query(`CREATE INDEX IF NOT EXISTS work_orders_company_status_idx ON work_orders (company_id, status)`);
      await pool.query(`CREATE INDEX IF NOT EXISTS work_orders_company_mold_idx ON work_orders (company_id, mold_id)`);
      await pool.query(`CREATE TABLE IF NOT EXISTS state_extra (
        company_id TEXT PRIMARY KEY REFERENCES companies(id), data JSONB NOT NULL DEFAULT '{}'::jsonb
      )`);

      await require("./migrateLegacyBlob").migrateIfNeeded(pool, store);
    },

    // Companies (firmalar)
    async getCompanies() {
      const r = await pool.query("SELECT * FROM companies ORDER BY created_at ASC NULLS LAST");
      return r.rows.map(rowToCompany);
    },
    async getCompanyById(id) {
      const r = await pool.query("SELECT * FROM companies WHERE id = $1", [id]);
      return r.rows[0] ? rowToCompany(r.rows[0]) : null;
    },
    async getCompanyByLoginCode(loginCode) {
      const r = await pool.query("SELECT * FROM companies WHERE login_code = $1 AND active", [loginCode]);
      return r.rows[0] ? rowToCompany(r.rows[0]) : null;
    },
    async createCompany(c) {
      await pool.query(
        `INSERT INTO companies (id, slug, name, login_code, settings, active, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [c.id, c.slug ?? null, c.name, c.login_code, JSON.stringify(c.settings || {}), c.active !== false, c.created_at || new Date().toISOString()]
      );
    },
    async saveCompanySettings(id, settings) {
      await pool.query("UPDATE companies SET settings = $2 WHERE id = $1", [id, JSON.stringify(settings)]);
    },

    async hasState(companyId) {
      const r = await pool.query("SELECT EXISTS(SELECT 1 FROM state_extra WHERE company_id = $1) AS e", [companyId]);
      return r.rows[0].e;
    },

    // Users — küçük tablo, firma başına tüm-diziyi-oku/tüm-diziyi-yaz deseni
    async getUsers(companyId) {
      const r = await pool.query("SELECT * FROM users WHERE company_id = $1", [companyId]);
      return r.rows.map((u) => ({ ...u, active: !!u.active, must_change_password: !!u.must_change_password }));
    },
    async saveUsers(companyId, users) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("DELETE FROM users WHERE company_id = $1", [companyId]);
        for (const u of users) {
          await client.query(
            `INSERT INTO users (id,company_id,name,role,username,password_hash,active,must_change_password)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [u.id, companyId, u.name, u.role, u.username, u.password_hash, !!u.active, !!u.must_change_password]
          );
        }
        await client.query("COMMIT");
      } catch (e) {
        await client.query("ROLLBACK");
        throw e;
      } finally {
        client.release();
      }
    },

    // Molds
    async getMolds(companyId) {
      const moldsR = await pool.query("SELECT * FROM molds WHERE company_id = $1", [companyId]);
      const partsR = await pool.query("SELECT * FROM mold_parts WHERE company_id = $1", [companyId]);
      const partsByMold = new Map();
      for (const p of partsR.rows) {
        if (!partsByMold.has(p.mold_id)) partsByMold.set(p.mold_id, []);
        partsByMold.get(p.mold_id).push({
          id: p.id, code: p.code, name: p.name, unit: p.unit,
          critical: p.critical, stock: toNum(p.stock), min_stock: toNum(p.min_stock),
        });
      }
      return moldsR.rows.map((row) => rowToMold({ ...row, parts: partsByMold.get(row.id) || [] }));
    },
    async getMoldIds(companyId) {
      const r = await pool.query("SELECT id FROM molds WHERE company_id = $1", [companyId]);
      return r.rows.map((x) => x.id);
    },
    async upsertMold(companyId, mold) {
      const extra = omit(mold, [...MOLD_CORE_FIELDS, "parts"]);
      await pool.query(
        `INSERT INTO molds (id,company_id,part_name,status,location,pm_counter,pm_interval,last_pm_date,is_regular,regular_days,regular_updated,total_shots,extra)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         ON CONFLICT (company_id, id) DO UPDATE SET part_name=$3,status=$4,location=$5,pm_counter=$6,pm_interval=$7,
           last_pm_date=$8,is_regular=$9,regular_days=$10,regular_updated=$11,total_shots=$12,extra=$13`,
        [
          mold.id, companyId, mold.part_name ?? null, mold.status ?? null, mold.location ?? null,
          mold.pm_counter ?? null, mold.pm_interval ?? null, mold.last_pm_date ?? null,
          mold.is_regular ?? null, mold.regular_days ?? null, mold.regular_updated ?? null,
          mold.total_shots ?? null, JSON.stringify(extra),
        ]
      );
      await pool.query("DELETE FROM mold_parts WHERE company_id = $1 AND mold_id = $2", [companyId, mold.id]);
      for (const p of mold.parts || []) {
        await pool.query(
          `INSERT INTO mold_parts (id, company_id, mold_id, code, name, unit, critical, stock, min_stock)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [p.id || `PT-${mold.id}-${p.code}`, companyId, mold.id, p.code ?? null, p.name ?? null, p.unit ?? null, !!p.critical, p.stock ?? null, p.min_stock ?? null]
        );
      }
    },
    async deleteMold(companyId, id) {
      await pool.query("DELETE FROM molds WHERE company_id = $1 AND id = $2", [companyId, id]);
    },
    async replaceMolds(companyId, nextMolds) {
      for (const m of nextMolds) await store.upsertMold(companyId, m);
      const incomingIds = nextMolds.map((m) => m.id);
      if (incomingIds.length > 0) {
        await pool.query(
          "DELETE FROM molds WHERE company_id = $1 AND NOT (id = ANY($2::text[]))",
          [companyId, incomingIds]
        );
      } else {
        await pool.query("DELETE FROM molds WHERE company_id = $1", [companyId]);
      }
    },

    // Work orders
    async getWorkOrders(companyId) {
      const r = await pool.query("SELECT * FROM work_orders WHERE company_id = $1", [companyId]);
      return r.rows.map(rowToWo);
    },
    async getWorkOrderById(companyId, id) {
      const r = await pool.query("SELECT * FROM work_orders WHERE company_id = $1 AND id = $2", [companyId, id]);
      return r.rows[0] ? rowToWo(r.rows[0]) : null;
    },
    async upsertWorkOrder(companyId, wo) {
      const existing = await store.getWorkOrderById(companyId, wo.id);
      if (!shouldOverwriteWo(existing, wo)) return false;
      const extra = omit(wo, WO_CORE_FIELDS);
      await pool.query(
        `INSERT INTO work_orders (id,company_id,mold_id,type,status,assigned,priority,description,cavity_no,created_at,started_at,closed_at,updated_at,reported_by,extra)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         ON CONFLICT (company_id, id) DO UPDATE SET mold_id=$3,type=$4,status=$5,assigned=$6,priority=$7,description=$8,
           cavity_no=$9,created_at=$10,started_at=$11,closed_at=$12,updated_at=$13,reported_by=$14,extra=$15`,
        [
          wo.id, companyId, wo.mold_id ?? null, wo.type ?? null, wo.status ?? null, wo.assigned ?? null,
          wo.priority ?? null, wo.description ?? null, wo.cavity_no ?? null, wo.created_at ?? null,
          wo.started_at ?? null, wo.closed_at ?? null, wo.updated_at ?? null, wo.reported_by ?? null,
          JSON.stringify(extra),
        ]
      );
      return true;
    },
    async deleteWorkOrder(companyId, id) {
      await pool.query("DELETE FROM work_orders WHERE company_id = $1 AND id = $2", [companyId, id]);
    },

    // Audit log
    async appendAudit(companyId, entry) {
      await pool.query(
        `INSERT INTO audit_log (company_id,ts,user_id,user_name,role,action,entity_type,entity_id,detail)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [companyId, entry.ts, entry.user_id, entry.user_name, entry.role, entry.action, entry.entity_type, entry.entity_id, entry.detail]
      );
      await pool.query(
        `DELETE FROM audit_log WHERE id IN (
           SELECT id FROM audit_log WHERE company_id = $1 ORDER BY id DESC OFFSET 2000
         )`,
        [companyId]
      );
    },
    async getAuditLogRecent(companyId, limit) {
      // En YENİ `limit` kaydı al, ama kronolojik (artan) sırada döndür —
      // orijinal DB.auditLog dizisiyle aynı sıralama.
      const r = await pool.query(
        "SELECT * FROM (SELECT * FROM audit_log WHERE company_id = $1 ORDER BY id DESC LIMIT $2) sub ORDER BY id ASC",
        [companyId, limit]
      );
      return r.rows.map(rowToAudit);
    },
    async getAuditLogPage(companyId, limit) {
      const totalR = await pool.query("SELECT COUNT(*)::int AS c FROM audit_log WHERE company_id = $1", [companyId]);
      const r = await pool.query(
        "SELECT * FROM audit_log WHERE company_id = $1 ORDER BY id DESC LIMIT $2",
        [companyId, limit]
      );
      return { rows: r.rows.map(rowToAudit), total: totalR.rows[0].c };
    },
    async clearAuditLog(companyId) {
      await pool.query("DELETE FROM audit_log WHERE company_id = $1", [companyId]);
    },

    // State extra
    async getStateExtra(companyId) {
      const r = await pool.query("SELECT data FROM state_extra WHERE company_id = $1", [companyId]);
      return r.rows[0] ? r.rows[0].data : {};
    },
    async saveStateExtra(companyId, data) {
      await pool.query(
        `INSERT INTO state_extra (company_id, data) VALUES ($1, $2) ON CONFLICT (company_id) DO UPDATE SET data = $2`,
        [companyId, JSON.stringify(data)]
      );
    },

    async getStorageInfo(companyId) {
      const r = await pool.query(`SELECT
        (SELECT COUNT(*)::int FROM molds WHERE company_id = $1) AS molds,
        (SELECT COUNT(*)::int FROM work_orders WHERE company_id = $1) AS wos,
        (SELECT COUNT(*)::int FROM audit_log WHERE company_id = $1) AS audit_entries,
        (SELECT COUNT(*)::int FROM users WHERE company_id = $1 AND active) AS active_users
      `, [companyId]);
      return { kind: "postgres", ...r.rows[0] };
    },
  };
  return store;
}

module.exports = { createPgStore };
