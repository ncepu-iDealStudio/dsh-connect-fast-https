/**
 * Run one CLI argv list once.
 *
 * A timeout, connection error, or unknown operation never triggers a retry,
 * fallback channel, or target switch.
 *
 * @module dsh-connect-fast-https/lib/cli/run
 */

import { ErrorCodes } from './errors.js'
import { parseCliEnvelope } from './envelope.js'
import { redactText } from './redact.js'
import { getSubprocessStage, isSanitizedAbortError, toAbortError } from './spawn.js'
import { isPublicSshPreconditionError } from '../ssh-target.js'

/** OpenSSH exit code when SSH itself fails before/without remote command completion. */
export const SSH_TRANSPORT_EXIT_CODE = 255
/** POSIX shell exit code when the remote command executable is not found. */
export const REMOTE_COMMAND_NOT_FOUND_EXIT_CODE = 127
/** POSIX shell exit code when the remote command exists but is not executable. */
export const REMOTE_COMMAND_NOT_EXECUTABLE_EXIT_CODE = 126

const HOST_KEY_CHANGED = /remote host identification has changed|host key for .* has changed|offending (?:\S+ )?key in/i
const HOST_KEY_VERIFICATION_FAILED = /host key verification failed|the authenticity of host .* can'?t be established|no [a-z0-9-]+ host key is known for|no matching host key/i
const SSH_AUTH_FAILED = /permission denied\s*\([^)]*(?:publickey|password|keyboard-interactive|gssapi|hostbased)[^)]*\)|too many authentication failures|authentication failed|no more authentication methods to try|sign_and_send_pubkey|load key\b|no such identity:|unprotected private key file|bad permissions|permissions .* for .* are too open/i
const SSH_DNS_FAILED = /could not resolve hostname|name or service not known|temporary failure in name resolution|nodename nor servname provided|no address associated with hostname|non-recoverable failure in name resolution/i
const SSH_CONNECTION_REFUSED = /connection refused/i
const SSH_CONNECTION_TIMED_OUT = /connection timed out|operation timed out/i
const SSH_NETWORK_UNREACHABLE = /network is unreachable|no route to host|host is down|network is down/i
const SSH_CONNECTION_CLOSED = /connection closed by|connection reset by peer|broken pipe|client_loop:\s*send disconnect|kex_exchange_identification|banner exchange|closed by remote host|unexpected eof|connection lost/i
const CLI_UNSUPPORTED_STDERR = /\bunknown command\b|\bunknown flag\b|\bunknown shorthand flag\b|flag provided but not defined|unrecognized option|unknown option|does not support\s+--json|unsupported command/i
const PERMISSION_DENIED = /permission denied|\beacces\b|\beperm\b|operation not permitted/i

/**
 * Detect OpenSSH host key verification or host key change messages in stderr.
 *
 * @param {string | undefined} text
 */
export function isHostKeyFailure(text) {
  const sample = String(text ?? '')
  return HOST_KEY_CHANGED.test(sample) || HOST_KEY_VERIFICATION_FAILED.test(sample)
}

/**
 * Single-source classifier for SSH transport, authentication, and remote CLI
 * invocation failures. Only inspects `exitCode` and `stderr` — never `stdout`.
 *
 * Callers must only invoke this after confirming stdout does not contain a
 * valid, contract-compliant Fast-Https JSON business envelope.
 *
 * @param {{ exitCode?: number, stderr?: string, stderrTruncated?: boolean }} result
 * @returns {{ code: string, message: string, category: string } | null}
 */
