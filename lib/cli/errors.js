/**
 * Error codes shared with the fast-https CLI and Management API.
 *
 * A code that arrives from the server and is not in this list is still returned
 * unchanged. This list is the minimum the plugin must recognise.
 *
 * @module dsh-connect-fast-https/lib/cli/errors
 */

/** @type {Readonly<Record<string, string>>} */
export const ErrorCodes = Object.freeze({
  CONNECTION_FAILED: 'CONNECTION_FAILED',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  COMMAND_NOT_ALLOWED: 'COMMAND_NOT_ALLOWED',
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  CONFIG_VALIDATION_FAILED: 'CONFIG_VALIDATION_FAILED',
  CONFIG_APPLY_FAILED: 'CONFIG_APPLY_FAILED',
  SERVICE_NOT_RUNNING: 'SERVICE_NOT_RUNNING',
  RELOAD_FAILED: 'RELOAD_FAILED',
  CERTIFICATE_OPERATION_FAILED: 'CERTIFICATE_OPERATION_FAILED',
  OPERATION_TIMEOUT: 'OPERATION_TIMEOUT',
  OPERATION_UNKNOWN: 'OPERATION_UNKNOWN',
  RESULT_VERIFICATION_FAILED: 'RESULT_VERIFICATION_FAILED',
})

/**
 * A refused or failed CLI call.
 */
export class CliError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message)
    this.name = 'CliError'
    this.code = code
  }
}
