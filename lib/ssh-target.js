/**
 * SSH transport: fast-https runs on a remote (cloud) host.
 *
 * Everything is expressed as a remote command executed through the `ssh`
 * client, using the account's own permissions. Credentials never appear on the
 * command line: a password or passphrase is read from the DSH credential store
 * and handed to `ssh` through a helper, and key files are referenced by path.
 *
 * SSH is used non-interactively (`BatchMode=yes` when no secret is involved),
 * so a host that would prompt fails fast with a message the user can act on.
 *
 * @module dsh-connect-fast-https/lib/ssh-target
 */

import { assertContainedPath, lifecycleCommand } from './transport.js'

/** Quote one argument for a POSIX remote shell. */
export function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`
}

/**
 * Build the `ssh` argument vector for one call.
 *
 * @param {object} ssh       One `servers[].ssh` entry from the Config.
 * @param {string[]} argv    Remote command and arguments.
 * @param {boolean} hasSecret Whether a secret is being supplied interactively.
 * @returns {string[]}
 */
export function sshArgv(ssh, argv, hasSecret) {
  const target = ssh.user ? `${ssh.user}@${ssh.host}` : ssh.host
  const args = [
    '-o', `ConnectTimeout=${ssh.connectTimeoutSecs}`,
    '-o', 'StrictHostKeyChecking=accept-new',
    ...(hasSecret ? [] : ['-o', 'BatchMode=yes']),
  ]
  if (ssh.port && ssh.port !== 22) args.push('-p', String(ssh.port))
  if (ssh.privateKeyPath) args.push('-i', ssh.privateKeyPath)
  for (const extra of ssh.extraArgs) args.push(extra)
  // `--` terminates ssh's own options and must precede the destination; after
  // it everything is the remote command. Putting it anywhere else makes `ssh`
  // treat the terminator as the host name.
  args.push('--', target, ...argv)
  return args
}

/**
 * Explain why a declared SSH password is refused.
 *
 * @param {object} config One `servers[]` entry from the plugin Config.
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
 * Build an SSH target.
 *
 * @param {object} args
 * @param {object} args.config      One `servers[]` entry from the plugin Config.
 * @param {object} args.subprocess  `ctx.subprocess`-shaped service.
 * @param {object} [args.credentials] `ctx.credentials`-shaped store. Reserved:
 *   the supported auth paths are a key file and an ssh-agent, so nothing is read
 *   from it yet. A future password path must resolve through it, never argv.
 * @param {object} args.limits      `{ maxReadBytes, commandTimeoutSecs }`.
 * @returns {import('./transport.js').Target}
 */
export function createSshTarget({ config, subprocess, credentials: _credentials, limits }) {
  const ssh = config.ssh
  const rootPaths = {
    config: config.paths.configDir,
    log: config.paths.logDir,
    data: config.paths.dataDir,
  }

  if (!ssh.host) throw new Error(`server "${config.id}" uses mode "ssh" but declares no host`)

  /** @param {'config'|'log'|'data'} root */
  function rootPath(root) {
    const value = rootPaths[root]
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new Error(`server "${config.id}" has no ${root} directory configured`)
    }
    return value
  }

  /**
   * Run one command on the remote host.
   *
   * @param {string} command
   * @param {AbortSignal} signal
   * @returns {Promise<import('./transport.js').CommandResult>}
   */
  async function remote(command, signal) {
    // A public-key deployment is the only supported one. Refusing here — before
    // ssh runs — keeps a password off the process list instead of smuggling it
    // through argv or a helper binary.
    if (ssh.passwordEnv.trim().length > 0) {
      throw passwordAuthError(config)
    }
    const executable = await subprocess.resolveExecutable('ssh')
    const handle = subprocess.spawn({
      argv: [executable, ...sshArgv(ssh, [command], false)],
      cwd: process.cwd(),
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: limits.maxReadBytes },
        stderr: { maxBytes: limits.maxReadBytes },
      },
      graceMs: 5000,
      signal,
    })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      handle.terminate()
    }, limits.commandTimeoutSecs * 1000)
    try {
      const { exitCode } = await handle.done
      return {
        exitCode: typeof exitCode === 'number' ? exitCode : -1,
        stdout: handle.collected.stdout?.readFrom(0).text ?? '',
        stderr: handle.collected.stderr?.readFrom(0).text ?? '',
        timedOut,
      }
    } finally {
      clearTimeout(timer)
    }
  }

  /** @param {'config'|'log'|'data'} root @param {string} path */
  function absolute(root, path) {
    return `${rootPath(root).replace(/\/+$/, '')}/${assertContainedPath(path)}`
  }

  /** Throw unless the command succeeded. */
  function ensure(result, what) {
    if (result.timedOut) throw new Error(`${what} on server "${config.id}" timed out after ${limits.commandTimeoutSecs}s`)
    if (result.exitCode !== 0) {
      const detail = (result.stderr || result.stdout).trim()
      throw new Error(`${what} on server "${config.id}" failed (exit ${result.exitCode}): ${detail}`)
    }
    return result
  }

  return {
    id: config.id,
    label: config.label || config.id,
    mode: 'ssh',
    capabilities: {
      readFiles: config.allow.read,
      writeFiles: config.allow.writeConfig,
      runCommands: true,
      lifecycle: config.allow.lifecycle,
    },

    async probe(signal) {
      const result = await remote('printf %s ok', signal)
      if (result.exitCode !== 0) {
        return { ok: false, detail: (result.stderr || result.stdout).trim() || `ssh exited ${result.exitCode}` }
      }
      const problems = []
      for (const root of /** @type {const} */ (['config', 'log'])) {
        const dir = rootPaths[root]
        if (typeof dir !== 'string' || dir.trim().length === 0) {
          problems.push(`${root} directory is not configured`)
          continue
        }
        const check = await remote(`test -d ${shellQuote(dir)}`, signal)
        if (check.exitCode !== 0) problems.push(`${root} directory is not readable: ${dir}`)
      }
      return problems.length === 0
        ? { ok: true, detail: 'ssh is reachable and both directories exist' }
        : { ok: false, detail: problems.join('; ') }
    },

    async resolveRoot(root) {
      return rootPath(root)
    },

    async list(root, path, signal) {
      const dir = absolute(root, path)
      // `%y` type, `%s` size, `%T@` mtime seconds, `%f` basename.
      const result = ensure(
        await remote(`find ${shellQuote(dir)} -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%T@\\t%f\\n'`, signal),
        'listing',
      )
      return result.stdout
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => {
          const [type, size, mtime, name] = line.split('\t')
          return {
            path: `${assertContainedPath(path)}/${name}`,
            type: type === 'd' ? 'directory' : 'file',
            size: Number(size) || 0,
            mtimeMs: Math.round((Number(mtime) || 0) * 1000),
          }
        })
    },

    async readFile(root, path, signal) {
      const file = absolute(root, path)
      const size = ensure(await remote(`wc -c < ${shellQuote(file)}`, signal), 'reading')
      const bytes = Number(size.stdout.trim()) || 0
      if (bytes > limits.maxReadBytes) {
        const result = ensure(await remote(`tail -c ${limits.maxReadBytes} ${shellQuote(file)}`, signal), 'reading')
        return { path: file, text: result.stdout, truncated: true }
      }
      const result = ensure(await remote(`cat ${shellQuote(file)}`, signal), 'reading')
      return { path: file, text: result.stdout, truncated: false }
    },

    async writeFile(root, path, text, signal) {
      const file = absolute(root, path)
      let backupPath
      if (limits.backupBeforeWrite) {
        const existing = await remote(`test -e ${shellQuote(file)}`, signal)
        if (existing.exitCode === 0) {
          backupPath = `${file}.dsh-backup`
          ensure(await remote(`cp -p ${shellQuote(file)} ${shellQuote(backupPath)}`, signal), 'backup')
        }
      }
      // Base64 keeps the payload out of shell quoting and off two round-trips.
      const encoded = Buffer.from(text, 'utf8').toString('base64')
      ensure(
        await remote(`printf %s ${shellQuote(encoded)} | base64 -d > ${shellQuote(file)}`, signal),
        'writing',
      )
      return { path: file, ...(backupPath === undefined ? {} : { backupPath }) }
    },

    commandFor(action) {
      return lifecycleCommand(config.process, action)
    },

    async run(command, signal) {
      return remote(command, signal)
    },
  }
}