export function classifySshFailure(result) {
  const exitCode = result?.exitCode
  if (typeof exitCode !== 'number' || exitCode === 0) return null
  const stderr = String(result?.stderr ?? '')

  if (exitCode === SSH_TRANSPORT_EXIT_CODE) {
    if (HOST_KEY_CHANGED.test(stderr)) {
      return {
        code: ErrorCodes.CONNECTION_FAILED,
        category: 'host_key_changed',
        message: 'SSH host key mismatch: remote host identification has changed; stop and verify the host fingerprint through a trusted channel',
      }
    }
    if (HOST_KEY_VERIFICATION_FAILED.test(stderr)) {
      return {
        code: ErrorCodes.CONNECTION_FAILED,
        category: 'host_key_verification_failed',
        message: 'SSH host key verification failed: host key is unknown or not trusted; verify the fingerprint out-of-band and update known_hosts',
      }
    }
    if (SSH_AUTH_FAILED.test(stderr)) {
      return {
        code: ErrorCodes.PERMISSION_DENIED,
        category: 'auth_failed',
        message: 'SSH authentication failed: public key was rejected or key access was denied',
      }
    }
    if (SSH_DNS_FAILED.test(stderr)) {
      return {
        code: ErrorCodes.CONNECTION_FAILED,
        category: 'dns_failed',
        message: 'SSH DNS resolution failed: could not resolve target hostname',
      }
    }
    if (SSH_CONNECTION_REFUSED.test(stderr)) {
      return {
        code: ErrorCodes.CONNECTION_FAILED,
        category: 'connection_refused',
        message: 'SSH connection refused by remote host',
      }
    }
    if (SSH_CONNECTION_TIMED_OUT.test(stderr)) {
      return {
        code: ErrorCodes.CONNECTION_FAILED,
        category: 'connect_timeout',
        message: 'SSH connection timed out while connecting to remote host',
      }
    }
    if (SSH_NETWORK_UNREACHABLE.test(stderr)) {
      return {
        code: ErrorCodes.CONNECTION_FAILED,
        category: 'network_unreachable',
        message: 'SSH network unreachable: no route to remote host',
      }
    }
    if (SSH_CONNECTION_CLOSED.test(stderr)) {
      return {
        code: ErrorCodes.CONNECTION_FAILED,
        category: 'connection_closed',
        message: 'SSH connection was unexpectedly closed or interrupted; remote command state is unknown and was not retried',
      }
    }
    return {
      code: ErrorCodes.CONNECTION_FAILED,
      category: 'transport_failed',
      message: result?.stderrTruncated
        ? 'SSH connection failed (stderr was truncated and omitted)'
        : 'SSH connection failed (exit code 255)',
    }
  }

  if (exitCode === REMOTE_COMMAND_NOT_FOUND_EXIT_CODE) {
    return {
      code: 'CLI_NOT_FOUND',
      category: 'remote_cli_not_found',
      message: 'Remote fast-https CLI executable was not found on the target host',
    }
  }

  if (exitCode === REMOTE_COMMAND_NOT_EXECUTABLE_EXIT_CODE) {
    return {
      code: ErrorCodes.PERMISSION_DENIED,
      category: 'remote_cli_permission_denied',
      message: 'Remote fast-https CLI is not executable or permission was denied on the target host',
    }
  }

  if (CLI_UNSUPPORTED_STDERR.test(stderr)) {
    return {
      code: 'CAPABILITY_UNAVAILABLE',
      category: 'remote_cli_unsupported',
      message: 'Remote fast-https CLI does not support the requested command or --json contract; check the remote CLI version',
    }
  }

  return null
}

/**
 * Compatibility helper checking whether an SSH exit result represents an
 * OpenSSH transport-layer failure (exit code 255).
 *
 * @param {{ exitCode?: number, stderr?: string, stderrTruncated?: boolean }} result
 */
