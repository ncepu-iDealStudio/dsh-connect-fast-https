import { spawnCollected } from './cli/spawn.js'

export function createLocalTarget({ config, subprocess, limits }) {
  return {
    id: config.id,
    label: config.label || config.id,
    mode: /** @type {'local'} */ ('local'),
    cliPath: config.cliPath || 'fast-https',
    capabilities: {
      read: config.allow.read,
      runCommands: subprocess !== undefined,
    },

    async execCli(args, signal) {
      if (subprocess === undefined) {
        throw new Error(`server "${config.id}" cannot run the fast-https CLI because this profile has no subprocess service`)
      }
      const [bin, ...rest] = args
      const executable = /[/\\]/.test(bin) ? bin : await subprocess.resolveExecutable(bin)
      return spawnCollected({
        subprocess,
        argv: [executable, ...rest],
        cwd: process.cwd(),
        signal,
        maxReadBytes: limits.maxReadBytes,
        timeoutSecs: limits.commandTimeoutSecs,
      })
    },
  }
}
