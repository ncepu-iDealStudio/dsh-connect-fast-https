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
 * @property {string[]} [warnings]
 * @property {boolean} [parseFailed]
 */

/**
 * @param {string} stdout
 * @param {{command?: string, exitCode?: number}} [options]
 * @returns {CliEnvelope}
 */
export function parseCliEnvelope(stdout, { command, exitCode = 0 } = {}) {
  const text = String(stdout ?? '').trim()
  /** @type {unknown} */
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return failure('INVALID_ARGUMENT', 'CLI output is not valid JSON')
  }
  if (command === 'config path' && exitCode === 0 && parsed && !Object.hasOwn(parsed, 'ok')) {
    const keys = ['config', 'cert', 'log', 'pid', 'root_crt', 'state']
    if (!keys.every(key => typeof parsed[key] === 'string' && parsed[key].trim())) {
      return failure('INVALID_ARGUMENT', 'Incomplete config path result')
    }
    return { ok: true, data: Object.fromEntries(keys.map(key => [key, parsed[key]])),
      cliVersion: null, serverVersion: null, error: null }
  }
  if (parsed === null || typeof parsed !== 'object' || typeof /** @type {{ ok?: unknown }} */ (parsed).ok !== 'boolean') {
    return failure('INVALID_ARGUMENT', 'CLI output is missing a boolean ok field')
  }
  const body = /** @type {{ ok: boolean, command?: string, warnings?: unknown, cli_version?: unknown, server_version?: unknown, data?: unknown, error?: { code?: unknown, message?: unknown } | null }} */ (parsed)
  if (body.ok) {
    if (exitCode !== 0) return failure('INVALID_ARGUMENT', 'Nonzero exit with success response')
    const version = command === 'service version'
    const data = /** @type {Record<string, unknown> | null} */ (body.data)
    if (version && (body.command !== 'service.version' || !stringOrNull(data?.cli_version)
      || !(data.server_version === null || stringOrNull(data.server_version)))) {
      return failure('INVALID_ARGUMENT', 'Invalid service.version response')
    }
    if (command === 'config validate' && typeof data?.valid !== 'boolean') {
      return failure('INVALID_ARGUMENT', 'Invalid config.validate response')
    }
    if (command === 'config path') return failure('INVALID_ARGUMENT', 'Expected a bare config path object')

    return {
      ok: true,
      cliVersion: stringOrNull(version ? data.cli_version : body.cli_version),
      serverVersion: stringOrNull(version ? data.server_version : body.server_version),
      warnings: Array.isArray(body.warnings) ? body.warnings.filter(w => typeof w === 'string') : [],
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
