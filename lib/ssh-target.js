/**
 * SSH transport. Remote work is an argv list on `ssh`. Host keys are checked
 * strictly. Unknown hosts are not accepted. Passwords are not placed on argv.
 *
 * @module dsh-connect-fast-https/lib/ssh-target
 */

import { spawnCollected, toAbortError } from './cli/spawn.js'
import { isSshTransportFailureResult } from './cli/run.js'

const HOST_KEY_BYPASS = /StrictHostKeyChecking\s*=\s*(no|accept-new)|UserKnownHostsFile\s*=\s*\/dev\/null/i

/** Quote one argument for the remote shell that OpenSSH invokes. */
export function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`
}

/**
 * Build the local `ssh` argument vector.
 * Remote arguments are individually quoted and remain one element each.
 *
 * @param {object} ssh
 * @param {readonly string[]} remoteArgv
 * @returns {string[]}
 */
export function sshArgv(ssh, remoteArgv) {
  if (typeof ssh.user !== 'string' || ssh.user.trim().length === 0) {
    throw new Error('ssh.user is required. Use a dedicated account such as fasthttps-ops, not an empty user.')
  }
  for (const extra of ssh.extraArgs ?? []) {
    if (HOST_KEY_BYPASS.test(String(extra))) {
      throw new Error('ssh.extraArgs cannot disable host key checking')
    }
  }
  if (ssh.extraArgs?.length) throw new Error('Custom SSH arguments are disabled')
  const target = `${ssh.user}@${ssh.host}`
  const args = [
    '-o', `ConnectTimeout=${ssh.connectTimeoutSecs}`,
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'BatchMode=yes',
  ]
  if (ssh.knownHostsFile) args.push('-o', `UserKnownHostsFile=${ssh.knownHostsFile}`)
  if (ssh.port && ssh.port !== 22) args.push('-p', String(ssh.port))
  if (ssh.privateKeyPath) args.push('-i', ssh.privateKeyPath)
  args.push('--', target, ...remoteArgv.map((arg) => shellQuote(arg)))
  return args
}

/**
 * @param {object} config
 * @returns {Error}
 */
export function passwordAuthError(config) {
  return new Error(
    `server "${config.id}" declares ssh.passwordEnv, but password authentication is not supported: ` +
    'a password on ssh\'s command line is visible to every local process. ' +
    'Install a public key and set ssh.privateKeyPath, or run an ssh-agent on the host instead.',
  )
}

/**
 * @param {object} args
 * @param {object} args.config
 * @param {object} args.subprocess
 * @param {object} args.limits
 */
export function createSshTarget({ config, subprocess, limits }) {
  const ssh = config.ssh
  if (!ssh.host) throw new Error(`server "${config.id}" uses mode "ssh" but declares no host`)
  if (!ssh.user || ssh.user.trim().length === 0) {
    throw new Error(`server "${config.id}" uses mode "ssh" but declares no ssh.user`)
  }
  const resolveSubprocess = typeof subprocess === 'function' ? subprocess : () => subprocess

  async function execRemote(remoteArgv, signal) {
    if (signal?.aborted) throw toAbortError(signal)
    if (ssh.passwordEnv.trim().length > 0) throw passwordAuthError(config)
    const runtime = resolveSubprocess()
    if (runtime === undefined) {
      throw new Error(`server "${config.id}" needs \`ssh\` mode but this profile has no subprocess service`)
    }
    const executable = await runtime.resolveExecutable('ssh', undefined, signal)
    if (signal?.aborted) throw toAbortError(signal)
    const result = await spawnCollected({
      subprocess: runtime,
      argv: [executable, ...sshArgv(ssh, remoteArgv)],
      cwd: process.cwd(),
      signal,
      maxReadBytes: limits.maxReadBytes,
      timeoutSecs: limits.commandTimeoutSecs,
    })
    if (isSshTransportFailureResult(result)) {
      return { ...result, connectionFailed: true }
    }
    return result
  }

  return {
    id: config.id,
    label: config.label || config.id,
    mode: /** @type {'ssh'} */ ('ssh'),
    cliPath: config.cliPath || 'fast-https',
    capabilities: {
      read: config.allow.read,
      get runCommands() {
        return resolveSubprocess() !== undefined
      },
    },

    async execCli(args, signal) {
      return execRemote(args, signal)
    },
  }
}
