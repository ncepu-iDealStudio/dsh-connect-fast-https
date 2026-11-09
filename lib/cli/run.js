/**
 * Run one CLI argv list once.
 *
 * A timeout or an unknown operation does not cause a second call.
 *
 * @module dsh-connect-fast-https/lib/cli/run
 */

import { ErrorCodes } from './errors.js'
import { parseCliEnvelope } from './envelope.js'

const HOST_KEY = /host key verification failed|remote host identification has changed|not known|no matching host key|host key for .* has changed/i

/**
 * @param {string | undefined} text
 */
export function isHostKeyFailure(text) {
  return HOST_KEY.test(String(text ?? ''))
}

/**
 * @param {{ execCli: (argv: string[], signal: AbortSignal) => Promise<{ exitCode: number, stdout: string, stderr: string, timedOut: boolean, connectionFailed?: boolean }> }} target
 * @param {string[]} argv
 * @param {AbortSignal} signal
 */
export async function runCli(target, argv, signal) {
  const result = await target.execCli(argv, signal)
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
  if (result.connectionFailed || isHostKeyFailure(result.stderr) || isHostKeyFailure(result.stdout)) {
    const detail = (result.stderr || result.stdout || 'SSH host key verification failed').trim()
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
  const envelope = parseCliEnvelope(result.stdout)
  if (envelope.parseFailed && result.stderr.trim().length > 0) {
    envelope.error = { code: envelope.error?.code ?? ErrorCodes.INVALID_ARGUMENT, message: result.stderr.trim() }
  }
  return { envelope }
}
