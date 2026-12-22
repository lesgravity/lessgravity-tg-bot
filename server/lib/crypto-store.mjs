/**
 * Encrypted persistent state store for linked Telegram users, encrypted Lessgravity API tokens,
 * notification preferences, active session bindings, and polling/webhook metadata.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { normalizeLang } from "./i18n.mjs"

const KV_CHATS_KEY = "tg:chats"
const KV_META_KEY = "tg:meta"
const KV_SNAPSHOTS_KEY = "tg:quota_snapshots"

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
  return {
    muted: false,
    mutedUntil: null,
    quietHoursEnabled: false,
    quietStartHour: 23,
    quietEndHour: 8,
    tzOffsetHours: 3,
    quotaRestored: true,
    quotaChanged: false,
    quotaLow: true,
    accountHealth: true,
    sessionCompleted: true,
    sessionApprovals: true,
    sessionQuestions: true,
    pcBridgeStatus: false,
    proxyAlerts: false,
    serverEvents: false,
    quotaLowThresholdPct: Number.isFinite(lowPct) ? Math.max(1, Math.min(90, Math.round(lowPct))) : 20,
    quotaDeltaPct: Number.isFinite(deltaPct) ? Math.max(1, Math.min(100, Math.round(deltaPct))) : 10,
    minNotifyIntervalSec: 60,
    accountScope: "all",
    providerFilter: [],
  }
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
    const defaults = createDefaultNotificationPrefs(this.defaultThresholds)
    const rawNotif = rec.notifications && typeof rec.notifications === "object" ? rec.notifications : {}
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
      notifications: {
        ...defaults,
        ...rawNotif,
        providerFilter: Array.isArray(rawNotif.providerFilter)
          ? rawNotif.providerFilter.map((p) => String(p).toLowerCase()).filter(Boolean)
          : [],
      },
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
    const nextNotif = {
      ...existing.notifications,
      ...patch,
    }
    return await this.updateChat(id, { notifications: nextNotif })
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
