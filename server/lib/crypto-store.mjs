/**
 * Encrypted persistent state store for linked Telegram users, encrypted Lessgravity API tokens,
 * 25-event notification preferences, active session bindings, and polling/webhook metadata.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { normalizeLang } from "./i18n.mjs"

const KV_CHATS_KEY = "tg:chats"
const KV_META_KEY = "tg:meta"
const KV_SNAPSHOTS_KEY = "tg:quota_snapshots"

export const NOTIFICATION_CATEGORIES = [
  { id: "accounts", icon: "🔋", titleRu: "Аккаунты и квоты", titleEn: "Accounts & Quotas" },
  { id: "sessions", icon: "🤖", titleRu: "Агент и сессии", titleEn: "Agent & Sessions" },
  { id: "pc", icon: "🖥", titleRu: "PC Bridge и файлы", titleEn: "PC Bridge & Files" },
  { id: "network", icon: "🌐", titleRu: "Сеть и API-шлюз", titleEn: "Network & Gateway" },
  { id: "system", icon: "⚙️", titleRu: "Система и обновления", titleEn: "System & Updates" },
]

export const NOTIFICATION_EVENT_CATALOG = [
  // 1. Accounts & Quotas (7)
  { key: "accountQuotaRestored", category: "accounts", defaultOn: true, labelRu: "Восстановление квот", labelEn: "Quota restored" },
  { key: "accountQuotaLow", category: "accounts", defaultOn: true, labelRu: "Низкий остаток квоты", labelEn: "Low quota warning" },
  { key: "accountQuotaDepleted", category: "accounts", defaultOn: true, labelRu: "Квота исчерпана (0% / 429)", labelEn: "Quota exhausted (0% / 429)" },
  { key: "accountQuotaChanged", category: "accounts", defaultOn: false, labelRu: "Изменение квоты (дельта)", labelEn: "Quota delta changes" },
  { key: "accountHealthChanged", category: "accounts", defaultOn: true, labelRu: "Здоровье и ошибки (401/403)", labelEn: "Account health (401/403)" },
  { key: "accountBalanceChanged", category: "accounts", defaultOn: true, labelRu: "Баланс PAYG / низкий остаток", labelEn: "PAYG balance & low alert" },
  { key: "accountAddedOrRemoved", category: "accounts", defaultOn: false, labelRu: "Добавление / удаление аккаунта", labelEn: "Account added / removed" },

  // 2. Agent & Sessions (8)
  { key: "sessionCompleted", category: "sessions", defaultOn: true, labelRu: "Агент завершил задачу", labelEn: "Agent finished task" },
  { key: "sessionError", category: "sessions", defaultOn: true, labelRu: "Ошибка выполнения агента", labelEn: "Agent run failed" },
  { key: "sessionQuestion", category: "sessions", defaultOn: true, labelRu: "Вопрос агента (ждёт ответа)", labelEn: "Agent question (waiting)" },
  { key: "sessionPlanCompleted", category: "sessions", defaultOn: true, labelRu: "План выполнения завершён", labelEn: "Execution plan completed" },
  { key: "sessionContextCompacted", category: "sessions", defaultOn: false, labelRu: "Сжатие контекста", labelEn: "Context compacted" },
  { key: "sessionSubagent", category: "sessions", defaultOn: false, labelRu: "Сабагенты (итог / ошибка)", labelEn: "Subagents (done / error)" },
  { key: "sessionTerminalExited", category: "sessions", defaultOn: true, labelRu: "Ошибка терминала (exit ≠ 0)", labelEn: "Terminal error (exit ≠ 0)" },
  { key: "automationTriggered", category: "sessions", defaultOn: true, labelRu: "Отложенные триггеры очереди", labelEn: "Scheduled queue triggers" },

  // 3. PC Bridge & Files (4)
  { key: "pcApprovalRequested", category: "pc", defaultOn: true, labelRu: "Подтверждение действия на ПК", labelEn: "PC action approval" },
  { key: "pcBridgeStatus", category: "pc", defaultOn: false, labelRu: "PC Bridge онлайн / офлайн", labelEn: "PC Bridge online / offline" },
  { key: "followgSynced", category: "pc", defaultOn: false, labelRu: "Фоновая синхронизация .followg", labelEn: "Background .followg sync" },
  { key: "gitEvents", category: "pc", defaultOn: false, labelRu: "Git-операции (commit/push/pull)", labelEn: "Git ops (commit/push/pull)" },

  // 4. Network & Gateway (3)
  { key: "proxyHealthChanged", category: "network", defaultOn: true, labelRu: "Состояние прокси (сбой/восст.)", labelEn: "Proxy health transitions" },
  { key: "gatewayErrors", category: "network", defaultOn: false, labelRu: "Ошибки API-шлюза (4xx/5xx)", labelEn: "Gateway errors (4xx/5xx)" },
  { key: "routesUpdated", category: "network", defaultOn: false, labelRu: "Изменения правил маршрутов", labelEn: "Routing rule changes" },

  // 5. System & Updates (3)
  { key: "pluginUpdates", category: "system", defaultOn: true, labelRu: "Обновления плагинов", labelEn: "Plugin updates" },
  { key: "harnessUpdates", category: "system", defaultOn: true, labelRu: "CLI-оболочки (Harnesses)", labelEn: "CLI Harness updates" },
  { key: "appAndServerUpdates", category: "system", defaultOn: true, labelRu: "Обновления Lessgravity", labelEn: "Lessgravity app/server updates" },
]

export const ALL_NOTIFICATION_EVENT_KEYS = NOTIFICATION_EVENT_CATALOG.map((e) => e.key)

const LEGACY_KEY_MAP = {
  quotaRestored: ["accountQuotaRestored"],
  quotaLow: ["accountQuotaLow", "accountQuotaDepleted"],
  quotaChanged: ["accountQuotaChanged"],
  accountHealth: ["accountHealthChanged"],
  sessionApprovals: ["pcApprovalRequested"],
  sessionQuestions: ["sessionQuestion"],
  proxyAlerts: ["proxyHealthChanged"],
  serverEvents: ["pluginUpdates", "harnessUpdates", "appAndServerUpdates"],
}

export class TokenVault {
  constructor(dataDir) {
    this.dataDir = dataDir
    this.keyPath = join(dataDir, ".vault.key")
    this.key = this.#loadOrCreateKey()
  }

  #loadOrCreateKey() {
    mkdirSync(this.dataDir, { recursive: true })
    if (existsSync(this.keyPath)) {
      try {
        const raw = readFileSync(this.keyPath, "utf8").trim()
        if (/^[0-9a-f]{64}$/i.test(raw)) {
          return Buffer.from(raw, "hex")
        }
        const buf = readFileSync(this.keyPath)
        if (buf.length === 32) return buf
      } catch {
        // regenerate below
      }
    }
    const key = randomBytes(32)
    writeFileSync(this.keyPath, key.toString("hex"), { encoding: "utf8", mode: 0o600 })
    try {
      chmodSync(this.keyPath, 0o600)
    } catch {
      // ignore on platforms without POSIX chmod
    }
    return key
  }

  encrypt(plaintext) {
    const iv = randomBytes(12)
    const cipher = createCipheriv("aes-256-gcm", this.key, iv)
    const ct = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()])
    const tag = cipher.getAuthTag()
    return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${ct.toString("base64")}`
  }

  decrypt(payload) {
    try {
      const str = String(payload || "")
      if (!str.startsWith("v1:")) return null
      const parts = str.split(":")
      if (parts.length !== 4) return null
      const iv = Buffer.from(parts[1], "base64")
      const tag = Buffer.from(parts[2], "base64")
      const ct = Buffer.from(parts[3], "base64")
      const decipher = createDecipheriv("aes-256-gcm", this.key, iv)
      decipher.setAuthTag(tag)
      const pt = Buffer.concat([decipher.update(ct), decipher.final()])
      return pt.toString("utf8")
    } catch {
      return null
    }
  }
}

export function createDefaultNotificationPrefs(defaults = {}) {
  const lowPct = Number(defaults.quotaLowThresholdPct)
  const deltaPct = Number(defaults.quotaDeltaPct ?? defaults.quotaDeltaThresholdPct)
  const balUsd = Number(defaults.balanceLowThresholdUsd)
  const eventDefaults = {}
  for (const item of NOTIFICATION_EVENT_CATALOG) {
    eventDefaults[item.key] = item.defaultOn
  }
  return {
    muted: false,
    mutedUntil: null,
    quietHoursEnabled: false,
    quietStartHour: 23,
    quietEndHour: 8,
    tzOffsetHours: 3,
    ...eventDefaults,
    quotaLowThresholdPct: Number.isFinite(lowPct) ? Math.max(1, Math.min(90, Math.round(lowPct))) : 20,
    quotaDeltaPct: Number.isFinite(deltaPct) ? Math.max(1, Math.min(100, Math.round(deltaPct))) : 10,
    balanceLowThresholdUsd: Number.isFinite(balUsd) ? Math.max(0, Math.min(10000, Number(balUsd.toFixed(2)))) : 5,
    minNotifyIntervalSec: 60,
    accountScope: "all",
    providerFilter: [],
  }
}

export function normalizeNotificationPrefs(rawNotif, defaults = {}) {
  const base = createDefaultNotificationPrefs(defaults)
  const src = rawNotif && typeof rawNotif === "object" && !Array.isArray(rawNotif) ? rawNotif : {}
  const out = { ...base }

  // 1. Migrate legacy v1.0.0 keys when canonical keys are absent
  for (const [legacyKey, targetKeys] of Object.entries(LEGACY_KEY_MAP)) {
    if (typeof src[legacyKey] === "boolean") {
      for (const tk of targetKeys) {
        if (typeof src[tk] !== "boolean") {
          out[tk] = src[legacyKey]
        }
      }
    }
  }

  // 2. Apply explicit canonical event flags (flat or nested under `events`)
  const nestedEvents = src.events && typeof src.events === "object" ? src.events : null
  for (const key of ALL_NOTIFICATION_EVENT_KEYS) {
    if (typeof src[key] === "boolean") {
      out[key] = src[key]
    } else if (nestedEvents && typeof nestedEvents[key] === "boolean") {
      out[key] = nestedEvents[key]
    }
  }

  // 3. Apply scheduling, thresholds, and filters
  if (typeof src.muted === "boolean") out.muted = src.muted
  if (src.mutedUntil === null || typeof src.mutedUntil === "string") out.mutedUntil = src.mutedUntil
  if (typeof src.quietHoursEnabled === "boolean") out.quietHoursEnabled = src.quietHoursEnabled
  if (typeof src.quietStartHour === "number" && Number.isFinite(src.quietStartHour)) {
    out.quietStartHour = ((Math.round(src.quietStartHour) % 24) + 24) % 24
  }
  if (typeof src.quietEndHour === "number" && Number.isFinite(src.quietEndHour)) {
    out.quietEndHour = ((Math.round(src.quietEndHour) % 24) + 24) % 24
  }
  if (typeof src.tzOffsetHours === "number" && Number.isFinite(src.tzOffsetHours)) {
    out.tzOffsetHours = Math.max(-12, Math.min(14, Math.round(src.tzOffsetHours)))
  }
  if (typeof src.quotaLowThresholdPct === "number" && Number.isFinite(src.quotaLowThresholdPct)) {
    out.quotaLowThresholdPct = Math.max(1, Math.min(90, Math.round(src.quotaLowThresholdPct)))
  }
  if (typeof src.quotaDeltaPct === "number" && Number.isFinite(src.quotaDeltaPct)) {
    out.quotaDeltaPct = Math.max(1, Math.min(100, Math.round(src.quotaDeltaPct)))
  }
  if (typeof src.balanceLowThresholdUsd === "number" && Number.isFinite(src.balanceLowThresholdUsd)) {
    out.balanceLowThresholdUsd = Math.max(0, Math.min(10000, Number(src.balanceLowThresholdUsd.toFixed(2))))
  }
  if (typeof src.minNotifyIntervalSec === "number" && Number.isFinite(src.minNotifyIntervalSec)) {
    out.minNotifyIntervalSec = Math.max(0, Math.min(3600, Math.round(src.minNotifyIntervalSec)))
  }
  if (src.accountScope === "own" || src.accountScope === "all") {
    out.accountScope = src.accountScope
  }
  if (Array.isArray(src.providerFilter)) {
    out.providerFilter = src.providerFilter.map((p) => String(p).toLowerCase()).filter(Boolean)
  }
  return out
}

function createMemoryStorage() {
  const mem = new Map()
  return {
    async get(k) {
      return mem.has(k) ? mem.get(k) : null
    },
    async set(k, v) {
      mem.set(k, v)
    },
    async delete(k) {
      mem.delete(k)
    },
  }
}

export class BotStateStore {
  constructor({ storage, dataDir, defaultLanguage = "ru", defaultThresholds = {} }) {
    this.storage = storage || createMemoryStorage()
    this.vault = new TokenVault(dataDir)
    this.defaultLanguage = normalizeLang(defaultLanguage)
    this.defaultThresholds = defaultThresholds
    this.chats = new Map()
    this.meta = {
      lastUpdateOffset: 0,
      webhookSecret: "",
    }
    this.quotaSnapshots = {}
    this.writeQueue = Promise.resolve()
    this.offsetTimer = null
    this.snapshotsTimer = null
    this.dirtyOffset = false
    this.dirtySnapshots = false
  }

  #enqueue(fn) {
    this.writeQueue = this.writeQueue.then(fn, fn)
    return this.writeQueue
  }

  async load() {
    const [rawChats, rawMeta, rawSnapshots] = await Promise.all([
      this.storage.get(KV_CHATS_KEY).catch(() => null),
      this.storage.get(KV_META_KEY).catch(() => null),
      this.storage.get(KV_SNAPSHOTS_KEY).catch(() => null),
    ])

    this.chats.clear()
    if (rawChats && typeof rawChats === "object" && !Array.isArray(rawChats)) {
      for (const [chatId, rec] of Object.entries(rawChats)) {
        if (!rec || typeof rec !== "object") continue
        const normalized = this.#normalizeChatRecord(chatId, rec)
        this.chats.set(String(chatId), normalized)
      }
    }

    if (rawMeta && typeof rawMeta === "object") {
      this.meta.lastUpdateOffset = Number(rawMeta.lastUpdateOffset) || 0
      this.meta.webhookSecret = typeof rawMeta.webhookSecret === "string" ? rawMeta.webhookSecret : ""
    }
    if (!this.meta.webhookSecret) {
      this.meta.webhookSecret = randomBytes(24).toString("hex")
      await this.#persistMeta()
    }

    if (rawSnapshots && typeof rawSnapshots === "object" && !Array.isArray(rawSnapshots)) {
      this.quotaSnapshots = rawSnapshots
    }
  }

  #normalizeChatRecord(chatId, rec) {
    return {
      chatId: String(chatId),
      telegramUserId: String(rec.telegramUserId || chatId),
      telegramUsername: String(rec.telegramUsername || ""),
      telegramDisplayName: String(rec.telegramDisplayName || ""),
      userId: String(rec.userId || ""),
      username: String(rec.username || ""),
      displayName: String(rec.displayName || rec.username || ""),
      role: rec.role === "admin" ? "admin" : "user",
      isMasterAdmin: Boolean(rec.isMasterAdmin),
      canUseSharedAccounts: rec.canUseSharedAccounts !== false,
      tokenEnc: String(rec.tokenEnc || ""),
      activeSessionId: rec.activeSessionId ? String(rec.activeSessionId) : null,
      lang: normalizeLang(rec.lang || this.defaultLanguage),
      notifications: normalizeNotificationPrefs(rec.notifications, this.defaultThresholds),
      createdAt: rec.createdAt || new Date().toISOString(),
      updatedAt: rec.updatedAt || new Date().toISOString(),
    }
  }

  async #persistChats() {
    return await this.#enqueue(async () => {
      const obj = {}
      for (const [k, v] of this.chats.entries()) {
        obj[k] = v
      }
      await this.storage.set(KV_CHATS_KEY, obj)
    })
  }

  async #persistMeta() {
    return await this.#enqueue(async () => {
      await this.storage.set(KV_META_KEY, { ...this.meta })
    })
  }

  async #persistSnapshots() {
    return await this.#enqueue(async () => {
      await this.storage.set(KV_SNAPSHOTS_KEY, this.quotaSnapshots)
    })
  }

  getWebhookSecret() {
    return this.meta.webhookSecret
  }

  getLastUpdateOffset() {
    return this.meta.lastUpdateOffset
  }

  saveOffset(offset) {
    const next = Number(offset) || 0
    if (next <= this.meta.lastUpdateOffset) return
    this.meta.lastUpdateOffset = next
    this.dirtyOffset = true
    if (!this.offsetTimer) {
      this.offsetTimer = setTimeout(() => {
        this.offsetTimer = null
        if (this.dirtyOffset) {
          this.dirtyOffset = false
          this.#persistMeta().catch(() => {})
        }
      }, 500)
      this.offsetTimer.unref?.()
    }
  }

  getQuotaSnapshots() {
    return this.quotaSnapshots
  }

  saveQuotaSnapshots(snapshots) {
    this.quotaSnapshots = snapshots && typeof snapshots === "object" ? snapshots : {}
    this.dirtySnapshots = true
    if (!this.snapshotsTimer) {
      this.snapshotsTimer = setTimeout(() => {
        this.snapshotsTimer = null
        if (this.dirtySnapshots) {
          this.dirtySnapshots = false
          this.#persistSnapshots().catch(() => {})
        }
      }, 1000)
      this.snapshotsTimer.unref?.()
    }
  }

  async flush() {
    if (this.offsetTimer) {
      clearTimeout(this.offsetTimer)
      this.offsetTimer = null
    }
    if (this.snapshotsTimer) {
      clearTimeout(this.snapshotsTimer)
      this.snapshotsTimer = null
    }
    const jobs = []
    if (this.dirtyOffset) {
      this.dirtyOffset = false
      jobs.push(this.#persistMeta())
    }
    if (this.dirtySnapshots) {
      this.dirtySnapshots = false
      jobs.push(this.#persistSnapshots())
    }
    await Promise.all(jobs)
    await this.writeQueue
  }

  getChat(chatId) {
    return this.chats.get(String(chatId)) || null
  }

  getAllChats() {
    return Array.from(this.chats.values())
  }

  getChatsByUserId(userId) {
    const target = String(userId || "")
    if (!target) return []
    return this.getAllChats().filter((c) => c.userId === target)
  }

  getDecryptedToken(chatId) {
    const chat = this.getChat(chatId)
    if (!chat?.tokenEnc) return null
    return this.vault.decrypt(chat.tokenEnc)
  }

  async linkChat(params) {
    const id = String(params.chatId)
    const existing = this.chats.get(id)
    const now = new Date().toISOString()
    const tokenEnc = this.vault.encrypt(params.apiToken)
    const base = existing || this.#normalizeChatRecord(id, {
      telegramUserId: params.telegramUserId,
      telegramUsername: params.telegramUsername,
      telegramDisplayName: params.telegramDisplayName,
      lang: params.lang || this.defaultLanguage,
    })

    const next = {
      ...base,
      chatId: id,
      telegramUserId: String(params.telegramUserId || base.telegramUserId || id),
      telegramUsername: String(params.telegramUsername ?? base.telegramUsername ?? ""),
      telegramDisplayName: String(params.telegramDisplayName ?? base.telegramDisplayName ?? ""),
      userId: String(params.userId),
      username: String(params.username || params.userId),
      displayName: String(params.displayName || params.username || params.userId),
      role: params.role === "admin" ? "admin" : "user",
      isMasterAdmin: Boolean(params.isMasterAdmin),
      canUseSharedAccounts: params.canUseSharedAccounts !== false,
      tokenEnc,
      activeSessionId: existing && existing.userId === String(params.userId) ? existing.activeSessionId : null,
      updatedAt: now,
    }
    this.chats.set(id, next)
    await this.#persistChats()
    return next
  }

  async unlinkChat(chatId) {
    const id = String(chatId)
    const existed = this.chats.delete(id)
    if (existed) {
      await this.#persistChats()
    }
    return existed
  }

  async updateChat(chatId, patch) {
    const id = String(chatId)
    const existing = this.chats.get(id)
    if (!existing) return null
    const next = {
      ...existing,
      ...patch,
      chatId: id,
      updatedAt: new Date().toISOString(),
    }
    this.chats.set(id, next)
    await this.#persistChats()
    return next
  }

  async updateNotifications(chatId, patch) {
    const id = String(chatId)
    const existing = this.chats.get(id)
    if (!existing) return null
    const merged = { ...existing.notifications }
    for (const [k, v] of Object.entries(patch || {})) {
      if (k in LEGACY_KEY_MAP && typeof v === "boolean") {
        for (const tk of LEGACY_KEY_MAP[k]) {
          merged[tk] = v
        }
      } else {
        merged[k] = v
      }
    }
    const nextNotif = normalizeNotificationPrefs(merged, this.defaultThresholds)
    return await this.updateChat(id, { notifications: nextNotif })
  }

  async importFromAppNotificationPrefs(chatId, appPrefs) {
    if (!appPrefs || typeof appPrefs !== "object") return this.getChat(chatId)
    const patch = {}
    if (typeof appPrefs.quietMode === "boolean") {
      patch.muted = appPrefs.quietMode
    }
    if (typeof appPrefs.quotaLowThresholdPct === "number") {
      patch.quotaLowThresholdPct = appPrefs.quotaLowThresholdPct
    }
    if (typeof appPrefs.quotaDeltaPct === "number") {
      patch.quotaDeltaPct = appPrefs.quotaDeltaPct
    }
    if (typeof appPrefs.balanceLowThresholdUsd === "number") {
      patch.balanceLowThresholdUsd = appPrefs.balanceLowThresholdUsd
    }
    if (appPrefs.events && typeof appPrefs.events === "object") {
      for (const key of ALL_NOTIFICATION_EVENT_KEYS) {
        if (typeof appPrefs.events[key] === "boolean") {
          patch[key] = appPrefs.events[key]
        }
      }
    }
    return await this.updateNotifications(chatId, patch)
  }

  getActiveSessionId(chatId) {
    return this.getChat(chatId)?.activeSessionId || null
  }

  async setActiveSessionId(chatId, sessionId) {
    return await this.updateChat(chatId, {
      activeSessionId: sessionId ? String(sessionId) : null,
    })
  }
}
