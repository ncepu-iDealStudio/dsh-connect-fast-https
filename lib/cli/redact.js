/**
 * Remove private keys, tokens, API keys, passwords, cookies, and authorization
 * material before any tool result, warning, or error is shown to the model.
 *
 * @module dsh-connect-fast-https/lib/cli/redact
 */

const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g
const PEM_UNCLOSED = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g
const HEADER_LINE = /\b((?:proxy[-_]?)?authorization|(?:set[-_]?)?cookie|x[-_]api[-_]key)\s*([:=])\s*[^\r\n]*/gi
const BEARER_OR_BASIC = /\b(?:Bearer|Basic)\s+\S+/gi
const KEY_SEP = /(?<![a-zA-Z0-9_$-])(["']?)([a-zA-Z][a-zA-Z0-9_$-]{1,63})\1(\s*[:=][ \t]*)/g

const SENSITIVE_COMPACT = /(?:password|passwd|passphrase|secret|token|cookie|authorization|credential|privkey|privatekey|apikey|accesskey|secretkey|signingkey|encryptionkey|masterkey|sessionkey|sshkey|tlskey|sslcertificatekey|clientkey|authkey|authheader)/
const SENSITIVE_NORMALIZED = /(?:^|_)priv_key(?:_|$)/

/**
 * Normalize camelCase, PascalCase, kebab-case, and snake_case keys into
 * lowercase underscore-delimited tokens.
 *
 * @param {string} key
 * @returns {string}
 */
function normalizeKey(key) {
  return String(key)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
}

/**
 * Check whether a key names sensitive credential material across case,
 * camelCase, snake_case, kebab-case, suffixed, and unseparated forms.
 * Preserves ordinary business fields such as `public_key`, `key_size`, `cwd`,
 * `cli_version`, `server_version`, `server_name`, `status`, and `valid`.
 *
 * @param {string} key
 * @returns {boolean}
 */
export function isSensitiveKey(key) {
  const normalized = normalizeKey(key)
  if (!normalized) return false
  if (SENSITIVE_NORMALIZED.test(normalized)) return true
  const compact = normalized.replaceAll('_', '')
  if (SENSITIVE_COMPACT.test(compact)) return true
  return normalized.split('_').includes('pwd')
}

/**
 * Linear-time scanner for inline key=value / key: value assignments.
 * Uses `isSensitiveKey` as the single source of truth, handles multiline
 * quoted values, and conservatively scrubs unclosed/truncated quotes to end
 * of input.
 *
 * @param {string} input
 * @returns {{ text: string, redacted: boolean }}
 */
function redactInlineAssignments(input) {
  KEY_SEP.lastIndex = 0
  let out = ''
  let cursor = 0
  let redacted = false

  while (true) {
    const match = KEY_SEP.exec(input)
    if (match === null) break
    const [full, quote, key, sep] = match
    if (!isSensitiveKey(key)) continue

    const valStart = match.index + full.length
    if (valStart >= input.length) continue

    let valEnd = valStart
    const firstChar = input[valStart]
    if (firstChar === '"' || firstChar === "'") {
      // Scan linearly across newlines for matching unescaped closing quote.
      // If unclosed (truncated), scrub conservatively to the end of input.
      let index = valStart + 1
      let closed = false
      while (index < input.length) {
        const ch = input[index]
        if (ch === '\\') {
          index += 2
          continue
        }
        if (ch === firstChar) {
          valEnd = index + 1
          closed = true
          break
        }
        index += 1
      }
      if (!closed) valEnd = input.length
    } else {
      while (valEnd < input.length && !/[\s,;}\]\r\n]/.test(input[valEnd])) {
        valEnd += 1
      }
      if (valEnd === valStart) continue
    }

    const replacement = quote === '"' ? '"[redacted]"' : '[redacted]'
    out += input.slice(cursor, match.index) + quote + key + quote + sep + replacement
    cursor = valEnd
    KEY_SEP.lastIndex = valEnd
    redacted = true
  }

  if (!redacted) return { text: input, redacted: false }
  return { text: out + input.slice(cursor), redacted: true }
}

/**
 * Scrub secret-shaped patterns from free-form text, including multiline quoted
 * values with spaces and conservatively handling unclosed quotes or PEM blocks.
 *
 * @param {unknown} text
 * @returns {{ text: string, redacted: boolean }}
 */
export function redactText(text) {
  let raw
  try {
    raw = String(text ?? '')
  } catch {
    return { text: '[redacted unreadable content]', redacted: true }
  }
  let redacted = false
  const afterBlocks = raw
    .replace(PEM_BLOCK, () => {
      redacted = true
      return '[redacted private key]'
    })
    .replace(PEM_UNCLOSED, () => {
      redacted = true
      return '[redacted private key]'
    })
    .replace(HEADER_LINE, (_match, name, sep) => {
      redacted = true
      return `${name}${sep} [redacted]`
    })
    .replace(BEARER_OR_BASIC, () => {
      redacted = true
      return '[redacted token]'
    })
  const inline = redactInlineAssignments(afterBlocks)
  if (inline.redacted) redacted = true
  return { text: inline.text, redacted }
}

/**
 * Drop sensitive object keys and scrub secret-shaped strings across nested
 * objects and arrays. Handles cyclic or throwing getters conservatively.
 *
 * @param {unknown} value
 * @returns {{ value: unknown, redacted: boolean }}
 */
export function redactValue(value) {
  let redacted = false
  const seen = new WeakSet()

  /**
   * @param {unknown} node
   * @returns {unknown}
   */
  function walk(node) {
    if (typeof node === 'string') {
      const result = redactText(node)
      if (result.redacted) redacted = true
      return result.text
    }
    if (node === null || typeof node !== 'object') {
      return node
    }
    if (seen.has(node)) {
      redacted = true
      return '[circular]'
    }
    seen.add(node)
    try {
      if (Array.isArray(node)) {
        return node.map((item) => {
          try {
            return walk(item)
          } catch {
            redacted = true
            return '[redacted unreadable value]'
          }
        })
      }
      /** @type {Record<string, unknown>} */
      const out = {}
      let keys
      try {
        keys = Object.keys(node)
      } catch {
        redacted = true
        return '[redacted unreadable object]'
      }
      for (const key of keys) {
        if (isSensitiveKey(key)) {
          redacted = true
          continue
        }
        try {
          out[key] = walk(/** @type {Record<string, unknown>} */ (node)[key])
        } catch {
          redacted = true
          out[key] = '[redacted unreadable value]'
        }
      }
      return out
    } finally {
      seen.delete(node)
    }
  }

  const cleaned = walk(value)
  if (redacted && cleaned !== null && typeof cleaned === 'object' && !Array.isArray(cleaned)) {
    /** @type {Record<string, unknown>} */ (cleaned).redacted = true
  }
  return { value: cleaned, redacted }
}
