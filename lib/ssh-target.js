/**
 * SSH transport. Remote work is an argv list on `ssh`. Host keys are checked
 * strictly. Unknown hosts are not accepted. Passwords are not placed on argv.
 *
 * Two explicit modes:
 * 1. Isolated explicit-key mode (`ssh.privateKeyPath` set): uses `-F none`
 *    plus `-o IdentityFile=<path>`, `-o IdentitiesOnly=yes`,
 *    `-o IdentityAgent=none`, `-o CertificateFile=none`, and explicit `-p`.
 *    Requires an explicit IP/FQDN/localhost target and rejects bare SSH aliases
 *    so `-F none` can never silently misconnect to a different host or port.
 * 2. Host SSH config / ssh-agent compatibility mode (`ssh.privateKeyPath` empty):
 *    preserves `~/.ssh/config` host aliases, `ProxyJump`, custom alias ports
 *    (when `ssh.port === 22`), and `ssh-agent`, while locking read-only and
 *    security-critical OpenSSH options on the command line (first-match wins).
 *
 * Transport error classification lives solely in `lib/cli/run.js`.
 *
 * @module dsh-connect-fast-https/lib/ssh-target
 */

import { spawnCollected, tagSubprocessStage, toAbortError } from './cli/spawn.js'

export const SSH_PORT_MIN = 1
export const SSH_PORT_MAX = 65535
export const SSH_CONNECT_TIMEOUT_MIN = 1
export const SSH_CONNECT_TIMEOUT_MAX = 300

const CONTROL_OR_LINE_BREAK = /[\u0000-\u001f\u007f-\u009f\r\n\u2028\u2029]/
const ANY_WHITESPACE = /\s/
const HOST_KEY_BYPASS = /StrictHostKeyChecking\s*=\s*(?:no|accept-new|off)|UserKnownHostsFile\s*=\s*(?:\/+dev\/+null|none)\b/i

const PUBLIC_PRECONDITION = Symbol('dsh-connect-fast-https.public-precondition')

/**
 * Mark an operator-facing precondition error (such as missing subprocess
 * service or unsupported passwordEnv) whose message contains no secrets and
 * should propagate unchanged.
 *
 * @template {Error} T
 * @param {T} error
 * @returns {T}
 */
function markPublicPrecondition(error) {
  /** @type {Record<symbol, unknown>} */ (error)[PUBLIC_PRECONDITION] = true
  return error
}

/**
 * Check whether an error is a marked public precondition error.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export function isPublicSshPreconditionError(error) {
  return error instanceof Error
    && /** @type {Record<symbol, unknown>} */ (error)[PUBLIC_PRECONDITION] === true
}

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
 * Check whether `host` is an explicit network destination (IPv4, IPv6,
 * `localhost`, or an FQDN containing at least one dot) rather than a bare
 * `~/.ssh/config` host alias.
 *
 * @param {string} host
 * @returns {boolean}
 */
export function isExplicitNetworkHost(host) {
  if (typeof host !== 'string' || host.length === 0) return false
  if (/^localhost\.?$/i.test(host)) return true

  // IPv4
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    return host.split('.').every((octet) => {
      const n = Number(octet)
      return n >= 0 && n <= 255
    })
  }

  // IPv6 (with optional %zone)
  if (host.includes(':')) {
    return /^[0-9a-fA-F:.]+(?:%[A-Za-z0-9_.-]+)?$/.test(host)
  }

  // FQDN containing at least one dot separator and valid non-empty labels
  if (host.includes('.')) {
    const trimmed = host.endsWith('.') ? host.slice(0, -1) : host
    if (trimmed.length === 0) return false
    const labels = trimmed.split('.')
    return labels.length >= 2 && labels.every((label) => label.length > 0)
  }

  return false
}

/**
 * Format a path for an OpenSSH `-o Keyword=Value` option.
 * Quotes paths containing whitespace so OpenSSH never splits them into extra
 * arguments or multiple files.
 *
 * @param {string} filePath
 * @returns {string}
 */
