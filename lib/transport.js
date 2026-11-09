/**
 * Transport contracts shared by local and SSH access.
 *
 * Management commands go through `execCli` as an argv list. The plugin does
 * not compose systemd or docker commands, and it does not write official
 * configuration files.
 *
 * @module dsh-connect-fast-https/lib/transport
 */

/**
 * @typedef {object} TargetCapabilities
 * @property {boolean} readFiles Read configuration and log files.
 * @property {boolean} runCommands Execute the fast-https CLI on the target.
 */

/**
 * @typedef {object} FileEntry
 * @property {string} path
 * @property {'file' | 'directory'} type
 * @property {number} [size]
 * @property {number} [mtimeMs]
 */

/**
 * @typedef {object} CommandResult
 * @property {number} exitCode
 * @property {string} stdout
 * @property {string} stderr
 * @property {boolean} timedOut
 * @property {boolean} [connectionFailed]
 */

/**
 * @typedef {object} Target
 * @property {string} id
 * @property {string} label
 * @property {'local' | 'ssh'} mode
 * @property {string} cliPath
 * @property {TargetCapabilities} capabilities
 * @property {(signal: AbortSignal) => Promise<{ ok: boolean, detail: string }>} probe
 * @property {(roots: { config?: string, log?: string, cert?: string, pid?: string }) => void} setDiscoveredRoots
 * @property {(root: 'config' | 'log' | 'data') => string} rootPath
 * @property {(root: 'config' | 'log' | 'data', path: string, signal: AbortSignal) => Promise<FileEntry[]>} list
 * @property {(root: 'config' | 'log' | 'data', path: string, signal: AbortSignal) => Promise<{ path: string, text: string, truncated: boolean }>} readFile
 * @property {(args: string[], signal: AbortSignal) => Promise<CommandResult>} execCli
 */

/** Roots a caller may address. */
export const ROOTS = /** @type {const} */ (['config', 'log', 'data'])

/**
 * Reject a path that would escape its root.
 *
 * @param {string} path Caller-supplied path, relative to a root.
 * @returns {string}
 */
export function assertContainedPath(path) {
  const text = String(path ?? '').trim()
  if (text.length === 0) throw new Error('path must not be empty')
  if (text.startsWith('/') || /^[A-Za-z]:[\\/]/.test(text)) {
    throw new Error('path must be relative to a configured root, not absolute')
  }
  const segments = text.split(/[/\\]/).filter((segment) => segment.length > 0 && segment !== '.')
  if (segments.some((segment) => segment === '..')) {
    throw new Error('path must not contain ".." segments')
  }
  return segments.join('/')
}
