/**
 * Local transport: fast-https runs on this machine.
 *
 * Files are reached through `ctx.fs`, so the session's own sandbox policy and
 * approval prompts keep applying — the plugin never bypasses them with `node:fs`.
 * Commands run through `ctx.subprocess`, which scrubs ambient credentials.
 *
 * @module dsh-connect-fast-https/lib/local-target
 */

import { Buffer } from 'node:buffer'
import { join, posix } from 'node:path'
import { assertContainedPath, lifecycleCommand } from './transport.js'

/**
 * Build a local target.
 *
 * @param {object} args
 * @param {object} args.config   One `servers[]` entry from the plugin Config.
 * @param {object} args.fs       `ctx.fs`-shaped filesystem service.
 * @param {object} [args.subprocess] `ctx.subprocess`-shaped service, when available.
 * @param {object} args.limits   `{ maxReadBytes, commandTimeoutSecs }`.
 * @returns {import('./transport.js').Target}
 */
export function createLocalTarget({ config, fs, subprocess, limits }) {
  const rootPaths = {
    config: config.paths.configDir,
    log: config.paths.logDir,
    data: config.paths.dataDir,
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
    const base = rootPath(root)
    const relative = String(path ?? '').trim()
    // An empty path addresses the configured root itself, which is what a
    // top-level listing asks for. Anything else must stay inside it.
    return relative.length === 0 ? base : posix.join(base, assertContainedPath(relative))
  }

  return {
    id: config.id,
    label: config.label || config.id,
    mode: 'local',
    capabilities: {
      readFiles: config.allow.read,
      writeFiles: config.allow.writeConfig,
      runCommands: subprocess !== undefined,
      lifecycle: config.allow.lifecycle && subprocess !== undefined,
    },

    async probe(signal) {
      const problems = []
      for (const root of /** @type {const} */ (['config', 'log'])) {
        const dir = rootPaths[root]
        if (typeof dir !== 'string' || dir.trim().length === 0) {
          problems.push(`${root} directory is not configured`)
          continue
        }
        const target = await fs.resolve(dir, { signal })
        const info = await fs.stat(target, signal)
        if (info === undefined) problems.push(`${root} directory does not exist: ${dir}`)
        else if (info.type !== 'directory') problems.push(`${root} path is not a directory: ${dir}`)
      }
      return problems.length === 0
        ? { ok: true, detail: 'local directories are readable' }
        : { ok: false, detail: problems.join('; ') }
    },

    async resolveRoot(root) {
      return rootPath(root)
    },

    async list(root, path, signal) {
      const dir = absolute(root, path)
      const entries = await fs.listDir(await fs.resolve(dir, { signal }), signal)
      const prefix = String(path ?? '').trim()
      return entries.map((entry) => ({
        path: prefix.length === 0 ? (entry.name ?? '') : posix.join(assertContainedPath(prefix), entry.name ?? ''),
        type: entry.type === 'directory' ? 'directory' : 'file',
        ...(typeof entry.size === 'number' ? { size: entry.size } : {}),
        ...(typeof entry.mtimeMs === 'number' ? { mtimeMs: entry.mtimeMs } : {}),
      }))
    },

    async readFile(root, path, signal) {
      const file = absolute(root, path)
      const target = await fs.resolve(file, { signal })
      const info = await fs.stat(target, signal)
      if (info === undefined) throw new Error(`file does not exist: ${file}`)
      if (info.type !== 'file') throw new Error(`not a regular file: ${file}`)
      const bytes = await fs.readBytes(target, signal, limits.maxReadBytes)
      const text = Buffer.from(bytes).toString('utf8')
      return { path: file, text, truncated: (info.size ?? bytes.byteLength) > bytes.byteLength }
    },

    async writeFile(root, path, text, signal) {
      const file = absolute(root, path)
      const target = await fs.resolve(file, { signal })
      let backupPath
      const existing = await fs.stat(target, signal)
      if (existing !== undefined && limits.backupBeforeWrite) {
        // A rollback copy lives beside the original with a stable suffix so a
        // user can diff and restore without the plugin's help.
        const previous = await fs.readBytes(target, signal, limits.maxReadBytes)
        const backup = await fs.resolve(`${file}.dsh-backup`, { signal })
        await fs.writeText(backup, Buffer.from(previous).toString('utf8'))
        backupPath = `${file}.dsh-backup`
      }
      await fs.writeText(target, text)
      return { path: file, ...(backupPath === undefined ? {} : { backupPath }) }
    },

    commandFor(action) {
      return lifecycleCommand(config.process, action)
    },

    async run(command, signal) {
      if (subprocess === undefined) throw new Error('command execution is unavailable in this profile')
      const executable = await subprocess.resolveExecutable('bash')
      const handle = subprocess.spawn({
        argv: [executable, '-lc', command],
        cwd: rootPath('config'),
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
    },
  }
}

/** Re-exported for tests that build paths without a filesystem service. */
export { join }
