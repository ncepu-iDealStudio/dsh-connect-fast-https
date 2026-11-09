/**
 * Subprocess stub that answers with the fake fast-https CLI and records argv.
 */

import { fakeFastHttps } from './fixtures/fake-fast-https.js'

/**
 * @param {{ hang?: boolean }} [options]
 */
export function fakeSubprocess(options = {}) {
  /** @type {string[][]} */
  const calls = []
  return {
    calls,
    async resolveExecutable(name) {
      return name
    },
    spawn({ argv }) {
      calls.push([...argv])
      if (options.hang) {
        let finish = () => {}
        const done = new Promise((resolve) => {
          finish = () => resolve({ exitCode: -1 })
        })
        return {
          done,
          terminate() {
            finish()
          },
          collected: {
            stdout: { readFrom: () => ({ text: '' }) },
            stderr: { readFrom: () => ({ text: '' }) },
          },
        }
      }
      const remote = argv[0] === 'ssh' ? unquoteRemote(argv) : argv
      const stdout = fakeFastHttps(remote)
      const failed = stdout.includes('"ok":false')
      return {
        done: Promise.resolve({ exitCode: failed ? 1 : 0 }),
        terminate() {},
        collected: {
          stdout: { readFrom: () => ({ text: stdout }) },
          stderr: { readFrom: () => ({ text: '' }) },
        },
      }
    },
  }
}

/** Pull the remote argv out of an ssh invocation. Each element is shell-quoted. */
function unquoteRemote(argv) {
  const mark = argv.indexOf('--')
  const remote = argv.slice(mark + 2).map((arg) => {
    if (arg.startsWith("'") && arg.endsWith("'")) return arg.slice(1, -1).replaceAll("'\\''", "'")
    return arg
  })
  return remote
}

/**
 * Minimal ctx.fs that can host discovered absolute paths used by log reads.
 *
 * @param {Record<string, string>} files
 */
export function memoryFs(files) {
  return {
    async resolve(path) {
      return { path }
    },
    async stat(target) {
      if (Object.prototype.hasOwnProperty.call(files, target.path)) {
        return { type: 'file', size: files[target.path].length }
      }
      const prefix = target.path.endsWith('/') ? target.path : `${target.path}/`
      const child = Object.keys(files).some((file) => file.startsWith(prefix))
      if (child || target.path === '/etc/fast-https' || target.path === '/var/log/fast-https') {
        return { type: 'directory', size: 0 }
      }
      return undefined
    },
    async listDir(target) {
      const prefix = target.path.endsWith('/') ? target.path : `${target.path}/`
      return Object.keys(files)
        .filter((file) => file.startsWith(prefix) && !file.slice(prefix.length).includes('/'))
        .map((file) => ({ name: file.slice(prefix.length), type: 'file' }))
    },
    async readBytes(target, _signal, maxBytes) {
      const text = files[target.path] ?? ''
      return new TextEncoder().encode(text.slice(0, maxBytes))
    },
    async writeText() {
      throw new Error('phase 1 filesystem stub does not write')
    },
  }
}
