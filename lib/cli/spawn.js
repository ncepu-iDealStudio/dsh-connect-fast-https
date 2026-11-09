/**
 * Spawn one argv list through `ctx.subprocess` and collect bounded output.
 * The argv is passed through unchanged. This helper never invokes a shell.
 *
 * @module dsh-connect-fast-https/lib/cli/spawn
 */

/**
 * @param {object} options
 * @param {object} options.subprocess
 * @param {string[]} options.argv
 * @param {string} options.cwd
 * @param {AbortSignal} options.signal
 * @param {number} options.maxReadBytes
 * @param {number} options.timeoutSecs
 * @returns {Promise<{ exitCode: number, stdout: string, stderr: string, timedOut: boolean }>}
 */
export async function spawnCollected(options) {
  const handle = options.subprocess.spawn({
    argv: options.argv,
    cwd: options.cwd,
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: options.maxReadBytes },
      stderr: { maxBytes: options.maxReadBytes },
    },
    graceMs: 5000,
    signal: options.signal,
  })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    handle.terminate()
  }, Math.max(1, options.timeoutSecs * 1000))
  try {
    const done = await handle.done
    const exitCode = typeof done?.exitCode === 'number' ? done.exitCode : -1
    return {
      exitCode,
      stdout: handle.collected?.stdout?.readFrom(0).text ?? '',
      stderr: handle.collected?.stderr?.readFrom(0).text ?? '',
      timedOut,
    }
  } finally {
    clearTimeout(timer)
  }
}
