/**
 * Shared real subprocess adapter and plugin mount helper for integration tests.
 *
 * Uses `node:child_process.spawn` with `shell: false` and implements the DSH
 * `ctx.subprocess` runtime contract (`resolveExecutable`, `spawn`, bounded
 * stdout/stderr collection with `lossy` truncation flags, AbortSignal, and
 * bounded process/timer/listener cleanup).
 *
 * Also records sanitized per-invocation execution metadata (`executionRecords`)
 * so integration tests can verify process exit codes, truncation state, and
 * parsed CLI contract metadata without re-running commands or storing raw
 * stdout/stderr/SSH argv secrets.
 *
 * Test-only helper: never included in the npm distribution payload.
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { basename, delimiter, isAbsolute, join } from 'node:path'
import { apply, Config } from '../index.js'
import { parseCliEnvelope } from '../lib/cli/envelope.js'

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/
const DEFAULT_MAX_BYTES = 262144
const DEFAULT_GRACE_MS = 5000
const FALLBACK_SYSTEM_BIN_DIRS = ['/usr/bin', '/bin', '/usr/local/bin']

/**
 * Create a Node-style ENOENT error matching DSH / POSIX executable lookup failures.
 *
 * @param {string} message
 */
function createNotFoundError(message) {
  return Object.assign(new Error(message), { code: 'ENOENT' })
}

/**
 * Verify that `candidate` is an existing, executable regular file.
 *
 * @param {string} candidate
 * @returns {Promise<boolean>}
 */
