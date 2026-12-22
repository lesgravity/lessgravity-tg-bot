/**
 * Bounded Telegram inline-keyboard callback_data encoder/decoder.
 * Guarantees every encoded `callback_data` string stays strictly <= 64 UTF-8 bytes
 * by substituting compact opaque tokens (`~<base36>`) when arguments exceed the limit.
 */

const MAX_CALLBACK_BYTES = 64
const DEFAULT_MAX_ENTRIES = 4000

export class CallbackCodec {
  constructor(maxEntries = DEFAULT_MAX_ENTRIES) {
    this.maxEntries = maxEntries
    this.seq = 0
    this.map = new Map()
  }

  static byteLength(value) {
    return Buffer.byteLength(String(value ?? ""), "utf8")
  }

  /**
   * Encodes `(action, ...args)` into a string strictly <= 64 UTF-8 bytes.
   */
  encode(action, ...args) {
    const cleanAction = String(action || "").trim()
    const cleanArgs = args.map((a) => (a === undefined || a === null ? "" : String(a)))
    const direct = cleanArgs.length > 0 ? `${cleanAction}|${cleanArgs.join("|")}` : cleanAction
    const canInline =
      !direct.startsWith("~") &&
      !cleanArgs.some((a) => a.includes("|")) &&
      CallbackCodec.byteLength(direct) <= MAX_CALLBACK_BYTES

    if (canInline) {
      return direct
    }

    this.seq += 1
    const token = `~${this.seq.toString(36)}`
    if (this.map.size >= this.maxEntries) {
      const oldestKey = this.map.keys().next().value
      if (oldestKey !== undefined) this.map.delete(oldestKey)
    }
    this.map.set(token, { action: cleanAction, args: cleanArgs })
    return token
  }

  /**
   * Decodes a callback_data payload into `{ action, args }` or `null`.
   */
  decode(raw) {
    const str = String(raw ?? "")
    if (!str) return null
    if (str.startsWith("~")) {
      const entry = this.map.get(str)
      if (!entry) return null
      // Refresh LRU position
      this.map.delete(str)
      this.map.set(str, entry)
      return { action: entry.action, args: [...entry.args] }
    }
    const parts = str.split("|")
    return { action: parts[0], args: parts.slice(1) }
  }
}
