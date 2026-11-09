/**
 * Parse the fast-https CLI JSON envelope and map it to a tool result.
 *
 * Non-JSON or truncated output is a parse failure. It is never treated as
 * successful data.
 *
 * @module dsh-connect-fast-https/lib/cli/envelope
 */

/**
 * @typedef {object} CliEnvelope
 * @property {boolean} ok
 * @property {string | null} cliVersion
 * @property {string | null} serverVersion
 * @property {unknown} data
 * @property {{ code: string, message: string } | null} error
 * @property {boolean} [parseFailed]
 */

/**
 * @param {string} stdout
 * @returns {CliEnvelope}
 */
export function parseCliEnvelope(stdout) {
  const text = String(stdout ?? '').trim()
  /** @type {unknown} */
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return failure('INVALID_ARGUMENT', 'CLI output is not valid JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || typeof /** @type {{ ok?: unknown }} */ (parsed).ok !== 'boolean') {
    return failure('INVALID_ARGUMENT', 'CLI output is missing a boolean ok field')
  }
  const body = /** @type {{ ok: boolean, cli_version?: unknown, server_version?: unknown, data?: unknown, error?: { code?: unknown, message?: unknown } | null }} */ (parsed)
  if (body.ok) {
    return {
      ok: true,
      cliVersion: stringOrNull(body.cli_version),
      serverVersion: stringOrNull(body.server_version),
      data: body.data === undefined ? null : body.data,
      error: null,
    }
  }
  const code = typeof body.error?.code === 'string' && body.error.code.trim().length > 0
    ? body.error.code
    : 'INVALID_ARGUMENT'
  const message = typeof body.error?.message === 'string' && body.error.message.trim().length > 0
    ? body.error.message
    : 'CLI command failed'
  return {
    ok: false,
    cliVersion: stringOrNull(body.cli_version),
    serverVersion: stringOrNull(body.server_version),
    data: null,
    error: { code, message },
  }
}

/**
 * Tool-facing envelope. This is not the CLI envelope.
 *
 * @param {string} serverId
 * @param {CliEnvelope} envelope
 * @param {{ operationId?: string | null, warning?: string | null }} [extra]
 */
export function toToolResult(serverId, envelope, extra = {}) {
  return {
    success: envelope.ok === true && envelope.parseFailed !== true,
    operation_id: extra.operationId ?? null,
    server_id: serverId,
    data: envelope.ok ? envelope.data : null,
    error: envelope.ok ? null : envelope.error,
    ...(extra.warning ? { warning: extra.warning } : {}),
  }
}

/**
 * @param {string} code
 * @param {string} message
 * @returns {CliEnvelope}
 */
function failure(code, message) {
  return {
    ok: false,
    cliVersion: null,
    serverVersion: null,
    data: null,
    error: { code, message },
    parseFailed: true,
  }
}

/** @param {unknown} value */
function stringOrNull(value) {
  return typeof value === 'string' && value.length > 0 ? value : null
}
