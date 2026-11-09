/**
 * Local transport. Files go through `ctx.fs`. The CLI is an argv list passed
 * to `ctx.subprocess`, never `bash -lc`.
 *
 * @module dsh-connect-fast-https/lib/local-target
 */

import { Buffer } from 'node:buffer'
import { posix } from 'node:path'
import { spawnCollected } from './cli/spawn.js'
import { assertContainedPath } from './transport.js'

/**
 * @param {object} args
 * @param {object} args.config
 * @param {object} args.fs
 * @param {object} [args.subprocess]
 * @param {object} args.limits
 */
export function createLocalTarget({ config, fs, subprocess, limits }) {
  const rootPaths = {
    config: config.paths.configDir,
    log: config.paths.logDir,
    data: config.paths.dataDir,
    cert: '',
    pid: '',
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
    return relative.length === 0 ? base : posix.join(base, assertContainedPath(relative))
  }

  return {
    id: config.id,
    label: config.label || config.id,
    mode: /** @type {'local'} */ ('local'),
    cliPath: config.cliPath || 'fast-https',
    capabilities: {
      readFiles: config.allow.read,
      runCommands: subprocess !== undefined,
    },

    setDiscoveredRoots(roots) {
      if (roots.config) rootPaths.config = roots.config
      if (roots.log) rootPaths.log = roots.log
      if (roots.cert) rootPaths.cert = roots.cert
      if (roots.pid) rootPaths.pid = roots.pid
    },

    rootPath,

    async probe(signal) {
      const problems = []
      for (const root of /** @type {const} */ (['config', 'log'])) {
        const dir = rootPaths[root]
        if (typeof dir !== 'string' || dir.trim().length === 0) continue
        const target = await fs.resolve(dir, { signal })
        const info = await fs.stat(target, signal)
        if (info === undefined) problems.push(`${root} directory does not exist: ${dir}`)
        else if (info.type !== 'directory') problems.push(`${root} path is not a directory: ${dir}`)
      }
      return problems.length === 0
        ? { ok: true, detail: 'local directories are readable' }
        : { ok: false, detail: problems.join('; ') }
    },

    async list(root, path, signal) {
      const dir = absolute(root, path)
      const entries = await fs.listDir(await fs.resolve(dir, { signal }), signal)
      const prefix = String(path ?? '').trim()
      return entries.map((entry) => ({
        path: prefix.length === 0 ? (entry.name ?? '') : posix.join(assertContainedPath(prefix), entry.name ?? ''),
        type: entry.type === 'directory' ? /** @type {const} */ ('directory') : /** @type {const} */ ('file'),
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
