/**
 * SSH transport. Remote work is an argv list on `ssh`. Host keys are checked
 * strictly. Unknown hosts are not accepted. Passwords are not placed on argv.
 *
 * @module dsh-connect-fast-https/lib/ssh-target
 */

import { spawnCollected } from './cli/spawn.js'
import { isHostKeyFailure } from './cli/run.js'
import { assertContainedPath } from './transport.js'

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
  const target = `${ssh.user}@${ssh.host}`
  const args = [
    '-o', `ConnectTimeout=${ssh.connectTimeoutSecs}`,
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'BatchMode=yes',
  ]
  if (ssh.knownHostsFile) args.push('-o', `UserKnownHostsFile=${ssh.knownHostsFile}`)
  if (ssh.port && ssh.port !== 22) args.push('-p', String(ssh.port))
  if (ssh.privateKeyPath) args.push('-i', ssh.privateKeyPath)
  for (const extra of ssh.extraArgs ?? []) args.push(extra)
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
 * @param {object} [args.credentials]
 * @param {object} args.limits
 */
export function createSshTarget({ config, subprocess, credentials: _credentials, limits }) {
  const ssh = config.ssh
  const rootPaths = {
    config: config.paths.configDir,
    log: config.paths.logDir,
    data: config.paths.dataDir,
    cert: '',
    pid: '',
  }

  if (!ssh.host) throw new Error(`server "${config.id}" uses mode "ssh" but declares no host`)
  if (!ssh.user || ssh.user.trim().length === 0) {
    throw new Error(`server "${config.id}" uses mode "ssh" but declares no ssh.user`)
  }

  /** @param {'config'|'log'|'data'} root */
  function rootPath(root) {
    const value = rootPaths[root]
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new Error(`server "${config.id}" has no ${root} directory configured`)
    }
    return value
  }

  /** @param {'config'|'log'|'data'} root @param {string} path */
  function absolute(root, path) {
    const base = rootPath(root).replace(/[/\\]+$/, '')
    const relative = String(path ?? '').trim()
    return relative.length === 0 ? base : `${base}/${assertContainedPath(relative)}`
  }

  /**
   * @param {string[]} remoteArgv
   * @param {AbortSignal} signal
   */
  async function execRemote(remoteArgv, signal) {
    if (ssh.passwordEnv.trim().length > 0) throw passwordAuthError(config)
    const executable = await subprocess.resolveExecutable('ssh')
    const result = await spawnCollected({
      subprocess,
      argv: [executable, ...sshArgv(ssh, remoteArgv)],
      cwd: process.cwd(),
      signal,
      maxReadBytes: limits.maxReadBytes,
      timeoutSecs: limits.commandTimeoutSecs,
    })
    if (isHostKeyFailure(result.stderr) || isHostKeyFailure(result.stdout)) {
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
      readFiles: config.allow.read,
      runCommands: true,
    },

    setDiscoveredRoots(roots) {
      if (roots.config) rootPaths.config = roots.config
      if (roots.log) rootPaths.log = roots.log
      if (roots.cert) rootPaths.cert = roots.cert
      if (roots.pid) rootPaths.pid = roots.pid
    },

    rootPath,

    async probe(signal) {
      const result = await execRemote(['printf', '%s', 'ok'], signal)
      if (result.connectionFailed || result.exitCode !== 0) {
        return {
          ok: false,
          detail: (result.stderr || result.stdout).trim() || `ssh exited ${result.exitCode}`,
        }
      }
      return { ok: true, detail: 'ssh is reachable' }
    },

    async list(root, path, signal) {
      const dir = absolute(root, path)
      const result = await execRemote(['ls', '-1', dir], signal)
      if (result.timedOut) throw new Error(`listing on server "${config.id}" timed out`)
      if (result.exitCode !== 0) {
        throw new Error(`listing on server "${config.id}" failed: ${(result.stderr || result.stdout).trim()}`)
      }
      const prefix = String(path ?? '').trim()
      return result.stdout.split('\n').filter((name) => name.length > 0).map((name) => ({
        path: prefix.length === 0 ? name : `${assertContainedPath(prefix)}/${name}`,
        type: /** @type {const} */ ('file'),
      }))
    },

    async readFile(root, path, signal) {
      const file = absolute(root, path)
      const result = await execRemote(['tail', '-c', String(limits.maxReadBytes), '--', file], signal)
      if (result.timedOut) throw new Error(`reading on server "${config.id}" timed out`)
      if (result.exitCode !== 0) {
        throw new Error(`reading on server "${config.id}" failed: ${(result.stderr || result.stdout).trim()}`)
      }
      const truncated = result.stdout.length >= limits.maxReadBytes
      return { path: file, text: result.stdout, truncated }
    },

    async execCli(args, signal) {
      return execRemote(args, signal)
    },
  }
}
