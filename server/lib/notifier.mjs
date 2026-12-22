/**
 * Real-time notification dispatcher & periodic quota sweep coordinator.
 * Enforces Engine RBAC visibility, shared-account masking, quiet hours, timed mute,
 * low-quota hysteresis, and anti-spam rate limiting per Telegram chat.
 */
import { createHash } from "node:crypto"
import {
  escapeHtml,
  formatResetEta,
  healthBadge,
  markdownToTelegramHtml,
  renderProgressBar,
  truncate,
} from "./format.mjs"
import { t } from "./i18n.mjs"
import { EngineApiError } from "./engine-client.mjs"
import { extractAccountSnapshot } from "./quota-tracker.mjs"

export function isChatMuted(prefs, nowMs = Date.now()) {
  if (!prefs) return false
  if (prefs.muted) return true
  if (prefs.mutedUntil) {
    const untilMs = Date.parse(prefs.mutedUntil)
    if (Number.isFinite(untilMs) && untilMs > nowMs) return true
  }
  return false
}

export function isQuietHoursNow(prefs, now = new Date()) {
  if (!prefs?.quietHoursEnabled) return false
  const start = Number(prefs.quietStartHour)
  const end = Number(prefs.quietEndHour)
  if (!Number.isFinite(start) || !Number.isFinite(end) || start === end) return false
  const tz = Number(prefs.tzOffsetHours) || 0
  const localHour = (((now.getUTCHours() + tz) % 24) + 24) % 24
  if (start < end) {
    return localHour >= start && localHour < end
  }
  return localHour >= start || localHour < end
}

export function canChatSeeAccount(chat, account) {
  if (!chat || !account) return false
  const ownerId = account.ownerUserId ? String(account.ownerUserId) : null
  const isOwn = ownerId === chat.userId
  if (chat.notifications?.accountScope === "own" && !isOwn) {
    return false
  }
  if (chat.role === "admin") return true
  if (isOwn) return true
  if (!ownerId && account.isShared) {
    return chat.canUseSharedAccounts !== false
  }
  return false
}

export function maskAccountForChat(chat, account) {
  const ownerId = account.ownerUserId ? String(account.ownerUserId) : null
  if (chat.role === "admin" || ownerId === chat.userId) {
    return account
  }
  const sharedLabel =
    chat.lang === "en"
      ? `Shared account (${account.provider})`
      : `Общий аккаунт (${account.provider})`
  const sharedErr = chat.lang === "en" ? "Provider error" : "Ошибка провайдера"
  return {
    ...account,
    label: sharedLabel,
    email: "",
    lastError: account.lastError ? sharedErr : "",
    billing: null,
  }
}

export class NotificationDispatcher {
  constructor({ store, telegram, engine, quotaTracker, codec, getSettings, log = () => {} }) {
    this.store = store
    this.telegram = telegram
    this.engine = engine
    this.quotaTracker = quotaTracker
    this.codec = codec
    this.getSettings = getSettings
    this.log = log

    this.rateLimits = new Map() // `${chatId}:${key}` -> timestamp ms
    this.lowAlertState = new Map() // `${chatId}:${accountId}:${windowKey}` -> boolean
    this.activeSessionRuns = new Set() // sessionId
    this.latestAssistantBySession = new Map() // sessionId -> { text, model, ts }
    this.questionMessages = new Map() // questionId -> [{ chatId, messageId, sessionId, question }]
    this.approvalMessages = new Map() // approvalId -> [{ chatId, messageId, approval }]
    this.syncRunning = false
  }

