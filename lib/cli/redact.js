/**
 * Remove private keys, tokens, and authorization material before a tool
 * result is shown to the model.
 *
 * @module dsh-connect-fast-https/lib/cli/redact
 */

const PEM = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g
const AUTH_HEADER = /\bauthorization\s*[:=]\s*[^\n]*/gi
const BEARER = /\bBearer\s+\S+/gi
const SENSITIVE_KEY = /private[_-]?key|passphrase|password|secret|token|authorization/i

/**
 * @param {string} text
 * @returns {{ text: string, redacted: boolean }}
 */
export function redactText(text) {
  let redacted = false
  const next = String(text)
    .replace(PEM, () => {
      redacted = true
      return '[redacted private key]'
    })
    .replace(AUTH_HEADER, () => {
      redacted = true
      return 'authorization: [redacted]'
    })
    .replace(BEARER, () => {
      redacted = true
      return '[redacted token]'
    })
  return { text: next, redacted }
}

/**
 * Drop sensitive object keys and scrub secret-shaped strings.
 * The returned value never contains the original secret.
 *
 * @param {unknown} value
 * @returns {{ value: unknown, redacted: boolean }}
 */
export function redactValue(value) {
  let redacted = false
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
    if (Array.isArray(node)) return node.map((item) => walk(item))
    if (node !== null && typeof node === 'object') {
      /** @type {Record<string, unknown>} */
      const out = {}
      for (const [key, child] of Object.entries(node)) {
        if (SENSITIVE_KEY.test(key)) {
          redacted = true
          continue
        }
        out[key] = walk(child)
      }
      return out
    }
    return node
  }
  const cleaned = walk(value)
  if (redacted && cleaned !== null && typeof cleaned === 'object' && !Array.isArray(cleaned)) {
    /** @type {Record<string, unknown>} */ (cleaned).redacted = true
  }
  return { value: cleaned, redacted }
}
