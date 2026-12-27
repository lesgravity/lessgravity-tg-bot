/**
 * Real-time notification dispatcher & periodic quota/update sweep coordinator.
 * Supports all 25 Lessgravity notification event types across 5 categories
 * (Accounts & Quotas, Agent & Sessions, PC Bridge & Files, Network & Gateway, System & Updates),
 * enforcing Engine RBAC visibility, shared-account masking, quiet hours, timed mute,
 * low-quota/balance hysteresis, and anti-spam rate limiting per Telegram chat.
 */
import { createHash } from "node:crypto"
import {
  escapeHtml,
  formatResetEta,
  healthBadge,
  markdownToTelegramHtml,
  renderProgressBar,
  truncate,
  truncateMarkdown,
} from "./format.mjs"
import { t } from "./i18n.mjs"
import { EngineApiError } from "./engine-client.mjs"
import { extractAccountSnapshot, ProxyHealthTracker } from "./quota-tracker.mjs"

const UPDATE_CHECK_INTERVAL_MS = 15 * 60_000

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
  constructor({ store, telegram, engine, quotaTracker, proxyTracker, codec, getSettings, log = () => {} }) {
    this.store = store
    this.telegram = telegram
    this.engine = engine
    this.quotaTracker = quotaTracker
    this.proxyTracker = proxyTracker || new ProxyHealthTracker()
    this.codec = codec
    this.getSettings = getSettings
    this.log = log

    this.rateLimits = new Map() // `${chatId}:${key}` -> timestamp ms
    this.lowAlertState = new Map() // `${chatId}:${accountId}:${windowKey}` -> boolean
    this.lowBalanceAlertState = new Map() // `${chatId}:${accountId}` -> boolean
    this.activeSessionRuns = new Set() // sessionId
    this.latestAssistantBySession = new Map() // sessionId -> { text, model, ts }
    this.lastActivityBySession = new Map() // sessionId -> ISO timestamp of real message/run activity
    this.questionMessages = new Map() // questionId -> [{ chatId, messageId, sessionId, question }]
    this.approvalMessages = new Map() // approvalId -> [{ chatId, messageId, approval }]
    this.notifiedCompletedPlans = new Set() // `${sessionId}:${title}:${stepsCount}`
    this.prevPcOnlineByUser = new Map() // userId -> boolean
    this.notifiedUpdateKeys = new Set() // `engine:2.55` | `desktop:2.55`
    this.proxiesSeeded = false
    this.lastUpdateCheckAt = 0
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

  #sessionOpenMarkup(lang, sessionId) {
    if (!sessionId) return undefined
    return {
      inline_keyboard: [
        [
          {
            text: lang === "en" ? "💬 Open Session" : "💬 Открыть сессию",
            callback_data: this.codec.encode("ss_open", sessionId),
          },
        ],
      ],
    }
  }

  recordSessionActivity(sessionId, iso = new Date().toISOString()) {
    const sid = String(sessionId || "")
    if (!sid) return
    const nextMs = Date.parse(iso)
    if (!Number.isFinite(nextMs)) return
    const prevIso = this.lastActivityBySession.get(sid)
    const prevMs = prevIso ? Date.parse(prevIso) : 0
    if (nextMs >= prevMs) {
      this.lastActivityBySession.set(sid, new Date(nextMs).toISOString())
      if (this.lastActivityBySession.size > 1000) {
        const oldest = this.lastActivityBySession.keys().next().value
        if (oldest !== undefined) this.lastActivityBySession.delete(oldest)
      }
    }
  }

  getSessionLastActivity(sessionId) {
    return this.lastActivityBySession.get(String(sessionId || "")) || null
  }

  async observeAccount(account, action = "updated", opts = {}) {
    await this.#processObservedAccount(account, action, opts)
  }

  async handleEvent(event) {
    if (!event || !event.type) return
    const type = String(event.type)
    const payload = event.payload && typeof event.payload === "object" ? event.payload : {}

    try {
      if (type === "account.updated") {
        if (payload.action === "deleted" && payload.accountId) {
          await this.#handleAccountDeleted(String(payload.accountId), event.userId)
          return
        }
        if (payload.account) {
          await this.#processObservedAccount(payload.account, String(payload.action || "updated"), {
            modelId: typeof payload.modelId === "string" ? payload.modelId : undefined,
          })
        }
        return
      }

      if (type === "session.message") {
        const msg = payload.message
        if (event.sessionId) {
          this.recordSessionActivity(event.sessionId, msg?.createdAt || event.timestamp || new Date().toISOString())
        }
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

      if (type === "session.updated" && payload.action === "context_compacted") {
        await this.#handleSessionContextCompacted(event, payload)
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

      if (type === "session.plan") {
        await this.#handleSessionPlan(event, payload)
        return
      }

      if (type === "session.subagent") {
        await this.#handleSessionSubagent(event, payload)
        return
      }

      if (type === "session.terminal") {
        await this.#handleSessionTerminal(event, payload)
        return
      }

      if (type === "automation.triggered") {
        await this.#handleAutomationTriggered(event, payload)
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

      if (type === "followg.synced") {
        await this.#handleFollowgSynced(event, payload)
        return
      }

      if (type === "session.git") {
        await this.#handleSessionGit(event, payload)
        return
      }

      if (type === "proxy.updated") {
        await this.#handleProxyUpdated(event, payload)
        return
      }

      if (type === "request.logged") {
        await this.#handleRequestLogged(event, payload)
        return
      }

      if (type === "routes.updated") {
        await this.#handleRoutesUpdated(event, payload)
        return
      }

      if (type === "plugins.updated") {
        await this.#handlePluginsUpdated(event, payload)
        return
      }

      if (type === "harnesses.updated") {
        await this.#handleHarnessesUpdated(event, payload)
      }
    } catch (err) {
      this.log("warn", `Notification event '${type}' error: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  async #handleAccountDeleted(accountId, eventUserId) {
    const removed = this.quotaTracker.removeAccount(accountId)
    this.store.saveQuotaSnapshots(this.quotaTracker.exportSnapshots())
    for (const key of Array.from(this.lowAlertState.keys())) {
      if (key.includes(`:${accountId}:`)) this.lowAlertState.delete(key)
    }
    for (const key of Array.from(this.lowBalanceAlertState.keys())) {
      if (key.endsWith(`:${accountId}`)) this.lowBalanceAlertState.delete(key)
    }
    if (!removed?.snapshot) return

    const snap = removed.snapshot
    const pseudoAcc = {
      ...snap,
      ownerUserId: snap.ownerUserId ?? (eventUserId ? String(eventUserId) : null),
    }
    for (const chat of this.store.getAllChats()) {
      if (!chat.notifications?.accountAddedOrRemoved) continue
      if (!canChatSeeAccount(chat, pseudoAcc)) continue
      if (!this.#passesProviderFilter(chat, snap.provider)) continue
      if (!this.#canDeliver(chat)) continue
      const masked = maskAccountForChat(chat, pseudoAcc)
      const msg = t(chat.lang, "alert.accountRemoved", {
        label: escapeHtml(masked.label || masked.provider),
        provider: escapeHtml(snap.provider.toUpperCase()),
      })
      await this.telegram.sendMessage(chat.chatId, msg).catch(() => {})
    }
  }

  async #processObservedAccount(account, action = "updated", opts = {}) {
    const { snapshot, changes } = this.quotaTracker.observe(account, action, opts)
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
        if (ch.type === "account_created" && prefs.accountAddedOrRemoved) {
          const msg = t(chat.lang, "alert.accountAdded", { label, provider })
          await this.telegram.sendMessage(chat.chatId, msg, { replyMarkup }).catch(() => {})
          continue
        }

        if (ch.type === "quota_restored" && prefs.accountQuotaRestored) {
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

        if (ch.type === "quota_depleted" && prefs.accountQuotaDepleted) {
          this.lowAlertState.set(`${chat.chatId}:${snapshot.id}:${ch.windowKey}`, true)
          const resetEta = ch.resetAt ? formatResetEta(ch.resetAt, chat.lang) : ""
          const errMsg = masked.lastError ? `\n⚠️ <i>${escapeHtml(truncate(masked.lastError, 180))}</i>` : ""
          const windowTitle = ch.modelId ? `${ch.windowLabel} (${ch.modelId})` : ch.windowLabel
          const msg = t(chat.lang, "alert.quotaDepleted", {
            label,
            provider,
            window: escapeHtml(windowTitle),
            before: ch.beforePct,
            resetLine: resetEta ? `⏱ ${escapeHtml(resetEta)}` : "",
            errorLine: errMsg,
          })
          await this.telegram.sendMessage(chat.chatId, msg, { replyMarkup }).catch(() => {})
          continue
        }

        if (ch.type === "quota_changed" && prefs.accountQuotaChanged) {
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

        if (ch.type === "health_changed" && prefs.accountHealthChanged) {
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

        if (ch.type === "model_unavailable" && prefs.accountHealthChanged) {
          if (!this.#shouldThrottle(chat.chatId, `munav:${snapshot.id}:${ch.modelId}`, Math.max(60, prefs.minNotifyIntervalSec))) {
            const msg = t(chat.lang, "alert.modelUnavailable", {
              label,
              provider,
              model: escapeHtml(ch.modelId),
            })
            await this.telegram.sendMessage(chat.chatId, msg, { replyMarkup }).catch(() => {})
          }
          continue
        }

        if (ch.type === "balance_changed" && masked.billing && prefs.accountBalanceChanged) {
          const balKey = `${chat.chatId}:${snapshot.id}`
          const lowThr = Math.max(0, Number(prefs.balanceLowThresholdUsd) || 0)
          const crossedLow =
            lowThr > 0 && ch.afterBalance <= lowThr && !this.lowBalanceAlertState.get(balKey)
          if (crossedLow) {
            this.lowBalanceAlertState.set(balKey, true)
          } else if (lowThr > 0 && ch.afterBalance > lowThr * 1.1) {
            this.lowBalanceAlertState.delete(balKey)
          }

          if (crossedLow || !this.#shouldThrottle(chat.chatId, `bal:${snapshot.id}`, prefs.minNotifyIntervalSec)) {
            const msg = t(chat.lang, crossedLow ? "alert.balanceLow" : "alert.balanceChanged", {
              label,
              provider,
              before: ch.beforeBalance,
              after: ch.afterBalance,
              currency: escapeHtml(ch.currency),
              threshold: lowThr,
            })
            await this.telegram.sendMessage(chat.chatId, msg, { replyMarkup }).catch(() => {})
          }
        }
      }

      // 2. Per-user low quota threshold hysteresis
      if (prefs.accountQuotaLow && !snapshot.isPayg && snapshot.enabled) {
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
    const reason = String(payload.reason || "")
    if (!sessionId || !userId) return

    if (status === "running" || reason === "completed" || status === "error") {
      this.recordSessionActivity(sessionId, event.timestamp || new Date().toISOString())
    }

    if (status === "running") {
      this.activeSessionRuns.add(sessionId)
      return
    }

    const wasRunning = this.activeSessionRuns.delete(sessionId)
    const isError = status === "error"
    const isCompleted = status === "idle" && (reason === "completed" || (wasRunning && reason !== "stopped"))
    if (!isError && !isCompleted) return

    const chats = this.store.getChatsByUserId(userId)
    if (chats.length === 0) return

    const maxChars = Math.max(300, Number(this.getSettings()?.maxSessionReplyChars) || 3500)
    const durMs = typeof payload.durationMs === "number" ? payload.durationMs : 0

    for (const chat of chats) {
      if (isError && !chat.notifications?.sessionError) continue
      if (isCompleted && !chat.notifications?.sessionCompleted) continue
      if (!this.#canDeliver(chat)) continue
      const token = this.store.getDecryptedToken(chat.chatId)
      if (!token) continue

      let title = payload.sessionTitle || sessionId
      let model = ""
      let previewRaw = isError && typeof payload.error === "string" ? payload.error : ""

      const cached = this.latestAssistantBySession.get(sessionId)
      if (!previewRaw && cached && Date.now() - cached.ts < 120_000) {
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

      const durText = durMs >= 1000 ? ` · ${(durMs / 1000).toFixed(1)}${chat.lang === "en" ? "s" : "с"}` : ""
      const preview = previewRaw ? markdownToTelegramHtml(truncateMarkdown(previewRaw, maxChars)) : ""
      const msgKey = isError ? "alert.sessionError" : "alert.sessionDone"
      const text = t(chat.lang, msgKey, {
        title: escapeHtml(title),
        model: `${escapeHtml(model || "auto")}${durText}`,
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

  async #handleSessionContextCompacted(event, payload) {
    if (!event.userId) return
    const sessionId = String(event.sessionId || payload.session?.id || "")
    const title = payload.session?.title || sessionId || "Session"
    const ctx = payload.context || {}
    const fillPct =
      typeof ctx.fillPct === "number"
        ? Math.round(ctx.fillPct * 100)
        : typeof ctx.usedPct === "number"
          ? Math.round(ctx.usedPct)
          : null

    for (const chat of this.store.getChatsByUserId(event.userId)) {
      if (!chat.notifications?.sessionContextCompacted) continue
      if (!this.#canDeliver(chat)) continue
      const msg = t(chat.lang, "alert.contextCompacted", {
        title: escapeHtml(title),
        fillLine:
          fillPct !== null
            ? `\n📊 ${chat.lang === "en" ? "Fill" : "Заполнение"}: <b>${fillPct}%</b>`
            : "",
      })
      await this.telegram
        .sendMessage(chat.chatId, msg, { replyMarkup: this.#sessionOpenMarkup(chat.lang, sessionId) })
        .catch(() => {})
    }
  }

  async #handleSessionPlan(event, payload) {
    if (!event.userId) return
    const plan = payload.plan || {}
    const steps = Array.isArray(plan.steps) ? plan.steps : []
    if (steps.length === 0 || !steps.every((s) => s.status === "done")) return

    const sessionId = String(event.sessionId || "")
    const fp = `${sessionId}:${plan.title || ""}:${steps.length}`
    if (this.notifiedCompletedPlans.has(fp)) return
    this.notifiedCompletedPlans.add(fp)
    if (this.notifiedCompletedPlans.size > 300) {
      const oldest = this.notifiedCompletedPlans.values().next().value
      if (oldest !== undefined) this.notifiedCompletedPlans.delete(oldest)
    }

    for (const chat of this.store.getChatsByUserId(event.userId)) {
      if (!chat.notifications?.sessionPlanCompleted) continue
      if (!this.#canDeliver(chat)) continue
      const msg = t(chat.lang, "alert.planCompleted", {
        title: escapeHtml(plan.title || (chat.lang === "en" ? "Execution Plan" : "План выполнения")),
        done: steps.length,
        total: steps.length,
      })
      await this.telegram
        .sendMessage(chat.chatId, msg, { replyMarkup: this.#sessionOpenMarkup(chat.lang, sessionId) })
        .catch(() => {})
    }
  }

  async #handleSessionSubagent(event, payload) {
    if (!event.userId) return
    const status = String(payload.status || "")
    if (status !== "completed" && status !== "error") return

    const sessionId = String(event.sessionId || "")
    const name = String(payload.role || payload.agent || "Subagent")
    const durMs = typeof payload.durationMs === "number" ? payload.durationMs : 0
    const detailText =
      status === "error"
        ? typeof payload.error === "string"
          ? truncate(payload.error, 260)
          : ""
        : typeof payload.reportPreview === "string"
          ? truncate(payload.reportPreview, 260)
          : ""

    for (const chat of this.store.getChatsByUserId(event.userId)) {
      if (!chat.notifications?.sessionSubagent) continue
      if (!this.#canDeliver(chat)) continue
      const durStr = durMs >= 1000 ? `${(durMs / 1000).toFixed(1)}${chat.lang === "en" ? "s" : "с"}` : ""
      const metaLine = [payload.model ? `<code>${escapeHtml(payload.model)}</code>` : "", durStr].filter(Boolean).join(" · ")
      const msg = t(chat.lang, status === "error" ? "alert.subagentError" : "alert.subagentDone", {
        name: escapeHtml(name),
        metaLine: metaLine ? `\n${metaLine}` : "",
        detailLine: detailText ? `\n${markdownToTelegramHtml(truncateMarkdown(detailText, 260))}` : "",
      })
      await this.telegram
        .sendMessage(chat.chatId, msg, { replyMarkup: this.#sessionOpenMarkup(chat.lang, sessionId) })
        .catch(() => {})
    }
  }

  async #handleSessionTerminal(event, payload) {
    if (!event.userId) return
    const term = payload.terminal || {}
    const action = String(payload.action || term.status || "")
    if ((action !== "exited" && action !== "closed") || typeof term.exitCode !== "number" || term.exitCode === 0) {
      return
    }
    const sessionId = String(event.sessionId || "")
    for (const chat of this.store.getChatsByUserId(event.userId)) {
      if (!chat.notifications?.sessionTerminalExited) continue
      if (!this.#canDeliver(chat)) continue
      const msg = t(chat.lang, "alert.terminalExited", {
        exitCode: term.exitCode,
        name: escapeHtml(term.name || term.id || "terminal"),
        target: term.target === "pc" ? "PC" : "Sandbox",
      })
      await this.telegram
        .sendMessage(chat.chatId, msg, { replyMarkup: this.#sessionOpenMarkup(chat.lang, sessionId) })
        .catch(() => {})
    }
  }

  async #handleAutomationTriggered(event, payload) {
    if (!event.userId) return
    const sessionId = String(event.sessionId || payload.sessionId || "")
    const trigObj = payload.trigger && typeof payload.trigger === "object" ? payload.trigger : {}
    const kind = String(payload.triggerKind || trigObj.kind || "delay")
    const customLabel = String(payload.triggerLabel || trigObj.label || "").trim()
    const cronExpr = String(payload.cronExpr || trigObj.cronExpr || "").trim()
    const preview = String(payload.promptPreview || payload.contentPreview || "").trim()
    const sessionTitle = String(payload.sessionTitle || "").trim()

    for (const chat of this.store.getChatsByUserId(event.userId)) {
      if (!chat.notifications?.automationTriggered) continue
      if (!this.#canDeliver(chat)) continue
      const kindTitle =
        customLabel ||
        (kind === "quota_reset"
          ? chat.lang === "en"
            ? "Quota recovered"
            : "Квота обновилась"
          : kind === "cron"
            ? `Cron${cronExpr ? ` (${cronExpr})` : ""}`
            : kind === "pc_online"
              ? chat.lang === "en"
                ? "PC online"
                : "ПК в сети"
              : kind === "session_idle"
                ? chat.lang === "en"
                  ? "Session idle"
                  : "Сессия завершена"
                : chat.lang === "en"
                  ? "Timer"
                  : "Таймер")
      const msg = t(chat.lang, "alert.automationTriggered", {
        trigger: escapeHtml(kindTitle),
        sessionLine: sessionTitle ? `\n💬 <b>${escapeHtml(sessionTitle)}</b>` : "",
        previewLine: preview ? `\n<i>${escapeHtml(truncate(preview, 220))}</i>` : "",
      })
      await this.telegram
        .sendMessage(chat.chatId, msg, { replyMarkup: this.#sessionOpenMarkup(chat.lang, sessionId) })
        .catch(() => {})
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
      if (!chat.notifications?.sessionQuestion) continue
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
    const approval = payload.approval || (payload.id ? payload : null)
    if (!approval?.id || !event.userId) return
    const chats = this.store.getChatsByUserId(event.userId)
    if (chats.length === 0) return

    const refs = []
    for (const chat of chats) {
      if (!chat.notifications?.pcApprovalRequested) continue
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
    const approvalId = String(approval?.id || payload.approvalId || "")
    if (!approvalId) return
    const refs = this.approvalMessages.get(approvalId)
    if (!refs) return
    this.approvalMessages.delete(approvalId)

    const approved = payload.status === "approved" || approval?.status === "approved"
    for (const ref of refs) {
      const chat = this.store.getChat(ref.chatId)
      const lang = chat?.lang || "ru"
      const text = t(lang, approved ? "pc.approvedDone" : "pc.deniedDone", {
        id: escapeHtml(approvalId),
      })
      await this.telegram.editMessageText(ref.chatId, ref.messageId, text).catch(() => {})
    }
  }

  async #handlePcBridgeStatus(event, payload) {
    if (!event.userId) return
    const uid = String(event.userId)
    const nextOnline = Boolean(payload.online)
    const prevOnline = this.prevPcOnlineByUser.get(uid)
    this.prevPcOnlineByUser.set(uid, nextOnline)
    if (prevOnline !== undefined && prevOnline === nextOnline) return

    const host =
      payload.client?.hostname ||
      (Array.isArray(payload.clients) && payload.clients[0]?.hostname) ||
      payload.hostname ||
      ""

    const chats = this.store.getChatsByUserId(uid)
    for (const chat of chats) {
      if (!chat.notifications?.pcBridgeStatus) continue
      if (!this.#canDeliver(chat)) continue
      if (this.#shouldThrottle(chat.chatId, `pcb:${nextOnline ? "1" : "0"}`, Math.min(10, chat.notifications.minNotifyIntervalSec))) {
        continue
      }
      const state = nextOnline
        ? chat.lang === "en"
          ? "🟢 Online"
          : "🟢 В сети"
        : chat.lang === "en"
          ? "⚫ Offline"
          : "⚫ Не в сети"
      await this.telegram
        .sendMessage(
          chat.chatId,
          t(chat.lang, "alert.pcBridge", {
            state,
            hostLine: host ? `\n💻 <code>${escapeHtml(host)}</code>` : "",
          })
        )
        .catch(() => {})
    }
  }

  async #handleFollowgSynced(event, payload) {
    if (!event.userId || payload.manual || !payload.pcOnline) return
    const toPc = Array.isArray(payload.syncedToPc) ? payload.syncedToPc : []
    const toSb = Array.isArray(payload.syncedToSandbox) ? payload.syncedToSandbox : []
    const deleted = Array.isArray(payload.deletedEverywhere) ? payload.deletedEverywhere : []
    if (toPc.length + toSb.length + deleted.length === 0) return

    const sessionId = String(event.sessionId || "")
    for (const chat of this.store.getChatsByUserId(event.userId)) {
      if (!chat.notifications?.followgSynced) continue
      if (!this.#canDeliver(chat)) continue
      if (this.#shouldThrottle(chat.chatId, `fg:${sessionId}`, chat.notifications.minNotifyIntervalSec)) continue
      const parts = []
      if (toPc.length > 0) {
        parts.push(`${chat.lang === "en" ? "to PC" : "на ПК"}: ${toPc.length === 1 ? toPc[0] : toPc.length}`)
      }
      if (toSb.length > 0) {
        parts.push(`${chat.lang === "en" ? "from PC" : "с ПК"}: ${toSb.length === 1 ? toSb[0] : toSb.length}`)
      }
      if (deleted.length > 0) {
        parts.push(`${chat.lang === "en" ? "deleted" : "удалено"}: ${deleted.length === 1 ? deleted[0] : deleted.length}`)
      }
      const msg = t(chat.lang, "alert.followgSynced", { details: escapeHtml(parts.join(" · ")) })
      await this.telegram
        .sendMessage(chat.chatId, msg, { replyMarkup: this.#sessionOpenMarkup(chat.lang, sessionId) })
        .catch(() => {})
    }
  }

  async #handleSessionGit(event, payload) {
    if (!event.userId) return
    const action = String(payload.action || "")
    const labels = {
      commit: ["Git-коммит создан", "Git commit created"],
      push: ["Git push выполнен", "Git push completed"],
      pull: ["Git pull выполнен", "Git pull completed"],
      sync: ["Git-репозиторий синхронизирован", "Git repository synced"],
      attached: ["Git-репозиторий подключён", "Git repository attached"],
      detached: ["Git-репозиторий отключён", "Git repository detached"],
    }
    const pair = labels[action]
    if (!pair) return

    const sessionId = String(event.sessionId || "")
    const mount = typeof payload.mountPath === "string" && payload.mountPath !== "." ? payload.mountPath : ""
    const hash = typeof payload.hash === "string" ? payload.hash : ""
    const detail = [mount, hash ? `#${hash}` : ""].filter(Boolean).join(" · ")

    for (const chat of this.store.getChatsByUserId(event.userId)) {
      if (!chat.notifications?.gitEvents) continue
      if (!this.#canDeliver(chat)) continue
      const msg = t(chat.lang, "alert.gitEvent", {
        actionTitle: escapeHtml(chat.lang === "en" ? pair[1] : pair[0]),
        detailLine: detail ? `\n<code>${escapeHtml(detail)}</code>` : "",
      })
      await this.telegram
        .sendMessage(chat.chatId, msg, { replyMarkup: this.#sessionOpenMarkup(chat.lang, sessionId) })
        .catch(() => {})
    }
  }

  async #handleProxyUpdated(event, payload) {
    const proxy = payload.proxy
    if (!proxy) return
    const transition = this.proxyTracker.observe(
      proxy,
      typeof payload.previousStatus === "string" ? payload.previousStatus : undefined
    )
    if (!transition) return

    const recovered = transition.toStatus === "healthy"
    const icon = recovered ? "🟢" : transition.toStatus === "blocked" ? "⛔" : "🟠"

    for (const chat of this.store.getAllChats()) {
      if (!chat.notifications?.proxyHealthChanged) continue
      if (!this.#canDeliver(chat)) continue
      const visible =
        chat.role === "admin" || (event.userId && String(event.userId) === chat.userId)
      if (!visible) continue
      if (this.#shouldThrottle(chat.chatId, `px:${transition.proxy.id}:${transition.toStatus}`, chat.notifications.minNotifyIntervalSec)) {
        continue
      }
      const errLine =
        !recovered && transition.proxy.lastError
          ? `\n⚠️ <i>${escapeHtml(truncate(transition.proxy.lastError, 180))}</i>`
          : ""
      const msg = t(chat.lang, recovered ? "alert.proxyRecovered" : "alert.proxy", {
        icon,
        name: escapeHtml(transition.proxy.name),
        fromStatus: healthBadge(transition.fromStatus, chat.lang),
        status: healthBadge(transition.toStatus, chat.lang),
        latency: transition.proxy.latencyMs,
        errorLine: errLine,
      })
      await this.telegram.sendMessage(chat.chatId, msg).catch(() => {})
    }
  }

  async #handleRequestLogged(event, payload) {
    const statusCode = Number(payload.statusCode || 0)
    if (statusCode < 400 || !event.userId) return
    const model = String(payload.resolvedModel || payload.requestedModel || "")
    const provider = String(payload.provider || "")
    const accLabel = String(payload.accountLabel || provider || "")

    for (const chat of this.store.getChatsByUserId(event.userId)) {
      if (!chat.notifications?.gatewayErrors) continue
      if (!this.#canDeliver(chat)) continue
      if (this.#shouldThrottle(chat.chatId, `gw:${statusCode}:${model}`, Math.max(20, chat.notifications.minNotifyIntervalSec))) {
        continue
      }
      const safeTarget = chat.role === "admin" ? accLabel : provider || "gateway"
      const msg = t(chat.lang, "alert.gatewayError", {
        statusCode,
        model: escapeHtml(model || "auto"),
        target: escapeHtml(safeTarget),
      })
      await this.telegram.sendMessage(chat.chatId, msg).catch(() => {})
    }
  }

  async #handleRoutesUpdated(event, payload) {
    const action = String(payload.action || "")
    if (action !== "upsert" && action !== "delete") return

    for (const chat of this.store.getAllChats()) {
      if (!chat.notifications?.routesUpdated) continue
      if (!this.#canDeliver(chat)) continue
      const visible =
        chat.role === "admin" || (event.userId && String(event.userId) === chat.userId)
      if (!visible) continue
      const msg = t(chat.lang, action === "delete" ? "alert.routeDeleted" : "alert.routeSaved")
      await this.telegram.sendMessage(chat.chatId, msg).catch(() => {})
    }
  }

  async #handlePluginsUpdated(event, payload) {
    const action = String(payload.action || "")
    const isUpdated = action === "auto_updated" || action === "plugin_updated"
    const isAvailable = action === "update_checked" && payload.updateAvailable === true
    if (!isUpdated && !isAvailable) return

    const name = String(payload.name || payload.pluginId || "plugin")
    for (const chat of this.store.getAllChats()) {
      if (!chat.notifications?.pluginUpdates) continue
      if (!this.#canDeliver(chat)) continue
      const visible =
        chat.role === "admin" || (event.userId && String(event.userId) === chat.userId)
      if (!visible) continue

      if (isAvailable) {
        const latest = String(payload.latestVersion || "")
        if (this.#shouldThrottle(chat.chatId, `plg_upd:${payload.pluginId || name}:${latest}`, 300)) continue
        const msg = t(chat.lang, "alert.pluginUpdateAvailable", {
          name: escapeHtml(name),
          latest: escapeHtml(latest || "new"),
        })
        await this.telegram.sendMessage(chat.chatId, msg).catch(() => {})
      } else {
        const msg = t(chat.lang, "alert.pluginUpdated", {
          name: escapeHtml(name),
          prev: escapeHtml(payload.previousVersion || "?"),
          next: escapeHtml(payload.newVersion || "?"),
        })
        await this.telegram.sendMessage(chat.chatId, msg).catch(() => {})
      }
    }
  }

  async #handleHarnessesUpdated(event, payload) {
    const action = String(payload.action || "")
    const hid = String(payload.harnessId || "")
    const isInstallOrUpdate = (action === "installed" || action === "updated") && Boolean(hid)
    const isErr = action === "error" && Boolean(hid)
    const isUpdatesChecked = action === "updates_checked" && Array.isArray(payload.updatesAvailable) && payload.updatesAvailable.length > 0
    if (!isInstallOrUpdate && !isErr && !isUpdatesChecked) return

    for (const chat of this.store.getAllChats()) {
      if (!chat.notifications?.harnessUpdates) continue
      if (!this.#canDeliver(chat)) continue
      const visible =
        chat.role === "admin" || (event.userId && String(event.userId) === chat.userId)
      if (!visible) continue

      if (isInstallOrUpdate) {
        const msg = t(chat.lang, action === "updated" ? "alert.harnessUpdated" : "alert.harnessInstalled", {
          name: escapeHtml(hid),
          version: escapeHtml(payload.version ? `v${payload.version}` : ""),
        })
        await this.telegram.sendMessage(chat.chatId, msg).catch(() => {})
      } else if (isErr) {
        const msg = t(chat.lang, "alert.harnessError", {
          name: escapeHtml(hid),
          error: escapeHtml(truncate(payload.error || "Unknown error", 200)),
        })
        await this.telegram.sendMessage(chat.chatId, msg).catch(() => {})
      } else if (isUpdatesChecked) {
        for (const u of payload.updatesAvailable) {
          if (!u?.id || !u?.latestVersion) continue
          if (this.#shouldThrottle(chat.chatId, `h_upd:${u.id}:${u.latestVersion}`, 300)) continue
          const msg = t(chat.lang, "alert.harnessUpdateAvailable", {
            name: escapeHtml(u.name || u.id),
            prev: escapeHtml(u.currentVersion || "?"),
            next: escapeHtml(u.latestVersion),
          })
          await this.telegram.sendMessage(chat.chatId, msg).catch(() => {})
        }
      }
    }
  }

  async checkAppAndServerUpdates(force = false) {
    const now = Date.now()
    if (!force && now - this.lastUpdateCheckAt < UPDATE_CHECK_INTERVAL_MS) return
    const chats = this.store.getAllChats()
    if (chats.length === 0) return

    const probeChat = chats.find((c) => c.role === "admin") || chats[0]
    const token = this.store.getDecryptedToken(probeChat.chatId)
    if (!token) return

    this.lastUpdateCheckAt = now
    try {
      const upd = await this.engine.getUpdatesStatus(token)
      if (!upd) return

      const alerts = []
      if (upd.serverUpdateAvailable && upd.latestEngine?.version) {
        const key = `engine:${upd.latestEngine.version}`
        if (!this.notifiedUpdateKeys.has(key)) {
          this.notifiedUpdateKeys.add(key)
          alerts.push({
            kind: "engine",
            current: upd.serverVersion || "?",
            latest: upd.latestEngine.version,
          })
        }
      }
      if (upd.clientUpdateAvailable && upd.latestDesktop?.version) {
        const key = `desktop:${upd.latestDesktop.version}`
        if (!this.notifiedUpdateKeys.has(key)) {
          this.notifiedUpdateKeys.add(key)
          alerts.push({
            kind: "desktop",
            current: upd.clientVersion || "?",
            latest: upd.latestDesktop.version,
          })
        }
      }
      if (alerts.length === 0) return

      for (const a of alerts) {
        for (const chat of chats) {
          if (!chat.notifications?.appAndServerUpdates) continue
          if (!this.#canDeliver(chat)) continue
          const msg = t(chat.lang, a.kind === "engine" ? "alert.serverUpdateAvailable" : "alert.clientUpdateAvailable", {
            current: escapeHtml(a.current),
            latest: escapeHtml(a.latest),
          })
          await this.telegram.sendMessage(chat.chatId, msg).catch(() => {})
        }
      }
    } catch {
      // non-fatal update check failure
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
   * Periodic background quota, proxy-baseline & update sync across linked chats.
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
          if (!this.proxiesSeeded) {
            const pxRes = await this.engine.listProxies(token).catch(() => null)
            if (Array.isArray(pxRes?.proxies)) {
              this.proxyTracker.seed(pxRes.proxies)
              this.proxiesSeeded = true
            }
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

      await this.checkAppAndServerUpdates(false)
    } finally {
      this.syncRunning = false
    }
    return { checkedUsers, accountsObserved }
  }

  static computeFingerprint(account) {
    const snap = extractAccountSnapshot(account)
    if (!snap) return ""
    return createHash("sha256").update(JSON.stringify(snap)).digest("hex").slice(0, 12)
  }
}
