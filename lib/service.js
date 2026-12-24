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
import { redactText, redactValue } from './cli/redact.js'
import { runCli } from './cli/run.js'
import { versionWarning, writesEnabled } from './cli/version.js'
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
   * @param {() => object | undefined} options.subprocess
   */
  constructor({ config, subprocess }) {
    this.config = config
    this.getSubprocess = subprocess
    this.limits = {
      maxReadBytes: config.maxReadBytes,
      commandTimeoutSecs: config.commandTimeoutSecs,
      backupBeforeWrite: false,
    }
    /** @type {Map<string, import('./transport.js').Target>} */
    this.targets = new Map()
    /** @type {Map<string, string | null>} */
    this.versions = new Map()
    const ids = new Set()
    for (const { id } of config.servers) {
      const key = id.normalize('NFKC').trim().toLowerCase()
      if (!key || id !== id.trim() || ids.has(key)) throw new Error('Invalid or duplicate server id')
      ids.add(key)
    }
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
        limits: this.limits,
      })
    }
    return createLocalTarget({
      config: entry,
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
    if (operation === 'read' && target.capabilities.read) return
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
    if (!versionResult.success) return versionResult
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
    const note = discovered.logRootApplied
      ? undefined
      : 'log path may be the layout default and might not include log_root'
    return {
      ...pathResult,
      warning: [versionResult.warning, pathResult.warning].filter(Boolean).join('; ') || undefined,
      data: { ...discovered, server_version: versionResult.data?.server_version ?? null, ...(note ? { log_path_note: note } : {}) },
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
  certCheck(id, name, signal) {
    return this.#read(id, 'cert check', [name], signal)
  }

  probe(id, signal) {
    return this.#read(id, 'version', [], signal)
  }

  runtimeStatus(id, signal) {
    return this.#read(id, 'runtime status', [], signal)
  }

  async readLogs(id) {
    const target = this.require(id)
    ServerRegistry.requireCapability(target, 'read')
    return {
      success: false, server_id: target.id, data: null,
      error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Official Fast-Https log queries are not enabled.' },
    }
  }

  async #read(id, command, args, signal) {
    const target = this.require(id)
    return this.#cli(target, command, args, signal)
  }

  /**
   * @param {import('./transport.js').Target} target
   * @param {string} command
   * @param {string[]} args
   * @param {AbortSignal} signal
   */
  async #cli(target, command, args, signal) {
    ServerRegistry.requireCapability(target, 'read')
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
    const data = redactValue(run.envelope.data).value
    const error = redactValue(run.envelope.error).value
    const warning = [
      ...(run.envelope.warnings ?? []),
      versionWarning(this.versions.get(target.id) ?? null, this.config.minCliVersion),
    ].filter(Boolean).join('; ')
    return {
      ...toToolResult(target.id, { ...run.envelope, data, error }, { warning: redactText(warning).text }),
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

}

/** @param {Record<string, unknown>} body @param {string} key */
function textField(body, key) {
  return typeof body[key] === 'string' ? body[key] : ''
}
