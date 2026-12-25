/**
 * Run one CLI argv list once.
 *
 * A timeout or an unknown operation does not cause a second call.
 *
 * @module dsh-connect-fast-https/lib/cli/run
 */

import { ErrorCodes } from './errors.js'
import { parseCliEnvelope } from './envelope.js'
import { redactText } from './redact.js'
import { toAbortError } from './spawn.js'

const HOST_KEY = /host key verification failed|remote host identification has changed|no matching host key|host key for .* has changed|the authenticity of host .* can'?t be established|no [a-z0-9-]+ host key is known for|offending [a-z0-9-]+ key in|could not resolve hostname|name or service not known/i
const PERMISSION_DENIED = /permission denied|\beacces\b|\beperm\b|operation not permitted/i

/** OpenSSH exit code when SSH itself fails before/without remote command completion. */
export const SSH_TRANSPORT_EXIT_CODE = 255

/**
 * @param {string | undefined} text
 */
export function isHostKeyFailure(text) {
  return HOST_KEY.test(String(text ?? ''))
}

/**
 * Shared SSH transport-layer failure predicate used by both ssh-target and runCli.
 * Requires OpenSSH transport exit code 255 and matching stderr evidence; never inspects stdout.
 *
 * @param {{ exitCode?: number, stderr?: string }} result
 */
export function isSshTransportFailureResult(result) {
  return result.exitCode === SSH_TRANSPORT_EXIT_CODE && isHostKeyFailure(result.stderr)
}

/**
 * @param {string | undefined} text
 */
export function isPermissionDeniedText(text) {
  return PERMISSION_DENIED.test(String(text ?? ''))
}

/**
 * @param {unknown} error
 */
function isAbortError(error) {
  return error instanceof Error && error.name === 'AbortError'
}

/**
 * @param {unknown} error
 */
function isPermissionDeniedError(error) {
  if (!(error instanceof Error)) return false
  const code = /** @type {{ code?: unknown }} */ (error).code
  return code === 'EACCES' || code === 'EPERM' || isPermissionDeniedText(error.message)
}

/**
 * @param {unknown} error
 */
function isExecutableNotFoundError(error) {
  if (!(error instanceof Error)) return false
  const code = /** @type {{ code?: unknown }} */ (error).code
  return (
    code === 'ENOENT'
    || code === 'SUBPROCESS_EXECUTABLE_NOT_FOUND'
    || error.name === 'SubprocessExecutableNotFoundError'
  )
}

/**
 * @param {{ mode?: 'local' | 'ssh', execCli: (argv: string[], signal: AbortSignal) => Promise<{ exitCode: number, stdout: string, stderr: string, timedOut: boolean, stdoutTruncated?: boolean, stderrTruncated?: boolean, connectionFailed?: boolean }> }} target
 * @param {string[]} argv
 * @param {AbortSignal} signal
 */
export async function runCli(target, argv, signal) {
  let result
  try {
    result = await target.execCli(argv, signal)
  } catch (error) {
    if (isAbortError(error)) throw error
    if (signal?.aborted) throw toAbortError(signal)
    if (isPermissionDeniedError(error)) {
      return {
        envelope: {
          ok: false,
          cliVersion: null,
          serverVersion: null,
          data: null,
          error: {
            code: ErrorCodes.PERMISSION_DENIED,
            message: redactText(error.message).text,
          },
        },
      }
    }
    if (isExecutableNotFoundError(error)) {
      return {
        envelope: {
          ok: false,
          cliVersion: null,
          serverVersion: null,
          data: null,
          error: {
            code: 'CLI_NOT_FOUND',
            message: redactText(error.message).text,
          },
        },
      }
    }
    throw error
  }
  if (result.timedOut) {
    return {
      envelope: {
        ok: false,
        cliVersion: null,
        serverVersion: null,
        data: null,
        error: {
          code: ErrorCodes.OPERATION_TIMEOUT,
          message: 'the fast-https command timed out and was not retried',
        },
      },
    }
  }
  // Reuse explicit transport-layer connectionFailed flag; fallback check applies strictly
  // to SSH targets with OpenSSH transport exit code 255 and stderr evidence, never stdout.
  const isSshTransportFailure = result.connectionFailed === true
    || (target.mode === 'ssh' && isSshTransportFailureResult(result))
  if (isSshTransportFailure) {
    const detail = 'SSH connection or host key verification failed'
    return {
      envelope: {
        ok: false,
        cliVersion: null,
        serverVersion: null,
        data: null,
        error: { code: ErrorCodes.CONNECTION_FAILED, message: detail },
      },
    }
  }
  if (result.stdoutTruncated) {
    return {
      envelope: {
        ok: false,
        cliVersion: null,
        serverVersion: null,
        data: null,
        error: {
          code: ErrorCodes.INVALID_ARGUMENT,
          message: 'CLI stdout exceeded the configured maxReadBytes limit and was truncated',
        },
        parseFailed: true,
      },
    }
  }
  const envelope = parseCliEnvelope(result.stdout, {
    command: argv.slice(1, 3).join(' '),
    exitCode: result.exitCode,
  })
  if (envelope.parseFailed && result.exitCode !== 0) {
    const permissionDenied = isPermissionDeniedText(result.stderr)
    if (result.stderrTruncated) {
      // Never expose truncated stderr directly: boundary truncation can split a secret and defeat redaction.
      return {
        envelope: {
          ok: false,
          cliVersion: null,
          serverVersion: null,
          data: null,
          error: {
            code: permissionDenied ? ErrorCodes.PERMISSION_DENIED : ErrorCodes.INVALID_ARGUMENT,
            message: permissionDenied
              ? 'Permission denied while running fast-https CLI (stderr was truncated and omitted)'
              : 'CLI command failed with non-JSON stdout (stderr was truncated and omitted)',
          },
          ...(permissionDenied ? {} : { parseFailed: true }),
        },
      }
    }
    if (permissionDenied) {
      return {
        envelope: {
          ok: false,
          cliVersion: null,
          serverVersion: null,
          data: null,
          error: {
            code: ErrorCodes.PERMISSION_DENIED,
            message: redactText(result.stderr.trim() || 'Permission denied while running fast-https CLI').text,
          },
        },
      }
    }
  }
  return { envelope }
}
