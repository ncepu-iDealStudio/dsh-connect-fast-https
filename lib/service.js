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
import {
  inspectDefaultServer,
  isOperationAllowed,
  listAuthorizedServers,
  OperationRefusedError,
  resolveAuthorizedTarget,
  validateServerEntries,
} from './target-policy.js'

/** Phase 1 keeps mutation tools unregistered. */
export const PHASE_WRITES = false

export { OperationRefusedError }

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
    validateServerEntries(config.servers)
    for (const entry of config.servers) {
      this.targets.set(entry.id, this.#build(entry))
    }
  }

  /** @param {object} entry */
  #build(entry) {
    if (entry.mode === 'ssh') {
      return createSshTarget({
        config: entry,
        subprocess: this.getSubprocess,
        limits: this.limits,
      })
    }
    return createLocalTarget({
      config: entry,
      subprocess: this.getSubprocess,
      limits: this.limits,
    })
  }

  /** Model-visible servers authorized for read operations only. */
  list() {
    return listAuthorizedServers(this.targets, 'read')
  }

  /** Inspect defaultServer status under active multi-server/permission policy. */
  inspectDefaultServer() {
    return inspectDefaultServer({
      targets: this.targets,
      defaultServer: this.config.defaultServer,
      operation: 'read',
    })
  }

  /**
   * Resolve one exact authorized target using the shared target policy.
   *
   * @param {string | undefined} id
   * @param {'read'} [operation='read']
   * @returns {import('./transport.js').Target}
   */
  require(id, operation = 'read') {
    return resolveAuthorizedTarget({
      targets: this.targets,
      defaultServer: this.config.defaultServer,
      requestedId: id,
      operation,
    })
  }

  /**
   * @param {import('./transport.js').Target} target
   * @param {'read'} operation
   */
  static requireCapability(target, operation) {
    if (isOperationAllowed(target, operation)) return
    throw new OperationRefusedError(
      `unknown server "${target.id}"; known ids: (none) ` +
      `(not configured or does not allow ${operation} operations)`,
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
    const target = this.require(id, 'read')
    return this.#discoverTarget(target, signal)
  }

  /**
   * @param {import('./transport.js').Target} target
   * @param {AbortSignal} signal
   */
  async #discoverTarget(target, signal) {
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
    const target = this.require(id, 'read')
    const found = await this.#discoverTarget(target, signal)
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
    const target = this.require(id, 'read')
    return {
      success: false, server_id: target.id, data: null,
      error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Official Fast-Https log queries are not enabled.' },
    }
  }

  async #read(id, command, args, signal) {
    const target = this.require(id, 'read')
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
