/**
 * Host-independent target selection and permission isolation policy.
 *
 * Keeps multi-server target resolution, server ID validation, authorized server
 * projection, and non-leaking refusal rules in a reusable business layer
 * outside DSH tool definitions.
 *
 * @module dsh-connect-fast-https/lib/target-policy
 */

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/
const LINE_BREAK_CHARS = /[\r\n\u2028\u2029]/
const ANY_WHITESPACE = /\s/
const RESERVED_SELECTORS = /^(all|any)$/i
const WILDCARD_OR_BATCH_CHARS = /[*?,;|{}[\]]/
const MAX_ECHOED_ID_LENGTH = 64

/**
 * Raised inside the business layer when target selection or authorization
 * refuses a request.
 *
 * Internal `code` preserves refusal classification for internal callers and
 * auditing. Model-facing host adapters (such as `lib/tools.js`) must translate
 * `unknown-server` and `not-allowed` into a single indistinguishable public
 * error before crossing the model boundary.
 */
export class OperationRefusedError extends Error {
  /**
   * @param {string} message
   * @param {'unknown-server' | 'not-allowed' | 'unsupported' | 'server-required' | 'invalid-server'} code
   */
  constructor(message, code) {
    super(message)
    this.name = 'OperationRefusedError'
    this.code = code
  }
}

/**
 * Classify why a server ID is invalid for configuration and single-target use,
 * or return `null` when it is valid.
 *
 * Shared by configuration registration (`validateServerEntries`) and target
 * resolution (`resolveAuthorizedTarget`) so every configured readable server ID
 * is guaranteed to be addressable by exact single-target calls.
 *
 * @param {unknown} value
 * @returns {'not-string' | 'empty' | 'control-char' | 'whitespace' | 'reserved' | 'wildcard-or-batch' | null}
 */
export function classifyInvalidServerId(value) {
  if (typeof value !== 'string') return 'not-string'
  if (value.length === 0) return 'empty'
  const nfkc = value.normalize('NFKC')
  if (CONTROL_CHARS.test(value) || CONTROL_CHARS.test(nfkc) || LINE_BREAK_CHARS.test(value) || LINE_BREAK_CHARS.test(nfkc)) {
    return 'control-char'
  }
  if (ANY_WHITESPACE.test(value) || ANY_WHITESPACE.test(nfkc)) {
    return 'whitespace'
  }
  if (RESERVED_SELECTORS.test(value) || RESERVED_SELECTORS.test(nfkc)) {
    return 'reserved'
  }
  if (WILDCARD_OR_BATCH_CHARS.test(value) || WILDCARD_OR_BATCH_CHARS.test(nfkc)) {
    return 'wildcard-or-batch'
  }
  return null
}

/**
 * Sanitize caller-supplied server IDs before echoing them into an error
 * message. Returns `null` when the input contains control characters or line
 * breaks so callers fall back to a safe generic prompt.
 *
 * @param {unknown} value
 * @returns {string | null}
 */
export function sanitizeEchoedServerId(value) {
  if (typeof value !== 'string') return null
  if (CONTROL_CHARS.test(value) || LINE_BREAK_CHARS.test(value)) return null
  if (value.length > MAX_ECHOED_ID_LENGTH) {
    return `${value.slice(0, MAX_ECHOED_ID_LENGTH)}...`
  }
  return value
}

/**
 * Validate configured server entries for empty, padded, internal-whitespace,
 * control-char, reserved-selector, wildcard/batch, duplicate, or
 * NFKC/case-colliding IDs. Throws a clear operator-facing error without
 * exposing sensitive connection config.
 *
 * @param {readonly { id?: unknown }[]} servers
 */
