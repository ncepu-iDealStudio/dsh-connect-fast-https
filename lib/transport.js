/**
 * Transport contracts shared by both access modes.
 *
 * A `Target` is one addressable fast-https server. The rest of the plugin only
 * ever talks to `Target` through the small surface below, so a new transport
 * (a product HTTP API, an agent installed on the server) can be added without
 * changing tools or configuration handling.
 *
 * Every method takes an `AbortSignal` and reports failure by throwing an
 * `Error` whose message is safe to show to the user. Destructive or
 * privileged work is gated by `capabilities` before it is even attempted.
 *
 * @module dsh-connect-fast-https/lib/transport
 */

/**
 * @typedef {object} TargetCapabilities
 * @property {boolean} readFiles      Read configuration and log files.
 * @property {boolean} writeFiles     Replace configuration files.
 * @property {boolean} runCommands    Execute commands on the target host.
 * @property {boolean} lifecycle      Start, stop, and restart the product.
 */

/**
 * @typedef {object} FileEntry
 * @property {string} path   Path relative to the root that was listed.
 * @property {'file' | 'directory'} type
 * @property {number} [size] Byte size for regular files.
 * @property {number} [mtimeMs] Last modification time.
 */

/**
 * @typedef {object} CommandResult
 * @property {number} exitCode
 * @property {string} stdout
 * @property {string} stderr
 * @property {boolean} timedOut
 */

/**
 * One addressable server.
 *
 * @typedef {object} Target
 * @property {string} id
 * @property {string} label
 * @property {'local' | 'ssh'} mode
 * @property {TargetCapabilities} capabilities
 * @property {(signal: AbortSignal) => Promise<{ ok: boolean, detail: string }>} probe
 * @property {(root: 'config' | 'log' | 'data', signal: AbortSignal) => Promise<string>} resolveRoot
 * @property {(root: 'config' | 'log' | 'data', path: string, signal: AbortSignal) => Promise<FileEntry[]>} list
 * @property {(root: 'config' | 'log' | 'data', path: string, signal: AbortSignal) => Promise<{ path: string, text: string, truncated: boolean }>} readFile
 * @property {(root: 'config' | 'log' | 'data', path: string, text: string, signal: AbortSignal) => Promise<{ path: string, backupPath?: string }>} writeFile
 * @property {(command: string, signal: AbortSignal) => Promise<CommandResult>} run
 * @property {(action: 'start' | 'stop' | 'restart' | 'status') => string | undefined} commandFor
 */

/**
 * Compose the shell command for one lifecycle action from the target's declared
 * process settings. Nothing here accepts free-form input: either the operator
 * configured an explicit command, or the service manager and unit/source name
 * compose one.
 *
 * @param {object} process One `servers[].process` entry from the Config.
 * @param {'start'|'stop'|'restart'|'status'} action
 * @returns {string | undefined} the command, or undefined when it cannot be built
 */
export function lifecycleCommand(process, action) {
  if (process.manager === 'direct') {
    const explicit = action === 'start' ? process.startCommand
      : action === 'stop' ? process.stopCommand
        : action === 'restart' ? process.restartCommand
          : process.statusCommand
    return explicit.trim().length === 0 ? undefined : explicit
  }
  if (process.unit.trim().length === 0) return undefined
  if (process.manager === 'systemd') return `systemctl ${action} ${process.unit}`
  if (process.manager === 'docker') {
    return action === 'status'
      ? `docker inspect --format '{{.State.Status}}' ${process.unit}`
      : `docker ${action} ${process.unit}`
  }
  return undefined
}

/** Roots a caller may address, in the order they are usually useful. */
export const ROOTS = /** @type {const} */ (['config', 'log', 'data'])

/**
 * Reject a path that would escape its root.
 *
 * Both transports resolve paths the same way so a traversal attempt is refused
 * with one message regardless of where the server runs.
 *
 * @param {string} path caller-supplied path, relative to a root
 * @returns {string} the normalised relative path
 */
export function assertContainedPath(path) {
  const text = String(path ?? '').trim()
  if (text.length === 0) throw new Error('path must not be empty')
  if (text.startsWith('/')) throw new Error('path must be relative to a configured root, not absolute')
  const segments = text.split('/').filter((segment) => segment.length > 0 && segment !== '.')
  if (segments.some((segment) => segment === '..')) {
    throw new Error('path must not contain ".." segments')
  }
  return segments.join('/')
}