function formatSshOptionPath(filePath) {
  return ANY_WHITESPACE.test(filePath) ? `"${filePath}"` : filePath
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
    if (knownHostsFile.trim().length === 0 || CONTROL_OR_LINE_BREAK.test(knownHostsFile) || knownHostsFile.includes('"')) {
      throw new Error(`${prefix}ssh.knownHostsFile: must not be blank or contain control characters or double quotes`)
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
    if (privateKeyPath.trim().length === 0 || CONTROL_OR_LINE_BREAK.test(privateKeyPath) || privateKeyPath.includes('"')) {
      throw new Error(`${prefix}ssh.privateKeyPath: must not be blank or contain control characters or double quotes`)
    }
    if (!isExplicitNetworkHost(ssh.host)) {
      throw new Error(
        `${prefix}ssh configuration: cannot combine ssh.privateKeyPath with a bare SSH host alias because isolated key mode uses "-F none" and ignores ~/.ssh/config; ` +
        'specify an explicit IP address or FQDN (and ssh.port), or omit ssh.privateKeyPath to use host SSH config / ssh-agent compatibility mode',
      )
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
  const args = []

  // Isolated explicit-key mode: bypass user/system ssh_config completely so
  // OpenSSH cannot accumulate extra IdentityFile entries or alter host/port.
  if (validated.privateKeyPath) {
    args.push('-F', 'none')
  }

  args.push(
    '-o', `ConnectTimeout=${validated.connectTimeoutSecs}`,
    '-o', 'ConnectionAttempts=1',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'UpdateHostKeys=no',
    '-o', 'BatchMode=yes',
    '-o', 'PasswordAuthentication=no',
    '-o', 'KbdInteractiveAuthentication=no',
    '-o', 'HostbasedAuthentication=no',
    '-o', 'GSSAPIAuthentication=no',
    '-o', 'PreferredAuthentications=publickey',
    '-o', 'PubkeyAuthentication=yes',
    '-o', 'ForwardAgent=no',
    '-o', 'ForwardX11=no',
    '-o', 'ForwardX11Trusted=no',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'RequestTTY=no',
    '-o', 'Tunnel=no',
    '-o', 'ControlMaster=no',
    '-o', 'ControlPath=none',
    '-o', 'PermitLocalCommand=no',
  )

  if (validated.knownHostsFile) {
    args.push('-o', `UserKnownHostsFile=${formatSshOptionPath(validated.knownHostsFile)}`)
  }

  if (validated.privateKeyPath) {
    // Use `-o IdentityFile=...` (not `-i`) with `-F none`, `IdentitiesOnly=yes`,
    // `IdentityAgent=none`, and `CertificateFile=none` so even a missing key
    // stays the sole identity entry and never falls back to default ~/.ssh/id_*.
    args.push(
      '-o', 'IdentitiesOnly=yes',
      '-o', 'IdentityAgent=none',
      '-o', 'CertificateFile=none',
      '-o', `IdentityFile=${formatSshOptionPath(validated.privateKeyPath)}`,
      '-p', String(validated.port),
    )
  } else if (validated.port !== 22) {
    args.push('-p', String(validated.port))
  }

  args.push('--', target, ...remoteArgv.map((arg) => shellQuote(arg)))
  return args
}

/**
 * @param {object} config
 * @returns {Error}
 */
export function passwordAuthError(config) {
  return markPublicPrecondition(new Error(
    `server "${config.id}" declares ssh.passwordEnv, but password authentication is not supported: ` +
    'a password on ssh\'s command line is visible to every local process. ' +
    'Install a public key and set ssh.privateKeyPath, or run an ssh-agent on the host instead.',
  ))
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
    if (signal?.aborted) {
      throw toAbortError(signal, {
        hostResponded: true,
        remoteTransport: true,
        terminationState: 'not-started',
      })
    }
    if (typeof ssh.passwordEnv === 'string' && ssh.passwordEnv.trim().length > 0) {
      throw passwordAuthError(config)
    }
    const args = sshArgv(ssh, remoteArgv, config.id)
    const runtime = resolveSubprocess()
    if (runtime === undefined) {
      throw markPublicPrecondition(
        new Error(`server "${config.id}" needs \`ssh\` mode but this profile has no subprocess service`),
      )
    }
    let executable
    try {
      executable = await runtime.resolveExecutable('ssh', undefined, signal)
    } catch (error) {
      if ((error instanceof Error && error.name === 'AbortError') || signal?.aborted) {
        throw toAbortError(signal, {
          hostResponded: true,
          remoteTransport: true,
          terminationState: 'not-started',
        })
      }
      throw tagSubprocessStage(error, 'before-start')
    }
    if (signal?.aborted) {
      throw toAbortError(signal, {
        hostResponded: true,
        remoteTransport: true,
        terminationState: 'not-started',
      })
    }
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
