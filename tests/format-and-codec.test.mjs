import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { CallbackCodec } from "../server/lib/callback-codec.mjs"
import {
  escapeHtml,
  formatDuration,
  formatNumber,
  healthBadge,
  markdownToTelegramHtml,
  renderProgressBar,
  sessionStatusBadge,
  splitTelegramMessage,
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
})
