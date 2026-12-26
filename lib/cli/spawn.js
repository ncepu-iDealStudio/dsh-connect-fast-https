/**
 * Spawn one argv list through `ctx.subprocess` and collect bounded output.
 * The argv is passed through unchanged. This helper never invokes a shell.
 *
 * @module dsh-connect-fast-https/lib/cli/spawn
 */

const DEFAULT_GRACE_MS = 5000
const POST_GRACE_BUFFER_MS = 1000

/**
 * Convert an aborted signal into an AbortError compatible with DSH tools.
 *
 * When `hostResponded` is false, the caller stopped waiting after the bounded
 * grace period without confirmation that the child process has exited.
 * When `remoteTransport` is true (SSH), terminating the local SSH client never
 * implies that the remote command has exited.
 *
 * @param {AbortSignal | undefined} signal
 * @param {{ hostResponded?: boolean, remoteTransport?: boolean }} [options]
 * @returns {Error & { hostResponded?: boolean }}
 */
export function toAbortError(signal, { hostResponded = true, remoteTransport = false } = {}) {
  if (remoteTransport) {
    const customReason = typeof signal?.reason === 'string' && signal.reason.length > 0
      ? `${signal.reason}: `
      : ''
    const message = hostResponded
      ? `${customReason}The remote fast-https SSH operation was aborted; local SSH process exited, but remote command exit is not confirmed`
      : `${customReason}The remote fast-https SSH operation was aborted; stopped waiting after grace period without confirmed local SSH or remote command exit`
    const error = /** @type {Error & { hostResponded?: boolean }} */ (new DOMException(message, 'AbortError'))
    error.hostResponded = hostResponded
    return error
  }
  if (hostResponded && signal?.reason instanceof Error && signal.reason.name === 'AbortError') {
    try {
      /** @type {Error & { hostResponded?: boolean }} */ (signal.reason).hostResponded = true
    } catch {
      // Frozen caller-supplied AbortError; return unchanged.
    }
    return /** @type {Error & { hostResponded?: boolean }} */ (signal.reason)
  }
  const message = hostResponded
    ? (typeof signal?.reason === 'string' && signal.reason.length > 0
      ? signal.reason
      : 'The fast-https CLI operation was aborted')
    : 'The fast-https CLI operation was aborted; stopped waiting after grace period without confirmed process exit'
  const error = /** @type {Error & { hostResponded?: boolean }} */ (new DOMException(message, 'AbortError'))
  error.hostResponded = hostResponded
  return error
}

/**
 * Safely read collected output buffers without throwing.
 *
 * @param {object} handle
 */
function readCollected(handle) {
  let stdoutRead
  let stderrRead
  try {
    stdoutRead = handle.collected?.stdout?.readFrom(0)
  } catch {
    stdoutRead = undefined
  }
  try {
    stderrRead = handle.collected?.stderr?.readFrom(0)
  } catch {
    stderrRead = undefined
  }
  const stdoutTruncated = Boolean(stdoutRead?.lossy)
  const stderrTruncated = Boolean(stderrRead?.lossy)
  return {
    stdout: stdoutRead?.text ?? '',
    stderr: stderrRead?.text ?? '',
    stdoutTruncated,
    stderrTruncated,
  }
}

/**
 * @param {object} options
 * @param {object} options.subprocess
 * @param {string[]} options.argv
 * @param {string} options.cwd
 * @param {AbortSignal} options.signal
 * @param {number} options.maxReadBytes
 * @param {number} options.timeoutSecs
 * @param {number} [options.graceMs]
 * @param {boolean} [options.remoteTransport]
 * @returns {Promise<{ exitCode: number, stdout: string, stderr: string, timedOut: boolean, stdoutTruncated?: boolean, stderrTruncated?: boolean, truncated?: boolean }>}
 */
export async function spawnCollected(options) {
  const remoteTransport = options.remoteTransport === true
  if (options.signal?.aborted) {
    throw toAbortError(options.signal, { hostResponded: true, remoteTransport })
  }
  const graceMs = typeof options.graceMs === 'number' && Number.isFinite(options.graceMs) && options.graceMs > 0
    ? options.graceMs
    : DEFAULT_GRACE_MS
  const handle = options.subprocess.spawn({
    argv: options.argv,
    cwd: options.cwd,
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: options.maxReadBytes },
      stderr: { maxBytes: options.maxReadBytes },
    },
    graceMs,
    signal: options.signal,
  })

  /** @type {'none' | 'timeout' | 'abort'} */
  let stopCause = 'none'
  let terminated = false
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let settleTimer
  /** @type {(value: { exitCode: null, signal: null, __fallback: 'timeout' | 'abort' }) => void} */
  let resolveFallback = () => {}

  const terminateOnce = () => {
    if (terminated) return
    terminated = true
    try {
      handle.terminate?.()
    } catch {
      // A failing terminate() must not mask timeout/abort handling or block bounded cleanup.
    }
  }

  const postGraceMs = graceMs + (graceMs >= 1000 ? POST_GRACE_BUFFER_MS : graceMs)
  const fallbackPromise = new Promise((resolve) => {
    resolveFallback = resolve
  })

  /** @param {'timeout' | 'abort'} cause */
  const armSettleFallback = (cause) => {
    if (settleTimer !== undefined) return
    settleTimer = setTimeout(() => {
      resolveFallback({ exitCode: null, signal: null, __fallback: cause })
    }, Math.max(1, postGraceMs))
    settleTimer.unref?.()
  }

  const timer = setTimeout(() => {
    if (stopCause !== 'none' || options.signal?.aborted) return
    stopCause = 'timeout'
    terminateOnce()
    armSettleFallback('timeout')
  }, Math.max(1, options.timeoutSecs * 1000))
  timer.unref?.()

  const onAbort = () => {
    if (stopCause !== 'none') return
    stopCause = 'abort'
    clearTimeout(timer)
    terminateOnce()
    armSettleFallback('abort')
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })

  // Prevent unhandled rejection when fallback wins or host settles late with an error.
  const donePromise = Promise.resolve(handle.done)
  donePromise.catch(() => {})

  const formatResult = (exitCode, timedOut) => {
    const { stdout, stderr, stdoutTruncated, stderrTruncated } = readCollected(handle)
    return {
      exitCode,
      stdout,
      stderr,
      timedOut,
      ...(stdoutTruncated ? { stdoutTruncated: true } : {}),
      ...(stderrTruncated ? { stderrTruncated: true } : {}),
      ...(stdoutTruncated || stderrTruncated ? { truncated: true } : {}),
    }
  }

  try {
    let done
    let doneError
    let doneRejected = false
    try {
      done = await Promise.race([donePromise, fallbackPromise])
    } catch (error) {
      doneError = error
      doneRejected = true
    }

    if (stopCause === 'timeout') {
      // Timeout was the first stop cause; preserve OPERATION_TIMEOUT even if terminate() caused handle.done to reject.
      const exitCode = !doneRejected && typeof done?.exitCode === 'number' ? done.exitCode : -1
      return formatResult(exitCode, true)
    }

    if (stopCause === 'abort' || options.signal?.aborted) {
      const hostResponded = doneRejected || done?.__fallback !== 'abort'
      throw toAbortError(options.signal, { hostResponded, remoteTransport })
    }

    if (doneRejected) {
      throw doneError
    }

    const exitCode = typeof done?.exitCode === 'number' ? done.exitCode : -1
    return formatResult(exitCode, false)
  } finally {
    clearTimeout(timer)
    if (settleTimer !== undefined) clearTimeout(settleTimer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}