async function isExecutableFile(candidate) {
  try {
    const info = await stat(candidate)
    if (!info.isFile()) return false
    await access(candidate, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Pull shell-quoted remote CLI arguments out of an OpenSSH argv without
 * exposing SSH transport flags, identity paths, or login destinations.
 *
 * @param {readonly string[]} argv
 * @returns {string[]}
 */
export function extractRemoteArgv(argv) {
  const sep = argv.indexOf('--')
  if (sep < 0 || sep + 2 > argv.length) return []
  return argv.slice(sep + 2).map((token) => (
    token.startsWith("'") && token.endsWith("'")
      ? token.slice(1, -1).replaceAll("'\\''", "'")
      : token
  ))
}

/**
 * Produce a sanitized execution evidence record from one completed subprocess
 * invocation. Never retains raw stdout, stderr, error messages, SSH argv,
 * private key paths, or connection credentials.
 *
 * Reuses production `parseCliEnvelope` to align with the Fast-Https CLI JSON
 * contract.
 *
 * @param {{
 *   index: number,
 *   transport: 'ssh' | 'local',
 *   remoteArgv: readonly string[],
 *   localExecutable?: string | null,
 *   exitCode: number | null,
 *   signal: string | null,
 *   spawnError: boolean,
 *   stdout: string,
 *   stdoutTruncated: boolean,
 *   stderrTruncated: boolean,
 * }} input
 */
export function summarizeSubprocessExecution(input) {
  const remoteArgv = Object.freeze([...(input.remoteArgv ?? [])])
  const commandKey = remoteArgv.length >= 3 ? `${remoteArgv[1]} ${remoteArgv[2]}` : ''

  let parsedJson = false
  /** @type {string | null} */
  let rawCommand = null
  /** @type {boolean | null} */
  let ok = null
  let parseFailed = true
  /** @type {boolean | null} */
  let valid = null
  /** @type {string | null} */
  let errorCode = null

  if (
    !input.spawnError
    && input.signal === null
    && typeof input.exitCode === 'number'
    && !input.stdoutTruncated
  ) {
    const text = String(input.stdout ?? '').trim()
    if (text.length > 0) {
      try {
        const parsed = JSON.parse(text)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          parsedJson = true
          if (typeof parsed.command === 'string' && parsed.command.length > 0) {
            rawCommand = parsed.command
          }
        }
      } catch {
        parsedJson = false
      }
    }

    if (parsedJson) {
      const envelope = parseCliEnvelope(text, {
        command: commandKey,
        exitCode: input.exitCode,
      })
      parseFailed = envelope.parseFailed === true
      if (!parseFailed) {
        ok = envelope.ok
        if (envelope.ok && envelope.data !== null && typeof envelope.data === 'object') {
          const dataObj = /** @type {Record<string, unknown>} */ (envelope.data)
          if (typeof dataObj.valid === 'boolean') {
            valid = dataObj.valid
          }
        } else if (!envelope.ok && typeof envelope.error?.code === 'string') {
          errorCode = envelope.error.code
        }
      }
    }
  }

  return Object.freeze({
    index: input.index,
    transport: input.transport,
    remoteArgv,
    localExecutable: input.transport === 'local' ? (input.localExecutable ?? null) : null,
    exitCode: typeof input.exitCode === 'number' ? input.exitCode : null,
    signal: typeof input.signal === 'string' ? input.signal : null,
    spawnError: Boolean(input.spawnError),
    stdoutTruncated: Boolean(input.stdoutTruncated),
    stderrTruncated: Boolean(input.stderrTruncated),
    envelope: Object.freeze({
      parsedJson,
      parseFailed,
      command: rawCommand,
      ok,
      valid,
      errorCode,
    }),
  })
}

/**
 * Safely resolve an executable path without invoking a shell.
 *
 * - Absolute paths are verified directly (`isFile()` + `X_OK`).
 * - Bare command names (such as `ssh`) are only resolved when explicitly listed
 *   in `allowedBareCommands`, searched strictly across absolute directories in
 *   `pathEnv` (or standard system bin directories when `pathEnv` is empty).
 *
 * @param {string} command
 * @param {{
 *   allowedBareCommands?: readonly string[],
 *   pathEnv?: string,
 *   signal?: AbortSignal,
 * }} [options]
 * @returns {Promise<string>}
 */
export async function resolveRealExecutable(command, options = {}) {
  options.signal?.throwIfAborted?.()
  if (typeof command !== 'string' || command.length === 0 || CONTROL_CHARS.test(command)) {
    throw new Error('executable path must be a non-empty string without control characters')
  }

  if (isAbsolute(command)) {
    let info
    try {
      info = await stat(command)
    } catch (error) {
      if (error?.code === 'ENOENT') {
        throw createNotFoundError(`executable not found: ${command}`)
      }
      throw error
    }
    if (!info.isFile()) {
      throw new Error(`executable path is not a regular file: ${command}`)
    }
    await access(command, fsConstants.X_OK)
    options.signal?.throwIfAborted?.()
    return command
  }

  const allowedBare = options.allowedBareCommands ?? []
  if (command.includes('/') || command.includes('\\') || !allowedBare.includes(command)) {
    throw new Error(`expected an absolute executable path in integration test, got ${command}`)
  }

  const rawPath = options.pathEnv ?? process.env.PATH ?? ''
  const searchDirs = rawPath
    .split(delimiter)
    .map((dir) => dir.trim())
    .filter((dir) => dir.length > 0 && isAbsolute(dir))
  const dirs = searchDirs.length > 0 ? searchDirs : FALLBACK_SYSTEM_BIN_DIRS

  for (const dir of dirs) {
    options.signal?.throwIfAborted?.()
    const candidate = join(dir, command)
    if (await isExecutableFile(candidate)) {
      options.signal?.throwIfAborted?.()
      return candidate
    }
  }

  throw createNotFoundError(`executable "${command}" was not found in system PATH`)
}

/**
 * Create a real `ctx.subprocess` adapter backed by `node:child_process.spawn`
 * with `shell: false`. Tracks active child processes so tests can guarantee
 * zero leaked processes, timers, or AbortSignal listeners, and records
 * sanitized execution evidence (`executionRecords`).
 *
 * @param {{
 *   allowedBareCommands?: readonly string[],
 *   pathEnv?: string,
 *   env?: NodeJS.ProcessEnv,
 *   killGraceMs?: number,
 * }} [options]
 */
export function createRealSubprocess(options = {}) {
  /** @type {string[]} */
  const resolveCalls = []
  /** @type {string[][]} */
  const spawnCalls = []
  /** @type {ReturnType<typeof summarizeSubprocessExecution>[]} */
  const executionRecords = []
  /** @type {Set<{ child: import('node:child_process').ChildProcess, done: Promise<unknown>, forceKill: () => void }>} */
  const active = new Set()

  return {
    resolveCalls,
    spawnCalls,
    executionRecords,
    get activeCount() {
      return active.size
    },

    async resolveExecutable(command, _env, signal) {
      resolveCalls.push(command)
      return resolveRealExecutable(command, {
        allowedBareCommands: options.allowedBareCommands,
        pathEnv: options.pathEnv,
        signal,
      })
    },

    spawn({ argv, cwd, stdio, graceMs, signal }) {
      signal?.throwIfAborted?.()
      if (!Array.isArray(argv) || argv.length === 0 || typeof argv[0] !== 'string' || !isAbsolute(argv[0])) {
        throw new Error('spawn requires an argv array starting with an absolute executable path')
      }
      const callIndex = spawnCalls.length
      spawnCalls.push([...argv])

      const isSshInvocation = basename(argv[0]) === 'ssh' && argv.includes('--')
      const remoteArgv = isSshInvocation ? extractRemoteArgv(argv) : [...argv]

      const maxStdout = typeof stdio?.stdout === 'object' && typeof stdio.stdout.maxBytes === 'number'
        ? Math.max(0, stdio.stdout.maxBytes)
        : DEFAULT_MAX_BYTES
      const maxStderr = typeof stdio?.stderr === 'object' && typeof stdio.stderr.maxBytes === 'number'
        ? Math.max(0, stdio.stderr.maxBytes)
        : DEFAULT_MAX_BYTES
      const effectiveGraceMs = typeof options.killGraceMs === 'number' && options.killGraceMs > 0
        ? options.killGraceMs
        : (typeof graceMs === 'number' && Number.isFinite(graceMs) && graceMs > 0 ? graceMs : DEFAULT_GRACE_MS)

      const child = spawn(argv[0], argv.slice(1), {
        cwd,
        env: options.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
      })

      /** @type {Buffer[]} */
      const stdoutChunks = []
      /** @type {Buffer[]} */
      const stderrChunks = []
      let stdoutStored = 0
      let stderrStored = 0
      let stdoutTotal = 0
      let stderrTotal = 0
      let stdoutLossy = false
      let stderrLossy = false

      const onStdout = (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        stdoutTotal += buf.length
        if (stdoutStored < maxStdout) {
          const remaining = maxStdout - stdoutStored
          if (buf.length <= remaining) {
            stdoutChunks.push(buf)
            stdoutStored += buf.length
          } else {
            stdoutChunks.push(buf.subarray(0, remaining))
            stdoutStored += remaining
            stdoutLossy = true
          }
        } else if (buf.length > 0) {
          stdoutLossy = true
        }
      }

      const onStderr = (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        stderrTotal += buf.length
        if (stderrStored < maxStderr) {
          const remaining = maxStderr - stderrStored
          if (buf.length <= remaining) {
            stderrChunks.push(buf)
            stderrStored += buf.length
          } else {
            stderrChunks.push(buf.subarray(0, remaining))
            stderrStored += remaining
            stderrLossy = true
          }
        } else if (buf.length > 0) {
          stderrLossy = true
        }
      }

      child.stdout?.on('data', onStdout)
      child.stderr?.on('data', onStderr)

      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let killTimer
      let settled = false

      const clearKillTimer = () => {
        if (killTimer !== undefined) {
          clearTimeout(killTimer)
          killTimer = undefined
        }
      }

      const forceKill = () => {
        clearKillTimer()
        if (!settled && child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL')
          } catch {
            // Process already exited.
          }
        }
      }

      const terminate = () => {
        if (settled || child.exitCode !== null || child.signalCode !== null) return
        try {
          child.kill('SIGTERM')
        } catch {
          return
        }
        if (killTimer === undefined) {
          killTimer = setTimeout(forceKill, Math.max(1, effectiveGraceMs))
          killTimer.unref?.()
        }
      }

      signal?.addEventListener('abort', terminate, { once: true })

      /** @type {{ child: import('node:child_process').ChildProcess, done: Promise<unknown>, forceKill: () => void }} */
      let entry

      const cleanupListeners = () => {
        settled = true
        clearKillTimer()
        signal?.removeEventListener('abort', terminate)
        child.stdout?.off('data', onStdout)
        child.stderr?.off('data', onStderr)
        if (entry) active.delete(entry)
      }

      const done = new Promise((resolve, reject) => {
        child.once('error', (error) => {
          cleanupListeners()
          executionRecords.push(summarizeSubprocessExecution({
            index: callIndex,
            transport: isSshInvocation ? 'ssh' : 'local',
            remoteArgv,
            localExecutable: isSshInvocation ? null : argv[0],
            exitCode: null,
            signal: null,
            spawnError: true,
            stdout: '',
            stdoutTruncated: stdoutLossy,
            stderrTruncated: stderrLossy,
          }))
          reject(error)
        })
        child.once('close', (exitCode, termSignal) => {
          cleanupListeners()
          executionRecords.push(summarizeSubprocessExecution({
            index: callIndex,
            transport: isSshInvocation ? 'ssh' : 'local',
            remoteArgv,
            localExecutable: isSshInvocation ? null : argv[0],
            exitCode,
            signal: termSignal,
            spawnError: false,
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stdoutTruncated: stdoutLossy,
            stderrTruncated: stderrLossy,
          }))
          resolve({ exitCode, signal: termSignal })
        })
      })

      entry = { child, done, forceKill }
      active.add(entry)

      return {
        done,
        terminate,
        collected: {
          stdout: {
            readFrom: () => ({
              text: Buffer.concat(stdoutChunks).toString('utf8'),
              nextOffset: stdoutTotal,
              lossy: stdoutLossy,
            }),
          },
          stderr: {
            readFrom: () => ({
              text: Buffer.concat(stderrChunks).toString('utf8'),
              nextOffset: stderrTotal,
              lossy: stderrLossy,
            }),
          },
        },
      }
    },

    /**
     * Terminate and await any still-running child processes before test exit.
     */
    async cleanup() {
      const pending = [...active]
      for (const item of pending) {
        item.forceKill()
      }
      await Promise.allSettled(pending.map((item) => item.done))
    },
  }
}

/**
 * Mount the real plugin entry (`apply` + `Config`) on a minimal Cordis-like
 * test context. Rejects unexpected `fs` or `credentials` service lookups so
 * tests prove tools never bypass the official CLI.
 *
 * @param {{
 *   config: Record<string, unknown>,
 *   subprocess: object,
 * }} options
 */
export function mountPluginForTest({ config, subprocess }) {
  const registered = new Map()
  const effects = []
  let fsRequests = 0
  let credentialRequests = 0

  const ctx = {
    registered,
    subprocess,
    get fsRequests() {
      return fsRequests
    },
    get credentialRequests() {
      return credentialRequests
    },
    tools: {
      register(definition) {
        registered.set(definition.name, definition)
        return () => registered.delete(definition.name)
      },
    },
    effect(factory) {
      effects.push(factory())
    },
    get(service) {
      if (service === 'subprocess') return subprocess
      if (service === 'fs') {
        fsRequests += 1
        assert.fail('filesystem service must not be requested in read-only CLI mode')
      }
      if (service === 'credentials') {
        credentialRequests += 1
        assert.fail('credentials service must not be requested in read-only CLI mode')
      }
      return undefined
    },
    logger() {
      return { info() {}, warn() {}, error() {} }
    },
    teardown() {
      for (const dispose of effects) {
        if (typeof dispose === 'function') dispose()
      }
      effects.length = 0
    },
  }

  apply(ctx, Config(config))
  return ctx
}
