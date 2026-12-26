/**
 * Spawn one argv list through `ctx.subprocess` and collect bounded output.
 * The argv is passed through unchanged. This helper never invokes a shell.
 *
 * @module dsh-connect-fast-https/lib/cli/spawn
 */

const DEFAULT_GRACE_MS = 5000
const POST_GRACE_BUFFER_MS = 1000

const SANITIZED_ABORT = Symbol('dsh-connect-fast-https.sanitized-abort')
const SUBPROCESS_STAGE = Symbol('dsh-connect-fast-https.subprocess-stage')

/**
 * @typedef {'not-started' | 'local-exited' | 'host-error' | 'grace-timeout'} TerminationState
 */

/**
 * Tag a subprocess failure with its execution stage (`before-start` vs `running`)
 * without mutating public error messages.
 *
 * @param {unknown} error
 * @param {'before-start' | 'running'} stage
 * @returns {unknown}
 */
export function tagSubprocessStage(error, stage) {
  if (error !== null && (typeof error === 'object' || typeof error === 'function')) {
    try {
      Object.defineProperty(error, SUBPROCESS_STAGE, { value: stage, configurable: true })
      return error
    } catch {
      // Non-extensible thrown object; fall through to wrapper.
    }
  }
  const wrapper = new Error('host subprocess failure')
  Object.defineProperty(wrapper, SUBPROCESS_STAGE, { value: stage, configurable: true })
  return wrapper
}

/**
 * Read the tagged execution stage of a subprocess failure, if present.
 *
 * @param {unknown} error
 * @returns {'before-start' | 'running' | undefined}
 */
export function getSubprocessStage(error) {
  if (error !== null && (typeof error === 'object' || typeof error === 'function')) {
    const value = /** @type {Record<symbol, unknown>} */ (error)[SUBPROCESS_STAGE]
    if (value === 'before-start' || value === 'running') return value
  }
  return undefined
}

/**
 * Check whether an error is a sanitized AbortError created by `toAbortError`.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export function isSanitizedAbortError(error) {
  return error instanceof Error
    && error.name === 'AbortError'
    && /** @type {Record<symbol, unknown>} */ (error)[SANITIZED_ABORT] === true
}

/**
 * Convert an aborted signal into a sanitized AbortError compatible with DSH tools.
 *
 * Never echoes raw `signal.reason` strings or attaches raw `cause` objects so
 * secrets or internal paths cannot leak across the tool boundary.
 *
 * Explicitly separates host response (`hostResponded`) from confirmed local
 * process exit (`terminationState`), and never claims remote SSH command exit
 * is confirmed.
 *
 * @param {AbortSignal | undefined} _signal
 * @param {{ hostResponded?: boolean, remoteTransport?: boolean, terminationState?: TerminationState }} [options]
 * @returns {Error & { hostResponded: boolean, terminationState: TerminationState }}
 */
export function toAbortError(_signal, { hostResponded = true, remoteTransport = false, terminationState } = {}) {
  /** @type {TerminationState} */
  const state = terminationState ?? (hostResponded ? 'local-exited' : 'grace-timeout')
  const effectiveHostResponded = state === 'grace-timeout' ? false : hostResponded

  let message
  if (remoteTransport) {
    if (state === 'not-started') {
      message = 'The remote fast-https SSH operation was aborted before starting the local SSH subprocess'
    } else if (state === 'local-exited') {
      message = 'The remote fast-https SSH operation was aborted; termination was requested and local SSH process exit was observed, but remote command exit is unknown'
    } else if (state === 'host-error') {
      message = 'The remote fast-https SSH operation was aborted; termination was requested and the host reported an error, so local SSH and remote command exit states are unknown'
    } else {
      message = 'The remote fast-https SSH operation was aborted; termination was requested, stopped waiting after grace period, and local SSH and remote command exit states are unknown'
    }
  } else {
    if (state === 'not-started') {
      message = 'The fast-https CLI operation was aborted before starting the subprocess'
    } else if (state === 'local-exited') {
      message = 'The fast-https CLI operation was aborted'
    } else if (state === 'host-error') {
      message = 'The fast-https CLI operation was aborted; termination was requested and the host reported an error without confirmed process exit'
    } else {
      message = 'The fast-https CLI operation was aborted; stopped waiting after grace period without confirmed process exit'
    }
  }

  const error = /** @type {Error & { hostResponded: boolean, terminationState: TerminationState }} */ (
    new DOMException(message, 'AbortError')
  )
  error.hostResponded = effectiveHostResponded
  error.terminationState = state
  Object.defineProperty(error, SANITIZED_ABORT, { value: true })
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
 * @returns {Promise<{ exitCode: number, stdout: string, stderr: string, timedOut: boolean, stdoutTruncated?: boolean, stderrTruncated?: boolean, truncated?: boolean, terminationState?: TerminationState }>}
 */
export async function spawnCollected(options) {
  const remoteTransport = options.remoteTransport === true
  if (options.signal?.aborted) {
    throw toAbortError(options.signal, {
      hostResponded: true,
      remoteTransport,
      terminationState: 'not-started',
    })
  }
  const graceMs = typeof options.graceMs === 'number' && Number.isFinite(options.graceMs) && options.graceMs > 0
    ? options.graceMs
    : DEFAULT_GRACE_MS

  let handle
  try {
    handle = options.subprocess.spawn({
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
  } catch (error) {
    if ((error instanceof Error && error.name === 'AbortError') || options.signal?.aborted) {
      throw toAbortError(options.signal, {
        hostResponded: true,
        remoteTransport,
        terminationState: 'not-started',
      })
    }
    throw tagSubprocessStage(error, 'before-start')
  }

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

  /**
   * @param {number} exitCode
   * @param {boolean} timedOut
   * @param {TerminationState} [terminationState]
   */
  const formatResult = (exitCode, timedOut, terminationState) => {
    const { stdout, stderr, stdoutTruncated, stderrTruncated } = readCollected(handle)
    return {
      exitCode,
      stdout,
      stderr,
      timedOut,
      ...(terminationState ? { terminationState } : {}),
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
      /** @type {TerminationState} */
      const terminationState = doneRejected
        ? 'host-error'
        : (done?.__fallback === 'timeout' ? 'grace-timeout' : 'local-exited')
      const exitCode = !doneRejected && typeof done?.exitCode === 'number' ? done.exitCode : -1
      return formatResult(exitCode, true, terminationState)
    }

    if (stopCause === 'abort' || options.signal?.aborted) {
      /** @type {TerminationState} */
      const terminationState = doneRejected
        ? 'host-error'
        : (done?.__fallback === 'abort' ? 'grace-timeout' : 'local-exited')
      const hostResponded = doneRejected || done?.__fallback !== 'abort'
      throw toAbortError(options.signal, { hostResponded, remoteTransport, terminationState })
    }

    if (doneRejected) {
      if (doneError instanceof Error && doneError.name === 'AbortError') {
        throw toAbortError(options.signal, {
          hostResponded: true,
          remoteTransport,
          terminationState: 'host-error',
        })
      }
      throw tagSubprocessStage(doneError, 'running')
    }

    const exitCode = typeof done?.exitCode === 'number' ? done.exitCode : -1
    return formatResult(exitCode, false)
  } finally {
    clearTimeout(timer)
    if (settleTimer !== undefined) clearTimeout(settleTimer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}
