/**
 * Lightweight zero-dependency Telegram Bot API client with 429 retry-after backoff,
 * automatic >4096-char message chunking, HTML parse fallback, and proxy support.
 */
import { splitTelegramMessage, stripTelegramHtml } from "./format.mjs"
import { requestJson } from "./http-client.mjs"

export class TelegramApiError extends Error {
  constructor(method, statusCode, description, retryAfter = 0) {
    super(`Telegram ${method} failed (${statusCode}): ${description}`)
    this.name = "TelegramApiError"
    this.method = method
    this.statusCode = statusCode
    this.description = description
    this.retryAfter = retryAfter
  }
}

async function sleepWithAbort(ms, signal) {
  if (ms <= 0) return
  await new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error("Aborted"), { name: "AbortError" }))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    const onAbort = () => {
      clearTimeout(timer)
      reject(Object.assign(new Error("Aborted"), { name: "AbortError" }))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

export class TelegramApiClient {
  constructor({ token = "", apiBaseUrl = "https://api.telegram.org", proxyUrl = "", log = () => {} } = {}) {
    this.token = String(token || "").trim()
    this.apiBaseUrl = String(apiBaseUrl || "https://api.telegram.org").trim().replace(/\/+$/, "")
    this.proxyUrl = String(proxyUrl || "").trim()
    this.log = log
  }

  configure({ token, apiBaseUrl, proxyUrl } = {}) {
    if (token !== undefined) this.token = String(token || "").trim()
    if (apiBaseUrl !== undefined) {
      this.apiBaseUrl = String(apiBaseUrl || "https://api.telegram.org").trim().replace(/\/+$/, "")
    }
    if (proxyUrl !== undefined) this.proxyUrl = String(proxyUrl || "").trim()
  }

  hasToken() {
    return Boolean(this.token)
  }

  async call(method, params = {}, opts = {}) {
    if (!this.token) {
      throw new TelegramApiError(method, 401, "Telegram Bot Token is not configured")
    }
    const url = `${this.apiBaseUrl}/bot${encodeURIComponent(this.token)}/${method}`
    const timeoutMs = Math.max(2000, Number(opts.timeoutMs) || 20_000)

    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await requestJson(url, {
        method: "POST",
        body: params,
        timeoutMs,
        signal: opts.signal,
        proxyUrl: this.proxyUrl,
      })

      const data = res.json
      if (res.ok && data?.ok) {
        return data.result
      }

      const code = Number(data?.error_code || res.status || 500)
      const desc = String(data?.description || res.text || `HTTP ${res.status}`).trim()
      const retryAfter = Number(data?.parameters?.retry_after || 0)

      if (code === 429 && attempt < 2) {
        const waitSec = Math.max(1, Math.min(30, retryAfter || 2))
        this.log("warn", `Telegram rate limit on ${method}, retrying in ${waitSec}s`)
        await sleepWithAbort(waitSec * 1000, opts.signal)
        continue
      }
      throw new TelegramApiError(method, code, desc, retryAfter)
    }
    throw new TelegramApiError(method, 500, "Exhausted retries")
  }

  async getMe(signal) {
    return await this.call("getMe", {}, { timeoutMs: 10_000, signal })
  }

  async setMyCommands(commands) {
    return await this.call("setMyCommands", { commands }, { timeoutMs: 10_000 })
  }

  async getUpdates(offset = 0, timeoutSec = 25, signal) {
    const safeTimeout = Math.max(1, Math.min(50, Math.round(Number(timeoutSec) || 25)))
    return await this.call(
      "getUpdates",
      {
        offset: Number(offset) || 0,
        timeout: safeTimeout,
        allowed_updates: ["message", "callback_query"],
      },
      {
        timeoutMs: (safeTimeout + 10) * 1000,
        signal,
      }
    )
  }

  async deleteWebhook(dropPendingUpdates = false) {
    return await this.call("deleteWebhook", {
      drop_pending_updates: Boolean(dropPendingUpdates),
    })
  }

  async setWebhook(url, secretToken) {
    return await this.call("setWebhook", {
      url,
      secret_token: secretToken,
      allowed_updates: ["message", "callback_query"],
    })
  }

  async getWebhookInfo() {
    return await this.call("getWebhookInfo", {}, { timeoutMs: 10_000 })
  }

  /**
   * Sends a text/HTML message, automatically splitting texts > 4000 chars and
   * falling back to plain text if Telegram rejects HTML entities.
   */
  async sendMessage(chatId, text, opts = {}) {
    const parseMode = opts.parseMode === undefined ? "HTML" : opts.parseMode
    const chunks = splitTelegramMessage(text, 4000, parseMode)
    let lastMsg = null

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]
      const isLast = i === chunks.length - 1
      const payload = {
        chat_id: chatId,
        text: chunk.text,
        disable_web_page_preview: opts.disableWebPagePreview !== false,
        ...(chunk.parseMode ? { parse_mode: chunk.parseMode } : {}),
        ...(isLast && opts.replyMarkup ? { reply_markup: opts.replyMarkup } : {}),
        ...(i === 0 && opts.replyToMessageId ? { reply_to_message_id: opts.replyToMessageId } : {}),
        ...(opts.disableNotification ? { disable_notification: true } : {}),
      }

      try {
        lastMsg = await this.call("sendMessage", payload, { timeoutMs: 15_000 })
      } catch (err) {
        if (
          err instanceof TelegramApiError &&
          err.statusCode === 400 &&
          chunk.parseMode &&
          /can't parse entities|parse/i.test(err.description)
        ) {
          const fallbackPayload = {
            ...payload,
            text: stripTelegramHtml(chunk.text),
          }
          delete fallbackPayload.parse_mode
          lastMsg = await this.call("sendMessage", fallbackPayload, { timeoutMs: 15_000 })
        } else {
          throw err
        }
      }
    }
    return lastMsg
  }

  async editMessageText(chatId, messageId, text, opts = {}) {
    const parseMode = opts.parseMode === undefined ? "HTML" : opts.parseMode
    const chunks = splitTelegramMessage(text, 4000, parseMode)
    const first = chunks[0] || { text: " ", parseMode }
    const payload = {
      chat_id: chatId,
      message_id: messageId,
      text: first.text,
      disable_web_page_preview: opts.disableWebPagePreview !== false,
      ...(first.parseMode ? { parse_mode: first.parseMode } : {}),
      ...(opts.replyMarkup ? { reply_markup: opts.replyMarkup } : {}),
    }

    try {
      return await this.call("editMessageText", payload, { timeoutMs: 15_000 })
    } catch (err) {
      if (err instanceof TelegramApiError && err.statusCode === 400) {
        if (/message is not modified/i.test(err.description)) {
          return { unchanged: true }
        }
        if (first.parseMode && /can't parse entities|parse/i.test(err.description)) {
          const fallback = {
            ...payload,
            text: stripTelegramHtml(first.text),
          }
          delete fallback.parse_mode
          return await this.call("editMessageText", fallback, { timeoutMs: 15_000 })
        }
      }
      throw err
    }
  }

  async editOrSend(chatId, messageId, text, opts = {}) {
    if (messageId) {
      try {
        return await this.editMessageText(chatId, messageId, text, opts)
      } catch (err) {
        if (
          err instanceof TelegramApiError &&
          err.statusCode === 400 &&
          /message to edit not found|message can't be edited|message_id_invalid/i.test(err.description)
        ) {
          return await this.sendMessage(chatId, text, opts)
        }
        throw err
      }
    }
    return await this.sendMessage(chatId, text, opts)
  }

  async deleteMessage(chatId, messageId) {
    if (!chatId || !messageId) return false
    try {
      await this.call("deleteMessage", { chat_id: chatId, message_id: messageId }, { timeoutMs: 8_000 })
      return true
    } catch {
      return false
    }
  }

  async answerCallbackQuery(callbackQueryId, opts = {}) {
    if (!callbackQueryId) return false
    try {
      await this.call(
        "answerCallbackQuery",
        {
          callback_query_id: callbackQueryId,
          ...(opts.text ? { text: String(opts.text).slice(0, 190) } : {}),
          ...(opts.showAlert ? { show_alert: true } : {}),
        },
        { timeoutMs: 8_000 }
      )
      return true
    } catch {
      return false
    }
  }

  async sendChatAction(chatId, action = "typing") {
    try {
      await this.call("sendChatAction", { chat_id: chatId, action }, { timeoutMs: 5_000 })
    } catch {
      // ignore
    }
  }
}
