"use strict";
const fs = require("fs");
const path = require("path");
const { shouldOverwriteWo } = require("./shared");

const DEFAULT_COMPANY_ID = "C001";

// Yerel geliştirme için dosya tabanlı store — tek bir dev blob dosyası yerine
// koleksiyon başına bir JSON dosyası (users.json, molds.json, work_orders.json,
// audit_log.json, state_extra.json, companies.json). Eski tek-blob formatından
// (cmms_data.json) VE eski tek-firmalı (company_id'siz) formattan otomatik ve
// idempotent göç yapar — tüm kayıtlar array/obje içinde `company_id` alanıyla
// etiketlenir, dosya sayısı artmaz.
function createFileStore(dataDir) {
  const usersFile = path.join(dataDir, "users.json");
  const auditFile = path.join(dataDir, "audit_log.json");
  const moldsFile = path.join(dataDir, "molds.json");
  const wosFile = path.join(dataDir, "work_orders.json");
  const extraFile = path.join(dataDir, "state_extra.json"); // { [companyId]: {...} }
  const companiesFile = path.join(dataDir, "companies.json");
  const legacyFile = path.join(dataDir, "cmms_data.json");

  function readJson(file, fallback) {
    try {
      if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) { console.warn("Okuma hatası:", file, e.message); }
    return fallback;
  }
  function writeJson(file, data) {
    try { fs.writeFileSync(file, JSON.stringify(data), "utf8"); }
    catch (e) { console.warn("Kaydetme hatası:", file, e.message); }
  }

  let companies = [];
  let users = [];
  let auditLog = [];
  let molds = [];
  let wos = [];
  let stateExtraByCompany = {};

  function ensureDefaultCompany() {
    if (!companies.some((c) => c.id === DEFAULT_COMPANY_ID)) {
      companies.push({
        id: DEFAULT_COMPANY_ID, slug: "default", name: "Varsayılan Firma",
        login_code: "DEFAULT01", settings: {}, active: true, created_at: new Date().toISOString(),
      });
      writeJson(companiesFile, companies);
    }
  }

  function migrateLegacyBlobIfNeeded() {
    const alreadyMigrated = fs.existsSync(usersFile) || fs.existsSync(moldsFile) || fs.existsSync(wosFile);
    if (alreadyMigrated) return;
    const legacy = readJson(legacyFile, null);
    if (!legacy) return;
    ensureDefaultCompany();
    users = (legacy.users || []).map((u) => ({ ...u, company_id: DEFAULT_COMPANY_ID }));
    auditLog = (legacy.auditLog || []).map((a) => ({ ...a, company_id: DEFAULT_COMPANY_ID }));
    const legacyState = legacy.state || {};
    molds = (legacyState.molds || []).map((m) => ({ ...m, company_id: DEFAULT_COMPANY_ID }));
    wos = (legacyState.wos || []).map((w) => ({ ...w, company_id: DEFAULT_COMPANY_ID }));
    const { molds: _m, wos: _w, ...rest } = legacyState;
    stateExtraByCompany = { [DEFAULT_COMPANY_ID]: rest };
    writeJson(usersFile, users);
    writeJson(auditFile, auditLog);
    writeJson(moldsFile, molds);
    writeJson(wosFile, wos);
    writeJson(extraFile, stateExtraByCompany);
    console.log(`🔁 Eski blob formatından yeni koleksiyon dosyalarına göç edildi (${users.length} kullanıcı, ${molds.length} kalıp, ${wos.length} iş emri)`);
  }

  // Faz 7 öncesi (company_id'siz) dosyalar varsa tüm kayıtları DEFAULT_COMPANY_ID'ye etiketle.
  function migrateToTenantsIfNeeded() {
    const needsUsers = users.some((u) => !u.company_id);
    const needsMolds = molds.some((m) => !m.company_id);
    const needsWos = wos.some((w) => !w.company_id);
    const needsAudit = auditLog.some((a) => !a.company_id);
    // Eski state_extra.json tek bir düz obje (bir firmanın state_extra'sı) idi —
    // company_id anahtarlı bir map'te bu ID hiç yoksa henüz taşınmamış demektir.
    const needsExtra = Object.keys(stateExtraByCompany).length > 0 && !(DEFAULT_COMPANY_ID in stateExtraByCompany);
    if (!needsUsers && !needsMolds && !needsWos && !needsAudit && !needsExtra) return;
    ensureDefaultCompany();
    if (needsUsers) { users = users.map((u) => u.company_id ? u : { ...u, company_id: DEFAULT_COMPANY_ID }); writeJson(usersFile, users); }
    if (needsMolds) { molds = molds.map((m) => m.company_id ? m : { ...m, company_id: DEFAULT_COMPANY_ID }); writeJson(moldsFile, molds); }
    if (needsWos) { wos = wos.map((w) => w.company_id ? w : { ...w, company_id: DEFAULT_COMPANY_ID }); writeJson(wosFile, wos); }
    if (needsAudit) { auditLog = auditLog.map((a) => a.company_id ? a : { ...a, company_id: DEFAULT_COMPANY_ID }); writeJson(auditFile, auditLog); }
    if (needsExtra) {
      stateExtraByCompany = { [DEFAULT_COMPANY_ID]: stateExtraByCompany };
      writeJson(extraFile, stateExtraByCompany);
    }
  }

  return {
    async init() {
      companies = readJson(companiesFile, []);
      users = readJson(usersFile, []);
      auditLog = readJson(auditFile, []);
      molds = readJson(moldsFile, []);
      wos = readJson(wosFile, []);
      stateExtraByCompany = readJson(extraFile, {});
      migrateLegacyBlobIfNeeded();
      migrateToTenantsIfNeeded();
    },

    // Companies
    async getCompanies() { return companies; },
    async getCompanyById(id) { return companies.find((c) => c.id === id) || null; },
    async getCompanyByLoginCode(loginCode) { return companies.find((c) => c.login_code === loginCode && c.active) || null; },
    async createCompany(c) {
      companies.push({
        id: c.id, slug: c.slug ?? null, name: c.name, login_code: c.login_code,
        settings: c.settings || {}, active: c.active !== false, created_at: c.created_at || new Date().toISOString(),
      });
      writeJson(companiesFile, companies);
    },
    async saveCompanySettings(id, settings) {
      const c = companies.find((x) => x.id === id);
      if (c) { c.settings = settings; writeJson(companiesFile, companies); }
    },

    async hasState(companyId) { return companyId in stateExtraByCompany; },

    // Users
    async getUsers(companyId) { return users.filter((u) => u.company_id === companyId); },
    async saveUsers(companyId, next) {
      users = users.filter((u) => u.company_id !== companyId).concat(next.map((u) => ({ ...u, company_id: companyId })));
      writeJson(usersFile, users);
    },

    // Molds
    async getMolds(companyId) { return molds.filter((m) => m.company_id === companyId); },
    async getMoldIds(companyId) { return molds.filter((m) => m.company_id === companyId).map((m) => m.id); },
    async upsertMold(companyId, mold) {
      const idx = molds.findIndex((m) => m.company_id === companyId && m.id === mold.id);
      const tagged = { ...mold, company_id: companyId };
      if (idx >= 0) molds[idx] = tagged; else molds.push(tagged);
      writeJson(moldsFile, molds);
    },
    async deleteMold(companyId, id) {
      molds = molds.filter((m) => !(m.company_id === companyId && m.id === id));
      writeJson(moldsFile, molds);
    },
    async replaceMolds(companyId, nextMolds) {
      const incomingIds = new Set(nextMolds.map((m) => m.id));
      const others = molds.filter((m) => m.company_id !== companyId);
      const mine = molds.filter((m) => m.company_id === companyId);
      const byId = new Map(mine.map((m) => [m.id, m]));
      for (const m of nextMolds) byId.set(m.id, { ...m, company_id: companyId });
      for (const id of Array.from(byId.keys())) {
        if (!incomingIds.has(id)) byId.delete(id);
      }
      molds = others.concat(Array.from(byId.values()));
      writeJson(moldsFile, molds);
    },

    // Work orders
    async getWorkOrders(companyId) { return wos.filter((w) => w.company_id === companyId); },
    async getWorkOrderById(companyId, id) { return wos.find((w) => w.company_id === companyId && w.id === id) || null; },
    async upsertWorkOrder(companyId, wo) {
      const idx = wos.findIndex((w) => w.company_id === companyId && w.id === wo.id);
      const existing = idx >= 0 ? wos[idx] : null;
      if (!shouldOverwriteWo(existing, wo)) return false;
      const tagged = { ...wo, company_id: companyId };
      if (idx >= 0) wos[idx] = tagged; else wos.push(tagged);
      writeJson(wosFile, wos);
      return true;
    },
    async deleteWorkOrder(companyId, id) {
      wos = wos.filter((w) => !(w.company_id === companyId && w.id === id));
      writeJson(wosFile, wos);
    },

    // Audit log
    async appendAudit(companyId, entry) {
      auditLog.push({ ...entry, company_id: companyId });
      // Firma başına en fazla 2000 kayıt tutulur (pgStore ile aynı davranış)
      const mine = auditLog.filter((a) => a.company_id === companyId);
      if (mine.length > 2000) {
        const toDrop = mine.length - 2000;
        let dropped = 0;
        auditLog = auditLog.filter((a) => {
          if (a.company_id === companyId && dropped < toDrop) { dropped++; return false; }
          return true;
        });
      }
      writeJson(auditFile, auditLog);
    },
    async getAuditLogRecent(companyId, limit) {
      return auditLog.filter((a) => a.company_id === companyId).slice(-limit);
    },
    async getAuditLogPage(companyId, limit) {
      const mine = auditLog.filter((a) => a.company_id === companyId);
      const rows = [...mine].reverse().slice(0, limit);
      return { rows, total: mine.length };
    },
    async clearAuditLog(companyId) {
      auditLog = auditLog.filter((a) => a.company_id !== companyId);
      writeJson(auditFile, auditLog);
    },

    // Molds/wos dışındaki üst seviye state alanları (bilinmeyen/gelecekteki alanlar için)
    async getStateExtra(companyId) { return stateExtraByCompany[companyId] || {}; },
    async saveStateExtra(companyId, next) {
      stateExtraByCompany[companyId] = next;
      writeJson(extraFile, stateExtraByCompany);
    },

    async getStorageInfo(companyId) {
      let sizeKb = 0;
      try {
        const files = [usersFile, auditFile, moldsFile, wosFile, extraFile, companiesFile];
        sizeKb = Math.round(files.reduce((s, f) => s + (fs.existsSync(f) ? fs.statSync(f).size : 0), 0) / 1024);
      } catch (e) { /* boyut bilgisi kritik değil */ }
      return {
        kind: "disk", sizeKb, path: dataDir,
        molds: molds.filter((m) => m.company_id === companyId).length,
        wos: wos.filter((w) => w.company_id === companyId).length,
        audit_entries: auditLog.filter((a) => a.company_id === companyId).length,
        active_users: users.filter((u) => u.company_id === companyId && u.active).length,
      };
    },
  };
}

module.exports = { createFileStore, DEFAULT_COMPANY_ID };