export function isSshTransportFailureResult(result) {
  return result?.exitCode === SSH_TRANSPORT_EXIT_CODE && classifySshFailure(result) !== null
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
 * Inspect error and optional `cause` for permission-denied indicators.
 *
 * @param {unknown} error
 */
function isPermissionDeniedError(error) {
  if (!(error instanceof Error)) return false
  const candidates = [error]
  if (error.cause instanceof Error) candidates.push(error.cause)
  for (const item of candidates) {
    const code = /** @type {{ code?: unknown }} */ (item).code
    if (code === 'EACCES' || code === 'EPERM' || isPermissionDeniedText(item.message)) {
      return true
    }
  }
  return false
}

/**
 * Inspect error and optional `cause` for missing-executable indicators,
 * covering Node errno (`ENOENT`) and DSH subprocess codes
 * (`SUBPROCESS_EXECUTABLE_NOT_FOUND`, `SUBPROCESS_SPAWN_NOT_FOUND`).
 *
 * @param {unknown} error
 */
function isExecutableNotFoundError(error) {
  if (!(error instanceof Error)) return false
  const candidates = [error]
  if (error.cause instanceof Error) candidates.push(error.cause)
  for (const item of candidates) {
    const code = /** @type {{ code?: unknown }} */ (item).code
    if (
      code === 'ENOENT'
      || code === 'SUBPROCESS_EXECUTABLE_NOT_FOUND'
      || code === 'SUBPROCESS_SPAWN_NOT_FOUND'
      || item.name === 'SubprocessExecutableNotFoundError'
    ) {
      return true
    }
  }
  return false
}

/**
 * @param {string} code
 * @param {string} message
 * @param {boolean} [parseFailed=false]
 */
function errorResult(code, message, parseFailed = false) {
  return {
    envelope: {
      ok: false,
      cliVersion: null,
      serverVersion: null,
      data: null,
      error: { code, message },
      ...(parseFailed ? { parseFailed: true } : {}),
    },
  }
}

/**
 * Build a sanitized timeout message for SSH targets that accurately reflects
 * the observed local termination state without assuming remote command exit.
 *
 * @param {'not-started' | 'local-exited' | 'host-error' | 'grace-timeout' | undefined} terminationState
 */
function sshTimeoutMessage(terminationState) {
  if (terminationState === 'local-exited') {
    return 'the remote fast-https command timed out and was not retried; termination was requested and local SSH process exit was observed, but remote command exit is unknown'
  }
  if (terminationState === 'host-error') {
    return 'the remote fast-https command timed out and was not retried; termination was requested and the host reported an error, so local SSH and remote command exit states are unknown'
  }
  return 'the remote fast-https command timed out and was not retried; termination was requested, stopped waiting after grace period, and local SSH and remote command exit states are unknown'
}

/**
 * @param {{ mode?: 'local' | 'ssh', execCli: (argv: string[], signal: AbortSignal) => Promise<{ exitCode: number, stdout: string, stderr: string, timedOut: boolean, stdoutTruncated?: boolean, stderrTruncated?: boolean, connectionFailed?: boolean, terminationState?: 'not-started' | 'local-exited' | 'host-error' | 'grace-timeout' }> }} target
 * @param {string[]} argv
 * @param {AbortSignal} signal
 */
export async function runCli(target, argv, signal) {
  const isSsh = target.mode === 'ssh'
  let result
  try {
    result = await target.execCli(argv, signal)
  } catch (error) {
    const stage = getSubprocessStage(error)
    if (isAbortError(error) || signal?.aborted) {
      if (isSanitizedAbortError(error)) throw error
      throw toAbortError(signal, {
        hostResponded: true,
        remoteTransport: isSsh,
        terminationState: stage === 'before-start' ? 'not-started' : 'host-error',
      })
    }
    if (isSsh && isPublicSshPreconditionError(error)) {
      throw error
    }
    if (isPermissionDeniedError(error)) {
      return errorResult(
        ErrorCodes.PERMISSION_DENIED,
        isSsh
          ? 'Permission denied while launching local SSH client (subprocess was not started)'
          : redactText(error.message).text,
      )
    }
    if (isExecutableNotFoundError(error)) {
      if (isSsh) {
        return errorResult(
          ErrorCodes.CONNECTION_FAILED,
          'Local SSH client executable was not found on the host (subprocess was not started)',
        )
      }
      return errorResult('CLI_NOT_FOUND', redactText(error.message).text)
    }
    if (isSsh) {
      // Never leak raw SSH host subprocess exceptions, causes, stacks, paths, or
      // credentials across the tool boundary.
      if (stage === 'before-start') {
        return errorResult(
          ErrorCodes.CONNECTION_FAILED,
          'SSH client could not be started due to a host subprocess error (subprocess was not started)',
        )
      }
      if (stage === 'running') {
        return errorResult(
          ErrorCodes.CONNECTION_FAILED,
          'SSH execution failed due to a host subprocess error; local SSH and remote command exit states are unknown and the command was not retried',
        )
      }
      return errorResult(
        ErrorCodes.CONNECTION_FAILED,
        'SSH execution failed due to an unexpected transport error; remote command state is unknown and the command was not retried',
      )
    }
    throw error
  }

  if (result.timedOut) {
    return errorResult(
      ErrorCodes.OPERATION_TIMEOUT,
      isSsh
        ? sshTimeoutMessage(result.terminationState)
        : 'the fast-https command timed out and was not retried',
    )
  }

  if (result.stdoutTruncated) {
    return errorResult(
      ErrorCodes.INVALID_ARGUMENT,
      'CLI stdout exceeded the configured maxReadBytes limit and was truncated',
      true,
    )
  }

  const envelope = parseCliEnvelope(result.stdout, {
    command: argv.slice(1, 3).join(' '),
    exitCode: result.exitCode,
  })

  // A valid, contract-compliant Fast-Https business envelope (success or
  // complete business error) always takes precedence over ambiguous stderr.
  if (!envelope.parseFailed) {
    return { envelope }
  }

  if (isSsh) {
    const classified = classifySshFailure(result)
    if (classified !== null) {
      return errorResult(classified.code, classified.message)
    }
    if (result.connectionFailed === true) {
      return errorResult(
        ErrorCodes.CONNECTION_FAILED,
        'SSH connection or host key verification failed',
      )
    }
    if (result.exitCode !== 0 && isPermissionDeniedText(result.stderr)) {
      return errorResult(
        ErrorCodes.PERMISSION_DENIED,
        result.stderrTruncated
          ? 'Permission denied while running remote fast-https CLI (stderr was truncated and omitted)'
          : 'Permission denied while running remote fast-https CLI',
      )
    }
  } else if (result.exitCode !== 0) {
    if (CLI_UNSUPPORTED_STDERR.test(String(result.stderr ?? ''))) {
      return errorResult(
        'CAPABILITY_UNAVAILABLE',
        'fast-https CLI does not support the requested command or --json contract; check the CLI version',
      )
    }
    const permissionDenied = isPermissionDeniedText(result.stderr)
    if (result.stderrTruncated) {
      // Never expose truncated stderr directly: boundary truncation can split a secret and defeat redaction.
      return errorResult(
        permissionDenied ? ErrorCodes.PERMISSION_DENIED : ErrorCodes.INVALID_ARGUMENT,
        permissionDenied
          ? 'Permission denied while running fast-https CLI (stderr was truncated and omitted)'
          : 'CLI command failed with non-JSON stdout (stderr was truncated and omitted)',
        !permissionDenied,
      )
    }
    if (permissionDenied) {
      return errorResult(
        ErrorCodes.PERMISSION_DENIED,
        redactText(result.stderr.trim() || 'Permission denied while running fast-https CLI').text,
      )
    }
  }

  if (result.stderrTruncated && result.exitCode !== 0) {
    return errorResult(
      ErrorCodes.INVALID_ARGUMENT,
      'CLI command failed with non-JSON stdout (stderr was truncated and omitted)',
      true,
    )
  }

  return { envelope }
}