export function validateServerEntries(servers) {
  const ids = new Set()
  for (const entry of servers) {
    const id = entry?.id
    const reason = classifyInvalidServerId(id)
    if (reason === 'not-string' || reason === 'empty') {
      throw new Error('Invalid or duplicate server id: server id must be a non-empty string')
    }
    if (reason === 'control-char') {
      throw new Error(
        'Invalid or duplicate server id: server id must not contain control characters or line breaks; ' +
        'use label for display names',
      )
    }
    if (reason === 'whitespace') {
      throw new Error(
        'Invalid or duplicate server id: server id must not contain leading, trailing, or internal whitespace; ' +
        'use label for display names',
      )
    }
    if (reason === 'reserved') {
      throw new Error(
        'Invalid or duplicate server id: server id cannot be a reserved selector ("all" or "any", including case or NFKC variants)',
      )
    }
    if (reason === 'wildcard-or-batch') {
      throw new Error(
        'Invalid or duplicate server id: server id must not contain wildcard or batch characters (* ? , ; | { } [ ], including NFKC variants)',
      )
    }
    const key = /** @type {string} */ (id).normalize('NFKC').toLowerCase()
    if (ids.has(key)) {
      throw new Error(
        'Invalid or duplicate server id: server ids must be unique after NFKC and case-insensitive normalization',
      )
    }
    ids.add(key)
  }
}

/**
 * Detect reserved selectors, wildcards, or multi-target batch expressions
 * (including NFKC fullwidth variants) that must never expand.
 *
 * @param {string} value
 * @returns {boolean}
 */
export function isBatchOrWildcardSelector(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (trimmed.length === 0) return false
  const nfkc = trimmed.normalize('NFKC')
  if (RESERVED_SELECTORS.test(trimmed) || RESERVED_SELECTORS.test(nfkc)) return true
  if (WILDCARD_OR_BATCH_CHARS.test(trimmed) || WILDCARD_OR_BATCH_CHARS.test(nfkc)) return true
  if (/\S\s+\S/.test(trimmed) || /\S\s+\S/.test(nfkc)) return true
  return false
}

/**
 * @param {{ capabilities?: { read?: boolean } }} target
 * @param {'read'} operation
 * @returns {boolean}
 */
export function isOperationAllowed(target, operation) {
  return operation === 'read' && target?.capabilities?.read === true
}

/**
 * Return the list of server IDs authorized for the requested operation.
 *
 * @param {Map<string, import('./transport.js').Target>} targets
 * @param {'read'} [operation='read']
 * @returns {string[]}
 */
export function authorizedServerIds(targets, operation = 'read') {
  const ids = []
  for (const target of targets.values()) {
    if (isOperationAllowed(target, operation)) ids.push(target.id)
  }
  return ids
}

/**
 * Project only authorized servers onto model-safe public fields.
 * Never exposes SSH paths, credential env names, API URLs, or internal config.
 *
 * @param {Map<string, import('./transport.js').Target>} targets
 * @param {'read'} [operation='read']
 * @returns {Array<{ id: string, label: string, mode: 'local' | 'ssh', operations: 'read-only' }>}
 */
export function listAuthorizedServers(targets, operation = 'read') {
  const visible = []
  for (const target of targets.values()) {
    if (!isOperationAllowed(target, operation)) continue
    visible.push({
      id: target.id,
      label: target.label,
      mode: target.mode,
      operations: /** @type {'read-only'} */ ('read-only'),
    })
  }
  return visible
}

/**
 * Inspect whether `defaultServer` is usable under the active configuration.
 *
 * Policy:
 * - Empty `defaultServer` => unset.
 * - Multiple configured servers => ignored (explicit server ID is mandatory).
 * - Invalid, unknown, or unreadable `defaultServer` => safely refused at
 *   selection time without breaking `list` or explicit valid server calls and
 *   without leaking unauthorized IDs.
 *
 * @param {{ targets: Map<string, import('./transport.js').Target>, defaultServer?: string, operation?: 'read' }} input
 * @returns {{ status: 'unset' | 'ignored-multi-server' | 'invalid' | 'unknown' | 'not-allowed' | 'valid', id: string }}
 */
export function inspectDefaultServer({ targets, defaultServer = '', operation = 'read' }) {
  if (typeof defaultServer !== 'string' || defaultServer.length === 0) {
    return { status: 'unset', id: '' }
  }
  if (targets.size > 1) {
    return { status: 'ignored-multi-server', id: '' }
  }
  if (classifyInvalidServerId(defaultServer) !== null) {
    return { status: 'invalid', id: '' }
  }
  const target = targets.get(defaultServer)
  if (target === undefined) return { status: 'unknown', id: '' }
  if (!isOperationAllowed(target, operation)) return { status: 'not-allowed', id: '' }
  return { status: 'valid', id: defaultServer }
}

/**
 * Format safe unavailable/unauthorized error message inside the business layer.
 * Uses the exact same phrasing for both unknown and unauthorized IDs, and avoids
 * echoing raw control characters or multiline input.
 *
 * @param {string} requestedId
 * @param {string} knownText
 * @param {'read'} operation
 */
