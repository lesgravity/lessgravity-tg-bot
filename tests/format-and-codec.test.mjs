import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { CallbackCodec } from "../server/lib/callback-codec.mjs"
import {
  escapeHtml,
  formatDuration,
  formatNumber,
  hasBalancedTags,
  healthBadge,
  markdownToTelegramHtml,
  renderProgressBar,
  sessionStatusBadge,
  sortProxiesByCountryRoundRobin,
  splitTelegramMessage,
  truncate,
  truncateMarkdown,
  truncateTelegramHtml,
} from "../server/lib/format.mjs"

describe("Formatting & CallbackCodec", () => {
  it("escapes HTML safely and converts Markdown without breaking snake_case", () => {
    assert.equal(escapeHtml('<script>"a"&b</script>'), "&lt;script&gt;&quot;a&quot;&amp;b&lt;/script&gt;")

    const md = [
      "# Report Title",
      "Look at **bold_value** and `inline_code` plus snake_case_ident and *italic*.",
      "```js",
      "const x = a < b && c > d;",
      "```",
      "See [Docs](https://example.com/a?x=1&y=2).",
    ].join("\n")

    const html = markdownToTelegramHtml(md)
    assert.match(html, /<b>Report Title<\/b>/)
    assert.match(html, /<b>bold_value<\/b>/)
    assert.match(html, /<code>inline_code<\/code>/)
    assert.ok(html.includes("snake_case_ident"))
    assert.match(html, /<i>italic<\/i>/)
    assert.match(html, /<pre><code class="language-js">const x = a &lt; b &amp;&amp; c &gt; d;<\/code><\/pre>/)
    assert.match(html, /<a href="https:\/\/example\.com\/a\?x=1&amp;y=2">Docs<\/a>/)
  })

  it("splits messages > 4000 chars and degrades unbalanced HTML chunks safely", () => {
    const longPara = Array.from({ length: 120 }, (_, i) => `Line ${i + 1}: <b>item_${i + 1}</b> payload text here.`).join("\n")
    const chunks = splitTelegramMessage(longPara, 900, "HTML")
    assert.ok(chunks.length > 4)
    for (const c of chunks) {
      assert.ok(c.text.length <= 900)
    }

    const hugeCode = `<pre>${"x".repeat(2500)}</pre>`
    const codeChunks = splitTelegramMessage(hugeCode, 1000, "HTML")
    assert.ok(codeChunks.length >= 3)
    // Split inside <pre> produces unbalanced halves -> fallback drops parseMode so Telegram never throws 400
    assert.equal(codeChunks[0].parseMode, undefined)
  })

  it("formats progress bars, durations, numbers, and status badges", () => {
    assert.equal(renderProgressBar(80, 10), "████████░░ 80%")
    assert.equal(renderProgressBar(-5, 5), "░░░░░ 0%")
    assert.equal(renderProgressBar(150, 5), "█████ 100%")
    assert.equal(formatDuration(3665, "en"), "1h 1m")
    assert.equal(formatNumber(12500), "12.5K")
    assert.match(healthBadge("rate_limited", "ru"), /429/)
    assert.match(sessionStatusBadge("running", "en"), /running/)
  })

  it("CallbackCodec keeps all encoded callback_data strictly <= 64 UTF-8 bytes", () => {
    const codec = new CallbackCodec(10)

    const shortData = codec.encode("ss_open", "sess_123")
    assert.equal(shortData, "ss_open|sess_123")
    assert.ok(CallbackCodec.byteLength(shortData) <= 64)
    assert.deepEqual(codec.decode(shortData), { action: "ss_open", args: ["sess_123"] })

    const longModel = "antigravity/claude-opus-4-6-thinking-very-long-model-identifier-with-extra-suffix"
    const longData = codec.encode("md_set", "sess_very_long_id_9876543210", longModel)
    assert.ok(CallbackCodec.byteLength(longData) <= 64)
    assert.ok(longData.startsWith("~"))
    assert.deepEqual(codec.decode(longData), {
      action: "md_set",
      args: ["sess_very_long_id_9876543210", longModel],
    })

    // Unicode safety check
    const unicodeData = codec.encode("qa_opt", "s1", "q1", "Привет_мир_длинный_аргумент_который_точно_больше_64_байт")
    assert.ok(CallbackCodec.byteLength(unicodeData) <= 64)

    // Bounded LRU eviction
    for (let i = 0; i < 15; i++) {
      codec.encode("x", "a".repeat(80) + i)
    }
    assert.equal(codec.decode(longData), null)
  })

  it("renders complex Markdown (headings with bold, file/sandbox links, blockquotes, lists, Cyrillic italic) cleanly", () => {
    const md = [
      "### **Заголовок** с `code`",
      "> Первая строка цитаты",
      "> Вторая строка с *курсивом*",
      "- Пункт с [WorkspaceView.tsx](file:///Users/artem/WorkspaceView.tsx)",
      "* Пункт с [plan.md](sandbox:///temp/plan.md) и _курсив_",
      "***Жирный курсив*** и ~~зачёркнутый~~ и var_name_ok",
      "---",
    ].join("\n")

    const html = markdownToTelegramHtml(md)
    assert.equal(hasBalancedTags(html), true)
    assert.equal(html.includes("<b><b>"), false)
    assert.ok(html.includes("<b>Заголовок с <code>code</code></b>"))
    assert.ok(html.includes("<blockquote>Первая строка цитаты\nВторая строка с <i>курсивом</i></blockquote>"))
    assert.ok(html.includes("• Пункт с <code>WorkspaceView.tsx</code>"))
    assert.ok(html.includes("• Пункт с <code>plan.md</code> и <i>курсив</i>"))
    assert.ok(html.includes("<b><i>Жирный курсив</i></b>"))
    assert.ok(html.includes("<s>зачёркнутый</s>"))
    assert.ok(html.includes("var_name_ok"))
    assert.ok(html.includes("──────────"))
  })

  it("truncates plain text, Markdown, and HTML cleanly with trailing '...'", () => {
    const plain = truncate("Hello world from Lessgravity bot testing truncation", 24)
    assert.ok(plain.endsWith("..."))
    assert.ok(plain.length <= 24)

    // Cut mid-code-fence -> closes code fence and ends with '...'
    const longCodeMd = "Intro\n```js\n" + "const a = 1;\n".repeat(40) + "```"
    const cutMd = truncateMarkdown(longCodeMd, 120)
    assert.ok(cutMd.endsWith("..."))
    const htmlFromCut = markdownToTelegramHtml(cutMd)
    assert.equal(hasBalancedTags(htmlFromCut), true)
    assert.ok(htmlFromCut.includes("<pre><code class=\"language-js\">"))
    assert.ok(htmlFromCut.includes("..."))

    // Cut mid-link and mid-bold -> strips broken markers and ends with '...'
    const midLink = "Check out **important text** and [VeryLongLinkName](https://example.com/some/very/long/path/here)"
    const cutLink = truncateMarkdown(midLink, 52)
    assert.ok(cutLink.endsWith("..."))
    assert.equal(cutLink.includes("https://"), false)

    // HTML-safe truncation keeps balanced tags and ends with '...'
    const longHtml = `<b>Header</b>\n<pre>${"line_content ".repeat(50)}</pre>`
    const truncHtml = truncateTelegramHtml(longHtml, 120, "HTML")
    assert.equal(truncHtml.parseMode, "HTML")
    assert.equal(truncHtml.truncated, true)
    assert.equal(hasBalancedTags(truncHtml.text), true)
    assert.ok(truncHtml.text.endsWith("..."))
  })

  it("sorts proxies by fastest per localization sorted by ping, then 2nd fastest tier, etc.", () => {
    const proxies = [
      { id: "de2", name: "DE-2", country: "DE", healthStatus: "healthy", latencyMs: 90, enabled: true },
      { id: "de1", name: "DE-1", country: "DE", healthStatus: "healthy", latencyMs: 40, enabled: true },
      { id: "de3", name: "DE-3", country: "DE", healthStatus: "blocked", latencyMs: 20, enabled: true },
      { id: "nl2", name: "NL-2", country: "NL", healthStatus: "healthy", latencyMs: 60, enabled: true },
      { id: "nl1", name: "NL-1", country: "NL", healthStatus: "healthy", latencyMs: 25, enabled: true },
      { id: "us2", name: "US-2", country: "US", healthStatus: "healthy", latencyMs: 150, enabled: true },
      { id: "us1", name: "US-1", country: "US", healthStatus: "healthy", latencyMs: 120, enabled: true },
      { id: "fi1", name: "FI-1", country: "FI", healthStatus: "healthy", latencyMs: 35, enabled: true },
      { id: "unk1", name: "Unk-1", country: "", healthStatus: "healthy", latencyMs: 50, enabled: true },
    ]
    const sorted = sortProxiesByCountryRoundRobin(proxies)
    // Tier 0 (fastest from each country, sorted by ping): NL(25), FI(35), DE(40), Unk(50), US(120)
    // Tier 1 (2nd fastest from each country, sorted by ping): NL(60), DE(90), US(150)
    // Tier 2 (3rd): DE-3 (blocked)
    assert.deepEqual(
      sorted.map((p) => p.id),
      ["nl1", "fi1", "de1", "unk1", "us1", "nl2", "de2", "us2", "de3"]
    )
  })
})
