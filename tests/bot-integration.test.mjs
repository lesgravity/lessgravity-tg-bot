import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import plugin from "../server/index.mjs"
import { isQuietHoursNow } from "../server/lib/notifier.mjs"

function createKvStorage() {
  const store = new Map()
  return {
    store,
    async get(k) {
      return store.has(k) ? store.get(k) : null
    },
    async set(k, v) {
      store.set(k, structuredClone(v))
    },
    async delete(k) {
      store.delete(k)
    },
    async list(prefix = "") {
      return Array.from(store.entries())
        .filter(([k]) => !prefix || k.startsWith(prefix))
        .map(([key, value]) => ({ key, value }))
    },
  }
}

async function readJsonBody(req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  const raw = Buffer.concat(chunks).toString("utf8")
  return raw ? JSON.parse(raw) : {}
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await predicate()
    if (val) return val
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error("Timed out waiting for condition")
}

async function startMockTelegramServer() {
  const calls = []
  const updatesQueue = []
  let nextMessageId = 100
  let nextUpdateId = 1

  const server = createServer(async (req, res) => {
    const body = await readJsonBody(req)
    const method = req.url.split("/").pop()
    calls.push({ method, body })

    const sendOk = (result) => {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ ok: true, result }))
    }

    if (method === "getMe") {
      return sendOk({ id: 999001, is_bot: true, first_name: "Lessgravity", username: "lg_test_bot" })
    }
    if (method === "setMyCommands" || method === "deleteWebhook" || method === "setWebhook" || method === "answerCallbackQuery" || method === "sendChatAction" || method === "deleteMessage") {
      return sendOk(true)
    }
    if (method === "getWebhookInfo") {
      return sendOk({ url: "", pending_update_count: 0 })
    }
    if (method === "getUpdates") {
      if (updatesQueue.length > 0) {
        const batch = updatesQueue.splice(0, updatesQueue.length)
        return sendOk(batch)
      }
      // Respond quickly in tests instead of holding 25s
      await new Promise((r) => setTimeout(r, 40))
      return sendOk([])
    }
    if (method === "sendMessage") {
      const msg = {
        message_id: ++nextMessageId,
        chat: { id: body.chat_id, type: "private" },
        text: body.text,
        reply_markup: body.reply_markup || null,
      }
      return sendOk(msg)
    }
    if (method === "editMessageText") {
      return sendOk({
        message_id: body.message_id,
        chat: { id: body.chat_id, type: "private" },
        text: body.text,
        reply_markup: body.reply_markup || null,
      })
    }
    return sendOk(true)
  })

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = server.address().port
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
    pushMessage(chatId, fromId, username, text) {
      const update_id = nextUpdateId++
      const msgId = ++nextMessageId
      updatesQueue.push({
        update_id,
        message: {
          message_id: msgId,
          chat: { id: chatId, type: "private" },
          from: { id: fromId, username, first_name: username },
          text,
        },
      })
      return msgId
    },
    pushCallback(chatId, fromId, username, messageId, data) {
      const update_id = nextUpdateId++
      updatesQueue.push({
        update_id,
        callback_query: {
          id: `cbq_${update_id}`,
          from: { id: fromId, username, first_name: username },
          message: { message_id: messageId, chat: { id: chatId, type: "private" } },
          data,
        },
      })
    },
    async close() {
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

async function startMockEngineServer() {
  const requests = []
  const usersByToken = {
    tok_admin: {
      id: "admin",
      username: "admin",
      displayName: "Admin",
      role: "admin",
      isMasterAdmin: true,
      scopes: ["*"],
      quotas: { canUseSharedAccounts: true, canUseSandbox: true, canUsePcBridge: true, maxRequestsPerMinute: 10000 },
    },
    tok_alice: {
      id: "u_alice",
      username: "alice",
      displayName: "Alice",
      role: "user",
      isMasterAdmin: false,
      scopes: ["*"],
      quotas: { canUseSharedAccounts: true, canUseSandbox: true, canUsePcBridge: true, maxRequestsPerMinute: 60 },
    },
    tok_bob: {
      id: "u_bob",
      username: "bob",
      displayName: "Bob",
      role: "user",
      isMasterAdmin: false,
      scopes: ["*"],
      quotas: { canUseSharedAccounts: false, canUseSandbox: true, canUsePcBridge: true, maxRequestsPerMinute: 60 },
    },
    lg_gw_ephemeral_123: {
      id: "u_alice",
      username: "alice",
      displayName: "Harness",
      role: "user",
      isMasterAdmin: false,
      scopes: ["gateway_only"],
      quotas: {},
    },
  }

  const sessions = [
    {
      id: "sess_alice_1",
      userId: "u_alice",
      title: "Fix Auth Bug",
      model: "gemini-4-neon",
      status: "idle",
      runtime: "native",
      harnessTarget: "sandbox",
      updatedAt: "2026-12-23T00:00:00Z",
    },
  ]

  const accounts = [
    {
      id: "acc_shared_ag",
      ownerUserId: null,
      isShared: true,
      provider: "antigravity",
      authType: "oauth",
      label: "Team Secret Email Account",
      email: "team-secret@gmail.com",
      tier: "pro",
      enabled: true,
      healthStatus: "rate_limited",
      quota: {
        overallRemainingPct: 0,
        fiveHourRemainingPct: 0,
        weeklyRemainingPct: 90,
        resetAt: "2026-12-23T12:00:00Z",
      },
    },
    {
      id: "acc_alice_priv",
      ownerUserId: "u_alice",
      isShared: false,
      provider: "claude",
      authType: "oauth",
      label: "Alice Private Claude",
      email: "alice@example.com",
      tier: "max",
      enabled: true,
      healthStatus: "healthy",
      quota: { overallRemainingPct: 85, fiveHourRemainingPct: 85, weeklyRemainingPct: 95 },
    },
  ]

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1")
    const body = req.method === "GET" || req.method === "DELETE" ? null : await readJsonBody(req)
    const authHeader = req.headers.authorization || ""
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : ""
    requests.push({ method: req.method, path: url.pathname, token, body })

    const json = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json" })
      res.end(JSON.stringify(data))
    }

    if (url.pathname === "/health") {
      return json(200, { status: "ok", serverName: "Lessgravity Test", version: "2.48", uptimeSec: 3600 })
    }

    const user = usersByToken[token]
    if (!user) return json(401, { error: { message: "Unauthorized" } })

    if (url.pathname === "/api/auth/me") {
      return json(200, { user, server: { name: "Lessgravity Test", version: "2.48", allowPcBridge: true } })
    }
    if (url.pathname === "/api/dashboard/overview") {
      return json(200, {
        summary: {
          totalAccounts: accounts.length,
          healthyAccounts: 1,
          rateLimitedAccounts: 1,
          forbiddenAccounts: 0,
          totalModels: 5,
          totalProxies: 1,
          healthyProxies: 1,
          pcOnline: true,
          pendingPcApprovals: 0,
        },
        stats24h: { requests: 42, successes: 40, inputTokens: 10000, outputTokens: 5000, costUsd: 0.123, avgLatencyMs: 420 },
      })
    }
    if (url.pathname === "/api/accounts") {
      const visible = accounts.filter((a) => user.role === "admin" || a.ownerUserId === user.id || (a.isShared && user.quotas.canUseSharedAccounts))
      return json(200, { accounts: visible })
    }
    if (url.pathname === "/api/sessions" && req.method === "GET") {
      return json(200, { sessions: sessions.filter((s) => user.role === "admin" || s.userId === user.id) })
    }
    if (url.pathname === "/api/sessions" && req.method === "POST") {
      const created = {
        id: `sess_${sessions.length + 1}`,
        userId: user.id,
        title: body.title || "New Session",
        model: "gemini-4-neon",
        status: "idle",
        runtime: "native",
        harnessTarget: "sandbox",
        updatedAt: new Date().toISOString(),
      }
      sessions.push(created)
      return json(200, { session: created })
    }
    const sessMatch = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname)
    if (sessMatch && req.method === "GET") {
      const s = sessions.find((x) => x.id === sessMatch[1])
      if (!s) return json(404, { error: { message: "Session not found" } })
      return json(200, {
        session: s,
        messages: [{ id: "m1", seq: 1, role: "assistant", content: "Done! Fixed **auth.ts** cleanly.", model: s.model }],
        queue: [],
        pendingQuestion: {
          id: "q_99",
          sessionId: s.id,
          title: "Choose Strategy",
          questions: [
            {
              id: "strategy",
              question: "Which deploy target?",
              options: [
                { label: "Staging", description: "Safe test cluster" },
                { label: "Production", description: "Live users" },
              ],
            },
          ],
        },
      })
    }
    if (sessMatch && req.method === "DELETE") {
      const idx = sessions.findIndex((x) => x.id === sessMatch[1])
      if (idx >= 0) sessions.splice(idx, 1)
      return json(200, { ok: true })
    }
    const msgMatch = /^\/api\/sessions\/([^/]+)\/messages$/.exec(url.pathname)
    if (msgMatch && req.method === "POST") {
      return json(200, { queued: false, runId: "run_1", queue: [] })
    }
    const stopMatch = /^\/api\/sessions\/([^/]+)\/stop$/.exec(url.pathname)
    if (stopMatch && req.method === "POST") {
      return json(200, { stopped: true, sessionId: stopMatch[1], status: "idle" })
    }
    const qaMatch = /^\/api\/sessions\/([^/]+)\/questions\/([^/]+)\/answer$/.exec(url.pathname)
    if (qaMatch && req.method === "POST") {
      return json(200, { ok: true, questionId: qaMatch[2] })
    }
    const apMatch = /^\/api\/pc-approvals\/([^/]+)\/decision$/.exec(url.pathname)
    if (apMatch && req.method === "POST") {
      return json(200, { approval: { id: apMatch[1], status: body.approved ? "approved" : "denied" } })
    }
    if (url.pathname === "/v1/models") {
      return json(200, { object: "list", data: [{ id: "gemini-4-neon", providers: ["antigravity"] }] })
    }
    if (url.pathname === "/api/proxies") {
      return json(200, { proxies: [] })
    }
    if (url.pathname === "/api/pc-bridge/status") {
      return json(200, { online: true, allowPcBridge: true, boundPc: { hostname: "workstation" } })
    }
    if (url.pathname === "/api/pc-approvals") {
      return json(200, { approvals: [] })
    }
    if (url.pathname === "/api/user/preferences") {
      return json(200, {
        preferences: {
          notificationPrefs: {
            quietMode: false,
            quotaLowThresholdPct: 15,
            quotaDeltaPct: 20,
            balanceLowThresholdUsd: 10,
            events: {
              accountQuotaRestored: true,
              accountAddedOrRemoved: true,
              sessionContextCompacted: true,
              sessionSubagent: true,
              followgSynced: true,
              gitEvents: true,
              gatewayErrors: true,
              routesUpdated: true,
            },
          },
        },
      })
    }
    if (url.pathname === "/api/updates/status") {
      return json(200, {
        serverVersion: "2.55",
        serverUpdateAvailable: true,
        latestEngine: { version: "2.56" },
        clientVersion: "2.55",
        clientUpdateAvailable: false,
      })
    }
    return json(404, { error: { message: `Unhandled ${req.method} ${url.pathname}` } })
  })

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = server.address().port
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    accounts,
    async close() {
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

describe("lessgravity-tg-bot End-to-End Integration", () => {
  it("starts cleanly in standby mode when botToken is empty", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tg-standby-"))
    const storage = createKvStorage()
    const logs = []
    try {
      const ctx = {
        plugin: { id: "plg_tg", slug: "lessgravity-tg-bot", dataDir: dir },
        log: (lvl, msg) => logs.push({ lvl, msg }),
        settings: { get: async () => ({ botToken: "" }) },
        storage,
      }
      await plugin.onStart(ctx)
      const st = await plugin.onHttpRequest({ method: "GET", path: "/status", headers: {}, actor: { userId: "admin", role: "admin" } })
      assert.equal(st.status, 200)
      assert.equal(st.body.configured, false)
      assert.equal(st.body.state, "standby")
      assert.ok(logs.some((l) => /standby/i.test(l.msg)))
    } finally {
      await plugin.onStop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("handles login, sessions, direct prompts, RBAC quota alerts, approvals, questions, notifications, and webhook security", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tg-e2e-"))
    const storage = createKvStorage()
    const tg = await startMockTelegramServer()
    const eng = await startMockEngineServer()

    try {
      const ctx = {
        plugin: { id: "plg_tg", slug: "lessgravity-tg-bot", dataDir: dir },
        log: () => {},
        settings: {
          get: async () => ({
            botToken: "12345:TEST_TOKEN",
            mode: "polling",
            webhookSecret: "test_hook_secret_123",
            telegramApiBaseUrl: tg.baseUrl,
            engineApiUrl: eng.baseUrl,
            autoDeleteLoginMessages: true,
            defaultLanguage: "ru",
            quotaCheckIntervalSec: 3600,
          }),
        },
        storage,
      }

      await plugin.onStart(ctx)
      await waitFor(() => tg.calls.some((c) => c.method === "setMyCommands"))

      // 1. Reject gateway_only token
      const gwMsgId = tg.pushMessage(1001, 1001, "alice_tg", "/login lg_gw_ephemeral_123")
      await waitFor(() => tg.calls.some((c) => c.method === "deleteMessage" && c.body.message_id === gwMsgId))
      await waitFor(() => tg.calls.some((c) => c.method === "sendMessage" && c.body.chat_id === 1001 && /lg_gw_/i.test(c.body.text)))

      // 2. Alice logs in with valid token -> token message deleted + encrypted storage populated
      const aliceLoginMsg = tg.pushMessage(1001, 1001, "alice_tg", "/login tok_alice")
      await waitFor(() => tg.calls.some((c) => c.method === "deleteMessage" && c.body.message_id === aliceLoginMsg))
      await waitFor(() => tg.calls.some((c) => c.method === "sendMessage" && c.body.chat_id === 1001 && /Вход выполнен/i.test(c.body.text)))

      // Bob (canUseSharedAccounts=false) and Admin also log in
      tg.pushMessage(2002, 2002, "bob_tg", "/login tok_bob")
      tg.pushMessage(3003, 3003, "admin_tg", "/login tok_admin")
      await waitFor(() => tg.calls.filter((c) => c.method === "sendMessage" && /Вход выполнен/i.test(c.body.text)).length >= 3)

      // 3. Alice creates a new session and sends a plain text prompt directly to it
      tg.calls.length = 0
      tg.pushMessage(1001, 1001, "alice_tg", "/new Refactor Gateway")
      await waitFor(() => eng.requests.some((r) => r.method === "POST" && r.path === "/api/sessions" && r.token === "tok_alice"))
      await waitFor(() => tg.calls.some((c) => c.method === "sendMessage" && String(c.body.chat_id) === "1001" && /Refactor Gateway/i.test(c.body.text)))

      tg.pushMessage(1001, 1001, "alice_tg", "Please check routes.ts")
      await waitFor(() => eng.requests.some((r) => r.method === "POST" && r.path === "/api/sessions/sess_2/messages" && r.body.content === "Please check routes.ts"))
      await waitFor(() => tg.calls.some((c) => c.method === "sendMessage" && String(c.body.chat_id) === "1001" && /отправлено/i.test(c.body.text)))

      // /stop stops active session
      tg.pushMessage(1001, 1001, "alice_tg", "/stop")
      await waitFor(() => eng.requests.some((r) => r.method === "POST" && r.path === "/api/sessions/sess_2/stop"))

      // 4. Real-time account.updated event:
      // First seed baseline for shared & private accounts, then restore shared account 0% -> 100%
      tg.calls.length = 0
      await plugin.onEvent({
        type: "account.updated",
        userId: null,
        payload: { action: "updated", account: eng.accounts[0] },
      })
      await plugin.onEvent({
        type: "account.updated",
        userId: "u_alice",
        payload: { action: "updated", account: eng.accounts[1] },
      })

      const restoredShared = {
        ...eng.accounts[0],
        healthStatus: "healthy",
        quota: {
          overallRemainingPct: 100,
          fiveHourRemainingPct: 100,
          weeklyRemainingPct: 90,
          resetAt: "2026-12-23T17:00:00Z",
        },
      }
      await plugin.onEvent({
        type: "account.updated",
        userId: null,
        payload: { action: "updated", account: restoredShared },
      })

      // Alice (canUseSharedAccounts=true) gets masked shared account alert;
      // Admin gets unmasked label ("Team Secret Email Account");
      // Bob (canUseSharedAccounts=false) MUST NOT receive the alert!
      const aliceRestoreMsg = tg.calls.find(
        (c) => c.method === "sendMessage" && c.body.chat_id === "1001" && /Квота восстановлена/i.test(c.body.text)
      )
      const adminRestoreMsg = tg.calls.find(
        (c) => c.method === "sendMessage" && c.body.chat_id === "3003" && /Квота восстановлена/i.test(c.body.text)
      )
      const bobRestoreMsg = tg.calls.find(
        (c) => c.method === "sendMessage" && c.body.chat_id === "2002" && /Квота восстановлена/i.test(c.body.text)
      )
      assert.ok(aliceRestoreMsg)
      assert.ok(aliceRestoreMsg.body.text.includes("Общий аккаунт (antigravity)"))
      assert.equal(aliceRestoreMsg.body.text.includes("Team Secret Email Account"), false)
      assert.ok(adminRestoreMsg)
      assert.ok(adminRestoreMsg.body.text.includes("Team Secret Email Account"))
      assert.equal(bobRestoreMsg, undefined)

      // Private account low-quota alert for Alice ONLY (Bob & Admin? Wait: Admin doesn't fail RBAC, Bob MUST NOT see Alice's private account!)
      tg.calls.length = 0
      await plugin.onEvent({
        type: "account.updated",
        userId: "u_alice",
        payload: {
          action: "updated",
          account: {
            ...eng.accounts[1],
            quota: { overallRemainingPct: 15, fiveHourRemainingPct: 15, weeklyRemainingPct: 95 },
          },
        },
      })
      assert.ok(tg.calls.some((c) => c.body.chat_id === "1001" && /Низкая квота/i.test(c.body.text)))
      assert.equal(tg.calls.some((c) => c.body.chat_id === "2002"), false)

      // Hysteresis: further drop 15% -> 12% does NOT spam another low-quota alert
      tg.calls.length = 0
      await plugin.onEvent({
        type: "account.updated",
        userId: "u_alice",
        payload: {
          action: "updated",
          account: {
            ...eng.accounts[1],
            quota: { overallRemainingPct: 12, fiveHourRemainingPct: 12, weeklyRemainingPct: 95 },
          },
        },
      })
      assert.equal(tg.calls.some((c) => c.body.chat_id === "1001" && /Низкая квота/i.test(c.body.text)), false)

      // 5. PC Approval requested -> Alice taps Approve -> Engine receives decision and Telegram card is edited
      tg.calls.length = 0
      await plugin.onEvent({
        type: "pc_approval.requested",
        userId: "u_alice",
        sessionId: "sess_alice_1",
        payload: {
          approval: {
            id: "appr_77",
            toolName: "pc_shell_exec",
            riskLevel: "high",
            reason: "Run tests",
            args: { cmd: "npm test" },
          },
        },
      })
      const apCall = await waitFor(() =>
        tg.calls.find((c) => c.method === "sendMessage" && c.body.chat_id === "1001" && /PC Bridge/i.test(c.body.text))
      )
      const approveCb = apCall.body.reply_markup.inline_keyboard[0][0].callback_data
      tg.pushCallback(1001, 1001, "alice_tg", 555, approveCb)
      await waitFor(() =>
        eng.requests.some((r) => r.method === "POST" && r.path === "/api/pc-approvals/appr_77/decision" && r.body.approved === true)
      )

      // 6. Agent question -> Alice picks first option -> Engine receives answer
      tg.calls.length = 0
      await plugin.onEvent({
        type: "session.question",
        userId: "u_alice",
        sessionId: "sess_alice_1",
        payload: {
          question: {
            id: "q_99",
            sessionId: "sess_alice_1",
            title: "Choose Strategy",
            questions: [
              {
                id: "strategy",
                question: "Which deploy target?",
                options: [
                  { label: "Staging", description: "Safe test cluster" },
                  { label: "Production", description: "Live users" },
                ],
              },
            ],
          },
        },
      })
      const qCall = await waitFor(() =>
        tg.calls.find((c) => c.method === "sendMessage" && c.body.chat_id === "1001" && /Вопрос от агента/i.test(c.body.text))
      )
      const firstOptionCb = qCall.body.reply_markup.inline_keyboard[0][0].callback_data
      tg.pushCallback(1001, 1001, "alice_tg", 556, firstOptionCb)
      await waitFor(() =>
        eng.requests.some(
          (r) =>
            r.method === "POST" &&
            r.path === "/api/sessions/sess_alice_1/questions/q_99/answer" &&
            r.body.answers?.strategy?.[0] === "Staging"
        )
      )

      // 7. Session completion push notification
      tg.calls.length = 0
      await plugin.onEvent({
        type: "session.status",
        userId: "u_alice",
        sessionId: "sess_alice_1",
        payload: { status: "running" },
      })
      await plugin.onEvent({
        type: "session.status",
        userId: "u_alice",
        sessionId: "sess_alice_1",
        payload: { status: "idle" },
      })
      await waitFor(() =>
        tg.calls.find((c) => c.method === "sendMessage" && c.body.chat_id === "1001" && /Сессия завершила шаг/i.test(c.body.text))
      )

      // 8. Notifications configurator (5 categories + 25 events + Sync from App + mute 1h + quiet hours)
      tg.calls.length = 0
      tg.pushMessage(1001, 1001, "alice_tg", "/notifications")
      const notifMsg = await waitFor(() =>
        tg.calls.find((c) => c.method === "sendMessage" && String(c.body.chat_id) === "1001" && /Настройки уведомлений/i.test(c.body.text))
      )
      const eventsCb = notifMsg.body.reply_markup.inline_keyboard[0][0].callback_data
      tg.pushCallback(1001, 1001, "alice_tg", notifMsg.body.message_id || 700, eventsCb)
      const catMenu = await waitFor(() =>
        tg.calls.find((c) => c.method === "editMessageText" && /Категории push-уведомлений/i.test(c.body.text))
      )
      // Open first category (Accounts & Quotas)
      const accountsCatCb = catMenu.body.reply_markup.inline_keyboard[0][0].callback_data
      tg.pushCallback(1001, 1001, "alice_tg", 700, accountsCatCb)
      const accCatMenu = await waitFor(() =>
        tg.calls.find((c) => c.method === "editMessageText" && /Аккаунты и квоты/i.test(c.body.text))
      )
      const toggleQuotaRestoredCb = accCatMenu.body.reply_markup.inline_keyboard[0][0].callback_data
      tg.pushCallback(1001, 1001, "alice_tg", 700, toggleQuotaRestoredCb)
      await waitFor(async () => {
        const me = await plugin.onHttpRequest({
          method: "GET",
          path: "/me",
          headers: {},
          actor: { userId: "u_alice", username: "alice", role: "user" },
        })
        return me.body.chats[0]?.notifications?.accountQuotaRestored === false
      })

      // Sync from Lessgravity App -> restores accountQuotaRestored=true & enables git/followg/subagent/gateway/routes/compaction
      const syncAppCb = notifMsg.body.reply_markup.inline_keyboard[3][0].callback_data
      tg.pushCallback(1001, 1001, "alice_tg", 700, syncAppCb)
      await waitFor(async () => {
        const me = await plugin.onHttpRequest({
          method: "GET",
          path: "/me",
          headers: {},
          actor: { userId: "u_alice", username: "alice", role: "user" },
        })
        const n = me.body.chats[0]?.notifications
        return n?.accountQuotaRestored === true && n?.gitEvents === true && n?.balanceLowThresholdUsd === 10
      })

      // 8b. Verify all new 25-event notification handlers & RBAC isolation!
      tg.calls.length = 0
      // Plan completed (deduplicated)
      await plugin.onEvent({
        type: "session.plan",
        userId: "u_alice",
        sessionId: "sess_alice_1",
        payload: { plan: { title: "Ship v1.1", steps: [{ status: "done" }, { status: "done" }] } },
      })
      await plugin.onEvent({
        type: "session.plan",
        userId: "u_alice",
        sessionId: "sess_alice_1",
        payload: { plan: { title: "Ship v1.1", steps: [{ status: "done" }, { status: "done" }] } },
      })
      assert.equal(
        tg.calls.filter((c) => c.method === "sendMessage" && String(c.body.chat_id) === "1001" && /План выполнения завершён/i.test(c.body.text)).length,
        1
      )

      // Context compacted
      await plugin.onEvent({
        type: "session.updated",
        userId: "u_alice",
        sessionId: "sess_alice_1",
        payload: { action: "context_compacted", session: { title: "Fix Auth Bug" }, context: { fillPct: 0.42 } },
      })
      assert.ok(tg.calls.some((c) => String(c.body.chat_id) === "1001" && /Контекст диалога сжат/i.test(c.body.text) && /42%/.test(c.body.text)))

      // Subagent completed
      await plugin.onEvent({
        type: "session.subagent",
        userId: "u_alice",
        sessionId: "sess_alice_1",
        payload: { status: "completed", role: "Reviewer", model: "gemini-4-neon", durationMs: 3200, reportPreview: "All checks pass" },
      })
      assert.ok(tg.calls.some((c) => String(c.body.chat_id) === "1001" && /Сабагент завершил работу/i.test(c.body.text) && /Reviewer/.test(c.body.text)))

      // Terminal exited with non-zero code
      await plugin.onEvent({
        type: "session.terminal",
        userId: "u_alice",
        sessionId: "sess_alice_1",
        payload: { action: "exited", terminal: { id: "t1", name: "tests", exitCode: 2, target: "sandbox" } },
      })
      assert.ok(tg.calls.some((c) => String(c.body.chat_id) === "1001" && /Терминал завершился с ошибкой \(2\)/i.test(c.body.text)))

      // Automation triggered
      await plugin.onEvent({
        type: "automation.triggered",
        userId: "u_alice",
        sessionId: "sess_alice_1",
        payload: { triggerKind: "quota_reset", sessionTitle: "Fix Auth Bug", promptPreview: "Resume migration" },
      })
      assert.ok(tg.calls.some((c) => String(c.body.chat_id) === "1001" && /Сработала отложенная задача/i.test(c.body.text) && /Квота обновилась/.test(c.body.text)))

      // Followg synced (auto only)
      await plugin.onEvent({
        type: "followg.synced",
        userId: "u_alice",
        sessionId: "sess_alice_1",
        payload: { manual: false, pcOnline: true, syncedToPc: ["src/a.ts"], syncedToSandbox: [], deletedEverywhere: [] },
      })
      assert.ok(tg.calls.some((c) => String(c.body.chat_id) === "1001" && /Файлы синхронизированы/i.test(c.body.text) && /src\/a\.ts/.test(c.body.text)))

      // Git commit
      await plugin.onEvent({
        type: "session.git",
        userId: "u_alice",
        sessionId: "sess_alice_1",
        payload: { action: "commit", mountPath: "lessgravity-tg-bot", hash: "abc1234" },
      })
      assert.ok(tg.calls.some((c) => String(c.body.chat_id) === "1001" && /Git-коммит создан/i.test(c.body.text) && /#abc1234/.test(c.body.text)))

      // Global Proxy degraded -> recovered: ONLY Admin receives global proxy alerts, NOT Alice!
      tg.calls.length = 0
      await plugin.onEvent({
        type: "proxy.updated",
        userId: null,
        payload: { action: "health_changed", previousStatus: "healthy", proxy: { id: "px_glob", name: "NL-Core", healthStatus: "degraded", latencyMs: 850, lastError: "timeout" } },
      })
      await plugin.onEvent({
        type: "proxy.updated",
        userId: null,
        payload: { action: "health_changed", previousStatus: "degraded", proxy: { id: "px_glob", name: "NL-Core", healthStatus: "healthy", latencyMs: 110 } },
      })
      assert.ok(tg.calls.some((c) => String(c.body.chat_id) === "3003" && /Проблема с прокси NL-Core/i.test(c.body.text)))
      assert.ok(tg.calls.some((c) => String(c.body.chat_id) === "3003" && /Прокси NL-Core восстановлен/i.test(c.body.text)))
      assert.equal(tg.calls.some((c) => String(c.body.chat_id) === "1001"), false)

      // Gateway error (HTTP 429) for Alice ONLY (not Bob)
      tg.calls.length = 0
      await plugin.onEvent({
        type: "request.logged",
        userId: "u_alice",
        payload: { statusCode: 429, resolvedModel: "gemini-4-neon", provider: "antigravity" },
      })
      assert.ok(tg.calls.some((c) => String(c.body.chat_id) === "1001" && /HTTP 429/i.test(c.body.text)))
      assert.equal(tg.calls.some((c) => String(c.body.chat_id) === "2002"), false)

      // Harnesses & Plugins updates -> Admin
      tg.calls.length = 0
      await plugin.onEvent({
        type: "harnesses.updated",
        userId: null,
        payload: { action: "updates_checked", updatesAvailable: [{ id: "codex", name: "Codex CLI", currentVersion: "0.10", latestVersion: "0.11" }] },
      })
      await plugin.onEvent({
        type: "plugins.updated",
        userId: null,
        payload: { action: "update_checked", pluginId: "plg_1", name: "Antigravity Fix", updateAvailable: true, latestVersion: "1.4.0" },
      })
      assert.ok(tg.calls.some((c) => String(c.body.chat_id) === "3003" && /обновление оболочки Codex CLI/i.test(c.body.text)))
      assert.ok(tg.calls.some((c) => String(c.body.chat_id) === "3003" && /обновление плагина/i.test(c.body.text)))

      // Mute via mute menu callback and ensure session completion alert is suppressed
      tg.calls.length = 0
      tg.pushCallback(1001, 1001, "alice_tg", 700, notifMsg.body.reply_markup.inline_keyboard[1][1].callback_data)
      const muteMenu = await waitFor(() =>
        tg.calls.find((c) => c.method === "editMessageText" && /Управление паузой/i.test(c.body.text))
      )
      tg.pushCallback(1001, 1001, "alice_tg", 700, muteMenu.body.reply_markup.inline_keyboard[0][0].callback_data)
      await waitFor(async () => {
        const me = await plugin.onHttpRequest({
          method: "GET",
          path: "/me",
          headers: {},
          actor: { userId: "u_alice", username: "alice", role: "user" },
        })
        return Boolean(me.body.chats[0]?.notifications?.mutedUntil)
      })
      tg.calls.length = 0
      await plugin.onEvent({ type: "session.status", userId: "u_alice", sessionId: "sess_alice_1", payload: { status: "running" } })
      await plugin.onEvent({ type: "session.status", userId: "u_alice", sessionId: "sess_alice_1", payload: { status: "idle" } })
      assert.equal(tg.calls.some((c) => c.method === "sendMessage" && String(c.body.chat_id) === "1001"), false)

      // Quiet hours cross-midnight check
      const nightUtc = new Date("2026-12-23T21:30:00Z") // UTC+3 => 00:30 local
      assert.equal(isQuietHoursNow({ quietHoursEnabled: true, quietStartHour: 23, quietEndHour: 8, tzOffsetHours: 3 }, nightUtc), true)
      assert.equal(isQuietHoursNow({ quietHoursEnabled: true, quietStartHour: 23, quietEndHour: 8, tzOffsetHours: 0 }, nightUtc), false)

      // 9. Webhook secret verification (401 invalid vs 200 valid) + plugin HTTP routes + actions
      const badHook = await plugin.onHttpRequest({
        method: "POST",
        path: "/webhook",
        headers: { "x-telegram-bot-api-secret-token": "wrong" },
        body: { update_id: 9000 },
      })
      assert.equal(badHook.status, 401)

      const goodHook = await plugin.onHttpRequest({
        method: "POST",
        path: "/webhook",
        headers: { "x-telegram-bot-api-secret-token": "test_hook_secret_123" },
        body: {
          update_id: 9001,
          message: {
            message_id: 9901,
            chat: { id: 1001, type: "private" },
            from: { id: 1001, username: "alice_tg" },
            text: "/whoami",
          },
        },
      })
      assert.equal(goodHook.status, 200)
      await waitFor(() =>
        tg.calls.some((c) => c.method === "sendMessage" && String(c.body.chat_id) === "1001" && /Профиль Lessgravity/i.test(c.body.text))
      )

      const meRes = await plugin.onHttpRequest({
        method: "GET",
        path: "/me",
        headers: {},
        actor: { userId: "u_alice", username: "alice", role: "user" },
      })
      assert.equal(meRes.status, 200)
      assert.equal(meRes.body.linked, true)
      assert.equal(meRes.body.chats[0].chatId, "1001")

      const actionRes = await plugin.onAction("check_bot", {})
      assert.equal(actionRes.ok, true)
      assert.equal(actionRes.botUsername, "lg_test_bot")
      assert.equal(actionRes.linkedChats, 3)

      // 10. Logout removes chat
      tg.calls.length = 0
      tg.pushMessage(1001, 1001, "alice_tg", "/logout")
      await waitFor(() => tg.calls.some((c) => c.method === "sendMessage" && String(c.body.chat_id) === "1001" && /вышли/i.test(c.body.text)))
      const meAfter = await plugin.onHttpRequest({
        method: "GET",
        path: "/me",
        headers: {},
        actor: { userId: "u_alice", username: "alice", role: "user" },
      })
      assert.equal(meAfter.body.linked, false)
    } finally {
      await plugin.onStop()
      await tg.close()
      await eng.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("sorts sessions by true last message time, lists all unlimited PC Bridge connections with pagination, and paginates country-sorted proxies", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tg-v120-"))
    const storage = createKvStorage()
    const tg = await startMockTelegramServer()

    const requests = []
    const sessions = [
      // Simulate `.followg` sync clobbering updatedAt in reverse order!
      { id: "s_old_synced_last", userId: "u_alice", title: "Old Session", model: "gemini-4-neon", status: "idle", createdAt: "2026-12-20T10:00:00Z", updatedAt: "2026-12-27T19:00:05Z" },
      { id: "s_mid", userId: "u_alice", title: "Middle Session", model: "gemini-4-neon", status: "idle", createdAt: "2026-12-24T10:00:00Z", updatedAt: "2026-12-27T19:00:03Z" },
      { id: "s_newest_used", userId: "u_alice", title: "Most Recent Chat", model: "gemini-4-neon", status: "idle", createdAt: "2026-12-25T10:00:00Z", updatedAt: "2026-12-27T19:00:01Z" },
    ]
    const lastMsgAtBySession = {
      s_old_synced_last: "2026-12-21T12:00:00Z",
      s_mid: "2026-12-26T12:00:00Z",
      s_newest_used: "2026-12-27T18:59:00Z",
    }
    const pcClients = [
      { clientId: "pc_1", userId: "u_alice", hostname: "MacBook-Pro", platform: "darwin", arch: "arm64", connectedAt: "2026-12-27T18:00:00Z", lastHeartbeatAt: "2026-12-27T19:00:06Z" },
      { clientId: "pc_2", userId: "u_alice", hostname: "Workstation-Win", platform: "win32", arch: "x64", connectedAt: "2026-12-27T18:05:00Z", lastHeartbeatAt: "2026-12-27T19:00:05Z" },
      { clientId: "pc_3", userId: "u_alice", hostname: "RPi4-Home", platform: "linux", arch: "arm64", connectedAt: "2026-12-27T18:10:00Z", lastHeartbeatAt: "2026-12-27T19:00:04Z" },
      { clientId: "pc_4", userId: "u_alice", hostname: "Dev-Server", platform: "linux", arch: "x64", connectedAt: "2026-12-27T18:15:00Z", lastHeartbeatAt: "2026-12-27T19:00:03Z" },
      { clientId: "pc_5", userId: "u_alice", hostname: "Mini-Mac", platform: "darwin", arch: "arm64", connectedAt: "2026-12-27T18:20:00Z", lastHeartbeatAt: "2026-12-27T19:00:02Z" },
      { clientId: "pc_6", userId: "u_alice", hostname: "Lab-Box", platform: "linux", arch: "x64", connectedAt: "2026-12-27T18:25:00Z", lastHeartbeatAt: "2026-12-27T19:00:01Z" },
    ]
    const proxies = [
      { id: "p_us2", name: "US-Slow", country: "US", healthStatus: "healthy", latencyMs: 180, enabled: true },
      { id: "p_nl2", name: "NL-Second", country: "NL", healthStatus: "healthy", latencyMs: 70, enabled: true },
      { id: "p_de1", name: "DE-Fast", country: "DE", healthStatus: "healthy", latencyMs: 35, enabled: true },
      { id: "p_nl1", name: "NL-Fast", country: "NL", healthStatus: "healthy", latencyMs: 22, enabled: true },
      { id: "p_fi1", name: "FI-Fast", country: "FI", healthStatus: "healthy", latencyMs: 30, enabled: true },
      { id: "p_us1", name: "US-Fast", country: "US", healthStatus: "healthy", latencyMs: 110, enabled: true },
      { id: "p_de2", name: "DE-Second", country: "DE", healthStatus: "healthy", latencyMs: 85, enabled: true },
      { id: "p_jp1", name: "JP-Fast", country: "JP", healthStatus: "healthy", latencyMs: 140, enabled: true },
      { id: "p_sg1", name: "SG-Fast", country: "SG", healthStatus: "healthy", latencyMs: 130, enabled: true },
      { id: "p_fi2", name: "FI-Second", country: "FI", healthStatus: "healthy", latencyMs: 95, enabled: true },
    ]

    const engServer = createServer(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1")
      requests.push({ method: req.method, path: url.pathname, search: url.search })
      const json = (status, data) => {
        res.writeHead(status, { "Content-Type": "application/json" })
        res.end(JSON.stringify(data))
      }
      if (url.pathname === "/health") return json(200, { status: "ok", serverName: "LG", version: "2.55" })
      if (url.pathname === "/api/auth/me") {
        return json(200, {
          user: { id: "u_alice", username: "alice", displayName: "Alice", role: "user", scopes: ["*"], quotas: { canUseSharedAccounts: true } },
          server: { name: "LG", version: "2.55", allowPcBridge: true },
        })
      }
      if (url.pathname === "/api/accounts") return json(200, { accounts: [] })
      if (url.pathname === "/api/sessions") return json(200, { sessions })
      const msgPageMatch = /^\/api\/sessions\/([^/]+)\/messages$/.exec(url.pathname)
      if (msgPageMatch) {
        const sid = msgPageMatch[1]
        const ts = lastMsgAtBySession[sid]
        return json(200, { messages: ts ? [{ id: "m1", seq: 1, role: "assistant", content: "ok", createdAt: ts }] : [], totalMessages: ts ? 1 : 0 })
      }
      if (url.pathname === "/api/pc-bridge/status") {
        return json(200, { online: pcClients.length > 0, clients: pcClients, allowPcBridge: true })
      }
      if (url.pathname === "/api/pc-bridge/binding" && req.method === "DELETE") {
        const cid = url.searchParams.get("clientId")
        const idx = pcClients.findIndex((c) => c.clientId === cid)
        if (idx >= 0) pcClients.splice(idx, 1)
        return json(200, { ok: true, disconnected: 1 })
      }
      if (url.pathname === "/api/pc-approvals") return json(200, { approvals: [] })
      if (url.pathname === "/api/proxies") return json(200, { proxies })
      return json(404, { error: { message: "not found" } })
    })
    await new Promise((resolve) => engServer.listen(0, "127.0.0.1", resolve))
    const engUrl = `http://127.0.0.1:${engServer.address().port}`

    try {
      await plugin.onStart({
        plugin: { id: "plg_tg", slug: "lessgravity-tg-bot", dataDir: dir },
        log: () => {},
        settings: {
          get: async () => ({
            botToken: "12345:TEST_V120",
            mode: "polling",
            telegramApiBaseUrl: tg.baseUrl,
            engineApiUrl: engUrl,
            defaultLanguage: "ru",
            quotaCheckIntervalSec: 3600,
          }),
        },
        storage,
      })
      await waitFor(() => tg.calls.some((c) => c.method === "setMyCommands"))

      tg.pushMessage(1001, 1001, "alice_tg", "/login tok_alice")
      await waitFor(() => tg.calls.some((c) => c.method === "sendMessage" && /Вход выполнен/i.test(c.body.text)))

      // 1. /sessions -> Most Recent Chat MUST appear first, ahead of Old Session despite clobbered updatedAt!
      tg.calls.length = 0
      tg.pushMessage(1001, 1001, "alice_tg", "/sessions")
      const sessMsg = await waitFor(() =>
        tg.calls.find((c) => c.method === "sendMessage" && /Сессии<\/b> \(3\)/i.test(c.body.text))
      )
      const idxNewest = sessMsg.body.text.indexOf("Most Recent Chat")
      const idxMid = sessMsg.body.text.indexOf("Middle Session")
      const idxOld = sessMsg.body.text.indexOf("Old Session")
      assert.ok(idxNewest > 0 && idxMid > idxNewest && idxOld > idxMid)

      // 2. /pc -> shows all 6 unlimited PC Bridge connections with pagination + disconnect button
      tg.calls.length = 0
      tg.pushMessage(1001, 1001, "alice_tg", "/pc")
      const pcMsg = await waitFor(() =>
        tg.calls.find((c) => c.method === "sendMessage" && /Подключено ПК: 🟢 <b>6<\/b>/i.test(c.body.text))
      )
      assert.ok(pcMsg.body.text.includes("MacBook-Pro"))
      assert.ok(pcMsg.body.text.includes("Workstation-Win"))
      assert.ok(pcMsg.body.text.includes("Mini-Mac"))
      assert.equal(pcMsg.body.text.includes("Lab-Box"), false) // on page 2!

      // Go to page 2 of PC Bridge
      const pcNavRow = pcMsg.body.reply_markup.inline_keyboard.find((r) => r.some((b) => /1\/2/.test(b.text)))
      assert.ok(pcNavRow)
      const pcNextCb = pcNavRow.find((b) => /Вперёд/.test(b.text)).callback_data
      tg.pushCallback(1001, 1001, "alice_tg", 801, pcNextCb)
      const pcPage2 = await waitFor(() =>
        tg.calls.find((c) => c.method === "editMessageText" && /Lab-Box/.test(c.body.text))
      )
      assert.ok(pcPage2.body.text.includes("6. 🐧 <b>Lab-Box</b>"))

      // Disconnect Lab-Box from page 2
      const dcBtn = pcPage2.body.reply_markup.inline_keyboard[0][0].callback_data
      tg.pushCallback(1001, 1001, "alice_tg", 801, dcBtn)
      await waitFor(() => requests.some((r) => r.method === "DELETE" && r.path === "/api/pc-bridge/binding" && r.search === "?clientId=pc_6"))

      // 3. /proxies -> page 1 shows fastest from each country sorted by ping (NL 22, FI 30, DE 35, US 110, SG 130, JP 140), then 2nd tier (NL 70, DE 85)
      tg.calls.length = 0
      tg.pushMessage(1001, 1001, "alice_tg", "/proxies")
      const pxMsg = await waitFor(() =>
        tg.calls.find((c) => c.method === "sendMessage" && /Прокси<\/b> \(10\)/i.test(c.body.text))
      )
      const orderOnPage1 = ["NL-Fast", "FI-Fast", "DE-Fast", "US-Fast", "SG-Fast", "JP-Fast", "NL-Second", "DE-Second"]
      let prevPos = -1
      for (const name of orderOnPage1) {
        const pos = pxMsg.body.text.indexOf(name)
        assert.ok(pos > prevPos, `Expected ${name} after previous proxy in page 1`)
        prevPos = pos
      }
      assert.equal(pxMsg.body.text.includes("FI-Second"), false)

      // Navigate to page 2 of proxies -> shows FI-Second (95ms) and US-Slow (180ms)
      const pxNavRow = pxMsg.body.reply_markup.inline_keyboard.find((r) => r.some((b) => /1\/2/.test(b.text)))
      assert.ok(pxNavRow)
      const pxNextCb = pxNavRow.find((b) => /Вперёд/.test(b.text)).callback_data
      tg.pushCallback(1001, 1001, "alice_tg", 802, pxNextCb)
      const pxPage2 = await waitFor(() =>
        tg.calls.find((c) => c.method === "editMessageText" && /FI-Second/.test(c.body.text) && /US-Slow/.test(c.body.text))
      )
      assert.ok(pxPage2.body.text.indexOf("FI-Second") < pxPage2.body.text.indexOf("US-Slow"))
    } finally {
      await plugin.onStop()
      await tg.close()
      engServer.closeAllConnections?.()
      await new Promise((resolve) => engServer.close(resolve))
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
