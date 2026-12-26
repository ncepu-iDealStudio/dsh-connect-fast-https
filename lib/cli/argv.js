/**
 * Build argv for one fast-https CLI invocation.
 *
 * The command list is a whitelist. Each user-supplied value stays a single
 * argv element, so a filter containing `;` or quotes cannot become a second
 * command. Nothing here joins arguments into a shell string.
 *
 * Phase 1 lists read and check commands only. Apply, rollback, and service
 * lifecycle verbs are intentionally absent until the server contract exists.
 *
 * @module dsh-connect-fast-https/lib/cli/argv
 */

import { CliError, ErrorCodes } from './errors.js'

/**
 * Command name to the fixed tokens that follow the binary.
 * Values the caller supplies are appended after these tokens, never spliced
 * into them.
 *
 * @type {Readonly<Record<string, readonly string[]>>}
 */
export const CLI_COMMANDS = Object.freeze({
  version: ['service', 'version'],
  'config path': ['config', 'path'],
  'config show': ['config', 'show'],
  'config test': ['config', 'validate'],
  'service status': ['service', 'status'],
  'site list': ['site', 'list'],
  'site show': ['site', 'show'],
  'cert list': ['cert', 'list'],
  'cert check': ['cert', 'check', '--domain'],
  'runtime status': ['runtime', 'status'],
})

const CONTROL_OR_LINE_BREAK = /[\u0000-\u001f\u007f-\u009f\r\n\u2028\u2029]/

/**
 * @param {string} cliPath Binary name or absolute path. Not interpreted by a shell.
 * @param {string} command Whitelist key, for example `config path`.
 * @param {readonly string[]} [args] Extra arguments, each already one element.
 * @returns {string[]}
 */
export function buildCliArgv(cliPath, command, args = []) {
  const tokens = CLI_COMMANDS[command]
  if (!Object.hasOwn(CLI_COMMANDS, command)) {
    throw new CliError(ErrorCodes.COMMAND_NOT_ALLOWED, `command not allowed: ${command}`)
  }
  if (!Array.isArray(args)) {
    throw new CliError(ErrorCodes.INVALID_ARGUMENT, 'CLI arguments must be a list of strings')
  }
  const binary = String(cliPath ?? '').trim()
  if (binary.length === 0 || CONTROL_OR_LINE_BREAK.test(binary)) {
    throw new CliError(ErrorCodes.INVALID_ARGUMENT, 'cliPath must be a non-empty path without control characters')
  }
  const extra = args.map((arg) => {
    if (typeof arg !== 'string' || arg.includes('\0')) {
      throw new CliError(ErrorCodes.INVALID_ARGUMENT, 'each CLI argument must be a string without NUL')
    }
    return arg
  })
  if (command === 'cert check') {
    const domain = extra[0] ?? ''
    if (extra.length !== 1 || domain.length > 253 || !domain.split('.').every(
      label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label),
    )) throw new CliError(ErrorCodes.INVALID_ARGUMENT, 'expected a DNS name')
  } else if (command === 'site show') {
    if (extra.length !== 1 || !extra[0].trim() || extra[0].trimStart().startsWith('-')) {
      throw new CliError(ErrorCodes.INVALID_ARGUMENT, 'expected one site name')
    }
  } else if (extra.length) {
    throw new CliError(ErrorCodes.INVALID_ARGUMENT, 'unexpected arguments')
  }
  return [binary, ...tokens, ...extra, '--json']
}
