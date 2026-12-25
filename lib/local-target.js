import { spawnCollected, toAbortError } from './cli/spawn.js'

export function createLocalTarget({ config, subprocess, limits }) {
  const resolveSubprocess = typeof subprocess === 'function' ? subprocess : () => subprocess

  return {
    id: config.id,
    label: config.label || config.id,
    mode: /** @type {'local'} */ ('local'),
    cliPath: config.cliPath || 'fast-https',
    capabilities: {
      read: config.allow.read,
      get runCommands() {
        return resolveSubprocess() !== undefined
      },
    },

    async execCli(args, signal) {
      if (signal?.aborted) throw toAbortError(signal)
      const runtime = resolveSubprocess()
      if (runtime === undefined) {
        throw new Error(`server "${config.id}" cannot run the fast-https CLI because this profile has no subprocess service`)
      }
      const [bin, ...rest] = args
      const executable = typeof runtime.resolveExecutable === 'function'
        ? await runtime.resolveExecutable(bin, undefined, signal)
        : bin
      if (signal?.aborted) throw toAbortError(signal)
      return spawnCollected({
        subprocess: runtime,
        argv: [executable, ...rest],
        cwd: process.cwd(),
        signal,
        maxReadBytes: limits.maxReadBytes,
        timeoutSecs: limits.commandTimeoutSecs,
      })
    },
  }
}
