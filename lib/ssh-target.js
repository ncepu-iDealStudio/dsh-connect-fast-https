/**
 * SSH transport. Remote work is an argv list on `ssh`. Host keys are checked
 * strictly. Unknown hosts are not accepted. Passwords are not placed on argv.
 *
 * Transport error classification lives solely in `lib/cli/run.js` so SSH
 * transport building and stderr classification stay decoupled and single-source.
 *
 * @module dsh-connect-fast-https/lib/ssh-target
 */

import { spawnCollected, toAbortError } from './cli/spawn.js'

export const SSH_PORT_MIN = 1
export const SSH_PORT_MAX = 65535
export const SSH_CONNECT_TIMEOUT_MIN = 1
export const SSH_CONNECT_TIMEOUT_MAX = 300

const CONTROL_OR_LINE_BREAK = /[\u0000-\u001f\u007f-\u009f\r\n\u2028\u2029]/
const ANY_WHITESPACE = /\s/
const HOST_KEY_BYPASS = /StrictHostKeyChecking\s*=\s*(?:no|accept-new|off)|UserKnownHostsFile\s*=\s*(?:\/+dev\/+null|none)\b/i

/** Quote one argument for the remote shell that OpenSSH invokes. */
export function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`
}

/** @param {string} serverId */
function serverPrefix(serverId) {
  return serverId ? `server "${serverId}" has invalid ` : 'invalid '
}

/** @param {string} token */
function isBypassKnownHostsToken(token) {
  const cleaned = token.replace(/^["']|["']$/g, '').trim()
  if (cleaned.length === 0) return false
  if (/^none$/i.test(cleaned)) return true
  const collapsed = cleaned.replace(/\/+/g, '/')
  return collapsed.toLowerCase() === '/dev/null'
}

/**
 * Validate SSH configuration before constructing argv or spawning any process.
 * Error messages intentionally avoid echoing raw host/user/path values.
 *
 * @param {object} ssh
 * @param {string} [serverId='']
 * @returns {{
 *   host: string,
 *   user: string,
 *   port: number,
 *   connectTimeoutSecs: number,
 *   knownHostsFile: string,
 *   privateKeyPath: string,
 * }}
 */
export function validateSshConfig(ssh, serverId = '') {
  const prefix = serverPrefix(serverId)
  if (!ssh || typeof ssh !== 'object') {
    throw new Error(`${prefix}ssh configuration: expected an object`)
  }

  if (typeof ssh.host !== 'string' || ssh.host.length === 0) {
    throw new Error(serverId
      ? `server "${serverId}" uses mode "ssh" but declares no host`
      : 'ssh.host is required')
  }
  if (
    CONTROL_OR_LINE_BREAK.test(ssh.host)
    || ANY_WHITESPACE.test(ssh.host)
    || ssh.host.startsWith('-')
    || /[@/\\]/.test(ssh.host)
  ) {
    throw new Error(`${prefix}ssh.host: must be a valid hostname, IPv4/IPv6 address, or SSH alias without whitespace, control characters, leading "-", or "@"`)
  }

  if (typeof ssh.user !== 'string' || ssh.user.trim().length === 0) {
    throw new Error(serverId
      ? `server "${serverId}" uses mode "ssh" but declares no ssh.user`
      : 'ssh.user is required. Use a dedicated account such as fasthttps-ops, not an empty user.')
  }
  if (
    CONTROL_OR_LINE_BREAK.test(ssh.user)
    || ANY_WHITESPACE.test(ssh.user)
    || ssh.user.startsWith('-')
    || /[@:/\\]/.test(ssh.user)
  ) {
    throw new Error(`${prefix}ssh.user: must be a non-empty username without whitespace, control characters, leading "-", or "@:/\\"`)
  }

  const port = ssh.port === undefined ? 22 : ssh.port
  if (typeof port !== 'number' || !Number.isInteger(port) || port < SSH_PORT_MIN || port > SSH_PORT_MAX) {
    throw new Error(`${prefix}ssh.port: must be an integer between ${SSH_PORT_MIN} and ${SSH_PORT_MAX}`)
  }

  const connectTimeoutSecs = ssh.connectTimeoutSecs === undefined ? 10 : ssh.connectTimeoutSecs
  if (
    typeof connectTimeoutSecs !== 'number'
    || !Number.isInteger(connectTimeoutSecs)
    || connectTimeoutSecs < SSH_CONNECT_TIMEOUT_MIN
    || connectTimeoutSecs > SSH_CONNECT_TIMEOUT_MAX
  ) {
    throw new Error(`${prefix}ssh.connectTimeoutSecs: must be an integer between ${SSH_CONNECT_TIMEOUT_MIN} and ${SSH_CONNECT_TIMEOUT_MAX}`)
  }

  const knownHostsFile = ssh.knownHostsFile === undefined ? '' : ssh.knownHostsFile
  if (typeof knownHostsFile !== 'string') {
    throw new Error(`${prefix}ssh.knownHostsFile: must be a string`)
  }
  if (knownHostsFile.length > 0) {
    if (knownHostsFile.trim().length === 0 || CONTROL_OR_LINE_BREAK.test(knownHostsFile)) {
      throw new Error(`${prefix}ssh.knownHostsFile: must not be blank or contain control characters`)
    }
    if (knownHostsFile.trim().split(/\s+/).some(isBypassKnownHostsToken)) {
      throw new Error(`${prefix}ssh.knownHostsFile: cannot disable host key checking using /dev/null or none`)
    }
  }

  const privateKeyPath = ssh.privateKeyPath === undefined ? '' : ssh.privateKeyPath
  if (typeof privateKeyPath !== 'string') {
    throw new Error(`${prefix}ssh.privateKeyPath: must be a string`)
  }
  if (privateKeyPath.length > 0) {
    if (privateKeyPath.trim().length === 0 || CONTROL_OR_LINE_BREAK.test(privateKeyPath)) {
      throw new Error(`${prefix}ssh.privateKeyPath: must not be blank or contain control characters`)
    }
  }

  if (ssh.extraArgs !== undefined && !Array.isArray(ssh.extraArgs)) {
    throw new Error(`${prefix}ssh.extraArgs: must be an empty array`)
  }
  for (const extra of ssh.extraArgs ?? []) {
    if (HOST_KEY_BYPASS.test(String(extra))) {
      throw new Error('ssh.extraArgs cannot disable host key checking')
    }
  }
  if (ssh.extraArgs?.length) {
    throw new Error('Custom SSH arguments are disabled')
  }

  return {
    host: ssh.host,
    user: ssh.user,
    port,
    connectTimeoutSecs,
    knownHostsFile,
    privateKeyPath,
  }
}

/**
 * Build the local `ssh` argument vector.
 * Remote arguments are individually quoted and remain one element each.
 *
 * Security options locked via `-o` precede any `~/.ssh/config` settings
 * (OpenSSH first-match wins) while preserving SSH host alias and `ProxyJump`
 * compatibility. `IdentitiesOnly=yes` is applied whenever `privateKeyPath` is
 * explicitly configured, while omitting `privateKeyPath` keeps `ssh-agent`
 * compatibility.
 *
 * @param {object} ssh
 * @param {readonly string[]} remoteArgv
 * @param {string} [serverId='']
 * @returns {string[]}
 */
export function sshArgv(ssh, remoteArgv, serverId = '') {
  const validated = validateSshConfig(ssh, serverId)
  if (typeof ssh.passwordEnv === 'string' && ssh.passwordEnv.trim().length > 0) {
    throw passwordAuthError({ id: serverId || 'ssh' })
  }
  if (!Array.isArray(remoteArgv) || remoteArgv.length === 0) {
    throw new Error('remoteArgv must be a non-empty array of strings')
  }
  for (const arg of remoteArgv) {
    if (typeof arg !== 'string' || arg.includes('\0')) {
      throw new Error('each remote CLI argument must be a string without NUL')
    }
  }

  const target = `${validated.user}@${validated.host}`
  const args = [
    '-o', `ConnectTimeout=${validated.connectTimeoutSecs}`,
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'BatchMode=yes',
    '-o', 'PasswordAuthentication=no',
    '-o', 'KbdInteractiveAuthentication=no',
    '-o', 'ForwardAgent=no',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'RequestTTY=no',
    '-o', 'ControlMaster=no',
    '-o', 'ControlPath=none',
    '-o', 'PermitLocalCommand=no',
  ]
  if (validated.knownHostsFile) {
    args.push('-o', `UserKnownHostsFile=${validated.knownHostsFile}`)
  }
  if (validated.port !== 22) {
    args.push('-p', String(validated.port))
  }
  if (validated.privateKeyPath) {
    args.push('-o', 'IdentitiesOnly=yes', '-i', validated.privateKeyPath)
  }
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
  validateSshConfig(ssh, config.id)

  const cliPath = config.cliPath || 'fast-https'
  if (typeof cliPath !== 'string' || cliPath.trim().length === 0 || CONTROL_OR_LINE_BREAK.test(cliPath)) {
    throw new Error(`server "${config.id}" has invalid cliPath: must be a non-empty path without control characters`)
  }

  const resolveSubprocess = typeof subprocess === 'function' ? subprocess : () => subprocess

  async function execRemote(remoteArgv, signal) {
    if (signal?.aborted) throw toAbortError(signal, { hostResponded: true, remoteTransport: true })
    if (typeof ssh.passwordEnv === 'string' && ssh.passwordEnv.trim().length > 0) {
      throw passwordAuthError(config)
    }
    const args = sshArgv(ssh, remoteArgv, config.id)
    const runtime = resolveSubprocess()
    if (runtime === undefined) {
      throw new Error(`server "${config.id}" needs \`ssh\` mode but this profile has no subprocess service`)
    }
    const executable = await runtime.resolveExecutable('ssh', undefined, signal)
    if (signal?.aborted) throw toAbortError(signal, { hostResponded: true, remoteTransport: true })
    return spawnCollected({
      subprocess: runtime,
      argv: [executable, ...args],
      cwd: process.cwd(),
      signal,
      maxReadBytes: limits.maxReadBytes,
      timeoutSecs: limits.commandTimeoutSecs,
      remoteTransport: true,
    })
  }

  return {
    id: config.id,
    label: config.label || config.id,
    mode: /** @type {'ssh'} */ ('ssh'),
    cliPath,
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
