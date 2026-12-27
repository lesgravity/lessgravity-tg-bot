/**
 * Interactive Telegram Bot controller for Lessgravity:
 *  - Token login (/login, auto-deletion of token message, AES-256-GCM storage)
 *  - Full session lifecycle (/sessions, /new, direct chat mode, /history, /stop, continue, compact, queue, models, rename, delete)
 *  - Live quota & account viewer (/quotas, /accounts, refresh, admin cooldown clear)
 *  - Server dashboard (/status), proxies (/proxies), PC Bridge & approvals (/pc), agent questions
 *  - Per-user customizable notifications (/notifications)
 *  - Admin panel (/admin)
 */
import {
  escapeHtml,
  formatDuration,
  formatNumber,
  formatRelativeTime,
  formatResetEta,
  healthBadge,
  markdownToTelegramHtml,
  osPlatformIcon,
  renderProgressBar,
  sessionStatusBadge,
  sessionStatusIcon,
  sortProxiesByCountryRoundRobin,
  truncate,
  truncateMarkdown,
} from "./format.mjs"
import { normalizeLang, t } from "./i18n.mjs"
import {
  ALL_NOTIFICATION_EVENT_KEYS,
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_EVENT_CATALOG,
} from "./crypto-store.mjs"
import { EngineApiError } from "./engine-client.mjs"
import { isChatMuted, isQuietHoursNow } from "./notifier.mjs"

export const BOT_COMMANDS = [
  { command: "menu", description: "Главное меню / Main menu" },
  { command: "login", description: "Войти по API-токену / Sign in with API token" },
  { command: "sessions", description: "Управление сессиями / Manage sessions" },
  { command: "new", description: "Создать сессию / Create new session" },
  { command: "quotas", description: "Квоты и аккаунты / Quotas & accounts" },
  { command: "status", description: "Статус сервера / Server status" },
  { command: "notifications", description: "Настройки уведомлений / Notification settings" },
  { command: "models", description: "Модели / Available models" },
  { command: "proxies", description: "Прокси / Proxies" },
  { command: "pc", description: "PC Bridge и подтверждения / PC Bridge & approvals" },
  { command: "history", description: "История активной сессии / Active session history" },
  { command: "stop", description: "Остановить активную сессию / Stop active session" },
  { command: "detach", description: "Отвязать сессию / Detach active session" },
  { command: "whoami", description: "Профиль / Profile & quotas" },
  { command: "admin", description: "Панель администратора / Admin panel" },
  { command: "logout", description: "Выйти / Sign out" },
  { command: "cancel", description: "Отмена ввода / Cancel input" },
  { command: "help", description: "Справка / Help" },
]

const KNOWN_PROVIDERS = [
  "antigravity",
  "claude",
  "codex",
  "gemini",
  "copilot",
  "zcode",
  "openai",
  "anthropic",
  "deepseek",
  "openrouter",
  "xai",
  "kimi",
  "glm",
]

const LOW_PCT_STEPS = [5, 10, 15, 20, 25, 30, 50]
const DELTA_PCT_STEPS = [5, 10, 15, 20, 30, 50]
const BALANCE_USD_STEPS = [0, 1, 2, 5, 10, 25, 50]
const INTERVAL_STEPS = [0, 30, 60, 180, 300, 900]

export class BotController {
  constructor({ store, telegram, engine, notifier, codec, getSettings, getBotMeta, log = () => {} }) {
    this.store = store
    this.telegram = telegram
    this.engine = engine
    this.notifier = notifier
    this.codec = codec
    this.getSettings = getSettings
    this.getBotMeta = getBotMeta
    this.log = log

    this.pendingInputs = new Map() // chatId -> { kind, ... }
    this.multiSelectPicks = new Map() // `${chatId}:${questionId}` -> Set<number>
    this.sessionLastMsgCache = new Map() // `${sessionId}:${updatedAt}` -> { lastMessageAt: string | null, hasMessages: boolean, cachedAt: number }
  }

  #parseAllowedIds() {
    const raw = String(this.getSettings()?.allowedTelegramIds || "").trim()
    if (!raw) return null
    const set = new Set(
      raw
        .split(/[\s,;]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    )
    return set.size > 0 ? set : null
  }

