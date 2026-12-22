import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { BotStateStore, TokenVault } from "../server/lib/crypto-store.mjs"

function createMemoryStorage() {
  const map = new Map()
  return {
    map,
    async get(k) {
      return map.has(k) ? map.get(k) : null
    },
    async set(k, v) {
      map.set(k, structuredClone(v))
    },
    async delete(k) {
      map.delete(k)
    },
  }
}

describe("TokenVault & BotStateStore", () => {
  it("encrypts tokens with AES-256-GCM and creates 0600 key file", () => {
    const dir = mkdtempSync(join(tmpdir(), "tg-vault-"))
    try {
      const vault = new TokenVault(dir)
      const st = statSync(join(dir, ".vault.key"))
      if (process.platform !== "win32") {
        assert.equal(st.mode & 0o777, 0o600)
      }

      const secret = "lg_user_super_secret_api_key_123456"
      const enc = vault.encrypt(secret)
      assert.ok(enc.startsWith("v1:"))
      assert.equal(enc.includes(secret), false)
      assert.equal(vault.decrypt(enc), secret)

      // Tampered ciphertext returns null gracefully
      assert.equal(vault.decrypt(`${enc.slice(0, -2)}AA`), null)
      assert.equal(vault.decrypt("not-valid"), null)

      // Reloading from same dataDir reads existing key
      const vault2 = new TokenVault(dir)
      assert.equal(vault2.decrypt(enc), secret)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("persists linked chats without plaintext tokens and supports preferences/multi-chat/unlink", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tg-store-"))
    try {
      const storage = createMemoryStorage()
      const store = new BotStateStore({
        storage,
        dataDir: dir,
        defaultLanguage: "ru",
        defaultThresholds: { quotaLowThresholdPct: 25, quotaDeltaPct: 15 },
      })
      await store.load()
      assert.ok(store.getWebhookSecret().length >= 32)

      await store.linkChat({
        chatId: 1001,
        telegramUserId: 1001,
        telegramUsername: "alice_tg",
        telegramDisplayName: "Alice",
        userId: "u_alice",
        username: "alice",
        displayName: "Alice",
        role: "user",
        canUseSharedAccounts: true,
        apiToken: "lg_secret_alice_token",
      })
      await store.linkChat({
        chatId: 1002,
        telegramUserId: 1002,
        telegramUsername: "alice_work",
        userId: "u_alice",
        username: "alice",
        role: "user",
        apiToken: "lg_secret_alice_token_2",
      })

      // Plaintext API token MUST NOT appear anywhere in persisted KV storage
      const persistedRaw = JSON.stringify(storage.map.get("tg:chats"))
      assert.equal(persistedRaw.includes("lg_secret_alice_token"), false)
      assert.equal(readFileSync(join(dir, ".vault.key"), "utf8").length, 64)

      await store.updateNotifications(1001, { quotaLowThresholdPct: 10, quietHoursEnabled: true })
      await store.setActiveSessionId(1001, "sess_42")
      store.saveOffset(777)
      await store.flush()

      // Reload into fresh BotStateStore instance
      const store2 = new BotStateStore({ storage, dataDir: dir })
      await store2.load()
      assert.equal(store2.getLastUpdateOffset(), 777)
      assert.equal(store2.getChatsByUserId("u_alice").length, 2)
      const chat = store2.getChat(1001)
      assert.equal(chat.activeSessionId, "sess_42")
      assert.equal(chat.notifications.quotaLowThresholdPct, 10)
      assert.equal(chat.notifications.quotaDeltaPct, 15)
      assert.equal(chat.notifications.quietHoursEnabled, true)
      assert.equal(store2.getDecryptedToken(1001), "lg_secret_alice_token")

      await store2.unlinkChat(1001)
      assert.equal(store2.getChat(1001), null)
      assert.equal(store2.getChatsByUserId("u_alice").length, 1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