function unavailableServerMessage(requestedId, knownText, operation) {
  const safe = sanitizeEchoedServerId(requestedId)
  const prefix = safe !== null
    ? `unknown server "${safe}"`
    : 'requested server is not available'
  return `${prefix}; known ids: ${knownText} (not configured or does not allow ${operation} operations)`
}

/**
 * Resolve one exact target and enforce operation authorization.
 *
 * Rules:
 * 1. Explicit non-empty server IDs:
 *    - Wildcard or batch expressions are rejected before target lookup.
 *    - Exact ID match only (case-sensitive, no trimming, no NFKC/label/fuzzy match).
 *    - Unknown and unauthorized IDs share an identical message shape listing
 *      only authorized IDs, while preserving internal `code`.
 * 2. Omitted or blank server IDs:
 *    - 0 configured servers => refuse with configuration hint.
 *    - >1 configured servers => always refuse even if `defaultServer` is set,
 *      listing only authorized IDs (never leaking hidden server count or IDs).
 *    - 1 configured server => only an exact, authorized `defaultServer` is
 *      accepted when `requestedId === undefined`; never auto-selects the first
 *      server when `defaultServer` is unset, invalid, unknown, or unreadable.
 *
 * @param {{
 *   targets: Map<string, import('./transport.js').Target>,
 *   defaultServer?: string,
 *   requestedId?: unknown,
 *   operation?: 'read',
 * }} input
 * @returns {import('./transport.js').Target}
 */
export function resolveAuthorizedTarget({ targets, defaultServer = '', requestedId, operation = 'read' }) {
  const allowedIds = authorizedServerIds(targets, operation)
  const knownText = allowedIds.length > 0 ? allowedIds.join(', ') : '(none)'

  if (requestedId !== undefined && typeof requestedId !== 'string') {
    throw new OperationRefusedError(
      `server id must be a string; known ids: ${knownText}`,
      'invalid-server',
    )
  }

  // Explicit non-empty selector
  if (typeof requestedId === 'string' && requestedId.trim().length > 0) {
    if (isBatchOrWildcardSelector(requestedId)) {
      const safe = sanitizeEchoedServerId(requestedId)
      const prefix = safe !== null
        ? `batch or wildcard server selector "${safe}" is not supported`
        : 'batch or wildcard server selector is not supported'
      throw new OperationRefusedError(
        `${prefix}; specify one exact server id; known ids: ${knownText}`,
        'invalid-server',
      )
    }
    const target = targets.get(requestedId)
    if (target === undefined) {
      throw new OperationRefusedError(
        unavailableServerMessage(requestedId, knownText, operation),
        'unknown-server',
      )
    }
    if (!isOperationAllowed(target, operation)) {
      throw new OperationRefusedError(
        unavailableServerMessage(requestedId, knownText, operation),
        'not-allowed',
      )
    }
    return target
  }

  // Omitted or blank selector
  if (targets.size === 0) {
    throw new OperationRefusedError(
      'no fast-https server is configured yet; add one through the plugin configuration',
      'unknown-server',
    )
  }

  if (targets.size > 1) {
    throw new OperationRefusedError(
      `explicit server id is required; known ids: ${knownText}`,
      'server-required',
    )
  }

  // Single configured server: blank string explicitly passed still refuses.
  if (requestedId !== undefined) {
    throw new OperationRefusedError(
      `explicit server id is required; known ids: ${knownText}`,
      'server-required',
    )
  }

  const defaultCheck = inspectDefaultServer({ targets, defaultServer, operation })
  if (defaultCheck.status === 'unset') {
    throw new OperationRefusedError(
      `no server id given and no defaultServer is configured; known ids: ${knownText}`,
      'server-required',
    )
  }
  if (defaultCheck.status !== 'valid') {
    const code = defaultCheck.status === 'not-allowed'
      ? 'not-allowed'
      : defaultCheck.status === 'unknown'
        ? 'unknown-server'
        : 'invalid-server'
    throw new OperationRefusedError(
      `configured defaultServer is not available; specify an explicit server id; known ids: ${knownText}`,
      code,
    )
  }

  return /** @type {import('./transport.js').Target} */ (targets.get(defaultCheck.id))
}