  #isAllowedSender(fromId, chatId) {
    const allow = this.#parseAllowedIds()
    if (!allow) return true
    if (fromId !== undefined && allow.has(String(fromId))) return true
    if (chatId !== undefined && allow.has(String(chatId))) return true
    return false
  }

  #langFor(chatId) {
    return normalizeLang(this.store.getChat(chatId)?.lang || this.getSettings()?.defaultLanguage || "ru")
  }

  async #requireChat(chatId, messageId = null) {
    const chat = this.store.getChat(chatId)
    const token = chat ? this.store.getDecryptedToken(chatId) : null
    if (!chat || !token) {
      if (chat && !token) {
        await this.store.unlinkChat(chatId)
      }
      const lang = this.#langFor(chatId)
      const kb = {
        inline_keyboard: [[{ text: t(lang, "menu.btn.login"), callback_data: this.codec.encode("auth_login") }]],
      }
      await this.telegram.editOrSend(chatId, messageId, t(lang, "common.needLogin"), { replyMarkup: kb })
      return null
    }
    return { chat, token }
  }

  async #withEngineCall(chat, fn, fallbackChatId = null) {
    const chatId = chat?.chatId || fallbackChatId
    try {
      return await fn()
    } catch (err) {
      if (err instanceof EngineApiError && (err.statusCode === 401 || err.statusCode === 403)) {
        if (chat && (err.statusCode === 401 || /Unauthorized|revoked|disabled|gateway token/i.test(err.message))) {
          await this.notifier.handleUnauthorizedChat(chat, err.statusCode)
          return null
        }
      }
      const lang = chat?.lang || this.#langFor(chatId)
      const msg = err instanceof Error ? err.message : String(err)
      await this.telegram.sendMessage(chatId, t(lang, "common.error", { message: escapeHtml(msg) })).catch(() => {})
      return null
    }
  }

  async handleUpdate(update) {
    if (!update || typeof update !== "object") return
    try {
      if (update.message) {
        await this.handleMessage(update.message)
      } else if (update.callback_query) {
        await this.handleCallbackQuery(update.callback_query)
      }
    } catch (err) {
      this.log("warn", `handleUpdate error: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  async handleMessage(msg) {
    const chatId = msg.chat?.id
    if (!chatId) return
    const fromId = msg.from?.id ?? chatId
    const lang = this.#langFor(chatId)

    if (!this.#isAllowedSender(fromId, chatId)) {
      await this.telegram.sendMessage(chatId, t(lang, "common.accessDenied", { id: escapeHtml(String(fromId)) }))
      return
    }

    const text = typeof msg.text === "string" ? msg.text.trim() : ""
    if (!text) return

    // Parse command `/cmd[@Bot] [args]`
    const cmdMatch = /^\/([a-zA-Z0-9_]+)(?:@[a-zA-Z0-9_]+)?(?:\s+([\s\S]*))?$/.exec(text)
    if (cmdMatch) {
      const cmd = cmdMatch[1].toLowerCase()
      const arg = (cmdMatch[2] || "").trim()

      if (cmd === "cancel") {
        this.pendingInputs.delete(String(chatId))
        await this.telegram.sendMessage(chatId, t(lang, "common.cancelled"))
        return
      }
      // Any new slash command clears pending free-text input unless `/login` without args
      this.pendingInputs.delete(String(chatId))
      await this.#dispatchCommand(msg, cmd, arg)
      return
    }

    // Handle pending interactive text input
    const pending = this.pendingInputs.get(String(chatId))
    if (pending) {
      await this.#handlePendingInput(msg, pending, text)
      return
    }

    // Plain message -> direct chat with active session
    const auth = await this.#requireChat(chatId)
    if (!auth) return
    const { chat, token } = auth

    if (!chat.activeSessionId) {
      const kb = {
        inline_keyboard: [
          [
            { text: t(chat.lang, "menu.btn.sessions"), callback_data: this.codec.encode("ss_list", "0") },
            { text: t(chat.lang, "menu.btn.newSession"), callback_data: this.codec.encode("ss_new") },
          ],
        ],
      }
      await this.telegram.sendMessage(chatId, t(chat.lang, "menu.noActiveSession"), { replyMarkup: kb })
      return
    }

    await this.telegram.sendChatAction(chatId, "typing")
    const res = await this.#withEngineCall(chat, () =>
      this.engine.sendMessage(token, chat.activeSessionId, { content: text })
    )
    if (!res) return
    this.notifier?.recordSessionActivity?.(chat.activeSessionId, new Date().toISOString())

    const detail = await this.engine.getSession(token, chat.activeSessionId, { limit: 1 }).catch(() => null)
    const title = detail?.session?.title || chat.activeSessionId
    if (res.queued) {
      await this.telegram.sendMessage(
        chatId,
        t(chat.lang, "sessions.queued", { pos: Array.isArray(res.queue) ? res.queue.length : 1 })
      )
    } else {
      await this.telegram.sendMessage(
        chatId,
        t(chat.lang, "sessions.sent", { title: escapeHtml(title) })
      )
    }
  }

  async #handlePendingInput(msg, pending, text) {
    const chatId = msg.chat.id
    const lang = this.#langFor(chatId)
    this.pendingInputs.delete(String(chatId))

    if (pending.kind === "awaiting_token") {
      await this.#performLogin(msg, text)
      return
    }

    const auth = await this.#requireChat(chatId)
    if (!auth) return
    const { chat, token } = auth

    if (pending.kind === "awaiting_new_session_title") {
      await this.#createAndActivateSession(chat, token, text)
      return
    }

    if (pending.kind === "awaiting_rename_session") {
      const updated = await this.#withEngineCall(chat, () =>
        this.engine.updateSession(token, pending.sessionId, { title: text })
      )
      if (updated?.session) {
        await this.telegram.sendMessage(
          chatId,
          t(chat.lang, "sessions.renamed", { title: escapeHtml(updated.session.title) })
        )
        await this.showSessionDetail(chat, token, pending.sessionId)
      }
      return
    }

    if (pending.kind === "awaiting_custom_question") {
      const questionId = pending.questionId
      const sessionId = pending.sessionId
      const qKey = pending.fieldId || "q0"
      const res = await this.#withEngineCall(chat, () =>
        this.engine.answerQuestion(token, sessionId, questionId, {
          answers: { [qKey]: [text] },
          customText: { [qKey]: text },
        })
      )
      if (res) {
        await this.telegram.sendMessage(
          chatId,
          t(chat.lang, "question.answered", { answer: escapeHtml(truncate(text, 200)) })
        )
      }
      return
    }

    await this.telegram.sendMessage(chatId, t(lang, "common.cancelled"))
  }

  async #dispatchCommand(msg, cmd, arg) {
    const chatId = msg.chat.id
    const lang = this.#langFor(chatId)

    if (cmd === "start" || cmd === "menu") {
      await this.showMainMenu(chatId)
      return
    }
    if (cmd === "help") {
      await this.telegram.sendMessage(chatId, t(lang, "help.text"))
      return
    }
    if (cmd === "login") {
      if (arg) {
        await this.#performLogin(msg, arg)
      } else {
        this.pendingInputs.set(String(chatId), { kind: "awaiting_token" })
        await this.telegram.sendMessage(chatId, t(lang, "login.prompt"), {
          replyMarkup: {
            inline_keyboard: [[{ text: t(lang, "common.cancel"), callback_data: this.codec.encode("cancel") }]],
          },
        })
      }
      return
    }
    if (cmd === "logout") {
      const existed = await this.store.unlinkChat(chatId)
      await this.telegram.sendMessage(chatId, t(lang, existed ? "logout.success" : "logout.notLinked"))
      return
    }

    const auth = await this.#requireChat(chatId)
    if (!auth) return
    const { chat, token } = auth

    switch (cmd) {
      case "whoami":
        await this.showWhoAmI(chat, token)
        break
      case "status":
        await this.showServerStatus(chat, token)
        break
      case "sessions":
        await this.showSessionsList(chat, token, 0)
        break
      case "new":
        if (arg) {
          await this.#createAndActivateSession(chat, token, arg)
        } else {
          this.pendingInputs.set(String(chatId), { kind: "awaiting_new_session_title" })
          await this.telegram.sendMessage(chatId, t(chat.lang, "sessions.promptNewTitle"), {
            replyMarkup: {
              inline_keyboard: [[{ text: t(chat.lang, "common.cancel"), callback_data: this.codec.encode("cancel") }]],
            },
          })
        }
        break
      case "stop":
        if (!chat.activeSessionId) {
          await this.telegram.sendMessage(chatId, t(chat.lang, "sessions.noActive"))
        } else {
          const stopped = await this.#withEngineCall(chat, () =>
            this.engine.stopSession(token, chat.activeSessionId)
          )
          if (stopped) await this.telegram.sendMessage(chatId, t(chat.lang, "sessions.stopped"))
        }
        break
      case "history":
        if (!chat.activeSessionId) {
          await this.telegram.sendMessage(chatId, t(chat.lang, "sessions.noActive"))
        } else {
          await this.showSessionHistory(chat, token, chat.activeSessionId, 0)
        }
        break
      case "detach":
        await this.store.setActiveSessionId(chatId, null)
        await this.telegram.sendMessage(chatId, t(chat.lang, "sessions.detached"))
        break
      case "quotas":
      case "accounts":
        await this.showAccountsList(chat, token, 0)
        break
      case "models":
        await this.showModelsList(chat, token, chat.activeSessionId || "", 0)
        break
      case "proxies":
        await this.showProxiesList(chat, token, 0)
        break
      case "pc":
        await this.showPcBridge(chat, token, 0, 0)
        break
      case "notifications":
      case "notify":
      case "settings":
        await this.showNotificationsMain(chat)
        break
      case "admin":
        await this.showAdminPanel(chat, token)
        break
      default:
        await this.telegram.sendMessage(chatId, t(chat.lang, "help.text"))
        break
    }
  }

  async #performLogin(msg, rawToken) {
    const chatId = msg.chat.id
    const lang = this.#langFor(chatId)
    const token = String(rawToken || "").trim()

    if (this.getSettings()?.autoDeleteLoginMessages !== false && msg.message_id) {
      await this.telegram.deleteMessage(chatId, msg.message_id)
    }

    if (!token) {
      await this.telegram.sendMessage(chatId, t(lang, "login.empty"))
      return
    }
    if (token.startsWith("lg_gw_")) {
      await this.telegram.sendMessage(chatId, t(lang, "login.gatewayRejected"))
      return
    }

    try {
      const me = await this.engine.getMe(token)
      const user = me?.user
      if (!user?.id) {
        throw new Error("Invalid /api/auth/me payload")
      }
      const scopes = Array.isArray(user.scopes) ? user.scopes : []
      if (scopes.includes("gateway_only") && !scopes.includes("*")) {
        await this.telegram.sendMessage(chatId, t(lang, "login.gatewayRejected"))
        return
      }

      const tgUser = msg.from || {}
      const tgDisplay = [tgUser.first_name, tgUser.last_name].filter(Boolean).join(" ").trim() || tgUser.username || ""
      const linked = await this.store.linkChat({
        chatId,
        telegramUserId: tgUser.id ?? chatId,
        telegramUsername: tgUser.username || "",
        telegramDisplayName: tgDisplay,
        userId: user.id,
        username: user.username,
        displayName: user.displayName || user.username,
        role: user.role === "admin" ? "admin" : "user",
        isMasterAdmin: Boolean(user.isMasterAdmin),
        canUseSharedAccounts: user.quotas?.canUseSharedAccounts !== false,
        apiToken: token,
        lang,
      })

      // Seed silent quota baseline for newly visible accounts
      this.engine
        .listAccounts(token)
        .then((res) => {
          const list = Array.isArray(res?.accounts) ? res.accounts : []
          for (const acc of list) {
            if (!this.notifier.quotaTracker.getSnapshot(acc.id)) {
              this.notifier.quotaTracker.observe(acc, "baseline")
            }
          }
          this.store.saveQuotaSnapshots(this.notifier.quotaTracker.exportSnapshots())
        })
        .catch(() => {})

      await this.telegram.sendMessage(
        chatId,
        t(linked.lang, "login.success", {
          displayName: escapeHtml(linked.displayName),
          username: escapeHtml(linked.username),
          role: escapeHtml(linked.role),
          serverName: escapeHtml(me.server?.name || "Lessgravity"),
          version: escapeHtml(me.server?.version || "?"),
        })
      )
      await this.showMainMenu(chatId)
    } catch (err) {
      const msgText = err instanceof Error ? err.message : String(err)
      await this.telegram.sendMessage(chatId, t(lang, "login.invalid", { message: escapeHtml(msgText) }))
    }
  }

  async showMainMenu(chatId, messageId = null) {
    const chat = this.store.getChat(chatId)
    const token = chat ? this.store.getDecryptedToken(chatId) : null
    if (!chat || !token) {
      const lang = this.#langFor(chatId)
      const kb = {
        inline_keyboard: [
          [{ text: t(lang, "menu.btn.login"), callback_data: this.codec.encode("auth_login") }],
          [{ text: t(lang, "menu.btn.help"), callback_data: this.codec.encode("help") }],
        ],
      }
      await this.telegram.editOrSend(chatId, messageId, t(lang, "menu.guest"), { replyMarkup: kb })
      return
    }

    const lang = chat.lang
    let activeLine = t(lang, "menu.noActiveSession")
    if (chat.activeSessionId) {
      try {
        const detail = await this.engine.getSession(token, chat.activeSessionId, { limit: 1 })
        if (detail?.session) {
          activeLine = t(lang, "menu.activeSession", {
            title: escapeHtml(detail.session.title || chat.activeSessionId),
            status: sessionStatusBadge(detail.session.status, lang),
          })
        } else {
          await this.store.setActiveSessionId(chatId, null)
        }
      } catch (err) {
        if (err instanceof EngineApiError && err.statusCode === 404) {
          await this.store.setActiveSessionId(chatId, null)
        }
      }
    }

    const lines = [
      t(lang, "menu.title"),
      t(lang, "menu.subtitle", {
        displayName: escapeHtml(chat.displayName),
        username: escapeHtml(chat.username),
        role: escapeHtml(chat.role),
      }),
      "",
      activeLine,
    ]

    const rows = [
      [
        { text: t(lang, "menu.btn.sessions"), callback_data: this.codec.encode("ss_list", "0") },
        { text: t(lang, "menu.btn.newSession"), callback_data: this.codec.encode("ss_new") },
      ],
      [
        { text: t(lang, "menu.btn.quotas"), callback_data: this.codec.encode("ac_list", "0") },
        { text: t(lang, "menu.btn.status"), callback_data: this.codec.encode("srv_st") },
      ],
      [
        { text: t(lang, "menu.btn.models"), callback_data: this.codec.encode("md_list", chat.activeSessionId || "", "0") },
        { text: t(lang, "menu.btn.proxies"), callback_data: this.codec.encode("px_list", "0") },
      ],
      [
        { text: t(lang, "menu.btn.pc"), callback_data: this.codec.encode("pc_st", "0", "0") },
        { text: t(lang, "menu.btn.notify"), callback_data: this.codec.encode("nt_main") },
      ],
    ]

    const footerRow = [
      { text: t(lang, "menu.btn.whoami"), callback_data: this.codec.encode("me") },
      { text: t(lang, "menu.btn.logout"), callback_data: this.codec.encode("auth_logout") },
    ]
    if (chat.role === "admin") {
      rows.push([{ text: t(lang, "menu.btn.admin"), callback_data: this.codec.encode("adm_main") }])
    }
    rows.push(footerRow)

    await this.telegram.editOrSend(chatId, messageId, lines.join("\n"), {
      replyMarkup: { inline_keyboard: rows },
    })
  }

  async showWhoAmI(chat, token, messageId = null) {
    const me = await this.#withEngineCall(chat, () => this.engine.getMe(token))
    if (!me?.user) return
    const u = me.user
    const q = u.quotas || {}
    const yesNo = (v) => t(chat.lang, v ? "common.yes" : "common.no")
    const text =
      t(chat.lang, "whoami.title") +
      "\n\n" +
      t(chat.lang, "whoami.body", {
        displayName: escapeHtml(u.displayName || u.username),
        username: escapeHtml(u.username),
        userId: escapeHtml(u.id),
        role: escapeHtml(u.role),
        chatId: escapeHtml(chat.chatId),
        serverName: escapeHtml(me.server?.name || "Lessgravity"),
        version: escapeHtml(me.server?.version || "?"),
        shared: yesNo(q.canUseSharedAccounts),
        sandbox: yesNo(q.canUseSandbox),
        pcBridge: yesNo(q.canUsePcBridge),
        rpm: escapeHtml(String(q.maxRequestsPerMinute ?? "∞")),
      })
    await this.telegram.editOrSend(chat.chatId, messageId, text, {
      replyMarkup: {
        inline_keyboard: [[{ text: t(chat.lang, "common.menu"), callback_data: this.codec.encode("menu") }]],
      },
    })
  }

  async showServerStatus(chat, token, messageId = null) {
    const [overview, health] = await Promise.all([
      this.#withEngineCall(chat, () => this.engine.getDashboardOverview(token)),
      this.engine.getHealth().catch(() => null),
    ])
    if (!overview) return

    const s = overview.summary || {}
    const st24 = overview.stats24h || {}
    const meta = this.getBotMeta?.() || {}
    const totalTokens = (Number(st24.inputTokens) || 0) + (Number(st24.outputTokens) || 0)
    const lines = [
      t(chat.lang, "status.title"),
      "",
      t(chat.lang, "status.server", {
        serverName: escapeHtml(health?.serverName || "Lessgravity"),
        version: escapeHtml(health?.version || "?"),
        uptime: formatDuration(health?.uptimeSec || 0, chat.lang),
      }),
      t(chat.lang, "status.accounts", {
        healthy: s.healthyAccounts ?? 0,
        total: s.totalAccounts ?? 0,
        rateLimited: s.rateLimitedAccounts ?? 0,
        forbidden: s.forbiddenAccounts ?? 0,
      }),
      t(chat.lang, "status.resources", {
        models: s.totalModels ?? 0,
        healthyProxies: s.healthyProxies ?? 0,
        totalProxies: s.totalProxies ?? 0,
        pcOnline: s.pcOnline ? "🟢" : "⚫",
      }),
      t(chat.lang, "status.approvals", { pendingApprovals: s.pendingPcApprovals ?? 0 }),
      t(chat.lang, "status.stats24h", {
        requests: formatNumber(st24.requests || 0),
        successes: formatNumber(st24.successes || 0),
        tokens: formatNumber(totalTokens),
        cost: Number(st24.costUsd || 0).toFixed(3),
        latency: st24.avgLatencyMs ?? 0,
      }),
      "",
      t(chat.lang, "status.bot", {
        botUsername: escapeHtml(meta.botUsername || "bot"),
        mode: escapeHtml(meta.mode || "polling"),
        linkedChats: this.store.getAllChats().length,
      }),
    ]

    await this.telegram.editOrSend(chat.chatId, messageId, lines.join("\n"), {
      replyMarkup: {
        inline_keyboard: [
          [
            { text: t(chat.lang, "common.refresh"), callback_data: this.codec.encode("srv_st") },
            { text: t(chat.lang, "menu.btn.quotas"), callback_data: this.codec.encode("ac_list", "0") },
          ],
          [{ text: t(chat.lang, "common.menu"), callback_data: this.codec.encode("menu") }],
        ],
      },
    })
  }

  async #createAndActivateSession(chat, token, title) {
    const created = await this.#withEngineCall(chat, () =>
      this.engine.createSession(token, { title: String(title || "").trim().slice(0, 120) })
    )
    if (!created?.session) return
    await this.store.setActiveSessionId(chat.chatId, created.session.id)
    const s = created.session
    this.notifier?.recordSessionActivity?.(s.id, s.createdAt || new Date().toISOString())
    await this.telegram.sendMessage(
      chat.chatId,
      t(chat.lang, "sessions.created", {
        title: escapeHtml(s.title || s.id),
        model: escapeHtml(s.model || "auto"),
      }),
      {
        replyMarkup: {
          inline_keyboard: [
            [
              { text: chat.lang === "en" ? "💬 Open" : "💬 Открыть", callback_data: this.codec.encode("ss_open", s.id) },
              { text: t(chat.lang, "sessions.btn.model"), callback_data: this.codec.encode("md_list", s.id, "0") },
            ],
            [{ text: t(chat.lang, "common.menu"), callback_data: this.codec.encode("menu") }],
          ],
        },
      }
    )
  }

  async #resolveAndSortSessions(token, sessions) {
    const list = Array.isArray(sessions) ? sessions.slice() : []
    if (list.length === 0) return []

    const parseMs = (iso) => {
      const n = Date.parse(iso || "")
      return Number.isFinite(n) ? n : 0
    }

    // Preliminary sort by updatedAt DESC so we pick the right candidates to verify real last-message timestamps
    list.sort((a, b) => parseMs(b.updatedAt || b.createdAt) - parseMs(a.updatedAt || a.createdAt))

    // Probe real lastMessageAt for top sessions (defeats background `.followg` syncs that touch `updated_at` in reverse order)
    const now = Date.now()
    const probeCandidates = list.slice(0, 18).filter((s) => {
      if (s.lastMessageAt) return false
      const cacheKey = `${s.id}:${s.updatedAt || ""}`
      const hit = this.sessionLastMsgCache.get(cacheKey)
      return !hit || now - hit.cachedAt > 5 * 60_000
    })

    if (probeCandidates.length > 0 && typeof this.engine.getSessionLatestMessages === "function") {
      const CONCURRENCY = 6
      for (let i = 0; i < probeCandidates.length; i += CONCURRENCY) {
        const batch = probeCandidates.slice(i, i + CONCURRENCY)
        await Promise.all(
          batch.map(async (s) => {
            const cacheKey = `${s.id}:${s.updatedAt || ""}`
            try {
              const res = await this.engine.getSessionLatestMessages(token, s.id, 1)
              const msgs = Array.isArray(res?.messages) ? res.messages : []
              const latest = msgs.length > 0 ? msgs[msgs.length - 1] : null
              const lastMessageAt = latest?.createdAt || null
              this.sessionLastMsgCache.set(cacheKey, {
                lastMessageAt,
                hasMessages: msgs.length > 0 || Number(res?.totalMessages || 0) > 0,
                cachedAt: Date.now(),
              })
              if (this.sessionLastMsgCache.size > 500) {
                const oldest = this.sessionLastMsgCache.keys().next().value
                if (oldest !== undefined) this.sessionLastMsgCache.delete(oldest)
              }
            } catch {
              // Endpoint unavailable or transient error — fall back cleanly to updatedAt
            }
          })
        )
      }
    }

    const statusRank = (st) => {
      if (st === "running") return 0
      if (st === "awaiting_user_input" || st === "awaiting_pc_approval") return 1
      return 2
    }

    const enriched = list.map((s) => {
      const liveIso = this.notifier?.getSessionLastActivity?.(s.id) || null
      const liveMs = parseMs(liveIso)
      const createdMs = parseMs(s.createdAt)
      const updatedMs = parseMs(s.updatedAt)

      let effectiveMs = Math.max(liveMs, updatedMs, createdMs)
      if (s.lastMessageAt) {
        effectiveMs = Math.max(liveMs, parseMs(s.lastMessageAt), createdMs)
      } else {
        const hit = this.sessionLastMsgCache.get(`${s.id}:${s.updatedAt || ""}`)
        if (hit) {
          if (hit.lastMessageAt) {
            // Real last message timestamp takes precedence over background metadata updatedAt!
            effectiveMs = Math.max(liveMs, parseMs(hit.lastMessageAt), createdMs)
          } else if (!hit.hasMessages) {
            // Empty newly-created session
            effectiveMs = Math.max(liveMs, createdMs, updatedMs)
          }
        }
      }

      return {
        ...s,
        _effectiveActivityMs: effectiveMs,
        _effectiveActivityAt: effectiveMs > 0 ? new Date(effectiveMs).toISOString() : s.updatedAt || s.createdAt,
      }
    })

    enriched.sort((a, b) => {
      const sr = statusRank(a.status) - statusRank(b.status)
      if (sr !== 0) return sr
      const diff = b._effectiveActivityMs - a._effectiveActivityMs
      if (diff !== 0) return diff
      return parseMs(b.updatedAt || b.createdAt) - parseMs(a.updatedAt || a.createdAt)
    })

    return enriched
  }

  async showSessionsList(chat, token, page = 0, messageId = null) {
    const res = await this.#withEngineCall(chat, () => this.engine.listSessions(token, 200))
    if (!res) return
    const rawList = Array.isArray(res.sessions) ? res.sessions : []
    const list = await this.#resolveAndSortSessions(token, rawList)
    const perPage = 6
    const totalPages = Math.max(1, Math.ceil(list.length / perPage))
    const p = Math.max(0, Math.min(totalPages - 1, Number(page) || 0))
    const slice = list.slice(p * perPage, (p + 1) * perPage)

    const lines = [t(chat.lang, "sessions.title", { count: list.length }), ""]
    const rows = []

    if (slice.length === 0) {
      lines.push(t(chat.lang, "sessions.empty"))
    } else {
      for (const s of slice) {
        const isActive = chat.activeSessionId === s.id
        const mark = isActive ? "👉 " : ""
        lines.push(
          mark +
            t(chat.lang, "sessions.item", {
              statusIcon: sessionStatusIcon(s.status),
              title: escapeHtml(truncate(s.title || s.id, 48)),
              model: escapeHtml(s.model || "auto"),
              updated: formatRelativeTime(s._effectiveActivityAt || s.updatedAt, chat.lang),
            })
        )
        rows.push([
          {
            text: `${isActive ? "👉 " : ""}${sessionStatusIcon(s.status)} ${truncate(s.title || s.id, 42)}`,
            callback_data: this.codec.encode("ss_open", s.id),
          },
        ])
      }
    }

    if (totalPages > 1) {
      const nav = []
      if (p > 0) nav.push({ text: t(chat.lang, "common.prev"), callback_data: this.codec.encode("ss_list", String(p - 1)) })
      nav.push({ text: `${p + 1}/${totalPages}`, callback_data: this.codec.encode("noop") })
      if (p < totalPages - 1) nav.push({ text: t(chat.lang, "common.next"), callback_data: this.codec.encode("ss_list", String(p + 1)) })
      rows.push(nav)
    }

    rows.push([
      { text: t(chat.lang, "sessions.btn.new"), callback_data: this.codec.encode("ss_new") },
      { text: t(chat.lang, "common.refresh"), callback_data: this.codec.encode("ss_list", String(p)) },
    ])
    rows.push([{ text: t(chat.lang, "common.menu"), callback_data: this.codec.encode("menu") }])

    await this.telegram.editOrSend(chat.chatId, messageId, lines.join("\n"), {
      replyMarkup: { inline_keyboard: rows },
    })
  }

  async showSessionDetail(chat, token, sessionId, messageId = null) {
    const detail = await this.#withEngineCall(chat, () =>
      this.engine.getSession(token, sessionId, { limit: 15 })
    )
    if (!detail?.session) return
    const s = detail.session
    const isActive = this.store.getActiveSessionId(chat.chatId) === s.id
    const queueCount = Array.isArray(detail.queue) ? detail.queue.length : 0
    const ctx = detail.context
    const contextText = ctx
      ? `${ctx.usedPct ?? 0}% (${formatNumber(ctx.usedTokens || 0)}/${formatNumber(ctx.contextWindow || 0)})`
      : "—"

    const text =
      t(chat.lang, "sessions.detail.title", { title: escapeHtml(s.title || s.id) }) +
      "\n\n" +
      t(chat.lang, "sessions.detail.meta", {
        id: escapeHtml(s.id),
        status: sessionStatusBadge(s.status, chat.lang),
        model: escapeHtml(s.model || "auto"),
        runtime: escapeHtml(s.runtime || "native"),
        target: escapeHtml(s.harnessTarget || "sandbox"),
        active: t(chat.lang, isActive ? "common.yes" : "common.no"),
        queueCount,
        contextText: escapeHtml(contextText),
        updated: formatRelativeTime(s.updatedAt, chat.lang),
      })

    const rows = [
      [
        isActive
          ? { text: t(chat.lang, "sessions.btn.detach"), callback_data: this.codec.encode("ss_det") }
          : { text: t(chat.lang, "sessions.btn.activate"), callback_data: this.codec.encode("ss_act", s.id) },
        { text: t(chat.lang, "sessions.btn.history"), callback_data: this.codec.encode("ss_hist", s.id, "0") },
      ],
      [
        s.status === "running"
          ? { text: t(chat.lang, "sessions.btn.stop"), callback_data: this.codec.encode("ss_stop", s.id) }
          : { text: t(chat.lang, "sessions.btn.continue"), callback_data: this.codec.encode("ss_cont", s.id) },
        { text: t(chat.lang, "sessions.btn.compact"), callback_data: this.codec.encode("ss_cmp", s.id) },
      ],
      [
        { text: t(chat.lang, "sessions.btn.model"), callback_data: this.codec.encode("md_list", s.id, "0") },
        { text: t(chat.lang, "sessions.btn.rename"), callback_data: this.codec.encode("ss_ren", s.id) },
      ],
      [
        { text: t(chat.lang, "sessions.btn.queue", { count: queueCount }), callback_data: this.codec.encode("ss_q", s.id, "0") },
        { text: t(chat.lang, "sessions.btn.delete"), callback_data: this.codec.encode("ss_delc", s.id) },
      ],
      [
        { text: t(chat.lang, "common.refresh"), callback_data: this.codec.encode("ss_open", s.id) },
        { text: t(chat.lang, "common.back"), callback_data: this.codec.encode("ss_list", "0") },
      ],
    ]

    await this.telegram.editOrSend(chat.chatId, messageId, text, {
      replyMarkup: { inline_keyboard: rows },
    })
  }

  async showSessionHistory(chat, token, sessionId, page = 0, messageId = null) {
    const detail = await this.#withEngineCall(chat, () =>
      this.engine.getSession(token, sessionId, { limit: 30 })
    )
    if (!detail?.session) return
    const msgs = Array.isArray(detail.messages) ? detail.messages.slice().reverse() : []
    const perPage = 4
    const totalPages = Math.max(1, Math.ceil(msgs.length / perPage))
    const p = Math.max(0, Math.min(totalPages - 1, Number(page) || 0))
    const slice = msgs.slice(p * perPage, (p + 1) * perPage).reverse()

    const lines = [t(chat.lang, "history.title", { title: escapeHtml(detail.session.title || sessionId) }), ""]
    if (slice.length === 0) {
      lines.push(t(chat.lang, "history.empty"))
    } else {
      for (const m of slice) {
        const who = m.role === "user" ? "👤 <b>User</b>" : m.role === "assistant" ? "🤖 <b>Assistant</b>" : `⚙️ <b>${escapeHtml(m.role)}</b>`
        const body = truncateMarkdown(String(m.content || ""), 700)
        lines.push(`${who}${m.model ? ` <code>${escapeHtml(m.model)}</code>` : ""}\n${markdownToTelegramHtml(body)}`)
        lines.push("")
      }
    }

    const rows = []
    if (totalPages > 1) {
      const nav = []
      if (p > 0) nav.push({ text: t(chat.lang, "common.prev"), callback_data: this.codec.encode("ss_hist", sessionId, String(p - 1)) })
      nav.push({ text: `${p + 1}/${totalPages}`, callback_data: this.codec.encode("noop") })
      if (p < totalPages - 1) nav.push({ text: t(chat.lang, "common.next"), callback_data: this.codec.encode("ss_hist", sessionId, String(p + 1)) })
      rows.push(nav)
    }
    rows.push([
      { text: t(chat.lang, "common.refresh"), callback_data: this.codec.encode("ss_hist", sessionId, String(p)) },
      { text: t(chat.lang, "common.back"), callback_data: this.codec.encode("ss_open", sessionId) },
    ])

    await this.telegram.editOrSend(chat.chatId, messageId, lines.join("\n"), {
      replyMarkup: { inline_keyboard: rows },
    })
  }

  async showSessionQueue(chat, token, sessionId, page = 0, messageId = null) {
    const [detail, qRes] = await Promise.all([
      this.#withEngineCall(chat, () => this.engine.getSession(token, sessionId, { limit: 1 })),
      this.#withEngineCall(chat, () => this.engine.getQueue(token, sessionId)),
    ])
    if (!detail?.session || !qRes) return
    const queue = Array.isArray(qRes.queue) ? qRes.queue : []
    const perPage = 6
    const totalPages = Math.max(1, Math.ceil(queue.length / perPage))
    const p = Math.max(0, Math.min(totalPages - 1, Number(page) || 0))
    const slice = queue.slice(p * perPage, (p + 1) * perPage)

    const lines = [t(chat.lang, "queue.title", { title: escapeHtml(detail.session.title || sessionId) }), ""]
    const rows = []

    if (slice.length === 0) {
      lines.push(t(chat.lang, "queue.empty"))
    } else {
      slice.forEach((item, localIdx) => {
        const globalIdx = p * perPage + localIdx
        lines.push(`<b>${globalIdx + 1}.</b> ${escapeHtml(truncate(item.content || "", 120))}`)
        rows.push([
          {
            text: t(chat.lang, "queue.btn.clearItem", { idx: String(globalIdx + 1) }),
            callback_data: this.codec.encode("ss_qdel", sessionId, item.id, String(p)),
          },
        ])
      })
      rows.unshift([{ text: t(chat.lang, "queue.btn.runNext"), callback_data: this.codec.encode("ss_qrun", sessionId, String(p)) }])
    }

    if (totalPages > 1) {
      const nav = []
      if (p > 0) nav.push({ text: t(chat.lang, "common.prev"), callback_data: this.codec.encode("ss_q", sessionId, String(p - 1)) })
      nav.push({ text: `${p + 1}/${totalPages}`, callback_data: this.codec.encode("noop") })
      if (p < totalPages - 1) nav.push({ text: t(chat.lang, "common.next"), callback_data: this.codec.encode("ss_q", sessionId, String(p + 1)) })
      rows.push(nav)
    }

    rows.push([
      { text: t(chat.lang, "common.refresh"), callback_data: this.codec.encode("ss_q", sessionId, String(p)) },
      { text: t(chat.lang, "common.back"), callback_data: this.codec.encode("ss_open", sessionId) },
    ])
    await this.telegram.editOrSend(chat.chatId, messageId, lines.join("\n"), {
      replyMarkup: { inline_keyboard: rows },
    })
  }

  #formatAccountSummaryBlock(acc, lang) {
    const label = escapeHtml(acc.label || acc.email || acc.id)
    const provider = escapeHtml(String(acc.provider || "").toUpperCase())
    const isPayg = acc.authType === "api_key" || acc.authType === "relay"
    const lines = [`<b>${label}</b> (<code>${provider}</code>) · ${healthBadge(acc.healthStatus, lang)}`]
    const q = acc.quota || {}
    const billing = acc.billing || q.billing

    if (isPayg) {
      if (billing && typeof billing.balanceAmount === "number") {
        lines.push(
          `   💳 ${lang === "en" ? "Balance" : "Баланс"}: <b>${billing.balanceAmount} ${escapeHtml(billing.balanceCurrency || "USD")}</b>`
        )
      } else if (billing && typeof billing.spentUsd === "number") {
        lines.push(`   💸 ${lang === "en" ? "Spent" : "Расход"}: <b>$${billing.spentUsd.toFixed(4)}</b>`)
      }
    } else if (Array.isArray(q.groups) && q.groups.length > 0) {
      for (const g of q.groups.slice(0, 3)) {
        const w = g.windows?.[0]
        if (!w) continue
        const eta = w.resetAt ? ` · ${formatResetEta(w.resetAt, lang)}` : ""
        lines.push(`   ${escapeHtml(truncate(g.displayName, 22))}: <code>${renderProgressBar(w.remainingPct, 8)}</code>${escapeHtml(eta)}`)
      }
    } else {
      const pct = q.overallRemainingPct ?? 100
      const eta = q.resetAt ? ` · ${formatResetEta(q.resetAt, lang)}` : ""
      lines.push(`   <code>${renderProgressBar(pct, 10)}</code>${escapeHtml(eta)}`)
    }
    return lines.join("\n")
  }

  async showAccountsList(chat, token, page = 0, messageId = null) {
    const res = await this.#withEngineCall(chat, () => this.engine.listAccounts(token))
    if (!res) return
    const list = Array.isArray(res.accounts) ? res.accounts : []
    const perPage = 5
    const totalPages = Math.max(1, Math.ceil(list.length / perPage))
    const p = Math.max(0, Math.min(totalPages - 1, Number(page) || 0))
    const slice = list.slice(p * perPage, (p + 1) * perPage)

    const lines = [t(chat.lang, "accounts.title", { count: list.length }), ""]
    const rows = []

    if (slice.length === 0) {
      lines.push(t(chat.lang, "accounts.empty"))
    } else {
      for (const acc of slice) {
        lines.push(this.#formatAccountSummaryBlock(acc, chat.lang))
        lines.push("")
        rows.push([
          {
            text: `🔋 ${truncate(acc.label || acc.email || acc.provider, 44)}`,
            callback_data: this.codec.encode("ac_open", acc.id),
          },
        ])
      }
    }

    if (totalPages > 1) {
      const nav = []
      if (p > 0) nav.push({ text: t(chat.lang, "common.prev"), callback_data: this.codec.encode("ac_list", String(p - 1)) })
      nav.push({ text: `${p + 1}/${totalPages}`, callback_data: this.codec.encode("noop") })
      if (p < totalPages - 1) nav.push({ text: t(chat.lang, "common.next"), callback_data: this.codec.encode("ac_list", String(p + 1)) })
      rows.push(nav)
    }

    const actionRow = [{ text: t(chat.lang, "accounts.btn.refreshAll"), callback_data: this.codec.encode("ac_refall") }]
    if (chat.role === "admin") {
      actionRow.push({ text: t(chat.lang, "accounts.btn.clearCooldowns"), callback_data: this.codec.encode("adm_clr") })
    }
    rows.push(actionRow)
    rows.push([
      { text: t(chat.lang, "common.refresh"), callback_data: this.codec.encode("ac_list", String(p)) },
      { text: t(chat.lang, "common.menu"), callback_data: this.codec.encode("menu") },
    ])

    await this.telegram.editOrSend(chat.chatId, messageId, lines.join("\n"), {
      replyMarkup: { inline_keyboard: rows },
    })
  }

  async showAccountDetail(chat, token, accountId, messageId = null) {
    const res = await this.#withEngineCall(chat, () => this.engine.listAccounts(token))
    if (!res) return
    const acc = (res.accounts || []).find((a) => a.id === accountId)
    if (!acc) {
      await this.showAccountsList(chat, token, 0, messageId)
      return
    }
    const q = acc.quota || {}
    const lines = [
      t(chat.lang, "accounts.detail.title", { label: escapeHtml(acc.label || acc.email || acc.id) }),
      "",
      `Provider: <code>${escapeHtml(acc.provider)}</code> · Tier: <code>${escapeHtml(acc.tier || "pro")}</code>`,
      `Status: ${healthBadge(acc.healthStatus, chat.lang)} · Enabled: ${t(chat.lang, acc.enabled !== false ? "common.yes" : "common.no")}`,
      `Last checked: ${formatRelativeTime(q.lastCheckedAt, chat.lang)}`,
    ]
    if (acc.lastError) {
      lines.push(`⚠️ <i>${escapeHtml(truncate(acc.lastError, 250))}</i>`)
    }
    lines.push("")
    if (Array.isArray(q.groups) && q.groups.length > 0) {
      for (const g of q.groups) {
        lines.push(`<b>${escapeHtml(g.displayName)}</b>`)
        for (const w of g.windows || []) {
          const eta = w.resetAt ? ` (${formatResetEta(w.resetAt, chat.lang)})` : ""
          lines.push(`  • ${escapeHtml(w.label)}: <code>${renderProgressBar(w.remainingPct, 10)}</code>${escapeHtml(eta)}`)
        }
      }
    } else if (acc.authType !== "api_key" && acc.authType !== "relay") {
      lines.push(`Overall: <code>${renderProgressBar(q.overallRemainingPct ?? 100)}</code>`)
      lines.push(`5h: <code>${renderProgressBar(q.fiveHourRemainingPct ?? 100)}</code>`)
      lines.push(`Weekly: <code>${renderProgressBar(q.weeklyRemainingPct ?? 100)}</code>`)
      if (q.resetAt) lines.push(`⏱ ${escapeHtml(formatResetEta(q.resetAt, chat.lang))}`)
    }

    const canModify = chat.role === "admin" || acc.ownerUserId === chat.userId
    const rows = []
    if (canModify) {
      rows.push([
        { text: t(chat.lang, "accounts.btn.refreshOne"), callback_data: this.codec.encode("ac_ref", acc.id) },
        {
          text: t(chat.lang, "accounts.btn.toggleEnabled", {
            icon: acc.enabled !== false ? "⏸" : "▶️",
            action: acc.enabled !== false ? (chat.lang === "en" ? "Disable" : "Отключить") : (chat.lang === "en" ? "Enable" : "Включить"),
          }),
          callback_data: this.codec.encode("ac_tog", acc.id, acc.enabled !== false ? "0" : "1"),
        },
      ])
    }
    rows.push([
      { text: t(chat.lang, "common.back"), callback_data: this.codec.encode("ac_list", "0") },
      { text: t(chat.lang, "common.menu"), callback_data: this.codec.encode("menu") },
    ])

    await this.telegram.editOrSend(chat.chatId, messageId, lines.join("\n"), {
      replyMarkup: { inline_keyboard: rows },
    })
  }

  async showModelsList(chat, token, sessionId = "", page = 0, messageId = null) {
    const res = await this.#withEngineCall(chat, () => this.engine.listModels(token))
    if (!res) return
    const list = Array.isArray(res.data) ? res.data : []
    const perPage = 8
    const totalPages = Math.max(1, Math.ceil(list.length / perPage))
    const p = Math.max(0, Math.min(totalPages - 1, Number(page) || 0))
    const slice = list.slice(p * perPage, (p + 1) * perPage)

    const targetSessionId = sessionId || chat.activeSessionId || ""
    const lines = [t(chat.lang, "models.title", { count: list.length }), ""]
    const rows = []

    if (slice.length === 0) {
      lines.push(t(chat.lang, "models.empty"))
    } else {
      for (const m of slice) {
        const prov = Array.isArray(m.providers) && m.providers.length ? m.providers.join(", ") : m.owned_by || ""
        lines.push(`• <code>${escapeHtml(m.id)}</code>${prov ? ` (${escapeHtml(prov)})` : ""}`)
        if (targetSessionId) {
          rows.push([
            {
              text: `🧠 ${truncate(m.displayName || m.id, 46)}`,
              callback_data: this.codec.encode("md_set", targetSessionId, m.id),
            },
          ])
        }
      }
    }

    if (totalPages > 1) {
      const nav = []
      if (p > 0) nav.push({ text: t(chat.lang, "common.prev"), callback_data: this.codec.encode("md_list", targetSessionId, String(p - 1)) })
      nav.push({ text: `${p + 1}/${totalPages}`, callback_data: this.codec.encode("noop") })
      if (p < totalPages - 1) nav.push({ text: t(chat.lang, "common.next"), callback_data: this.codec.encode("md_list", targetSessionId, String(p + 1)) })
      rows.push(nav)
    }

    rows.push([
      targetSessionId
        ? { text: t(chat.lang, "common.back"), callback_data: this.codec.encode("ss_open", targetSessionId) }
        : { text: t(chat.lang, "common.menu"), callback_data: this.codec.encode("menu") },
    ])

    await this.telegram.editOrSend(chat.chatId, messageId, lines.join("\n"), {
      replyMarkup: { inline_keyboard: rows },
    })
  }

  async showProxiesList(chat, token, page = 0, messageId = null) {
    const res = await this.#withEngineCall(chat, () => this.engine.listProxies(token))
    if (!res) return
    const rawList = Array.isArray(res.proxies) ? res.proxies : []
    const list = sortProxiesByCountryRoundRobin(rawList)
    const perPage = 8
    const totalPages = Math.max(1, Math.ceil(list.length / perPage))
    const p = Math.max(0, Math.min(totalPages - 1, Number(page) || 0))
    const slice = list.slice(p * perPage, (p + 1) * perPage)

    const lines = [t(chat.lang, "proxies.title", { count: list.length })]
    if (list.length > 0) {
      lines.push(t(chat.lang, "proxies.subtitle"))
    }
    lines.push("")
    const rows = []

    if (slice.length === 0) {
      lines.push(t(chat.lang, "proxies.empty"))
    } else {
      for (const px of slice) {
        const cc = px.country ? ` [${escapeHtml(String(px.country).toUpperCase())}]` : ""
        const pingVal = Number(px.latencyMs)
        const pingText =
          Number.isFinite(pingVal) && pingVal > 0
            ? `${Math.round(pingVal)} ${chat.lang === "en" ? "ms" : "мс"}`
            : "—"
        lines.push(
          `• <b>${escapeHtml(truncate(px.name || px.id, 36))}</b>${cc} — ${healthBadge(px.healthStatus, chat.lang)} (${pingText})`
        )
        rows.push([
          {
            text: `🔎 ${px.country ? `[${String(px.country).toUpperCase()}] ` : ""}${truncate(px.name || px.id, 30)} (${pingText})`,
            callback_data: this.codec.encode("px_prb", px.id, String(p)),
          },
        ])
      }
    }

    if (totalPages > 1) {
      const nav = []
      if (p > 0) nav.push({ text: t(chat.lang, "common.prev"), callback_data: this.codec.encode("px_list", String(p - 1)) })
      nav.push({ text: `${p + 1}/${totalPages}`, callback_data: this.codec.encode("noop") })
      if (p < totalPages - 1) nav.push({ text: t(chat.lang, "common.next"), callback_data: this.codec.encode("px_list", String(p + 1)) })
      rows.push(nav)
    }

    rows.push([
      { text: t(chat.lang, "common.refresh"), callback_data: this.codec.encode("px_list", String(p)) },
      { text: t(chat.lang, "common.menu"), callback_data: this.codec.encode("menu") },
    ])
    await this.telegram.editOrSend(chat.chatId, messageId, lines.join("\n"), {
      replyMarkup: { inline_keyboard: rows },
    })
  }

  async showPcBridge(chat, token, pcPage = 0, apPage = 0, messageId = null) {
    const [pcRes, apRes] = await Promise.all([
      this.#withEngineCall(chat, () => this.engine.getPcBridgeStatus(token)),
      this.#withEngineCall(chat, () => this.engine.listPcApprovals(token, "pending")),
    ])
    if (!pcRes) return

    const rawClients = Array.isArray(pcRes.clients)
      ? pcRes.clients
      : pcRes.boundPc && pcRes.online
        ? [pcRes.boundPc]
        : []

    const clients = rawClients.slice().sort((a, b) => {
      const aBeat = Date.parse(a?.lastHeartbeatAt || a?.connectedAt || "") || 0
      const bBeat = Date.parse(b?.lastHeartbeatAt || b?.connectedAt || "") || 0
      return bBeat - aBeat
    })

    const pcPerPage = 5
    const pcTotalPages = Math.max(1, Math.ceil(clients.length / pcPerPage))
    const pPc = Math.max(0, Math.min(pcTotalPages - 1, Number(pcPage) || 0))
    const pcSlice = clients.slice(pPc * pcPerPage, (pPc + 1) * pcPerPage)

    const approvals = Array.isArray(apRes?.approvals) ? apRes.approvals : []
    const apPerPage = 5
    const apTotalPages = Math.max(1, Math.ceil(approvals.length / apPerPage))
    const pAp = Math.max(0, Math.min(apTotalPages - 1, Number(apPage) || 0))
    const apSlice = approvals.slice(pAp * apPerPage, (pAp + 1) * apPerPage)

    const lines = [t(chat.lang, "pc.title"), ""]
    const rows = []

    if (pcRes.allowPcBridge === false) {
      lines.push(t(chat.lang, "pc.disabled"))
    } else if (clients.length === 0) {
      lines.push(t(chat.lang, "pc.offline"))
    } else {
      lines.push(t(chat.lang, "pc.online", { count: clients.length }))
      lines.push("")
      pcSlice.forEach((c, idx) => {
        const num = pPc * pcPerPage + idx + 1
        const icon = osPlatformIcon(c.platform)
        const host = escapeHtml(c.hostname || c.clientId || `PC #${num}`)
        const osMeta = [c.platform, c.arch].filter(Boolean).join("/")
        const beat = formatRelativeTime(c.lastHeartbeatAt || c.connectedAt, chat.lang)
        const ownerSuffix =
          chat.role === "admin" && c.userId && c.userId !== chat.userId
            ? ` · 👤 <code>${escapeHtml(c.userId)}</code>`
            : ""
        const idShort = c.clientId ? ` · <code>${escapeHtml(truncate(c.clientId, 20))}</code>` : ""
        lines.push(
          `${num}. ${icon} <b>${host}</b>${osMeta ? ` (<code>${escapeHtml(osMeta)}</code>)` : ""}${ownerSuffix}\n   🟢 ${beat}${idShort}`
        )
        if (c.clientId) {
          rows.push([
            {
              text: t(chat.lang, "pc.btn.disconnect", { name: truncate(c.hostname || c.clientId, 26) }),
              callback_data: this.codec.encode("pc_dc", c.clientId, String(pPc), String(pAp)),
            },
          ])
        }
      })

      if (pcTotalPages > 1) {
        const pcNav = []
        if (pPc > 0) pcNav.push({ text: t(chat.lang, "common.prev"), callback_data: this.codec.encode("pc_st", String(pPc - 1), String(pAp)) })
        pcNav.push({ text: `🖥 ${pPc + 1}/${pcTotalPages}`, callback_data: this.codec.encode("noop") })
        if (pPc < pcTotalPages - 1) pcNav.push({ text: t(chat.lang, "common.next"), callback_data: this.codec.encode("pc_st", String(pPc + 1), String(pAp)) })
        rows.push(pcNav)
      }
    }

    lines.push("")
    if (approvals.length === 0) {
      lines.push(t(chat.lang, "pc.noApprovals"))
    } else {
      lines.push(t(chat.lang, "pc.approvalsTitle", { count: approvals.length }))
      for (const ap of apSlice) {
        lines.push(
          `• <code>${escapeHtml(ap.toolName)}</code> (${escapeHtml(ap.riskLevel || "medium")}) — ${escapeHtml(truncate(ap.reason || "", 120))}`
        )
        rows.push([
          { text: `${t(chat.lang, "pc.btn.approve")} ${truncate(ap.toolName, 16)}`, callback_data: this.codec.encode("ap_ok", ap.id) },
          { text: `${t(chat.lang, "pc.btn.deny")} ${truncate(ap.toolName, 16)}`, callback_data: this.codec.encode("ap_no", ap.id) },
        ])
      }
      if (apTotalPages > 1) {
        const apNav = []
        if (pAp > 0) apNav.push({ text: t(chat.lang, "common.prev"), callback_data: this.codec.encode("pc_st", String(pPc), String(pAp - 1)) })
        apNav.push({ text: `⏳ ${pAp + 1}/${apTotalPages}`, callback_data: this.codec.encode("noop") })
        if (pAp < apTotalPages - 1) apNav.push({ text: t(chat.lang, "common.next"), callback_data: this.codec.encode("pc_st", String(pPc), String(pAp + 1)) })
        rows.push(apNav)
      }
    }

    rows.push([
      { text: t(chat.lang, "common.refresh"), callback_data: this.codec.encode("pc_st", String(pPc), String(pAp)) },
      { text: t(chat.lang, "common.menu"), callback_data: this.codec.encode("menu") },
    ])

    await this.telegram.editOrSend(chat.chatId, messageId, lines.join("\n"), {
      replyMarkup: { inline_keyboard: rows },
    })
  }

  async showNotificationsMain(chat, messageId = null) {
    const p = chat.notifications
    const muteState = p.muted
      ? t(chat.lang, "notify.muted")
      : p.mutedUntil && Date.parse(p.mutedUntil) > Date.now()
        ? t(chat.lang, "notify.mutedUntil", { until: formatRelativeTime(p.mutedUntil, chat.lang) })
        : t(chat.lang, "notify.active")
    const quietState = p.quietHoursEnabled
      ? `${t(chat.lang, "common.on")} (${String(p.quietStartHour).padStart(2, "0")}:00–${String(p.quietEndHour).padStart(2, "0")}:00)`
      : t(chat.lang, "common.off")
    const scopeLabel = p.accountScope === "own" ? (chat.lang === "en" ? "Own only" : "Только свои") : (chat.lang === "en" ? "All visible" : "Все видимые")
    const providers = Array.isArray(p.providerFilter) && p.providerFilter.length ? p.providerFilter.join(", ") : (chat.lang === "en" ? "All" : "Все")
    const enabledCount = ALL_NOTIFICATION_EVENT_KEYS.filter((k) => Boolean(p[k])).length
    const totalCount = ALL_NOTIFICATION_EVENT_KEYS.length

    const text =
      t(chat.lang, "notify.title") +
      "\n\n" +
      t(chat.lang, "notify.summary", {
        muteState,
        enabledCount,
        totalCount,
        quietState,
        lowPct: p.quotaLowThresholdPct,
        deltaPct: p.quotaDeltaPct,
        balUsd: p.balanceLowThresholdUsd ?? 5,
        minInterval: p.minNotifyIntervalSec,
        scope: escapeHtml(scopeLabel),
        providers: escapeHtml(providers),
        lang: chat.lang.toUpperCase(),
      })

    const rows = [
      [
        { text: t(chat.lang, "notify.btn.events", { on: enabledCount, total: totalCount }), callback_data: this.codec.encode("nt_ev") },
        { text: t(chat.lang, "notify.btn.thresholds"), callback_data: this.codec.encode("nt_th") },
      ],
      [
        { text: t(chat.lang, "notify.btn.quiet"), callback_data: this.codec.encode("nt_qt") },
        { text: t(chat.lang, "notify.btn.muteMenu"), callback_data: this.codec.encode("nt_mu") },
      ],
      [
        { text: t(chat.lang, "notify.btn.providers"), callback_data: this.codec.encode("nt_pr") },
        { text: t(chat.lang, "notify.btn.scope", { scope: scopeLabel }), callback_data: this.codec.encode("nt_scp") },
      ],
      [
        { text: t(chat.lang, "notify.btn.syncApp"), callback_data: this.codec.encode("nt_sync") },
        { text: t(chat.lang, "notify.btn.lang", { lang: chat.lang.toUpperCase() }), callback_data: this.codec.encode("nt_lng") },
      ],
      [
        { text: t(chat.lang, "notify.btn.test"), callback_data: this.codec.encode("nt_tst") },
        { text: t(chat.lang, "common.menu"), callback_data: this.codec.encode("menu") },
      ],
    ]

    await this.telegram.editOrSend(chat.chatId, messageId, text, {
      replyMarkup: { inline_keyboard: rows },
    })
  }

  async showNotificationsEvents(chat, messageId = null) {
    const p = chat.notifications
    const rows = NOTIFICATION_CATEGORIES.map((cat) => {
      const items = NOTIFICATION_EVENT_CATALOG.filter((e) => e.category === cat.id)
      const onCount = items.filter((e) => Boolean(p[e.key])).length
      const title = chat.lang === "en" ? cat.titleEn : cat.titleRu
      return [
        {
          text: `${cat.icon} ${title} (${onCount}/${items.length})`,
          callback_data: this.codec.encode("nt_cat", cat.id),
        },
      ]
    })
    rows.push([{ text: t(chat.lang, "common.back"), callback_data: this.codec.encode("nt_main") }])
    await this.telegram.editOrSend(chat.chatId, messageId, t(chat.lang, "notify.eventsTitle"), {
      replyMarkup: { inline_keyboard: rows },
    })
  }

  async showNotificationsCategory(chat, categoryId, messageId = null) {
    const cat = NOTIFICATION_CATEGORIES.find((c) => c.id === categoryId)
    if (!cat) {
      await this.showNotificationsEvents(chat, messageId)
      return
    }
    const p = chat.notifications
    const items = NOTIFICATION_EVENT_CATALOG.filter((e) => e.category === cat.id)
    const onCount = items.filter((e) => Boolean(p[e.key])).length
    const title = chat.lang === "en" ? cat.titleEn : cat.titleRu

    const rows = items.map((item) => [
      {
        text: `${p[item.key] ? "✅" : "⚪"} ${chat.lang === "en" ? item.labelEn : item.labelRu}`,
        callback_data: this.codec.encode("nt_tg", item.key),
      },
    ])
    rows.push([
      {
        text: chat.lang === "en" ? "✅ Enable all" : "✅ Вкл. все",
        callback_data: this.codec.encode("nt_call", cat.id, "1"),
      },
      {
        text: chat.lang === "en" ? "⚪ Disable all" : "⚪ Выкл. все",
        callback_data: this.codec.encode("nt_call", cat.id, "0"),
      },
    ])
    rows.push([{ text: t(chat.lang, "common.back"), callback_data: this.codec.encode("nt_ev") }])

    await this.telegram.editOrSend(
      chat.chatId,
      messageId,
      t(chat.lang, "notify.categoryTitle", {
        icon: cat.icon,
        title: escapeHtml(title),
        on: onCount,
        total: items.length,
      }),
      { replyMarkup: { inline_keyboard: rows } }
    )
  }

  async showNotificationsThresholds(chat, messageId = null) {
    const p = chat.notifications
    const balLabel =
      Number(p.balanceLowThresholdUsd || 0) > 0
        ? `$${p.balanceLowThresholdUsd}`
        : chat.lang === "en"
          ? "Off"
          : "Выкл"
    const rows = [
      [
        {
          text: `${chat.lang === "en" ? "Low quota threshold" : "Порог низкой квоты"}: ${p.quotaLowThresholdPct}%`,
          callback_data: this.codec.encode("nt_cy", "low"),
        },
      ],
      [
        {
          text: `${chat.lang === "en" ? "Quota delta step" : "Дельта изменения квоты"}: ${p.quotaDeltaPct}%`,
          callback_data: this.codec.encode("nt_cy", "delta"),
        },
      ],
      [
        {
          text: `${chat.lang === "en" ? "Low PAYG balance" : "Порог низкого баланса PAYG"}: ${balLabel}`,
          callback_data: this.codec.encode("nt_cy", "balance"),
        },
      ],
      [
        {
          text: `${chat.lang === "en" ? "Min alert interval" : "Мин. интервал"}: ${p.minNotifyIntervalSec}s`,
          callback_data: this.codec.encode("nt_cy", "interval"),
        },
      ],
      [{ text: t(chat.lang, "common.back"), callback_data: this.codec.encode("nt_main") }],
    ]
    await this.telegram.editOrSend(chat.chatId, messageId, t(chat.lang, "notify.thresholdsTitle"), {
      replyMarkup: { inline_keyboard: rows },
    })
  }

  async showNotificationsQuiet(chat, messageId = null) {
    const p = chat.notifications
    const tzSign = p.tzOffsetHours >= 0 ? `+${p.tzOffsetHours}` : String(p.tzOffsetHours)
    const text = t(chat.lang, "notify.quietTitle", {
      state: t(chat.lang, p.quietHoursEnabled ? "common.on" : "common.off"),
      start: String(p.quietStartHour).padStart(2, "0"),
      end: String(p.quietEndHour).padStart(2, "0"),
      tz: tzSign,
    })
    const rows = [
      [
        {
          text: `${p.quietHoursEnabled ? "✅" : "⚪"} ${chat.lang === "en" ? "Quiet Hours" : "Тихие часы"}`,
          callback_data: this.codec.encode("nt_tg", "quietHoursEnabled"),
        },
      ],
      [
        { text: "Start -1h", callback_data: this.codec.encode("nt_qh", "s", "-1") },
        { text: "Start +1h", callback_data: this.codec.encode("nt_qh", "s", "1") },
        { text: "End -1h", callback_data: this.codec.encode("nt_qh", "e", "-1") },
        { text: "End +1h", callback_data: this.codec.encode("nt_qh", "e", "1") },
      ],
      [
        { text: "UTC -1", callback_data: this.codec.encode("nt_qh", "tz", "-1") },
        { text: `UTC${tzSign}`, callback_data: this.codec.encode("noop") },
        { text: "UTC +1", callback_data: this.codec.encode("nt_qh", "tz", "1") },
      ],
      [{ text: t(chat.lang, "common.back"), callback_data: this.codec.encode("nt_main") }],
    ]
    await this.telegram.editOrSend(chat.chatId, messageId, text, {
      replyMarkup: { inline_keyboard: rows },
    })
  }

  async showNotificationsMute(chat, messageId = null) {
    const rows = [
      [
        { text: chat.lang === "en" ? "🔕 Pause 1h" : "🔕 Пауза 1ч", callback_data: this.codec.encode("nt_m1h") },
        { text: chat.lang === "en" ? "🔕 Pause 8h" : "🔕 Пауза 8ч", callback_data: this.codec.encode("nt_m8h") },
      ],
      [
        { text: chat.lang === "en" ? "🔕 Mute Forever" : "🔕 Выключить", callback_data: this.codec.encode("nt_mall") },
        { text: chat.lang === "en" ? "🟢 Unmute" : "🟢 Включить", callback_data: this.codec.encode("nt_mun") },
      ],
      [{ text: t(chat.lang, "common.back"), callback_data: this.codec.encode("nt_main") }],
    ]
    await this.telegram.editOrSend(chat.chatId, messageId, t(chat.lang, "notify.muteTitle"), {
      replyMarkup: { inline_keyboard: rows },
    })
  }

  async showNotificationsProviders(chat, messageId = null) {
    const selected = Array.isArray(chat.notifications.providerFilter) ? chat.notifications.providerFilter : []
    const text = t(chat.lang, "notify.providersTitle", {
      selected: selected.length ? selected.join(", ") : chat.lang === "en" ? "All" : "Все",
    })
    const rows = []
    for (let i = 0; i < KNOWN_PROVIDERS.length; i += 3) {
      rows.push(
        KNOWN_PROVIDERS.slice(i, i + 3).map((prov) => ({
          text: `${selected.includes(prov) ? "✅" : "⚪"} ${prov}`,
          callback_data: this.codec.encode("nt_pt", prov),
        }))
      )
    }
    rows.push([{ text: chat.lang === "en" ? "🌐 Reset (All)" : "🌐 Сбросить (Все)", callback_data: this.codec.encode("nt_pclr") }])
    rows.push([{ text: t(chat.lang, "common.back"), callback_data: this.codec.encode("nt_main") }])
    await this.telegram.editOrSend(chat.chatId, messageId, text, {
      replyMarkup: { inline_keyboard: rows },
    })
  }

  async showAdminPanel(chat, token, messageId = null) {
    if (chat.role !== "admin") {
      await this.telegram.editOrSend(chat.chatId, messageId, t(chat.lang, "common.adminOnly"))
      return
    }
    const [health, upd] = await Promise.all([
      this.engine.getHealth().catch(() => null),
      this.engine.getUpdatesStatus(token).catch(() => null),
    ])
    const meta = this.getBotMeta?.() || {}
    const text =
      t(chat.lang, "admin.title") +
      "\n\n" +
      t(chat.lang, "admin.body", {
        chats: this.store.getAllChats().length,
        mode: escapeHtml(meta.mode || "polling"),
        serverVersion: escapeHtml(health?.version || upd?.serverVersion || "?"),
        serverUpdate: upd?.serverUpdateAvailable ? t(chat.lang, "common.yes") : t(chat.lang, "common.no"),
      })
    const rows = [
      [{ text: t(chat.lang, "admin.btn.sweep"), callback_data: this.codec.encode("adm_swp") }],
      [{ text: t(chat.lang, "admin.btn.clearCooldowns"), callback_data: this.codec.encode("adm_clr") }],
      [{ text: t(chat.lang, "admin.btn.chats"), callback_data: this.codec.encode("adm_cht", "0") }],
      [{ text: t(chat.lang, "common.menu"), callback_data: this.codec.encode("menu") }],
    ]
    await this.telegram.editOrSend(chat.chatId, messageId, text, {
      replyMarkup: { inline_keyboard: rows },
    })
  }

  async handleCallbackQuery(cb) {
    const chatId = cb.message?.chat?.id ?? cb.from?.id
    const messageId = cb.message?.message_id ?? null
    const fromId = cb.from?.id ?? chatId
    const lang = this.#langFor(chatId)

    if (!this.#isAllowedSender(fromId, chatId)) {
      await this.telegram.answerCallbackQuery(cb.id, {
        text: t(lang, "common.accessDenied", { id: String(fromId) }),
        showAlert: true,
      })
      return
    }

    const decoded = this.codec.decode(cb.data)
    if (!decoded) {
      await this.telegram.answerCallbackQuery(cb.id, { text: t(lang, "common.unknownCallback") })
      return
    }
    const { action, args } = decoded

    if (action === "noop") {
      await this.telegram.answerCallbackQuery(cb.id)
      return
    }

    if (action === "cancel") {
      this.pendingInputs.delete(String(chatId))
      await this.telegram.answerCallbackQuery(cb.id)
      await this.telegram.editOrSend(chatId, messageId, t(lang, "common.cancelled"))
      return
    }

    if (action === "help") {
      await this.telegram.answerCallbackQuery(cb.id)
      await this.telegram.sendMessage(chatId, t(lang, "help.text"))
      return
    }

    if (action === "auth_login") {
      this.pendingInputs.set(String(chatId), { kind: "awaiting_token" })
      await this.telegram.answerCallbackQuery(cb.id)
      await this.telegram.sendMessage(chatId, t(lang, "login.prompt"), {
        replyMarkup: {
          inline_keyboard: [[{ text: t(lang, "common.cancel"), callback_data: this.codec.encode("cancel") }]],
        },
      })
      return
    }

    if (action === "auth_logout") {
      await this.store.unlinkChat(chatId)
      await this.telegram.answerCallbackQuery(cb.id, { text: "OK" })
      await this.showMainMenu(chatId, messageId)
      return
    }

    if (action === "menu") {
      await this.telegram.answerCallbackQuery(cb.id)
      await this.showMainMenu(chatId, messageId)
      return
    }

    const auth = await this.#requireChat(chatId, messageId)
    if (!auth) {
      await this.telegram.answerCallbackQuery(cb.id)
      return
    }
    let { chat, token } = auth
    await this.telegram.answerCallbackQuery(cb.id)

    if (action === "me") {
      await this.showWhoAmI(chat, token, messageId)
      return
    }
    if (action === "srv_st") {
      await this.showServerStatus(chat, token, messageId)
      return
    }

    // --- Sessions callbacks ---
    if (action === "ss_list") {
      await this.showSessionsList(chat, token, Number(args[0] || 0), messageId)
      return
    }
    if (action === "ss_new") {
      this.pendingInputs.set(String(chatId), { kind: "awaiting_new_session_title" })
      await this.telegram.sendMessage(chatId, t(chat.lang, "sessions.promptNewTitle"), {
        replyMarkup: {
          inline_keyboard: [[{ text: t(chat.lang, "common.cancel"), callback_data: this.codec.encode("cancel") }]],
        },
      })
      return
    }
    if (action === "ss_open") {
      await this.showSessionDetail(chat, token, args[0], messageId)
      return
    }
    if (action === "ss_act") {
      const updatedChat = await this.store.setActiveSessionId(chatId, args[0])
      const detail = await this.#withEngineCall(chat, () => this.engine.getSession(token, args[0], { limit: 1 }))
      await this.telegram.sendMessage(
        chatId,
        t(chat.lang, "sessions.activated", { title: escapeHtml(detail?.session?.title || args[0]) })
      )
      await this.showSessionDetail(updatedChat || chat, token, args[0], messageId)
      return
    }
    if (action === "ss_det") {
      await this.store.setActiveSessionId(chatId, null)
      await this.telegram.sendMessage(chatId, t(chat.lang, "sessions.detached"))
      await this.showMainMenu(chatId, messageId)
      return
    }
    if (action === "ss_hist") {
      await this.showSessionHistory(chat, token, args[0], Number(args[1] || 0), messageId)
      return
    }
    if (action === "ss_stop") {
      await this.#withEngineCall(chat, () => this.engine.stopSession(token, args[0]))
      await this.telegram.sendMessage(chatId, t(chat.lang, "sessions.stopped"))
      await this.showSessionDetail(chat, token, args[0], messageId)
      return
    }
    if (action === "ss_cont") {
      await this.#withEngineCall(chat, () => this.engine.continueSession(token, args[0]))
      await this.telegram.sendMessage(chatId, t(chat.lang, "sessions.continued"))
      await this.showSessionDetail(chat, token, args[0], messageId)
      return
    }
    if (action === "ss_cmp") {
      const res = await this.#withEngineCall(chat, () => this.engine.compactSession(token, args[0]))
      if (res) {
        await this.telegram.sendMessage(chatId, t(chat.lang, "sessions.compacted"))
        await this.showSessionDetail(chat, token, args[0], messageId)
      }
      return
    }
    if (action === "ss_ren") {
      const detail = await this.#withEngineCall(chat, () => this.engine.getSession(token, args[0], { limit: 1 }))
      this.pendingInputs.set(String(chatId), { kind: "awaiting_rename_session", sessionId: args[0] })
      await this.telegram.sendMessage(
        chatId,
        t(chat.lang, "sessions.promptRename", { title: escapeHtml(detail?.session?.title || args[0]) }),
        {
          replyMarkup: {
            inline_keyboard: [[{ text: t(chat.lang, "common.cancel"), callback_data: this.codec.encode("cancel") }]],
          },
        }
      )
      return
    }
    if (action === "ss_q") {
      await this.showSessionQueue(chat, token, args[0], Number(args[1] || 0), messageId)
      return
    }
    if (action === "ss_qdel") {
      await this.#withEngineCall(chat, () => this.engine.deleteQueueItem(token, args[0], args[1]))
      await this.showSessionQueue(chat, token, args[0], Number(args[2] || 0), messageId)
      return
    }
    if (action === "ss_qrun") {
      await this.#withEngineCall(chat, () => this.engine.runNextQueueItem(token, args[0]))
      await this.showSessionQueue(chat, token, args[0], Number(args[1] || 0), messageId)
      return
    }
    if (action === "ss_delc") {
      await this.telegram.editOrSend(chatId, messageId, t(chat.lang, "sessions.btn.confirmDelete"), {
        replyMarkup: {
          inline_keyboard: [
            [
              { text: t(chat.lang, "common.yes"), callback_data: this.codec.encode("ss_del", args[0]) },
              { text: t(chat.lang, "common.no"), callback_data: this.codec.encode("ss_open", args[0]) },
            ],
          ],
        },
      })
      return
    }
    if (action === "ss_del") {
      const res = await this.#withEngineCall(chat, () => this.engine.deleteSession(token, args[0]))
      if (res) {
        if (chat.activeSessionId === args[0]) {
          await this.store.setActiveSessionId(chatId, null)
        }
        await this.telegram.sendMessage(chatId, t(chat.lang, "sessions.deleted"))
        await this.showSessionsList(this.store.getChat(chatId) || chat, token, 0, messageId)
      }
      return
    }

    // --- Models callbacks ---
    if (action === "md_list") {
      await this.showModelsList(chat, token, args[0] || "", Number(args[1] || 0), messageId)
      return
    }
    if (action === "md_set") {
      const [sessionId, model] = args
      const res = await this.#withEngineCall(chat, () => this.engine.updateSession(token, sessionId, { model }))
      if (res) {
        await this.telegram.sendMessage(chatId, t(chat.lang, "models.switched", { model: escapeHtml(model) }))
        await this.showSessionDetail(chat, token, sessionId, messageId)
      }
      return
    }

    // --- Accounts / Quotas callbacks ---
    if (action === "ac_list") {
      await this.showAccountsList(chat, token, Number(args[0] || 0), messageId)
      return
    }
    if (action === "ac_open") {
      await this.showAccountDetail(chat, token, args[0], messageId)
      return
    }
    if (action === "ac_ref") {
      const res = await this.#withEngineCall(chat, () => this.engine.refreshAccount(token, args[0]))
      if (res) {
        if (res.account) await this.notifier.observeAccount(res.account, "refresh")
        await this.telegram.sendMessage(
          chatId,
          t(chat.lang, "accounts.refreshedOne", {
            label: escapeHtml(res.account?.label || args[0]),
            status: res.statusCode ?? 200,
            latency: res.latencyMs ?? 0,
          })
        )
        await this.showAccountDetail(chat, token, args[0], messageId)
      }
      return
    }
    if (action === "ac_refall") {
      const res = await this.#withEngineCall(chat, () => this.engine.refreshAllAccounts(token))
      if (res) {
        await this.telegram.sendMessage(chatId, t(chat.lang, "accounts.refreshedAll", { count: res.refreshed ?? 0 }))
        await this.showAccountsList(chat, token, 0, messageId)
      }
      return
    }
    if (action === "ac_tog") {
      const [accountId, nextFlag] = args
      await this.#withEngineCall(chat, () =>
        this.engine.updateAccount(token, accountId, { enabled: nextFlag === "1" })
      )
      await this.showAccountDetail(chat, token, accountId, messageId)
      return
    }

    // --- Proxies callbacks ---
    if (action === "px_list") {
      await this.showProxiesList(chat, token, Number(args[0] || 0), messageId)
      return
    }
    if (action === "px_prb") {
      const page = Number(args[1] || 0)
      const res = await this.#withEngineCall(chat, () => this.engine.probeProxy(token, args[0]))
      if (res) {
        const px = res.proxy || res
        await this.telegram.sendMessage(
          chatId,
          t(chat.lang, "proxies.probed", {
            name: escapeHtml(px.name || args[0]),
            status: healthBadge(px.healthStatus || (res.ok ? "healthy" : "error"), chat.lang),
            latency: Number(px.latencyMs ?? res.latencyMs) || 0,
            ip: escapeHtml(px.lastExitIp || res.exitIp || "—"),
            country: escapeHtml(px.country || res.country || ""),
          })
        )
        await this.showProxiesList(chat, token, page, messageId)
      }
      return
    }

    // --- PC Bridge & Approvals ---
    if (action === "pc_st") {
      await this.showPcBridge(chat, token, Number(args[0] || 0), Number(args[1] || 0), messageId)
      return
    }
    if (action === "pc_dc") {
      const [clientId, pcPg, apPg] = args
      const res = await this.#withEngineCall(chat, () => this.engine.disconnectPcBridge(token, clientId))
      if (res) {
        await this.telegram.sendMessage(chatId, t(chat.lang, "pc.disconnected", { id: escapeHtml(clientId) }))
        await this.showPcBridge(chat, token, Number(pcPg || 0), Number(apPg || 0), messageId)
      }
      return
    }
    if (action === "ap_ok" || action === "ap_no") {
      const approvalId = args[0]
      const approved = action === "ap_ok"
      const res = await this.#withEngineCall(chat, () =>
        this.engine.decidePcApproval(token, approvalId, {
          approved,
          reason: `Decided via Telegram by ${chat.username}`,
        })
      )
      if (res) {
        await this.telegram.editOrSend(
          chatId,
          messageId,
          t(chat.lang, approved ? "pc.approvedDone" : "pc.deniedDone", { id: escapeHtml(approvalId) })
        )
      }
      return
    }

    // --- Agent Questions ---
    if (action === "qa_opt" || action === "qa_sub" || action === "qa_cus" || action === "qa_can") {
      await this.#handleQuestionCallback(chat, token, messageId, action, args)
      return
    }

    // --- Notifications Configurator ---
    if (action.startsWith("nt_")) {
      await this.#handleNotificationCallback(chat, token, messageId, action, args)
      return
    }

    // --- Admin Panel ---
    if (action.startsWith("adm_")) {
      if (chat.role !== "admin") {
        await this.telegram.sendMessage(chatId, t(chat.lang, "common.adminOnly"))
        return
      }
      if (action === "adm_main") {
        await this.showAdminPanel(chat, token, messageId)
      } else if (action === "adm_swp") {
        const res = await this.#withEngineCall(chat, () => this.engine.refreshAllQuotasAdmin(token))
        await this.notifier.runPeriodicQuotaSync().catch(() => {})
        if (res) {
          await this.telegram.sendMessage(
            chatId,
            t(chat.lang, "admin.sweepDone", {
              refreshed: res.refreshedIds?.length ?? 0,
              failed: res.failedIds?.length ?? 0,
              skipped: res.skipped ?? 0,
            })
          )
        }
      } else if (action === "adm_clr") {
        const res = await this.#withEngineCall(chat, () => this.engine.clearCooldownsAdmin(token))
        if (res) {
          await this.telegram.sendMessage(chatId, t(chat.lang, "admin.cooldownsCleared"))
        }
      } else if (action === "adm_cht") {
        const all = this.store.getAllChats()
        const perPage = 8
        const totalPages = Math.max(1, Math.ceil(all.length / perPage))
        const p = Math.max(0, Math.min(totalPages - 1, Number(args[0] || 0)))
        const slice = all.slice(p * perPage, (p + 1) * perPage)
        const lines = [t(chat.lang, "admin.chatsTitle", { count: all.length }), ""]
        for (const c of slice) {
          lines.push(
            `• <b>${escapeHtml(c.displayName || c.username)}</b> (<code>${escapeHtml(c.username)}</code> · ${escapeHtml(c.role)}) — TG: <code>${escapeHtml(c.chatId)}</code>${c.telegramUsername ? ` @${escapeHtml(c.telegramUsername)}` : ""}`
          )
        }
        const rows = []
        if (totalPages > 1) {
          const nav = []
          if (p > 0) nav.push({ text: t(chat.lang, "common.prev"), callback_data: this.codec.encode("adm_cht", String(p - 1)) })
          nav.push({ text: `${p + 1}/${totalPages}`, callback_data: this.codec.encode("noop") })
          if (p < totalPages - 1) nav.push({ text: t(chat.lang, "common.next"), callback_data: this.codec.encode("adm_cht", String(p + 1)) })
          rows.push(nav)
        }
        rows.push([{ text: t(chat.lang, "common.back"), callback_data: this.codec.encode("adm_main") }])
        await this.telegram.editOrSend(chatId, messageId, lines.join("\n"), {
          replyMarkup: { inline_keyboard: rows },
        })
      }
    }
  }

  async #handleQuestionCallback(chat, token, messageId, action, args) {
    const [sessionId, questionId, idxStr] = args
    const detail = await this.#withEngineCall(chat, () => this.engine.getSession(token, sessionId, { limit: 1 }))
    const pendingQ = detail?.pendingQuestion
    const firstQ = pendingQ?.questions?.[0]
    const fieldId = firstQ?.id || "q0"

    if (action === "qa_can") {
      await this.#withEngineCall(chat, () =>
        this.engine.answerQuestion(token, sessionId, questionId, { answers: {}, cancelled: true })
      )
      this.multiSelectPicks.delete(`${chat.chatId}:${questionId}`)
      await this.telegram.editOrSend(chat.chatId, messageId, t(chat.lang, "question.cancelled"))
      return
    }

    if (action === "qa_cus") {
      this.pendingInputs.set(String(chat.chatId), {
        kind: "awaiting_custom_question",
        sessionId,
        questionId,
        fieldId,
      })
      await this.telegram.sendMessage(chat.chatId, t(chat.lang, "question.customPrompt"), {
        replyMarkup: {
          inline_keyboard: [[{ text: t(chat.lang, "common.cancel"), callback_data: this.codec.encode("cancel") }]],
        },
      })
      return
    }

    if (action === "qa_opt") {
      if (!pendingQ) {
        await this.telegram.editOrSend(chat.chatId, messageId, t(chat.lang, "common.unknownCallback"))
        return
      }
      const idx = Number(idxStr)
      const options = Array.isArray(firstQ?.options) ? firstQ.options : []
      const chosen = options[idx]
      if (!chosen) return

      if (firstQ?.multiSelect) {
        const key = `${chat.chatId}:${questionId}`
        const picks = this.multiSelectPicks.get(key) || new Set()
        if (picks.has(idx)) picks.delete(idx)
        else picks.add(idx)
        this.multiSelectPicks.set(key, picks)
        const { text, replyMarkup } = this.notifier.renderQuestionCard(
          chat.lang,
          sessionId,
          pendingQ,
          Array.from(picks)
        )
        await this.telegram.editOrSend(chat.chatId, messageId, text, { replyMarkup })
        return
      }

      const res = await this.#withEngineCall(chat, () =>
        this.engine.answerQuestion(token, sessionId, questionId, {
          answers: { [fieldId]: [chosen.label] },
        })
      )
      if (res) {
        await this.telegram.editOrSend(
          chat.chatId,
          messageId,
          t(chat.lang, "question.answered", { answer: escapeHtml(chosen.label) })
        )
      }
      return
    }

    if (action === "qa_sub") {
      const key = `${chat.chatId}:${questionId}`
      const picks = Array.from(this.multiSelectPicks.get(key) || [])
      const options = Array.isArray(firstQ?.options) ? firstQ.options : []
      const labels = picks.map((i) => options[i]?.label).filter(Boolean)
      if (labels.length === 0) return
      const res = await this.#withEngineCall(chat, () =>
        this.engine.answerQuestion(token, sessionId, questionId, {
          answers: { [fieldId]: labels },
        })
      )
      if (res) {
        this.multiSelectPicks.delete(key)
        await this.telegram.editOrSend(
          chat.chatId,
          messageId,
          t(chat.lang, "question.answered", { answer: escapeHtml(labels.join(", ")) })
        )
      }
    }
  }

  async #handleNotificationCallback(chat, token, messageId, action, args) {
    let updated = chat
    if (action === "nt_main") {
      await this.showNotificationsMain(updated, messageId)
      return
    }
    if (action === "nt_ev") {
      await this.showNotificationsEvents(updated, messageId)
      return
    }
    if (action === "nt_cat") {
      await this.showNotificationsCategory(updated, args[0], messageId)
      return
    }
    if (action === "nt_call") {
      const [catId, enableStr] = args
      const enable = enableStr === "1"
      const items = NOTIFICATION_EVENT_CATALOG.filter((e) => e.category === catId)
      if (items.length > 0) {
        const patch = {}
        for (const item of items) patch[item.key] = enable
        updated = (await this.store.updateNotifications(chat.chatId, patch)) || updated
      }
      await this.showNotificationsCategory(updated, catId, messageId)
      return
    }
    if (action === "nt_sync") {
      const res = await this.#withEngineCall(chat, () => this.engine.getUserPreferences(token))
      const appNotif = res?.preferences?.notificationPrefs || res?.effective?.notificationPrefs
      if (appNotif && typeof appNotif === "object") {
        updated = (await this.store.importFromAppNotificationPrefs(chat.chatId, appNotif)) || updated
        await this.telegram.sendMessage(chat.chatId, t(updated.lang, "notify.syncedFromApp"))
      } else {
        await this.telegram.sendMessage(chat.chatId, t(updated.lang, "notify.syncEmpty"))
      }
      await this.showNotificationsMain(updated, messageId)
      return
    }
    if (action === "nt_th") {
      await this.showNotificationsThresholds(updated, messageId)
      return
    }
    if (action === "nt_qt") {
      await this.showNotificationsQuiet(updated, messageId)
      return
    }
    if (action === "nt_mu") {
      await this.showNotificationsMute(updated, messageId)
      return
    }
    if (action === "nt_pr") {
      await this.showNotificationsProviders(updated, messageId)
      return
    }

    if (action === "nt_tg") {
      const key = args[0]
      if (key in updated.notifications) {
        updated = (await this.store.updateNotifications(chat.chatId, { [key]: !updated.notifications[key] })) || updated
      }
      if (key === "quietHoursEnabled") {
        await this.showNotificationsQuiet(updated, messageId)
      } else {
        const catItem = NOTIFICATION_EVENT_CATALOG.find((e) => e.key === key)
        if (catItem) {
          await this.showNotificationsCategory(updated, catItem.category, messageId)
        } else {
          await this.showNotificationsEvents(updated, messageId)
        }
      }
      return
    }

    if (action === "nt_cy") {
      const kind = args[0]
      if (kind === "low") {
        const cur = updated.notifications.quotaLowThresholdPct
        const idx = LOW_PCT_STEPS.indexOf(cur)
        const next = LOW_PCT_STEPS[(idx + 1) % LOW_PCT_STEPS.length]
        updated = (await this.store.updateNotifications(chat.chatId, { quotaLowThresholdPct: next })) || updated
      } else if (kind === "delta") {
        const cur = updated.notifications.quotaDeltaPct
        const idx = DELTA_PCT_STEPS.indexOf(cur)
        const next = DELTA_PCT_STEPS[(idx + 1) % DELTA_PCT_STEPS.length]
        updated = (await this.store.updateNotifications(chat.chatId, { quotaDeltaPct: next })) || updated
      } else if (kind === "balance") {
        const cur = Number(updated.notifications.balanceLowThresholdUsd ?? 5)
        const idx = BALANCE_USD_STEPS.indexOf(cur)
        const next = BALANCE_USD_STEPS[(idx + 1) % BALANCE_USD_STEPS.length]
        updated = (await this.store.updateNotifications(chat.chatId, { balanceLowThresholdUsd: next })) || updated
      } else if (kind === "interval") {
        const cur = updated.notifications.minNotifyIntervalSec
        const idx = INTERVAL_STEPS.indexOf(cur)
        const next = INTERVAL_STEPS[(idx + 1) % INTERVAL_STEPS.length]
        updated = (await this.store.updateNotifications(chat.chatId, { minNotifyIntervalSec: next })) || updated
      }
      await this.showNotificationsThresholds(updated, messageId)
      return
    }

    if (action === "nt_qh") {
      const [field, deltaRaw] = args
      const delta = Number(deltaRaw) || 0
      if (field === "s") {
        const next = ((updated.notifications.quietStartHour + delta) % 24 + 24) % 24
        updated = (await this.store.updateNotifications(chat.chatId, { quietStartHour: next })) || updated
      } else if (field === "e") {
        const next = ((updated.notifications.quietEndHour + delta) % 24 + 24) % 24
        updated = (await this.store.updateNotifications(chat.chatId, { quietEndHour: next })) || updated
      } else if (field === "tz") {
        const next = Math.max(-12, Math.min(14, (Number(updated.notifications.tzOffsetHours) || 0) + delta))
        updated = (await this.store.updateNotifications(chat.chatId, { tzOffsetHours: next })) || updated
      }
      await this.showNotificationsQuiet(updated, messageId)
      return
    }

    if (action === "nt_m1h" || action === "nt_m8h") {
      const hours = action === "nt_m1h" ? 1 : 8
      const until = new Date(Date.now() + hours * 3600_000).toISOString()
      updated = (await this.store.updateNotifications(chat.chatId, { muted: false, mutedUntil: until })) || updated
      await this.showNotificationsMain(updated, messageId)
      return
    }
    if (action === "nt_mall") {
      updated = (await this.store.updateNotifications(chat.chatId, { muted: true, mutedUntil: null })) || updated
      await this.showNotificationsMain(updated, messageId)
      return
    }
    if (action === "nt_mun") {
      updated = (await this.store.updateNotifications(chat.chatId, { muted: false, mutedUntil: null })) || updated
      await this.showNotificationsMain(updated, messageId)
      return
    }

    if (action === "nt_scp") {
      const nextScope = updated.notifications.accountScope === "own" ? "all" : "own"
      updated = (await this.store.updateNotifications(chat.chatId, { accountScope: nextScope })) || updated
      await this.showNotificationsMain(updated, messageId)
      return
    }

    if (action === "nt_lng") {
      const nextLang = updated.lang === "en" ? "ru" : "en"
      updated = (await this.store.updateChat(chat.chatId, { lang: nextLang })) || updated
      await this.showNotificationsMain(updated, messageId)
      return
    }

    if (action === "nt_pt") {
      const prov = String(args[0] || "").toLowerCase()
      const cur = Array.isArray(updated.notifications.providerFilter) ? [...updated.notifications.providerFilter] : []
      const next = cur.includes(prov) ? cur.filter((x) => x !== prov) : [...cur, prov]
      updated = (await this.store.updateNotifications(chat.chatId, { providerFilter: next })) || updated
      await this.showNotificationsProviders(updated, messageId)
      return
    }

    if (action === "nt_pclr") {
      updated = (await this.store.updateNotifications(chat.chatId, { providerFilter: [] })) || updated
      await this.showNotificationsProviders(updated, messageId)
      return
    }

    if (action === "nt_tst") {
      await this.telegram.sendMessage(
        chat.chatId,
        t(updated.lang, "notify.testBody", { username: escapeHtml(updated.username) })
      )
      await this.telegram.sendMessage(chat.chatId, t(updated.lang, "notify.testSent"))
    }
  }
}
