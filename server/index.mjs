/**
 * Lessgravity Plugin Platform v2 entrypoint for `lessgravity-tg-bot`.
 * Runs 24/7 on the Lessgravity Engine server (`runtime: "server"`, `allowedScopes: ["global"]`).
 */
import { timingSafeEqual } from "node:crypto"
import { BOT_COMMANDS, BotController } from "./lib/bot-controller.mjs"
import { CallbackCodec } from "./lib/callback-codec.mjs"
import { BotStateStore } from "./lib/crypto-store.mjs"
import { EngineClient } from "./lib/engine-client.mjs"
import { t } from "./lib/i18n.mjs"
import { escapeHtml } from "./lib/format.mjs"
import { NotificationDispatcher } from "./lib/notifier.mjs"
import { ProxyHealthTracker, QuotaTracker } from "./lib/quota-tracker.mjs"
import { TelegramApiClient, TelegramApiError } from "./lib/telegram-api.mjs"

let runtime = null

function safeSecretEqual(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8")
  const bufB = Buffer.from(String(b || ""), "utf8")
  if (bufA.length === 0 || bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function sanitizeSettings(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {}
  return {
    botToken: String(cfg.botToken || "").trim(),
    mode: cfg.mode === "webhook" ? "webhook" : "polling",
    webhookUrl: String(cfg.webhookUrl || "").trim(),
    webhookSecret: String(cfg.webhookSecret || "").trim(),
    telegramApiBaseUrl: String(cfg.telegramApiBaseUrl || "https://api.telegram.org").trim(),
    telegramProxyUrl: String(cfg.telegramProxyUrl || "").trim(),
    engineApiUrl: String(cfg.engineApiUrl || "").trim(),
    allowedTelegramIds: String(cfg.allowedTelegramIds || "").trim(),
    autoDeleteLoginMessages: cfg.autoDeleteLoginMessages !== false,
    defaultLanguage: cfg.defaultLanguage === "en" ? "en" : "ru",
    quotaCheckIntervalSec: Math.max(15, Math.min(3600, Number(cfg.quotaCheckIntervalSec) || 60)),
    quotaLowThresholdPct: Math.max(1, Math.min(90, Number(cfg.quotaLowThresholdPct) || 20)),
    quotaDeltaThresholdPct: Math.max(1, Math.min(100, Number(cfg.quotaDeltaThresholdPct) || 10)),
    balanceLowThresholdUsd:
      cfg.balanceLowThresholdUsd !== undefined && Number.isFinite(Number(cfg.balanceLowThresholdUsd))
        ? Math.max(0, Math.min(10000, Number(cfg.balanceLowThresholdUsd)))
        : 5,
    maxSessionReplyChars: Math.max(500, Math.min(12000, Number(cfg.maxSessionReplyChars) || 3500)),
  }
}

async function sleepAbortable(ms, signal) {
  if (ms <= 0 || signal?.aborted) return
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

export default {
  async onStart(ctx) {
    // Ensure clean reset if restarted in-process during tests
    if (runtime) {
      await this.onStop().catch(() => {})
    }

    const rawCfg = await ctx.settings.get().catch(() => ({}))
    const settings = sanitizeSettings(rawCfg)
    const dataDir = ctx.plugin?.dataDir || process.cwd()

    const store = new BotStateStore({
      storage: ctx.storage,
      dataDir,
      defaultLanguage: settings.defaultLanguage,
      defaultThresholds: {
        quotaLowThresholdPct: settings.quotaLowThresholdPct,
        quotaDeltaPct: settings.quotaDeltaThresholdPct,
        balanceLowThresholdUsd: settings.balanceLowThresholdUsd,
      },
    })
    await store.load()

    const log = (level, msg) => ctx.log(level, msg)
    const engine = new EngineClient({ baseUrl: settings.engineApiUrl, log })
    const quotaTracker = new QuotaTracker(store.getQuotaSnapshots())
    const proxyTracker = new ProxyHealthTracker()
    const codec = new CallbackCodec()
    const telegram = new TelegramApiClient({
      token: settings.botToken,
      apiBaseUrl: settings.telegramApiBaseUrl,
      proxyUrl: settings.telegramProxyUrl,
      log,
    })

    const state = {
      stopping: false,
      botState: settings.botToken ? "starting" : "standby",
      botInfo: null,
      lastError: null,
      abortController: new AbortController(),
      syncTimer: null,
      initialSyncTimer: null,
      pollingLoopPromise: null,
    }

    const notifier = new NotificationDispatcher({
      store,
      telegram,
      engine,
      quotaTracker,
      proxyTracker,
      codec,
      getSettings: () => settings,
      log,
    })

    const controller = new BotController({
      store,
      telegram,
      engine,
      notifier,
      codec,
      getSettings: () => settings,
      getBotMeta: () => ({
        botUsername: state.botInfo?.username || "",
        mode: settings.mode,
        state: state.botState,
      }),
      log,
    })

    runtime = {
      ctx,
      settings,
      store,
      engine,
      quotaTracker,
      codec,
      telegram,
      notifier,
      controller,
      state,
      log,
    }

    // Start background quota sync loop (fast non-blocking boot!)
    const syncMs = settings.quotaCheckIntervalSec * 1000
    state.initialSyncTimer = setTimeout(() => {
      if (!state.stopping) {
        notifier.runPeriodicQuotaSync().catch((err) => {
          log("warn", `Initial quota sync warning: ${err instanceof Error ? err.message : String(err)}`)
        })
      }
    }, 5_000)
    state.initialSyncTimer.unref?.()

    state.syncTimer = setInterval(() => {
      if (!state.stopping) {
        notifier.runPeriodicQuotaSync().catch((err) => {
          log("warn", `Periodic quota sync warning: ${err instanceof Error ? err.message : String(err)}`)
        })
      }
    }, syncMs)
    state.syncTimer.unref?.()

    if (!settings.botToken) {
      log("info", "Telegram Bot in standby mode: configure 'botToken' in plugin settings to start polling/webhook.")
      return
    }

    // Launch Telegram network initialization asynchronously so Engine startup (15s init RPC) is never blocked.
    state.pollingLoopPromise = startTelegramTransport(runtime).catch((err) => {
      if (!state.stopping) {
        state.botState = "error"
        state.lastError = err instanceof Error ? err.message : String(err)
        log("error", `Telegram transport startup failed: ${state.lastError}`)
      }
    })
  },

  async onStop() {
    const rt = runtime
    runtime = null
    if (!rt) return

    rt.state.stopping = true
    if (rt.state.initialSyncTimer) {
      clearTimeout(rt.state.initialSyncTimer)
      rt.state.initialSyncTimer = null
    }
    if (rt.state.syncTimer) {
      clearInterval(rt.state.syncTimer)
      rt.state.syncTimer = null
    }
    try {
      rt.state.abortController.abort()
    } catch {
      // ignore
    }
    await Promise.allSettled([
      rt.state.pollingLoopPromise || Promise.resolve(),
      rt.store.flush(),
    ])
  },

  async onEvent(event) {
    if (!runtime || runtime.state.stopping) return
    await runtime.notifier.handleEvent(event)
  },

  async onAction(actionId, payload = {}) {
    if (!runtime) {
      throw new Error("lessgravity-tg-bot is not initialized")
    }
    const { settings, store, engine, telegram, state } = runtime

    if (actionId === "check_bot") {
      const health = await engine.getHealth().catch((err) => ({ error: err.message }))
      let tgMe = null
      let tgError = null
      let webhookInfo = null
      if (telegram.hasToken()) {
        try {
          tgMe = await telegram.getMe()
          if (settings.mode === "webhook") {
            webhookInfo = await telegram.getWebhookInfo().catch(() => null)
          }
        } catch (err) {
          tgError = err instanceof Error ? err.message : String(err)
        }
      }
      const botLabel = tgMe?.username
        ? `@${tgMe.username}`
        : state.botInfo?.username
          ? `@${state.botInfo.username}`
          : null
      const summaryParts = [
        health?.status === "ok"
          ? `Engine v${health.version || "?"} доступен`
          : `Engine недоступен (${health?.error || "error"})`,
        tgError
          ? `Telegram ошибка: ${tgError}`
          : botLabel
            ? `Бот ${botLabel} (${settings.mode})`
            : "Режим ожидания (укажите botToken)",
        `чатов: ${store.getAllChats().length}`,
      ]
      return {
        ok: Boolean(!tgError && health?.status === "ok"),
        message: summaryParts.join(" · "),
        botState: state.botState,
        mode: settings.mode,
        botUsername: tgMe?.username || state.botInfo?.username || null,
        tgError,
        webhookInfo,
        engineReachable: health?.status === "ok",
        engineVersion: health?.version || null,
        engineError: health?.error || null,
        linkedChats: store.getAllChats().length,
        lastError: state.lastError,
      }
    }

    if (actionId === "refresh_commands") {
      if (!telegram.hasToken()) {
        throw new Error("botToken не настроен")
      }
      await telegram.setMyCommands(BOT_COMMANDS)
      return {
        ok: true,
        message: `Меню команд обновлено (${BOT_COMMANDS.length} команд)`,
        commandsCount: BOT_COMMANDS.length,
      }
    }

    if (actionId === "send_admin_test") {
      if (!telegram.hasToken()) {
        throw new Error("botToken не настроен")
      }
      const actorId = payload._actor?.userId
      const allChats = store.getAllChats()
      const targets = allChats.filter(
        (c) => c.role === "admin" || (actorId && c.userId === String(actorId))
      )
      let sentCount = 0
      for (const chat of targets) {
        await telegram.sendMessage(
          chat.chatId,
          t(chat.lang, "notify.testBody", { username: escapeHtml(chat.username) })
        )
        sentCount += 1
      }
      return {
        ok: true,
        message:
          sentCount > 0
            ? `Тестовое уведомление отправлено (чатов: ${sentCount})`
            : "Нет привязанных Telegram-чатов администратора (войдите через /login в боте)",
        sentCount,
      }
    }

    return { ok: true, state: state.botState }
  },

  async onHttpRequest(req) {
    if (!runtime) {
      return { status: 503, body: { error: "Telegram Bot plugin not ready" } }
    }
    const { settings, store, telegram, controller, state } = runtime

    if (req.path === "/webhook" && req.method === "POST") {
      const expectedSecret = settings.webhookSecret || store.getWebhookSecret()
      const incomingSecret = req.headers?.["x-telegram-bot-api-secret-token"] || ""
      if (!safeSecretEqual(incomingSecret, expectedSecret)) {
        return { status: 401, body: { ok: false, error: "Invalid webhook secret token" } }
      }
      if (!req.body || typeof req.body !== "object") {
        return { status: 400, body: { ok: false, error: "Invalid Telegram update payload" } }
      }
      const update = req.body
      if (typeof update.update_id === "number") {
        store.saveOffset(update.update_id + 1)
      }
      await controller.handleUpdate(update)
      return { status: 200, body: { ok: true } }
    }

    if (req.path === "/status" && req.method === "GET") {
      const isAdmin = req.actor?.role === "admin"
      const chats = store.getAllChats()
      return {
        status: 200,
        body: {
          configured: telegram.hasToken(),
          state: state.botState,
          mode: settings.mode,
          botUsername: state.botInfo?.username || null,
          linkedChatsCount: chats.length,
          lastError: state.lastError,
          ...(isAdmin
            ? {
                engineApiUrl: runtime.engine.getBaseUrl(),
                linkedChats: chats.map((c) => ({
                  chatId: c.chatId,
                  userId: c.userId,
                  username: c.username,
                  role: c.role,
                  telegramUsername: c.telegramUsername,
                  lang: c.lang,
                  updatedAt: c.updatedAt,
                })),
              }
            : {}),
        },
      }
    }

    if (req.path === "/me" && req.method === "GET") {
      const userId = req.actor?.userId
      const userChats = userId ? store.getChatsByUserId(userId) : []
      return {
        status: 200,
        body: {
          linked: userChats.length > 0,
          chats: userChats.map((c) => ({
            chatId: c.chatId,
            telegramUsername: c.telegramUsername,
            telegramDisplayName: c.telegramDisplayName,
            activeSessionId: c.activeSessionId,
            lang: c.lang,
            notifications: c.notifications,
            updatedAt: c.updatedAt,
          })),
        },
      }
    }

    if (req.path === "/test-notification" && req.method === "POST") {
      if (!telegram.hasToken()) {
        return { status: 400, body: { ok: false, error: "botToken is not configured" } }
      }
      const userId = req.actor?.userId
      const userChats = userId ? store.getChatsByUserId(userId) : []
      let sentCount = 0
      for (const chat of userChats) {
        await telegram.sendMessage(
          chat.chatId,
          t(chat.lang, "notify.testBody", { username: escapeHtml(chat.username) })
        )
        sentCount += 1
      }
      return { status: 200, body: { ok: true, sentCount } }
    }

    return { status: 404, body: { error: `Unknown route: ${req.method} ${req.path}` } }
  },
}

async function startTelegramTransport(rt) {
  const { settings, store, telegram, controller, state, log } = rt
  const signal = state.abortController.signal

  // Retry getMe with backoff if network temporarily unavailable at boot
  let backoffMs = 1500
  while (!state.stopping && !signal.aborted) {
    try {
      const me = await telegram.getMe(signal)
      state.botInfo = me
      state.lastError = null
      break
    } catch (err) {
      if (state.stopping || signal.aborted || err?.name === "AbortError") return
      if (err instanceof TelegramApiError && (err.statusCode === 401 || err.statusCode === 404)) {
        state.botState = "error"
        state.lastError = `Invalid Telegram Bot Token (${err.description})`
        log("error", state.lastError)
        return
      }
      state.botState = "reconnecting"
      state.lastError = err instanceof Error ? err.message : String(err)
      log("warn", `Telegram getMe failed (${state.lastError}), retrying in ${backoffMs}ms`)
      await sleepAbortable(backoffMs, signal)
      backoffMs = Math.min(30_000, backoffMs * 2)
    }
  }
  if (state.stopping || signal.aborted) return

  log("info", `Telegram bot authenticated as @${state.botInfo?.username || "unknown"}`)
  await telegram.setMyCommands(BOT_COMMANDS).catch((err) => {
    log("warn", `setMyCommands warning: ${err instanceof Error ? err.message : String(err)}`)
  })

  if (settings.mode === "webhook") {
    if (!settings.webhookUrl) {
      state.botState = "error"
      state.lastError = "mode=webhook selected, but webhookUrl is empty"
      log("error", state.lastError)
      return
    }
    const secret = settings.webhookSecret || store.getWebhookSecret()
    await telegram.setWebhook(settings.webhookUrl, secret)
    state.botState = "running"
    state.lastError = null
    log("info", `Telegram webhook active -> ${settings.webhookUrl}`)
    return
  }

  // Long polling mode
  await telegram.deleteWebhook(false).catch(() => {})
  state.botState = "running"
  state.lastError = null
  log("info", `Telegram long polling started (@${state.botInfo?.username || "bot"})`)

  let pollBackoffMs = 1000
  while (!state.stopping && !signal.aborted) {
    try {
      const offset = store.getLastUpdateOffset()
      const updates = await telegram.getUpdates(offset, 25, signal)
      pollBackoffMs = 1000
      state.botState = "running"
      state.lastError = null

      if (Array.isArray(updates) && updates.length > 0) {
        for (const upd of updates) {
          if (state.stopping || signal.aborted) break
          if (typeof upd.update_id === "number") {
            store.saveOffset(upd.update_id + 1)
          }
          await controller.handleUpdate(upd)
        }
      }
    } catch (err) {
      if (state.stopping || signal.aborted || err?.name === "AbortError") break
      if (err instanceof TelegramApiError && err.statusCode === 401) {
        state.botState = "error"
        state.lastError = `Telegram token rejected (${err.description})`
        log("error", state.lastError)
        break
      }
      state.lastError = err instanceof Error ? err.message : String(err)
      log("warn", `Polling error: ${state.lastError} (retry in ${pollBackoffMs}ms)`)
      await sleepAbortable(pollBackoffMs, signal)
      pollBackoffMs = Math.min(30_000, pollBackoffMs * 2)
    }
  }
}
