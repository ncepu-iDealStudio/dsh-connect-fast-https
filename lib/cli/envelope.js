/**
 * Parse the fast-https CLI JSON envelope and map it to a tool result.
 *
 * Non-JSON, incomplete, mismatched, or truncated output is a parse failure.
 * It is never treated as successful business data and never allowed to mask
 * an SSH transport or remote CLI failure.
 *
 * @module dsh-connect-fast-https/lib/cli/envelope
 */

/**
 * Expected official Fast-Https `command` identifiers (from `cmd/internal/cli/output.go`
 * and `docs/cli/cli-json-shapes.md`) keyed by `argv.slice(1, 3).join(' ')`.
 */
const EXPECTED_COMMAND_ID = Object.freeze({
  'service version': 'service.version',
  'config show': 'config.show',
  'config validate': 'config.validate',
  'service status': 'service.status',
  'site list': 'site.list',
  'site show': 'site.show',
  'cert list': 'cert.list',
  'cert check': 'cert.check',
  'runtime status': 'runtime.status',
})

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
  if (command === 'config path' && exitCode === 0 && isPlainObject(parsed) && !Object.hasOwn(parsed, 'ok')) {
    const keys = ['config', 'cert', 'log', 'pid', 'root_crt', 'state']
    if (!keys.every((key) => typeof parsed[key] === 'string' && parsed[key].trim().length > 0)) {
      return failure('INVALID_ARGUMENT', 'Incomplete config path result')
    }
    return {
      ok: true,
      data: Object.fromEntries(keys.map((key) => [key, parsed[key]])),
      cliVersion: null,
      serverVersion: null,
      error: null,
    }
  }
  if (!isPlainObject(parsed) || typeof parsed.ok !== 'boolean') {
    return failure('INVALID_ARGUMENT', 'CLI output is missing a boolean ok field')
  }
  const body = /** @type {{ ok: boolean, command?: unknown, warnings?: unknown, cli_version?: unknown, server_version?: unknown, data?: unknown, error?: unknown }} */ (parsed)

  if (body.ok) {
    if (exitCode !== 0) return failure('INVALID_ARGUMENT', 'Nonzero exit with success response')
    if (command === 'config path') return failure('INVALID_ARGUMENT', 'Expected a bare config path object')

    const expectedCommandId = command && Object.hasOwn(EXPECTED_COMMAND_ID, command)
      ? EXPECTED_COMMAND_ID[command]
      : null
    if (expectedCommandId !== null && Object.hasOwn(body, 'command') && body.command !== undefined) {
      if (typeof body.command !== 'string' || body.command !== expectedCommandId) {
        return failure('INVALID_ARGUMENT', `CLI response command mismatch: expected ${expectedCommandId}`)
      }
    }

    if (!isPlainObject(body.data)) {
      return failure('INVALID_ARGUMENT', 'CLI success output is missing a valid data object')
    }
    const data = /** @type {Record<string, unknown>} */ (body.data)

    const isVersion = command === 'service version'
    if (isVersion && (body.command !== 'service.version' || !stringOrNull(data.cli_version)
      || !(data.server_version === null || stringOrNull(data.server_version)))) {
      return failure('INVALID_ARGUMENT', 'Invalid service.version response')
    }
    if (command === 'config validate' && typeof data.valid !== 'boolean') {
      return failure('INVALID_ARGUMENT', 'Invalid config.validate response')
    }
    if (command === 'service status') {
      const hasStatus = typeof data.status === 'string' && data.status.trim().length > 0
      const hasState = typeof data.state === 'string' && data.state.trim().length > 0
      if (!hasStatus && !hasState) {
        return failure('INVALID_ARGUMENT', 'Invalid service.status response')
      }
    }

    return {
      ok: true,
      cliVersion: stringOrNull(isVersion ? data.cli_version : body.cli_version),
      serverVersion: stringOrNull(isVersion ? data.server_version : body.server_version),
      warnings: Array.isArray(body.warnings) ? body.warnings.filter((w) => typeof w === 'string') : [],
      data,
      error: null,
    }
  }

  // Error envelopes must carry a real non-empty error.code and error.message;
  // incomplete objects like `{"ok":false}` or `{"ok":false,"error":{}}` are
  // parse failures and must never synthesize defaults that mask SSH failures.
  if (!isPlainObject(body.error)) {
    return failure('INVALID_ARGUMENT', 'CLI error output is missing a valid error object')
  }
  const errObj = /** @type {{ code?: unknown, message?: unknown }} */ (body.error)
  const code = typeof errObj.code === 'string' ? errObj.code.trim() : ''
  const message = typeof errObj.message === 'string' ? errObj.message.trim() : ''
  if (code.length === 0 || message.length === 0) {
    return failure('INVALID_ARGUMENT', 'CLI error output is missing non-empty error.code or error.message')
  }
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
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} value */
function stringOrNull(value) {
  return typeof value === 'string' && value.length > 0 ? value : null
}
