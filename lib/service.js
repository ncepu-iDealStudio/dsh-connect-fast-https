/**
 * Server registry and read-only operations shared by tools.
 *
 * Phase 1 calls the fast-https CLI for queries and checks. It does not write
 * official configuration, and it does not register apply or rollback.
 * Those wait until the Management API contract is in place.
 *
 * @module dsh-connect-fast-https/lib/service
 */

import { buildCliArgv } from './cli/argv.js'
import { CliError } from './cli/errors.js'
import { toToolResult } from './cli/envelope.js'
import { redactValue } from './cli/redact.js'
import { runCli } from './cli/run.js'
import { versionWarning, writesEnabled } from './cli/version.js'
import { filterLogs } from './logs.js'
import { createLocalTarget } from './local-target.js'
import { createSshTarget } from './ssh-target.js'

/** Phase 1 keeps mutation tools unregistered. */
export const PHASE_WRITES = false

/** Raised when the caller asks for an operation the target forbids. */
export class OperationRefusedError extends Error {
  /**
   * @param {string} message
   * @param {'unknown-server' | 'not-allowed' | 'unsupported'} code
   */
  constructor(message, code) {
    super(message)
    this.name = 'OperationRefusedError'
    this.code = code
  }
}

/**
 * Own the configured servers.
 */
export class ServerRegistry {
  /**
   * @param {object} options
   * @param {object} options.config
   * @param {() => object | undefined} options.fs
   * @param {() => object | undefined} options.subprocess
   * @param {() => object | undefined} options.credentials
   */
  constructor({ config, fs, subprocess, credentials }) {
    this.config = config
    this.getFs = fs
    this.getSubprocess = subprocess
    this.getCredentials = credentials
    this.limits = {
      maxReadBytes: config.maxReadBytes,
      commandTimeoutSecs: config.commandTimeoutSecs,
      backupBeforeWrite: false,
    }
    /** @type {Map<string, import('./transport.js').Target>} */
    this.targets = new Map()
    /** @type {Map<string, { config: string, cert: string, log: string, pid: string, logRootApplied: boolean }>} */
    this.discovered = new Map()
    /** @type {Map<string, string | null>} */
    this.versions = new Map()
    for (const entry of config.servers) {
      this.targets.set(entry.id, this.#build(entry))
    }
  }

  /** @param {object} entry */
  #build(entry) {
    if (entry.mode === 'ssh') {
      const subprocess = this.getSubprocess()
      if (subprocess === undefined) {
        throw new Error(`server "${entry.id}" needs \`ssh\` mode but this profile has no subprocess service`)
      }
      return createSshTarget({
        config: entry,
        subprocess,
        credentials: this.getCredentials(),
        limits: this.limits,
      })
    }
    const fs = this.getFs()
    if (fs === undefined) {
      throw new Error(`server "${entry.id}" needs \`local\` mode but this profile has no filesystem service`)
    }
    return createLocalTarget({
      config: entry,
      fs,
      subprocess: this.getSubprocess(),
      limits: this.limits,
    })
  }

  /** All configured ids. */
  list() {
    return [...this.targets.values()].map((target) => ({
      id: target.id,
      label: target.label,
      mode: target.mode,
      capabilities: target.capabilities,
    }))
  }

  /**
   * @param {string | undefined} id
   * @returns {import('./transport.js').Target}
   */
  require(id) {
    const wanted = (id ?? this.config.defaultServer ?? '').trim()
    if (wanted.length === 0) {
      throw new OperationRefusedError(
        this.targets.size === 0
          ? 'no fast-https server is configured yet; add one through the plugin configuration'
          : `no server id given and no defaultServer is configured; known ids: ${[...this.targets.keys()].join(', ')}`,
        'unknown-server',
      )
    }
    const target = this.targets.get(wanted)
    if (target === undefined) {
      throw new OperationRefusedError(
        `unknown server "${wanted}"; known ids: ${[...this.targets.keys()].join(', ') || '(none)'}`,
        'unknown-server',
      )
    }
    return target
  }

  /**
   * @param {import('./transport.js').Target} target
   * @param {'read'} operation
   */
  static requireCapability(target, operation) {
    if (operation === 'read' && target.capabilities.readFiles) return
    throw new OperationRefusedError(
      `server "${target.id}" does not allow ${operation} operations; ` +
      'enable the matching flag under servers[].allow in the plugin configuration',
      'not-allowed',
    )
  }

  /**
   * @param {string | undefined} id
   */
  writesOpen(id) {
    const version = id ? this.versions.get(id) : null
    return writesEnabled({
      cliVersion: version,
      minCliVersion: this.config.minCliVersion,
      phaseWrites: PHASE_WRITES,
    })
  }

