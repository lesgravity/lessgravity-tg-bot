/**
 * HTML escaping, Markdown -> Telegram HTML rendering, tag-safe truncation with ellipsis,
 * message chunking, proxy country-first latency sorting, and status formatting utilities.
 */

export function escapeHtml(input) {
  return String(input ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

/**
 * Truncates plain text to at most `max` characters, preferring a word boundary
 * and always ending with `"..."` when truncated.
 */
export function truncate(str, max = 120) {
  const s = String(str ?? "").trim()
  const limit = Math.max(4, Number(max) || 120)
  if (s.length <= limit) return s
  const target = Math.max(1, limit - 3)
  let slice = s.slice(0, target)
  if (target >= 16) {
    const lastSpace = Math.max(slice.lastIndexOf(" "), slice.lastIndexOf("\n"))
    if (lastSpace >= Math.floor(target * 0.72)) {
      slice = slice.slice(0, lastSpace)
    }
  }
  return `${slice.replace(/[\s.,;:!?-]+$/u, "").trimEnd() || s.slice(0, target).trimEnd()}...`
}

/**
 * Markdown-aware truncation: cuts cleanly at paragraph/line/word boundaries,
 * closes any open fenced code block, strips incomplete trailing markdown tokens,
 * and ends cleanly with `"..."`.
 */
export function truncateMarkdown(raw, max = 3500) {
  const src = String(raw ?? "").replace(/\r\n/g, "\n").trim()
  const limit = Math.max(20, Number(max) || 3500)
  if (src.length <= limit) return src

  // Reserve room for closing fence (`\n```) + `\n...`
  const budget = Math.max(10, limit - 10)
  let cut = src.slice(0, budget)
  const lastBreak = Math.max(cut.lastIndexOf("\n\n"), cut.lastIndexOf("\n"))
  if (lastBreak >= Math.floor(budget * 0.75)) {
    cut = cut.slice(0, lastBreak)
  } else {
    const lastSpace = cut.lastIndexOf(" ")
    if (lastSpace >= Math.floor(budget * 0.8)) {
      cut = cut.slice(0, lastSpace)
    }
  }

  // Check if we cut inside an open fenced code block (```)
  const fenceMatches = cut.match(/```/g)
  const inCodeFence = Boolean(fenceMatches && fenceMatches.length % 2 === 1)
  if (inCodeFence) {
    const cleaned = cut.trimEnd()
    return `${cleaned}\n\`\`\`\n...`
  }

  // Strip an incomplete trailing markdown link `[label](url...` or `[label...`
  cut = cut.replace(/\[[^\]\n]*(?:\]\([^)\n]*)?$/, "")

  // If the last line has an odd number of inline backticks, trim back before the unclosed `
  const lines = cut.split("\n")
  let lastLine = lines[lines.length - 1] || ""
  const tickCount = (lastLine.match(/`/g) || []).length
  if (tickCount % 2 === 1) {
    const lastTick = lastLine.lastIndexOf("`")
    if (lastTick >= 0) {
      lastLine = lastLine.slice(0, lastTick)
    }
  }

  // Strip dangling unclosed emphasis markers on the last line
  lastLine = lastLine.replace(/(?:\*{1,3}|_{1,2}|~~)\s*$/, "")
  const boldCount = (lastLine.match(/\*\*/g) || []).length
  if (boldCount % 2 === 1) {
    const idx = lastLine.lastIndexOf("**")
    if (idx >= 0) lastLine = `${lastLine.slice(0, idx)}${lastLine.slice(idx + 2)}`
  }
  const strikeCount = (lastLine.match(/~~/g) || []).length
  if (strikeCount % 2 === 1) {
    const idx = lastLine.lastIndexOf("~~")
    if (idx >= 0) lastLine = `${lastLine.slice(0, idx)}${lastLine.slice(idx + 2)}`
  }

  lines[lines.length - 1] = lastLine
  const trimmed = lines.join("\n").trimEnd()
  return `${trimmed}...`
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
  if (!iso) return "—"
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
      case "unchecked":
        return "⚪ unchecked"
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
    case "unchecked":
      return "⚪ не проверен"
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
    case "awaiting_pc_approval":
      return "🔐"
    case "awaiting_user_input":
      return "❓"
    case "error":
      return "⚠️"
    case "interrupted":
    case "paused":
      return "⏸"
    case "archived":
      return "📦"
    default:
      return "💬"
  }
}

export function sessionStatusBadge(status, lang = "ru") {
  const s = String(status || "idle")
  if (lang === "en") {
    if (s === "running") return "⚡ running"
    if (s === "awaiting_pc_approval") return "🔐 awaiting PC approval"
    if (s === "awaiting_user_input") return "❓ awaiting answer"
    if (s === "error") return "⚠️ error"
    if (s === "interrupted") return "⏸ interrupted"
    if (s === "paused") return "⏸ paused"
    if (s === "archived") return "📦 archived"
    return "🟢 idle"
  }
  if (s === "running") return "⚡ выполняется"
  if (s === "awaiting_pc_approval") return "🔐 ждёт подтверждения ПК"
  if (s === "awaiting_user_input") return "❓ ждёт ответа"
  if (s === "error") return "⚠️ ошибка"
  if (s === "interrupted") return "⏸ прервана"
  if (s === "paused") return "⏸ на паузе"
  if (s === "archived") return "📦 в архиве"
  return "🟢 готова"
}

export function osPlatformIcon(platform) {
  const p = String(platform || "").toLowerCase()
  if (p === "darwin" || p === "macos") return "🍎"
  if (p === "win32" || p === "windows") return "🪟"
  if (p === "linux") return "🐧"
  return "💻"
}

/**
 * Safely converts Markdown (headings, bold, italic, strikethrough, inline/fenced code,
 * blockquotes, bullet lists, horizontal rules, web links, and local/sandbox file links)
 * into valid Telegram Bot API HTML (`<b>`, `<i>`, `<s>`, `<code>`, `<pre>`, `<blockquote>`, `<a>`).
 * Never emits nested identical tags or broken entities.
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

  // 1. Extract closed fenced code blocks ```lang\n...\n```
  let work = src.replace(/```([a-zA-Z0-9_+-]*)[ \t]*\n?([\s\S]*?)```/g, (_, lang, code) => {
    const escapedCode = escapeHtml(code.replace(/\n$/, ""))
    const safeLang = String(lang || "").replace(/[^a-zA-Z0-9_+-]/g, "")
    const html = safeLang
      ? `<pre><code class="language-${safeLang}">${escapedCode}</code></pre>`
      : `<pre>${escapedCode}</pre>`
    return pushPlaceholder(html)
  })

  // 1b. Handle any unclosed trailing fenced code block safely
  work = work.replace(/```([a-zA-Z0-9_+-]*)[ \t]*\n?([\s\S]+)$/, (_, lang, code) => {
    const escapedCode = escapeHtml(code.replace(/\n$/, ""))
    const safeLang = String(lang || "").replace(/[^a-zA-Z0-9_+-]/g, "")
    const html = safeLang
      ? `<pre><code class="language-${safeLang}">${escapedCode}</code></pre>`
      : `<pre>${escapedCode}</pre>`
    return pushPlaceholder(html)
  })

  // 2. Extract inline code `...` (handles single or double backticks)
  work = work.replace(/``([^`\n]+?)``/g, (_, code) => pushPlaceholder(`<code>${escapeHtml(code.trim())}</code>`))
  work = work.replace(/`([^`\n]+?)`/g, (_, code) => pushPlaceholder(`<code>${escapeHtml(code)}</code>`))

  // 3. Extract markdown links:
  //    - Web URLs [label](https://...) -> <a href="...">label</a>
  //    - Local/sandbox/pc links [label](file:///... | sandbox:///... | pc://...) -> <code>label</code>
  work = work.replace(
    /\[([^\]\n]+)\]\(((?:https?:\/\/|file:\/\/|sandbox:\/\/|pc:\/\/)(?:[^()\s]+|\([^()\s]*\))+)\)/gi,
    (_, label, url) => {
      const cleanLabel = label.replace(/^\*\*|\*\*$/g, "").trim()
      if (/^https?:\/\//i.test(url)) {
        const renderedLabel = cleanLabel.includes("\u0000TGTOK")
          ? escapeHtml(cleanLabel).replace(/\u0000TGTOK(\d+)\u0000/g, (m) => m)
          : escapeHtml(cleanLabel)
        return pushPlaceholder(`<a href="${escapeHtml(url)}">${renderedLabel}</a>`)
      }
      // Telegram rejects file:// / sandbox:// hrefs — render clean inline code label
      const plainLabel = cleanLabel.replace(/\u0000TGTOK(\d+)\u0000/g, (__, idx) =>
        stripTelegramHtml(tokens[Number(idx)] ?? "")
      )
      return pushPlaceholder(`<code>${escapeHtml(plainLabel)}</code>`)
    }
  )

  // 4. Escape remaining HTML characters
  work = escapeHtml(work)

  // 5. Horizontal rules (---, ***, ___) -> clean unicode divider
  work = work.replace(/^[ \t]*(?:---+|\*\*\*+|___+)[ \t]*$/gm, "──────────")

  // 6. Headings (# ... ######) -> protect as <b>...</b> placeholder so inner ** doesn't create nested <b><b>
  work = work.replace(/^[ \t]*#{1,6}[ \t]+(.+?)[ \t]*#*$/gm, (_, heading) => {
    const cleanHeading = heading
      .replace(/\*\*([^\n*]+)\*\*/g, "$1")
      .replace(/(^|[^\p{L}\p{N}_])__([^\n_]+)__(?=[^\p{L}\p{N}_]|$)/gu, "$1$2")
    return pushPlaceholder(`<b>${cleanHeading}</b>`)
  })

  // 7. Bullet list prefixes `- item` / `* item` -> `• item` (before italic pass!)
  work = work.replace(/^([ \t]*)[-*][ \t]+(?=\S)/gm, "$1• ")

  // 8. Blockquotes: group consecutive `> ...` (escaped `&gt;`) lines into <blockquote>...</blockquote>
  work = work.replace(/(?:^[ \t]*&gt;[ \t]?.*(?:\n|$))+/gm, (block) => {
    const inner = block
      .replace(/\n$/, "")
      .split("\n")
      .map((line) => line.replace(/^[ \t]*&gt;[ \t]?/, ""))
      .join("\n")
    return `<blockquote>${inner}</blockquote>\n`
  })

  // 9. Bold + Italic ***text***
  work = work.replace(/\*\*\*([^\s*\n](?:[^\n]*?[^\s*\n])?)\*\*\*/g, "<b><i>$1</i></b>")

  // 10. Bold **text** and __text__ (protects snake_case identifiers)
  work = work.replace(/\*\*([^\s*\n](?:[^\n*]*?|\*(?!\*))*?)\*\*/g, (match, inner) => {
    if (!inner || inner.endsWith(" ")) return match
    return `<b>${inner}</b>`
  })
  work = work.replace(/(^|[^\p{L}\p{N}_])__([^\s_\n](?:[^\n_]*?[^\s_\n])?)__(?=[^\p{L}\p{N}_]|$)/gu, "$1<b>$2</b>")

  // 11. Strikethrough ~~text~~
  work = work.replace(/~~([^\s~\n](?:[^\n~]*?[^\s~\n])?)~~/g, "<s>$1</s>")

  // 12. Italic *text* and _text_ (Unicode/Cyrillic, HTML tags & punctuation boundary aware, snake_case safe)
  work = work.replace(
    /(^|[\s([{"«—–>-])\*([^\s*\n](?:[^*\n]*?[^\s*\n])?)\*(?=[\s)\]}"».,!?:;—–<-]|$)/gm,
    "$1<i>$2</i>"
  )
  work = work.replace(
    /(^|[^\p{L}\p{N}_])_([^\s_\n](?:[^_\n]*?[^\s_\n])?)_(?=[^\p{L}\p{N}_]|$)/gu,
    "$1<i>$2</i>"
  )

  // 13. Restore placeholders (two passes so headings/links containing inline code resolve cleanly)
  const restore = (s) => s.replace(/\u0000TGTOK(\d+)\u0000/g, (_, idx) => tokens[Number(idx)] ?? "")
  work = restore(restore(work))

  // Clean up accidental trailing newline added by blockquote match
  if (work.endsWith("\n") && !src.endsWith("\n")) {
    work = work.slice(0, -1)
  }

  return hasBalancedTags(work) ? work : escapeHtml(src)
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

export function hasBalancedTags(chunk) {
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

/**
 * Truncates a Telegram HTML string to at most `maxLen` characters while preserving
 * valid nested HTML tags, avoiding cut HTML entities, and ending cleanly with `"..."`.
 */
export function truncateTelegramHtml(html, maxLen = 4000, parseMode = "HTML") {
  const raw = String(html ?? "")
  if (!raw) return { text: " ", parseMode, truncated: false }
  if (parseMode !== "HTML") {
    if (raw.length <= maxLen) return { text: raw, parseMode, truncated: false }
    return { text: truncate(raw, maxLen), parseMode, truncated: true }
  }
  if (raw.length <= maxLen && hasBalancedTags(raw)) {
    return { text: raw, parseMode: "HTML", truncated: false }
  }

  const re = /<\/?([a-zA-Z]+)(?:\s[^>]*)?>/g
  const openStack = []
  let out = ""
  let lastIndex = 0
  let truncated = false

  const closingTagsFor = (stack) =>
    stack
      .slice()
      .reverse()
      .map((tag) => `</${tag}>`)
      .join("")

  const safeSliceHtmlText = (segment, room) => {
    if (room <= 0) return ""
    let s = segment.slice(0, room)
    // Never cut mid-entity (&amp;, &lt;, &gt;, &quot;)
    s = s.replace(/&[a-zA-Z0-9#]{0,8}$/, "")
    if (s.length >= 20) {
      const cutPos = Math.max(s.lastIndexOf("\n"), s.lastIndexOf(" "))
      if (cutPos >= Math.floor(s.length * 0.72)) {
        s = s.slice(0, cutPos)
      }
    }
    return s.trimEnd()
  }

  let m
  while ((m = re.exec(raw)) !== null) {
    const textPart = raw.slice(lastIndex, m.index)
    const closingLen = closingTagsFor(openStack).length
    if (textPart) {
      const avail = maxLen - out.length - closingLen - 4
      if (textPart.length > avail) {
        out += safeSliceHtmlText(textPart, avail)
        truncated = true
        break
      }
      out += textPart
    }

    const fullTag = m[0]
    const tagName = m[1].toLowerCase()
    const isClose = fullTag.startsWith("</")
    const nextStack = openStack.slice()
    if (isClose) {
      if (nextStack.length > 0 && nextStack[nextStack.length - 1] === tagName) {
        nextStack.pop()
      }
    } else if (!fullTag.endsWith("/>")) {
      nextStack.push(tagName)
    }

    const nextClosingLen = closingTagsFor(nextStack).length
    if (out.length + fullTag.length + nextClosingLen + 4 > maxLen) {
      truncated = true
      break
    }

    out += fullTag
    openStack.length = 0
    openStack.push(...nextStack)
    lastIndex = re.lastIndex
  }

  if (!truncated && lastIndex < raw.length) {
    const tail = raw.slice(lastIndex)
    const closingLen = closingTagsFor(openStack).length
    const avail = maxLen - out.length - closingLen - 4
    if (tail.length > avail) {
      out += safeSliceHtmlText(tail, avail)
      truncated = true
    } else {
      out += tail
    }
  }

  const closing = closingTagsFor(openStack)
  const finalHtml = truncated ? `${out.trimEnd()}${closing}...` : `${out}${closing}`
  if (hasBalancedTags(finalHtml) && finalHtml.length <= maxLen + 8) {
    return { text: finalHtml, parseMode: "HTML", truncated }
  }
  return { text: truncate(stripTelegramHtml(raw), maxLen), parseMode: undefined, truncated: true }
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

// =========================================================================
// Proxy Country-First Interleaved Latency Sorting
// =========================================================================

const UNKNOWN_COUNTRY_KEY = "__UNKNOWN__"

function normalizeProxyCountry(px) {
  const direct = String(px?.country || "").trim().toUpperCase()
  if (direct) return direct
  // Best-effort fallback: detect `[US]` / `(DE)` prefix or suffix in proxy name
  const name = String(px?.name || "")
  const bracketMatch = /[\[(]([A-Z]{2})[\])]/.exec(name)
  if (bracketMatch) return bracketMatch[1]
  return UNKNOWN_COUNTRY_KEY
}

function proxyHealthRank(px) {
  if (px?.enabled === false) return 4
  const st = String(px?.healthStatus || "unchecked")
  if (st === "healthy") return 0
  if (st === "unchecked") return 1
  if (st === "degraded") return 2
  return 3
}

function proxyLatencyKey(px) {
  const n = Number(px?.latencyMs)
  return Number.isFinite(n) && n > 0 ? n : Number.POSITIVE_INFINITY
}

function compareProxiesBySpeed(a, b) {
  const hr = proxyHealthRank(a) - proxyHealthRank(b)
  if (hr !== 0) return hr
  const lr = proxyLatencyKey(a) - proxyLatencyKey(b)
  if (lr !== 0) return lr
  const aUnk = normalizeProxyCountry(a) === UNKNOWN_COUNTRY_KEY ? 1 : 0
  const bUnk = normalizeProxyCountry(b) === UNKNOWN_COUNTRY_KEY ? 1 : 0
  if (aUnk !== bUnk) return aUnk - bUnk
  return String(a?.name || a?.id || "").localeCompare(String(b?.name || b?.id || ""))
}

/**
 * Orders proxies in country-diverse tiers sorted by ping:
 * - Tier 1 (shown first on page 1): the single fastest proxy from EVERY localization, sorted by ping ascending.
 * - Tier 2: the 2nd fastest proxy from each localization, sorted by ping ascending.
 * - Tier N: the N-th fastest from each localization, sorted by ping ascending.
 */
export function sortProxiesByCountryRoundRobin(proxies) {
  if (!Array.isArray(proxies) || proxies.length === 0) return []

  const groups = new Map()
  for (const px of proxies) {
    if (!px) continue
    const key = normalizeProxyCountry(px)
    let bucket = groups.get(key)
    if (!bucket) {
      bucket = []
      groups.set(key, bucket)
    }
    bucket.push(px)
  }

  let maxLen = 0
  for (const bucket of groups.values()) {
    bucket.sort(compareProxiesBySpeed)
    if (bucket.length > maxLen) maxLen = bucket.length
  }

  const ordered = []
  for (let rank = 0; rank < maxLen; rank++) {
    const tier = []
    for (const bucket of groups.values()) {
      if (rank < bucket.length) {
        tier.push(bucket[rank])
      }
    }
    tier.sort(compareProxiesBySpeed)
    for (const px of tier) {
      ordered.push(px)
    }
  }
  return ordered
}
