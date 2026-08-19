"use strict";
const { z } = require("zod");

function validate(schema) {
  return (req, res, next) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      const first = result.error.issues[0];
      const field = first && first.path.length ? first.path.join(".") : null;
      const msg = first ? first.message : "Geçersiz istek";
      return res.status(400).json({ error: field ? `${field}: ${msg}` : msg });
    }
    req.body = result.data;
    next();
  };
}

const ROLE_ENUM = z.enum(["admin", "leader", "tech", "op"]);

const loginSchema = z.object({
  username: z.string().min(1, "Kullanıcı adı gerekli"),
  password: z.string().min(1, "Şifre gerekli"),
  // Opsiyonel — birden fazla firma varsa hangi firmada arama yapılacağını belirler
  // (companies.login_code). Boş bırakılırsa sistemdeki tek firmaya düşülür (Faz 7 köprüsü).
  companyCode: z.string().min(1).optional(),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, "Mevcut şifre gerekli"),
  newPassword: z.string().min(1, "Yeni şifre gerekli"),
});

const createUserSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  role: ROLE_ENUM,
  username: z.string().min(1),
  password: z.string().min(1),
});

const updateUserSchema = z.object({
  name: z.string().min(1).optional(),
  role: ROLE_ENUM.optional(),
  username: z.string().min(1).optional(),
  password: z.string().min(1).optional(),
});

// İş emri (work order) alan seti çok geniş (RCA analizi, maliyet, tip-özel alanlar vb.)
// — burada sadece zorunlu iki alan doğrulanır, geri kalanı serbest geçer (passthrough).
const workOrderSchema = z.object({
  id: z.string().min(1).optional(),
  mold_id: z.string().min(1, "Kalıp zorunlu"),
  type: z.string().min(1, "Tip zorunlu"),
}).passthrough();

const tvClaimSchema = z.object({
  wo_id: z.string().min(1, "wo_id gerekli"),
});

const auditSchema = z.object({
  action: z.string().min(1, "action zorunlu"),
  entity_type: z.string().nullish(),
  entity_id: z.union([z.string(), z.number()]).nullish(),
  detail: z.string().nullish(),
});

const systemResetSchema = z.object({
  type: z.string().min(1),
});

const resetSeedSchema = z.object({
  mode: z.enum(["merge", "replace"]).optional(),
});

// Firma ayarları (Faz 9, MVP) — marka/renk, modül aç-kapa, terminoloji ve
// birkaç yetki bayrağı. Her alan opsiyonel: kısmi PUT ile tek bir bölüm
// güncellenebilir, geri kalanı server.js'te mevcut ayarlarla birleştirilir.
const companySettingsSchema = z.object({
  branding: z.object({
    appName: z.string().min(1).max(60).optional(),
    primaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/, "Renk #rrggbb formatında olmalı").optional(),
    logoUrl: z.string().url().optional().or(z.literal("")),
  }).optional(),
  modules: z.record(z.string(), z.boolean()).optional(),
  terms: z.record(z.string(), z.string().max(40)).optional(),
  permissions: z.object({
    rolesCanClaim: z.array(ROLE_ENUM).optional(),
    rolesCanCloseWO: z.array(ROLE_ENUM).optional(),
  }).optional(),
}).strict();

// Kalıp/iş emri gövdesinin üst seviye şekli — her alanı tek tek doğrulamak yerine
// (molds/wos alan sayısı çok geniş ve organik olarak büyüyor) sadece dizi/obje şekli
// ve her kaydın bir `id`'si olduğu doğrulanır; geri kalan alanlar serbest geçer.
const entityShape = z.object({ id: z.union([z.string(), z.number()]) }).passthrough();

const stateSchema = z.object({
  molds: z.array(entityShape).optional(),
  wos: z.array(entityShape).optional(),
  deleted_wo_ids: z.array(z.union([z.string(), z.number()])).optional(),
}).passthrough();

// Yeni firma (tenant) oluşturma — sadece platform sahibi kullanır (bkz. server.js
// platformAuth). loginCode, firma çalışanlarının giriş ekranındaki "Firma Kodu" alanına
// yazacağı değerdir; benzersiz olmalı ve tahmin edilebilir olmaması için serbestçe seçilir.
const createCompanySchema = z.object({
  name: z.string().min(1, "Firma adı gerekli").max(100),
  loginCode: z.string().min(3, "Firma kodu en az 3 karakter olmalı").max(30)
    .regex(/^[A-Za-z0-9_-]+$/, "Firma kodu sadece harf, rakam, - ve _ içerebilir"),
  adminUsername: z.string().min(1, "Yönetici kullanıcı adı gerekli"),
  adminPassword: z.string().min(6, "Şifre en az 6 karakter olmalı"),
});

module.exports = {
  validate,
  loginSchema,
  changePasswordSchema,
  createUserSchema,
  updateUserSchema,
  workOrderSchema,
  tvClaimSchema,
  auditSchema,
  systemResetSchema,
  resetSeedSchema,
  stateSchema,
  companySettingsSchema,
  createCompanySchema,
};