  /**
   * @param {string | undefined} id
   * @param {AbortSignal} signal
   */
  async discover(id, signal) {
    const target = this.require(id)
    const versionResult = await this.#cli(target, 'version', [], signal)
    if (versionResult.success && versionResult.data && typeof versionResult.data === 'object') {
      const version = /** @type {{ version?: string }} */ (versionResult.data).version
        ?? versionResult.warning
      void version
    }
    const pathResult = await this.#cli(target, 'config path', [], signal)
    if (!pathResult.success || pathResult.data === null || typeof pathResult.data !== 'object') {
      return pathResult
    }
    const body = /** @type {Record<string, unknown>} */ (pathResult.data)
    const discovered = {
      config: textField(body, 'config'),
      cert: textField(body, 'cert'),
      log: textField(body, 'log'),
      pid: textField(body, 'pid'),
      logRootApplied: body.log_root_applied === true,
    }
    const entry = this.#entry(target.id)
    if (entry.paths.configDir.trim().length > 0) discovered.config = entry.paths.configDir
    if (entry.paths.logDir.trim().length > 0) discovered.log = entry.paths.logDir
    if (!discovered.config || !discovered.log || !discovered.cert || !discovered.pid) {
      return toToolResult(target.id, {
        ok: false,
        cliVersion: null,
        serverVersion: null,
        data: null,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'config path did not return config, cert, log, and pid',
        },
      })
    }
    this.discovered.set(target.id, discovered)
    target.setDiscoveredRoots(discovered)
    const note = discovered.logRootApplied
      ? undefined
      : 'log path may be the layout default and might not include log_root'
    return {
      ...pathResult,
      data: { ...body, ...discovered, ...(note ? { log_path_note: note } : {}) },
    }
  }

  /**
   * @param {string | undefined} id
   * @param {AbortSignal} signal
   */
  async info(id, signal) {
    const target = this.require(id)
    const found = await this.discover(id, signal)
    if (!found.success) return found
    const entry = this.#entry(target.id)
    return {
      ...found,
      data: {
        ...(typeof found.data === 'object' && found.data !== null ? found.data : {}),
        install_dir: entry.installDir,
        cli_path: target.cliPath,
        cli_version: this.versions.get(target.id) ?? null,
      },
    }
  }

  /** @param {string | undefined} id @param {AbortSignal} signal */
  serviceStatus(id, signal) {
    return this.#read(id, 'service status', [], signal)
  }

  /** @param {string | undefined} id @param {AbortSignal} signal */
  configShow(id, signal) {
    return this.#read(id, 'config show', [], signal)
  }

  /** @param {string | undefined} id @param {AbortSignal} signal */
  configTest(id, signal) {
    return this.#read(id, 'config test', [], signal)
  }

  /** @param {string | undefined} id @param {AbortSignal} signal */
  siteList(id, signal) {
    return this.#read(id, 'site list', [], signal)
  }

  /** @param {string | undefined} id @param {string} name @param {AbortSignal} signal */
  siteShow(id, name, signal) {
    return this.#read(id, 'site show', [name], signal)
  }

  /** @param {string | undefined} id @param {AbortSignal} signal */
  certList(id, signal) {
    return this.#read(id, 'cert list', [], signal)
  }

  /** @param {string | undefined} id @param {string} name @param {AbortSignal} signal */
  certShow(id, name, signal) {
    return this.#read(id, 'cert show', [name], signal)
  }

  /** @param {string | undefined} id @param {string} name @param {AbortSignal} signal */
  certCheck(id, name, signal) {
    return this.#read(id, 'cert check', [name], signal)
  }

  /**
   * Runtime comes from the CLI when that command succeeds.
   * Otherwise a configured Management API base URL is tried.
   * Logs are never parsed into connection counts or latency.
   *
   * @param {string | undefined} id
   * @param {AbortSignal} signal
   */
  async runtimeStatus(id, signal) {
    const target = this.require(id)
    const cli = await this.#read(id, 'runtime status', [], signal)
    if (cli.success) return cli
    const entry = this.#entry(target.id)
    if (entry.apiBaseUrl.trim().length === 0) {
      return {
        success: true,
        operation_id: null,
        server_id: target.id,
        data: {
          available: false,
          reason: 'Runtime is not available from the CLI, and no Management API base URL is configured',
        },
        error: null,
        ...(cli.warning ? { warning: cli.warning } : {}),
      }
    }
    return this.#runtimeApi(target, entry, signal, cli.warning)
  }

  /**
   * @param {string | undefined} id
   * @param {'access' | 'error'} kind
   * @param {object} query
   * @param {AbortSignal} signal
   */
  async readLogs(id, kind, query, signal) {
    const target = this.require(id)
    ServerRegistry.requireCapability(target, 'read')
    if (!this.discovered.has(target.id)) {
      const found = await this.discover(id, signal)
      if (!found.success) return found
    }
    const fileName = kind === 'error' ? 'error.log' : 'access.log'
    const file = await target.readFile('log', fileName, signal)
    const filtered = filterLogs(file.text, {
      ...query,
      maxLines: this.config.defaultTailLines,
    })
    const redacted = redactValue(filtered.logs)
    return {
      success: true,
      operation_id: null,
      server_id: target.id,
      untrusted: true,
      data: {
        kind,
        path: file.path,
        total: filtered.total,
        truncated: file.truncated || filtered.truncated,
        logs: redacted.value,
        ...(redacted.redacted ? { redacted: true } : {}),
      },
      error: null,
      ...this.#warning(target.id),
    }
  }

  /**
   * @param {string | undefined} id
   * @param {'config' | 'log' | 'data'} root
   * @param {string} path
   * @param {AbortSignal} signal
   */
  async listFiles(id, root, path, signal) {
    const target = this.require(id)
    ServerRegistry.requireCapability(target, 'read')
    if (!this.discovered.has(target.id)) {
      const found = await this.discover(id, signal)
      if (!found.success) return found
    }
    const entries = await target.list(root, path, signal)
    return {
      success: true,
      operation_id: null,
      server_id: target.id,
      data: { entries },
      error: null,
    }
  }

  /**
   * @param {string | undefined} id
   * @param {'config' | 'log' | 'data'} root
   * @param {string} path
   * @param {AbortSignal} signal
   */
  async readFile(id, root, path, signal) {
    const target = this.require(id)
    ServerRegistry.requireCapability(target, 'read')
    const file = await target.readFile(root, path, signal)
    const redacted = redactValue(file.text)
    return {
      success: true,
      operation_id: null,
      server_id: target.id,
      untrusted: true,
      data: {
        path: file.path,
        content: redacted.value,
        truncated: file.truncated,
        ...(redacted.redacted ? { redacted: true } : {}),
      },
      error: null,
    }
  }

  /**
   * @param {string | undefined} id
   * @param {string} command
   * @param {string[]} args
   * @param {AbortSignal} signal
   */
  async #read(id, command, args, signal) {
    const target = this.require(id)
    ServerRegistry.requireCapability(target, 'read')
    return this.#cli(target, command, args, signal)
  }

  /**
   * @param {import('./transport.js').Target} target
   * @param {string} command
   * @param {string[]} args
   * @param {AbortSignal} signal
   */
  async #cli(target, command, args, signal) {
    let argv
    try {
      argv = buildCliArgv(target.cliPath, command, args)
    } catch (error) {
      if (error instanceof CliError) {
        return toToolResult(target.id, {
          ok: false,
          cliVersion: null,
          serverVersion: null,
          data: null,
          error: { code: error.code, message: error.message },
        })
      }
      throw error
    }
    const run = await runCli(target, argv, signal)
    if (run.envelope.cliVersion) this.versions.set(target.id, run.envelope.cliVersion)
    else if (run.envelope.serverVersion) this.versions.set(target.id, run.envelope.serverVersion)
    const redacted = redactValue(run.envelope.data)
    const warning = versionWarning(this.versions.get(target.id) ?? null, this.config.minCliVersion)
    return {
      ...toToolResult(target.id, { ...run.envelope, data: redacted.value }, { warning }),
      untrusted: true,
    }
  }

  /** @param {string} id */
  #entry(id) {
    const entry = this.config.servers.find((server) => server.id === id)
    if (entry === undefined) {
      throw new OperationRefusedError(`unknown server "${id}"`, 'unknown-server')
    }
    return entry
  }

  /** @param {string} id */
  #warning(id) {
    const warning = versionWarning(this.versions.get(id) ?? null, this.config.minCliVersion)
    return warning ? { warning } : {}
  }

  /**
   * @param {import('./transport.js').Target} target
   * @param {object} entry
   * @param {AbortSignal} signal
   * @param {string | undefined} warning
   */
  async #runtimeApi(target, entry, signal, warning) {
    const base = entry.apiBaseUrl.replace(/\/$/, '')
    const url = `${base}/api/management/runtime`
    /** @type {Record<string, string>} */
    const headers = { accept: 'application/json' }
    if (entry.apiTokenEnv.trim().length > 0) {
      const credentials = this.getCredentials()
      const token = credentials?.get?.(entry.apiTokenEnv)
      if (typeof token === 'string' && token.length > 0) headers.authorization = `Bearer ${token}`
    }
    try {
      const response = await fetch(url, { headers, signal })
      if (!response.ok) {
        return {
          success: false,
          operation_id: null,
          server_id: target.id,
          data: null,
          error: { code: 'CONNECTION_FAILED', message: `Management API runtime returned HTTP ${response.status}` },
          ...(warning ? { warning } : {}),
        }
      }
      const body = await response.json()
      const redacted = redactValue(body)
      return {
        success: true,
        operation_id: null,
        server_id: target.id,
        data: redacted.value,
        error: null,
        ...(warning ? { warning } : {}),
      }
    } catch (error) {
      return {
        success: true,
        operation_id: null,
        server_id: target.id,
        data: {
          available: false,
          reason: `Management API runtime could not be read: ${error instanceof Error ? error.message : 'request failed'}`,
        },
        error: null,
        ...(warning ? { warning } : {}),
      }
    }
  }
}

/** @param {Record<string, unknown>} body @param {string} key */
function textField(body, key) {
  return typeof body[key] === 'string' ? body[key] : ''
}
