/**
 * HTML escaping, Markdown -> Telegram HTML rendering, message chunking,
 * and human-readable status / progress formatting utilities.
 */

export function escapeHtml(input) {
  return String(input ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

export function truncate(str, max = 120) {
  const s = String(str ?? "").trim()
  if (s.length <= max) return s
  return `${s.slice(0, Math.max(1, max - 1)).trimEnd()}…`
}

export function renderProgressBar(pct, width = 10) {
  const clamped = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)))
  const filled = Math.round((clamped / 100) * width)
  const empty = Math.max(0, width - filled)
  return `${"█".repeat(filled)}${"░".repeat(empty)} ${clamped}%`
}

export function formatNumber(n) {
  const num = Number(n || 0)
  if (!Number.isFinite(num)) return "0"
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`
  if (num >= 10_000) return `${(num / 1_000).toFixed(1)}K`
  return Math.round(num).toLocaleString("en-US")
}

export function formatDuration(totalSec, lang = "ru") {
  const s = Math.max(0, Math.floor(Number(totalSec) || 0))
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  if (lang === "en") {
    if (d > 0) return `${d}d ${h}h`
    if (h > 0) return `${h}h ${m}m`
    if (m > 0) return `${m}m ${sec}s`
    return `${sec}s`
  }
  if (d > 0) return `${d}д ${h}ч`
  if (h > 0) return `${h}ч ${m}м`
  if (m > 0) return `${m}м ${sec}с`
  return `${sec}с`
}

export function formatRelativeTime(iso, lang = "ru") {
  if (!iso) return lang === "en" ? "—" : "—"
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return String(iso)
  const diffSec = Math.round((Date.now() - ts) / 1000)
  if (Math.abs(diffSec) < 45) return lang === "en" ? "just now" : "только что"
  if (diffSec < 0) {
    return (lang === "en" ? "in " : "через ") + formatDuration(-diffSec, lang)
  }
  return formatDuration(diffSec, lang) + (lang === "en" ? " ago" : " назад")
}

export function formatResetEta(iso, lang = "ru") {
  if (!iso) return ""
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ""
  const diffSec = Math.floor((ts - Date.now()) / 1000)
  if (diffSec <= 0) return lang === "en" ? "resetting now" : "сброс сейчас"
  return (lang === "en" ? "resets in " : "сброс через ") + formatDuration(diffSec, lang)
}

export function healthBadge(status, lang = "ru") {
  const s = String(status || "unknown")
  if (lang === "en") {
    switch (s) {
      case "healthy":
        return "🟢 healthy"
      case "rate_limited":
        return "🟡 429 rate limited"
      case "forbidden_403":
        return "⛔ 403 forbidden"
      case "expired_401":
        return "🔒 401 expired"
      case "degraded":
        return "🟠 degraded"
      case "blocked":
        return "⛔ blocked"
      case "disabled":
        return "⚪ disabled"
      case "error":
        return "🔴 error"
      default:
        return `⚪ ${escapeHtml(s)}`
    }
  }
  switch (s) {
    case "healthy":
      return "🟢 активен"
    case "rate_limited":
      return "🟡 лимит 429"
    case "forbidden_403":
      return "⛔ блок 403"
    case "expired_401":
      return "🔒 токен 401"
    case "degraded":
      return "🟠 нестабилен"
    case "blocked":
      return "⛔ заблокирован"
    case "disabled":
      return "⚪ отключён"
    case "error":
      return "🔴 ошибка"
    default:
      return `⚪ ${escapeHtml(s)}`
  }
}

export function sessionStatusIcon(status) {
  switch (status) {
    case "running":
      return "⚡"
    case "error":
      return "⚠️"
    case "interrupted":
      return "⏸"
    default:
      return "💬"
  }
}

export function sessionStatusBadge(status, lang = "ru") {
  const s = String(status || "idle")
  if (lang === "en") {
    if (s === "running") return "⚡ running"
    if (s === "error") return "⚠️ error"
    if (s === "interrupted") return "⏸ interrupted"
    return "🟢 idle"
  }
  if (s === "running") return "⚡ выполняется"
  if (s === "error") return "⚠️ ошибка"
  if (s === "interrupted") return "⏸ прервана"
  return "🟢 готова"
}

/**
 * Safely converts common Markdown subset into Telegram-compatible HTML (`<b>`, `<i>`,
 * `<s>`, `<code>`, `<pre>`, `<a href="...">`). Escapes all raw HTML first so
 * untrusted model output can never inject malformed tags.
 */
export function markdownToTelegramHtml(raw) {
  const src = String(raw ?? "").replace(/\r\n/g, "\n")
  if (!src) return ""

  const tokens = []
  const pushPlaceholder = (html) => {
    const idx = tokens.length
    tokens.push(html)
    return `\u0000TGTOK${idx}\u0000`
  }

  // 1. Extract fenced code blocks ```lang\n...\n```
  let work = src.replace(/```([a-zA-Z0-9_+-]*)\n?([\s\S]*?)```/g, (_, lang, code) => {
    const escapedCode = escapeHtml(code.replace(/\n$/, ""))
    const safeLang = String(lang || "").replace(/[^a-zA-Z0-9_+-]/g, "")
    const html = safeLang
      ? `<pre><code class="language-${safeLang}">${escapedCode}</code></pre>`
      : `<pre>${escapedCode}</pre>`
    return pushPlaceholder(html)
  })

  // 2. Extract inline code `...`
  work = work.replace(/`([^`\n]+)`/g, (_, code) => {
    return pushPlaceholder(`<code>${escapeHtml(code)}</code>`)
  })

  // 3. Extract markdown links [label](https://...)
  work = work.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => {
    return pushPlaceholder(`<a href="${escapeHtml(url)}">${escapeHtml(label)}</a>`)
  })

  // 4. Escape remaining HTML characters
  work = escapeHtml(work)

  // 5. Headings -> bold line
  work = work.replace(/^#{1,6}\s+(.+)$/gm, "<b>$1</b>")

  // 6. Bold **text** and __text__
  work = work.replace(/\*\*([^\n*]+(?:\*(?!\*)[^\n*]*)*)\*\*/g, "<b>$1</b>")
  work = work.replace(/(^|[^\w])__([^\n_]+)__(?=[^\w]|$)/g, "$1<b>$2</b>")

  // 7. Strikethrough ~~text~~
  work = work.replace(/~~([^\n~]+)~~/g, "<s>$1</s>")

  // 8. Italic *text* (avoid bullet lists `* item`)
  work = work.replace(/(^|[\s(])\*([^\s*\n][^*\n]*?[^\s*\n]|[^\s*\n])\*(?=[\s).,!?:;]|$)/gm, "$1<i>$2</i>")

  // 9. Restore placeholders
  return work.replace(/\u0000TGTOK(\d+)\u0000/g, (_, idx) => tokens[Number(idx)] ?? "")
}

/**
 * Strips simple HTML tags back to readable plain text (used as fallback if Telegram rejects HTML).
 */
export function stripTelegramHtml(html) {
  return String(html ?? "")
    .replace(/<a\s+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, "$2 ($1)")
    .replace(/<\/?(?:b|strong|i|em|u|ins|s|strike|del|code|pre|blockquote)(?:\s+[^>]*)?>/gi, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
}

function hasBalancedTags(chunk) {
  const stack = []
  const re = /<\/?([a-zA-Z]+)(?:\s[^>]*)?>/g
  let m
  while ((m = re.exec(chunk)) !== null) {
    const full = m[0]
    const tag = m[1].toLowerCase()
    if (full.startsWith("</")) {
      if (stack.length === 0 || stack[stack.length - 1] !== tag) return false
      stack.pop()
    } else if (!full.endsWith("/>")) {
      stack.push(tag)
    }
  }
  return stack.length === 0
}

function splitRawText(text, maxLen) {
  const chunks = []
  let remaining = String(text ?? "")
  while (remaining.length > maxLen) {
    const slice = remaining.slice(0, maxLen)
    let cut = slice.lastIndexOf("\n\n")
    if (cut < Math.floor(maxLen * 0.35)) cut = slice.lastIndexOf("\n")
    if (cut < Math.floor(maxLen * 0.35)) cut = slice.lastIndexOf(" ")
    if (cut < 1) cut = maxLen
    chunks.push(remaining.slice(0, cut).trimEnd())
    remaining = remaining.slice(cut).trimStart()
  }
  if (remaining.length > 0) chunks.push(remaining)
  return chunks
}

/**
 * Splits a formatted Telegram message into chunks <= maxLen chars.
 * Returns `{ text, parseMode }[]` so if splitting HTML across a `<pre>` block would produce
 * unbalanced tags, that chunk is safely emitted as plain text without HTML parse errors.
 */
export function splitTelegramMessage(htmlText, maxLen = 4000, parseMode = "HTML") {
  const raw = String(htmlText ?? "")
  if (!raw) return [{ text: " ", parseMode }]
  if (raw.length <= maxLen) {
    if (!parseMode || hasBalancedTags(raw)) {
      return [{ text: raw, parseMode }]
    }
    return [{ text: stripTelegramHtml(raw), parseMode: undefined }]
  }

  const rawChunks = splitRawText(raw, maxLen)
  const out = []
  for (const chunk of rawChunks) {
    if (parseMode === "HTML" && hasBalancedTags(chunk)) {
      out.push({ text: chunk, parseMode: "HTML" })
    } else {
      const plain = parseMode === "HTML" ? stripTelegramHtml(chunk) : chunk
      for (const p of splitRawText(plain, maxLen)) {
        out.push({ text: p, parseMode: undefined })
      }
    }
  }
  return out
}