  #shouldThrottle(chatId, key, minIntervalSec) {
    const intervalMs = Math.max(0, Number(minIntervalSec) || 0) * 1000
    if (intervalMs <= 0) return false
    const k = `${chatId}:${key}`
    const prev = this.rateLimits.get(k) || 0
    const now = Date.now()
    if (now - prev < intervalMs) return true
    this.rateLimits.set(k, now)
    if (this.rateLimits.size > 5000) {
      const oldest = this.rateLimits.keys().next().value
      if (oldest !== undefined) this.rateLimits.delete(oldest)
    }
    return false
  }

  #passesProviderFilter(chat, provider) {
    const filter = chat.notifications?.providerFilter
    if (!Array.isArray(filter) || filter.length === 0) return true
    return filter.includes(String(provider || "").toLowerCase())
  }

  #canDeliver(chat, { bypassQuiet = false } = {}) {
    if (!this.telegram.hasToken()) return false
    const prefs = chat.notifications
    if (isChatMuted(prefs)) return false
    if (!bypassQuiet && isQuietHoursNow(prefs)) return false
    return true
  }

  async handleEvent(event) {
    if (!event || !event.type) return
    const type = String(event.type)
    const payload = event.payload && typeof event.payload === "object" ? event.payload : {}

    try {
      if (type === "account.updated") {
        if (payload.action === "deleted" && payload.accountId) {
          this.quotaTracker.removeAccount(payload.accountId)
          this.store.saveQuotaSnapshots(this.quotaTracker.exportSnapshots())
          return
        }
        if (payload.account) {
          await this.#processObservedAccount(payload.account, String(payload.action || "updated"))
        }
        return
      }

      if (type === "session.message") {
        const msg = payload.message
        if (event.sessionId && msg && msg.role === "assistant" && typeof msg.content === "string" && msg.content.trim()) {
          this.latestAssistantBySession.set(String(event.sessionId), {
            text: msg.content,
            model: msg.model || "",
            ts: Date.now(),
          })
          if (this.latestAssistantBySession.size > 500) {
            const oldest = this.latestAssistantBySession.keys().next().value
            if (oldest !== undefined) this.latestAssistantBySession.delete(oldest)
          }
        }
        return
      }

      if (type === "session.status") {
        await this.#handleSessionStatus(event, payload)
        return
      }

      if (type === "session.question") {
        await this.#handleSessionQuestion(event, payload)
        return
      }

      if (type === "session.question_resolved") {
        await this.#handleSessionQuestionResolved(payload)
        return
      }

      if (type === "pc_approval.requested") {
        await this.#handlePcApprovalRequested(event, payload)
        return
      }

      if (type === "pc_approval.resolved") {
        await this.#handlePcApprovalResolved(payload)
        return
      }

      if (type === "pc_bridge.status") {
        await this.#handlePcBridgeStatus(event, payload)
        return
      }

      if (type === "proxy.updated") {
        await this.#handleProxyUpdated(event, payload)
        return
      }

      if (type === "plugins.updated") {
        await this.#handlePluginsUpdated(payload)
      }
    } catch (err) {
      this.log("warn", `Notification event '${type}' error: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  async #processObservedAccount(account, action = "updated") {
    const { snapshot, changes } = this.quotaTracker.observe(account, action)
    if (!snapshot) return
    this.store.saveQuotaSnapshots(this.quotaTracker.exportSnapshots())

    const chats = this.store.getAllChats()
    if (chats.length === 0) return

    for (const chat of chats) {
      if (!canChatSeeAccount(chat, account)) continue
      if (!this.#passesProviderFilter(chat, snapshot.provider)) continue
      if (!this.#canDeliver(chat)) continue

      const masked = maskAccountForChat(chat, account)
      const label = escapeHtml(masked.label || masked.email || masked.provider)
      const provider = escapeHtml(snapshot.provider.toUpperCase())
      const prefs = chat.notifications

      const replyMarkup = {
        inline_keyboard: [
          [
            { text: t(chat.lang, "menu.btn.quotas"), callback_data: this.codec.encode("ac_list", "0") },
            { text: t(chat.lang, "common.refresh"), callback_data: this.codec.encode("ac_ref", snapshot.id) },
            { text: chat.lang === "en" ? "🔕 1h" : "🔕 1ч", callback_data: this.codec.encode("nt_m1h") },
          ],
        ],
      }

      // 1. Emit tracked diffs
      for (const ch of changes) {
        if (ch.type === "quota_restored" && prefs.quotaRestored) {
          this.lowAlertState.delete(`${chat.chatId}:${snapshot.id}:${ch.windowKey}`)
          const resetEta = ch.resetAt ? formatResetEta(ch.resetAt, chat.lang) : ""
          const msg = t(chat.lang, "alert.quotaRestored", {
            label,
            provider,
            window: escapeHtml(ch.windowLabel),
            before: ch.beforePct,
            after: ch.afterPct,
            bar: `<code>${renderProgressBar(ch.afterPct)}</code>`,
            resetLine: resetEta ? `⏱ ${escapeHtml(resetEta)}` : "",
          })
          await this.telegram.sendMessage(chat.chatId, msg, { replyMarkup }).catch(() => {})
          continue
        }

        if (ch.type === "quota_depleted" && (prefs.quotaLow || prefs.accountHealth)) {
          this.lowAlertState.set(`${chat.chatId}:${snapshot.id}:${ch.windowKey}`, true)
          const resetEta = ch.resetAt ? formatResetEta(ch.resetAt, chat.lang) : ""
          const errMsg = masked.lastError ? `\n⚠️ <i>${escapeHtml(truncate(masked.lastError, 180))}</i>` : ""
          const msg = t(chat.lang, "alert.quotaDepleted", {
            label,
            provider,
            window: escapeHtml(ch.windowLabel),
            before: ch.beforePct,
            resetLine: resetEta ? `⏱ ${escapeHtml(resetEta)}` : "",
            errorLine: errMsg,
          })
          await this.telegram.sendMessage(chat.chatId, msg, { replyMarkup }).catch(() => {})
          continue
        }

        if (ch.type === "quota_changed" && prefs.quotaChanged) {
          if (Math.abs(ch.deltaPct) >= (Number(prefs.quotaDeltaPct) || 10)) {
            if (!this.#shouldThrottle(chat.chatId, `qchg:${snapshot.id}:${ch.windowKey}`, prefs.minNotifyIntervalSec)) {
              const msg = t(chat.lang, "alert.quotaChanged", {
                label,
                provider,
                window: escapeHtml(ch.windowLabel),
                before: ch.beforePct,
                after: ch.afterPct,
                bar: `<code>${renderProgressBar(ch.afterPct)}</code>`,
              })
              await this.telegram.sendMessage(chat.chatId, msg, { replyMarkup }).catch(() => {})
            }
          }
          continue
        }

        if (ch.type === "health_changed" && prefs.accountHealth) {
          const icon =
            ch.toStatus === "healthy"
              ? "🟢"
              : ch.toStatus === "rate_limited"
                ? "🟡"
                : ch.toStatus === "expired_401" || ch.toStatus === "forbidden_403"
                  ? "🔒"
                  : "🔴"
          const errMsg = masked.lastError ? `\n⚠️ <i>${escapeHtml(truncate(masked.lastError, 180))}</i>` : ""
          const msg = t(chat.lang, "alert.healthChanged", {
            icon,
            label,
            provider,
            fromStatus: healthBadge(ch.fromStatus, chat.lang),
            toStatus: healthBadge(ch.toStatus, chat.lang),
            errorLine: errMsg,
          })
          await this.telegram.sendMessage(chat.chatId, msg, { replyMarkup }).catch(() => {})
          continue
        }

        if (ch.type === "balance_changed" && masked.billing && (prefs.quotaChanged || prefs.quotaRestored)) {
          if (!this.#shouldThrottle(chat.chatId, `bal:${snapshot.id}`, prefs.minNotifyIntervalSec)) {
            const msg = t(chat.lang, "alert.balanceChanged", {
              label,
              provider,
              before: ch.beforeBalance,
              after: ch.afterBalance,
              currency: escapeHtml(ch.currency),
            })
            await this.telegram.sendMessage(chat.chatId, msg, { replyMarkup }).catch(() => {})
          }
        }
      }

      // 2. Per-user low quota threshold hysteresis
      if (prefs.quotaLow && !snapshot.isPayg && snapshot.enabled) {
        const threshold = Math.max(1, Math.min(90, Number(prefs.quotaLowThresholdPct) || 20))
        const windows = this.#listSnapshotWindows(snapshot)
        for (const w of windows) {
          const stateKey = `${chat.chatId}:${snapshot.id}:${w.key}`
          const alreadyAlerted = Boolean(this.lowAlertState.get(stateKey))
          if (w.pct > 0 && w.pct <= threshold) {
            if (!alreadyAlerted && !changes.some((c) => c.type === "quota_depleted" && c.windowKey === w.key)) {
              this.lowAlertState.set(stateKey, true)
              const resetEta = w.resetAt ? formatResetEta(w.resetAt, chat.lang) : ""
              const msg = t(chat.lang, "alert.quotaLow", {
                label,
                provider,
                window: escapeHtml(w.label),
                after: w.pct,
                threshold,
                bar: `<code>${renderProgressBar(w.pct)}</code>`,
                resetLine: resetEta ? `⏱ ${escapeHtml(resetEta)}` : "",
              })
              await this.telegram.sendMessage(chat.chatId, msg, { replyMarkup }).catch(() => {})
            }
          } else if (w.pct > Math.min(99, threshold + 5)) {
            this.lowAlertState.delete(stateKey)
          }
        }
      }
    }
  }

  #listSnapshotWindows(snapshot) {
    const out = []
    for (const [gid, g] of Object.entries(snapshot.groups || {})) {
      for (const [wid, w] of Object.entries(g.windows || {})) {
        out.push({
          key: `${gid}:${wid}`,
          label: `${g.displayName} · ${w.label}`,
          pct: w.remainingPct,
          resetAt: w.resetAt || snapshot.resetAt,
        })
      }
    }
    if (out.length === 0 && snapshot.overallRemainingPct !== null) {
      out.push({
        key: "overall",
        label: "Overall",
        pct: snapshot.overallRemainingPct,
        resetAt: snapshot.resetAt,
      })
    }
    return out
  }

  async #handleSessionStatus(event, payload) {
    const sessionId = String(event.sessionId || "")
    const userId = event.userId ? String(event.userId) : ""
    const status = String(payload.status || "")
    if (!sessionId || !userId) return

    if (status === "running") {
      this.activeSessionRuns.add(sessionId)
      return
    }

    const wasRunning = this.activeSessionRuns.delete(sessionId)
    if (!wasRunning && status !== "error") return

    const chats = this.store.getChatsByUserId(userId)
    if (chats.length === 0) return

    const maxChars = Math.max(300, Number(this.getSettings()?.maxSessionReplyChars) || 3500)

    for (const chat of chats) {
      if (!chat.notifications?.sessionCompleted) continue
      if (!this.#canDeliver(chat)) continue
      const token = this.store.getDecryptedToken(chat.chatId)
      if (!token) continue

      let title = payload.sessionTitle || sessionId
      let model = ""
      let previewRaw = ""

      const cached = this.latestAssistantBySession.get(sessionId)
      if (cached && Date.now() - cached.ts < 120_000) {
        previewRaw = cached.text
        model = cached.model
      }

      try {
        const detail = await this.engine.getSession(token, sessionId, { limit: 10 })
        if (detail?.session) {
          title = detail.session.title || title
          model = detail.session.model || model
        }
        if (!previewRaw && Array.isArray(detail?.messages)) {
          for (let i = detail.messages.length - 1; i >= 0; i--) {
            const m = detail.messages[i]
            if (m.role === "assistant" && m.content?.trim()) {
              previewRaw = m.content
              model = m.model || model
              break
            }
          }
        }
      } catch (err) {
        if (err instanceof EngineApiError && err.statusCode === 401) {
          await this.handleUnauthorizedChat(chat, 401)
          continue
        }
      }

      const preview = previewRaw ? markdownToTelegramHtml(truncate(previewRaw, maxChars)) : ""
      const msgKey = status === "error" ? "alert.sessionError" : "alert.sessionDone"
      const text = t(chat.lang, msgKey, {
        title: escapeHtml(title),
        model: escapeHtml(model || "auto"),
        status: escapeHtml(status),
        preview,
      })
      const replyMarkup = {
        inline_keyboard: [
          [
            { text: chat.lang === "en" ? "💬 Open Session" : "💬 Открыть", callback_data: this.codec.encode("ss_open", sessionId) },
            { text: t(chat.lang, "sessions.btn.history"), callback_data: this.codec.encode("ss_hist", sessionId, "0") },
            { text: t(chat.lang, "sessions.btn.continue"), callback_data: this.codec.encode("ss_cont", sessionId) },
          ],
        ],
      }
      await this.telegram.sendMessage(chat.chatId, text, { replyMarkup }).catch(() => {})
    }
  }

  async #handleSessionQuestion(event, payload) {
    const question = payload.question
    if (!question?.id || !event.userId) return
    const chats = this.store.getChatsByUserId(event.userId)
    if (chats.length === 0) return

    const firstQ = Array.isArray(question.questions) ? question.questions[0] : null
    if (!firstQ) return
    const sessionId = String(event.sessionId || question.sessionId || "")

    const refs = []
    for (const chat of chats) {
      if (!chat.notifications?.sessionQuestions) continue
      if (!this.#canDeliver(chat)) continue

      const { text, replyMarkup } = this.renderQuestionCard(chat.lang, sessionId, question, [])
      const sent = await this.telegram.sendMessage(chat.chatId, text, { replyMarkup }).catch(() => null)
      if (sent?.message_id) {
        refs.push({ chatId: chat.chatId, messageId: sent.message_id, sessionId, question })
      }
    }
    if (refs.length > 0) {
      this.questionMessages.set(String(question.id), refs)
      if (this.questionMessages.size > 200) {
        const oldest = this.questionMessages.keys().next().value
        if (oldest !== undefined) this.questionMessages.delete(oldest)
      }
    }
  }

  renderQuestionCard(lang, sessionId, question, selectedIndices = []) {
    const firstQ = question.questions?.[0] || {}
    const title = question.title ? `\n<b>${escapeHtml(question.title)}</b>` : ""
    const lines = [t(lang, "question.title") + title, "", escapeHtml(firstQ.question || "")]
    const rows = []
    const options = Array.isArray(firstQ.options) ? firstQ.options : []
    options.forEach((opt, idx) => {
      const picked = selectedIndices.includes(idx)
      const prefix = firstQ.multiSelect ? (picked ? "☑️ " : "⬜ ") : "• "
      if (opt.description) {
        lines.push(`${prefix}<b>${escapeHtml(opt.label)}</b> — <i>${escapeHtml(opt.description)}</i>`)
      }
      rows.push([
        {
          text: `${firstQ.multiSelect ? (picked ? "☑️ " : "⬜ ") : ""}${truncate(opt.label, 48)}`,
          callback_data: this.codec.encode("qa_opt", sessionId, question.id, String(idx)),
        },
      ])
    })

    const actionRow = []
    if (firstQ.multiSelect && selectedIndices.length > 0) {
      actionRow.push({
        text: t(lang, "question.btn.submitMulti", { count: selectedIndices.length }),
        callback_data: this.codec.encode("qa_sub", sessionId, question.id),
      })
    }
    if (firstQ.allowCustom !== false) {
      actionRow.push({
        text: t(lang, "question.btn.custom"),
        callback_data: this.codec.encode("qa_cus", sessionId, question.id),
      })
    }
    actionRow.push({
      text: t(lang, "common.cancel"),
      callback_data: this.codec.encode("qa_can", sessionId, question.id),
    })
    rows.push(actionRow)
    return { text: lines.join("\n"), replyMarkup: { inline_keyboard: rows } }
  }

  async #handleSessionQuestionResolved(payload) {
    const qid = String(payload.questionId || "")
    const refs = this.questionMessages.get(qid)
    if (!refs) return
    this.questionMessages.delete(qid)

    for (const ref of refs) {
      const chat = this.store.getChat(ref.chatId)
      const lang = chat?.lang || "ru"
      const statusText = payload.cancelled
        ? t(lang, "question.cancelled")
        : t(lang, "question.answered", { answer: "OK" })
      await this.telegram.editMessageText(ref.chatId, ref.messageId, statusText).catch(() => {})
    }
  }

  async #handlePcApprovalRequested(event, payload) {
    const approval = payload.approval
    if (!approval?.id || !event.userId) return
    const chats = this.store.getChatsByUserId(event.userId)
    if (chats.length === 0) return

    const refs = []
    for (const chat of chats) {
      if (!chat.notifications?.sessionApprovals) continue
      if (!this.#canDeliver(chat, { bypassQuiet: true })) continue

      const text = t(chat.lang, "pc.approvalCard", {
        toolName: escapeHtml(approval.toolName || "unknown"),
        risk: escapeHtml(approval.riskLevel || "medium"),
        reason: escapeHtml(truncate(approval.reason || "—", 300)),
        args: escapeHtml(truncate(JSON.stringify(approval.args || {}, null, 2), 900)),
      })
      const replyMarkup = {
        inline_keyboard: [
          [
            { text: t(chat.lang, "pc.btn.approve"), callback_data: this.codec.encode("ap_ok", approval.id) },
            { text: t(chat.lang, "pc.btn.deny"), callback_data: this.codec.encode("ap_no", approval.id) },
          ],
        ],
      }
      const sent = await this.telegram.sendMessage(chat.chatId, text, { replyMarkup }).catch(() => null)
      if (sent?.message_id) {
        refs.push({ chatId: chat.chatId, messageId: sent.message_id, approval })
      }
    }
    if (refs.length > 0) {
      this.approvalMessages.set(String(approval.id), refs)
      if (this.approvalMessages.size > 200) {
        const oldest = this.approvalMessages.keys().next().value
        if (oldest !== undefined) this.approvalMessages.delete(oldest)
      }
    }
  }

  async #handlePcApprovalResolved(payload) {
    const approval = payload.approval
    if (!approval?.id) return
    const refs = this.approvalMessages.get(String(approval.id))
    if (!refs) return
    this.approvalMessages.delete(String(approval.id))

    const approved = payload.status === "approved" || approval.status === "approved"
    for (const ref of refs) {
      const chat = this.store.getChat(ref.chatId)
      const lang = chat?.lang || "ru"
      const text = t(lang, approved ? "pc.approvedDone" : "pc.deniedDone", {
        id: escapeHtml(approval.id),
      })
      await this.telegram.editMessageText(ref.chatId, ref.messageId, text).catch(() => {})
    }
  }

  async #handlePcBridgeStatus(event, payload) {
    if (!event.userId) return
    const chats = this.store.getChatsByUserId(event.userId)
    for (const chat of chats) {
      if (!chat.notifications?.pcBridgeStatus) continue
      if (!this.#canDeliver(chat)) continue
      if (this.#shouldThrottle(chat.chatId, "pcb", chat.notifications.minNotifyIntervalSec)) continue
      const state = payload.online
        ? chat.lang === "en"
          ? "🟢 Online"
          : "🟢 В сети"
        : chat.lang === "en"
          ? "⚫ Offline"
          : "⚫ Не в сети"
      await this.telegram.sendMessage(chat.chatId, t(chat.lang, "alert.pcBridge", { state })).catch(() => {})
    }
  }

  async #handleProxyUpdated(event, payload) {
    const proxy = payload.proxy
    if (!proxy || (payload.action !== "updated" && payload.action !== "created")) return
    const chats = this.store.getAllChats()
    for (const chat of chats) {
      if (!chat.notifications?.proxyAlerts) continue
      if (!this.#canDeliver(chat)) continue
      const visible =
        chat.role === "admin" || (event.userId && String(event.userId) === chat.userId)
      if (!visible) continue
      if (proxy.healthStatus === "healthy") continue
      if (this.#shouldThrottle(chat.chatId, `px:${proxy.id}:${proxy.healthStatus}`, chat.notifications.minNotifyIntervalSec)) {
        continue
      }
      const msg = t(chat.lang, "alert.proxy", {
        name: escapeHtml(proxy.name || proxy.id),
        status: healthBadge(proxy.healthStatus, chat.lang),
        latency: Number(proxy.latencyMs) || 0,
      })
      await this.telegram.sendMessage(chat.chatId, msg).catch(() => {})
    }
  }

  async #handlePluginsUpdated(payload) {
    if (payload.action !== "auto_updated" && payload.action !== "plugin_updated") return
    const chats = this.store.getAllChats().filter((c) => c.role === "admin")
    for (const chat of chats) {
      if (!chat.notifications?.serverEvents) continue
      if (!this.#canDeliver(chat)) continue
      const msg = t(chat.lang, "alert.pluginUpdated", {
        name: escapeHtml(payload.name || payload.pluginId || "plugin"),
        prev: escapeHtml(payload.previousVersion || "?"),
        next: escapeHtml(payload.newVersion || "?"),
      })
      await this.telegram.sendMessage(chat.chatId, msg).catch(() => {})
    }
  }

  async handleUnauthorizedChat(chat, statusCode = 401) {
    const existed = await this.store.unlinkChat(chat.chatId)
    if (existed && this.telegram.hasToken()) {
      await this.telegram
        .sendMessage(chat.chatId, t(chat.lang, "common.tokenExpired", { status: statusCode }))
        .catch(() => {})
    }
  }

  /**
   * Periodic background quota & token health sync across linked chats.
   * Deduplicates calls by `userId` and prioritizes an admin token when available.
   */
  async runPeriodicQuotaSync() {
    if (this.syncRunning) return { checkedUsers: 0, accountsObserved: 0 }
    const chats = this.store.getAllChats()
    if (chats.length === 0) return { checkedUsers: 0, accountsObserved: 0 }

    this.syncRunning = true
    let checkedUsers = 0
    let accountsObserved = 0
    try {
      const byUser = new Map()
      for (const chat of chats) {
        if (!byUser.has(chat.userId)) byUser.set(chat.userId, chat)
      }

      // Admin poll first if any admin is linked — covers all accounts in 1 request
      const adminChat = chats.find((c) => c.role === "admin")
      const seenAccounts = new Map()
      const pollUsers = adminChat ? [adminChat] : Array.from(byUser.values())

      for (const chat of pollUsers) {
        const token = this.store.getDecryptedToken(chat.chatId)
        if (!token) continue
        checkedUsers += 1
        try {
          const res = await this.engine.listAccounts(token)
          const list = Array.isArray(res?.accounts) ? res.accounts : []
          for (const acc of list) {
            if (acc?.id) seenAccounts.set(acc.id, acc)
          }
        } catch (err) {
          if (err instanceof EngineApiError && (err.statusCode === 401 || err.statusCode === 403)) {
            await this.handleUnauthorizedChat(chat, err.statusCode)
          }
        }
      }

      // Also verify tokens of remaining users if an admin single-polled
      if (adminChat) {
        for (const chat of byUser.values()) {
          if (chat.userId === adminChat.userId) continue
          const token = this.store.getDecryptedToken(chat.chatId)
          if (!token) continue
          try {
            await this.engine.getMe(token)
          } catch (err) {
            if (err instanceof EngineApiError && (err.statusCode === 401 || err.statusCode === 403)) {
              await this.handleUnauthorizedChat(chat, err.statusCode)
            }
          }
        }
      }

      for (const acc of seenAccounts.values()) {
        accountsObserved += 1
        await this.#processObservedAccount(acc, "sync")
      }
    } finally {
      this.syncRunning = false
    }
    return { checkedUsers, accountsObserved }
  }

  /**
   * Computes a concise fingerprint of an account for quick comparisons.
   */
  static computeFingerprint(account) {
    const snap = extractAccountSnapshot(account)
    if (!snap) return ""
    return createHash("sha256").update(JSON.stringify(snap)).digest("hex").slice(0, 12)
  }
}
