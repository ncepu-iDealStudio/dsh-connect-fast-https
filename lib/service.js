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
import {
  enforceLogsOutputBudget,
  normalizeLogErrorCode,
  normalizeLogsResponse,
  parseValidatedCliVersion,
  resolveLogsReadBytes,
  sanitizeLogDiagnosticText,
  validateLogQueryArgs,
} from './logs.js'
import { createLocalTarget } from './local-target.js'
import { createSshTarget, validateSshConfig } from './ssh-target.js'
import { computeConfigRevision, computeConnectionFingerprint } from './onboarding/validation.js'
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
  /** @type {number} */
  #nextGeneration = 1
  /** @type {number} */
  #commitSeq = 0
  /** @type {Map<string, { generation: number, fingerprint: string }>} */
  #meta = new Map()
  /** @type {string} */
  #revision = ''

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
    const candidate = this.prepareReload(config)
    this.commitReload(candidate)
  }

  /** @param {object} entry @param {object} [limits] */
  #build(entry, limits = this.limits) {
    if (entry.mode === 'ssh') {
      return createSshTarget({
        config: entry,
        subprocess: this.getSubprocess,
        limits,
      })
    }
    return createLocalTarget({
      config: entry,
      subprocess: this.getSubprocess,
      limits,
    })
  }

  /**
   * Validate and build an immutable reload candidate without mutating live state.
   * Unchanged targets keep their generation and cached CLI version.
   * New, changed, or deleted-and-readded targets receive a fresh monotonic generation.
   *
   * @param {object} nextConfig
   */
  prepareReload(nextConfig) {
    const servers = Array.isArray(nextConfig?.servers) ? nextConfig.servers : []
    validateServerEntries(servers)
    for (const entry of servers) {
      if (entry.mode === 'ssh') {
        validateSshConfig(entry.ssh, entry.id)
      }
    }
    const nextLimits = {
      maxReadBytes: nextConfig.maxReadBytes ?? this.limits.maxReadBytes,
      commandTimeoutSecs: nextConfig.commandTimeoutSecs ?? this.limits.commandTimeoutSecs,
      backupBeforeWrite: false,
    }
    /** @type {Map<string, import('./transport.js').Target>} */
    const nextTargets = new Map()
    /** @type {Map<string, { generation: number, fingerprint: string }>} */
    const nextMeta = new Map()
    /** @type {Map<string, string | null>} */
    const nextVersions = new Map()
    let allocGen = this.#nextGeneration

    for (const entry of servers) {
      const fingerprint = computeConnectionFingerprint(entry)
      const prev = this.#meta.get(entry.id)
      const unchanged = prev !== undefined && prev.fingerprint === fingerprint
      const generation = unchanged ? prev.generation : allocGen++
      nextTargets.set(entry.id, this.#build(entry, nextLimits))
      nextMeta.set(entry.id, { generation, fingerprint })
      if (unchanged && this.versions.has(entry.id)) {
        nextVersions.set(entry.id, this.versions.get(entry.id) ?? null)
      }
    }

    return {
      config: structuredClone(nextConfig),
      limits: nextLimits,
      targets: nextTargets,
      meta: nextMeta,
      versions: nextVersions,
      nextGeneration: allocGen,
      baseCommitSeq: this.#commitSeq,
      revision: computeConfigRevision(nextConfig),
    }
  }

  /**
   * Atomically swap live registry state to a pre-validated candidate.
   * Rejects stale candidates whose baseCommitSeq no longer matches (R03).
   * @param {ReturnType<ServerRegistry['prepareReload']>} candidate
   */
  commitReload(candidate) {
    if (candidate.baseCommitSeq !== this.#commitSeq) {
      const err = new Error('STALE_RELOAD_CANDIDATE: reload candidate is stale and cannot overwrite newer registry state')
      err.code = 'STALE_RELOAD_CANDIDATE'
      throw err
    }
    this.config = candidate.config
    this.limits = candidate.limits
    this.targets = candidate.targets
    this.#meta = candidate.meta
    this.versions = candidate.versions
    this.#nextGeneration = candidate.nextGeneration
    this.#commitSeq += 1
    this.#revision = candidate.revision
  }

  /**
   * Validate and reload live registry state in one step.
   * @param {object} nextConfig
   */
  reload(nextConfig) {
    const candidate = this.prepareReload(nextConfig)
    this.commitReload(candidate)
    return candidate
  }

  getRevision() {
    return this.#revision
  }

  getRawConfig() {
    return structuredClone(this.config)
  }

  /** @param {string} id */
  getGeneration(id) {
    return this.#meta.get(id)?.generation ?? 0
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
   * @param {{ allowDefaultServer?: boolean }} [options]
   * @returns {import('./transport.js').Target}
   */
  require(id, operation = 'read', options = {}) {
    return resolveAuthorizedTarget({
      targets: this.targets,
      defaultServer: this.config.defaultServer,
      requestedId: id,
      operation,
      allowDefaultServer: options.allowDefaultServer !== false,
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

  /**
   * Execute a validated official read-only log query (`access` or `error`).
   *
   * @param {Record<string, unknown>} rawArgs
   * @param {AbortSignal} signal
   */
  async queryLogs(rawArgs, signal) {
    const target = this.require(rawArgs?.server, 'read', { allowDefaultServer: false })
    ServerRegistry.requireCapability(target, 'read')
    let query
    try {
      query = validateLogQueryArgs(rawArgs)
    } catch (error) {
      if (error instanceof CliError) {
        return enforceLogsOutputBudget({
          ...toToolResult(target.id, {
            ok: false,
            cliVersion: null,
            serverVersion: null,
            data: null,
            error: { code: normalizeLogErrorCode(error.code).code, message: error.message },
          }),
          untrusted: true,
        })
      }
      throw error
    }

    let argv
    try {
      argv = buildCliArgv(target.cliPath, `logs ${query.action}`, query.cliArgs)
    } catch (error) {
      if (error instanceof CliError) {
        return enforceLogsOutputBudget({
          ...toToolResult(target.id, {
            ok: false,
            cliVersion: null,
            serverVersion: null,
            data: null,
            error: { code: normalizeLogErrorCode(error.code).code, message: error.message },
          }),
          untrusted: true,
        })
      }
      throw error
    }

    const expectedGen = this.#meta.get(target.id)?.generation ?? 0
    const maxReadBytes = resolveLogsReadBytes(this.limits.maxReadBytes)
    const run = await runCli(target, argv, signal, { maxReadBytes })
    if ((this.#meta.get(target.id)?.generation ?? -1) !== expectedGen) {
      return enforceLogsOutputBudget({
        ...toToolResult(target.id, {
          ok: false,
          cliVersion: null,
          serverVersion: null,
          data: null,
          error: {
            code: 'SERVER_TARGET_CHANGED',
            message: 'server configuration changed while this query was running; stale result discarded',
          },
        }),
        untrusted: true,
      })
    }
    const validatedVersion = parseValidatedCliVersion(run.envelope.cliVersion)
    if (validatedVersion !== null) this.versions.set(target.id, validatedVersion)
    const cliVersion = parseValidatedCliVersion(this.versions.get(target.id))

    if (!run.envelope.ok || run.envelope.parseFailed === true) {
      const errObj = run.envelope.error
      const normalizedCode = normalizeLogErrorCode(errObj?.code)
      const safeError = errObj
        ? {
            code: normalizedCode.code,
            message: normalizedCode.replaced
              ? 'log query failed with an unsupported error code'
              : sanitizeLogDiagnosticText(errObj.message),
          }
        : { code: 'INVALID_ARGUMENT', message: 'log query failed' }
      const safeWarn = [
        ...(run.envelope.warnings ?? []).map((w) => sanitizeLogDiagnosticText(w)),
        versionWarning(cliVersion, this.config.minCliVersion),
      ].filter(Boolean).join('; ')
      return enforceLogsOutputBudget({
        ...toToolResult(target.id, { ...run.envelope, data: null, error: safeError }, { warning: safeWarn }),
        untrusted: true,
      })
    }

    const versionWarn = versionWarning(cliVersion, this.config.minCliVersion)
    return normalizeLogsResponse({
      serverId: target.id,
      query,
      envelope: run.envelope,
      cliVersion,
      extraWarnings: versionWarn ? [versionWarn] : [],
    })
  }

  /** @param {string | undefined} id @param {Record<string, unknown>} [options] @param {AbortSignal} signal */
  logsAccess(id, options = {}, signal) {
    return this.queryLogs({ ...(options ?? {}), server: id, action: 'access' }, signal)
  }

  /** @param {string | undefined} id @param {Record<string, unknown>} [options] @param {AbortSignal} signal */
  logsError(id, options = {}, signal) {
    return this.queryLogs({ ...(options ?? {}), server: id, action: 'error' }, signal)
  }

  /** @param {string | undefined} id @param {string} [action] @param {Record<string, unknown>} [options] @param {AbortSignal} [signal] */
  async readLogs(id, action, options = {}, signal) {
    const target = this.require(id, 'read', { allowDefaultServer: false })
    return this.queryLogs({ ...(options ?? {}), server: target.id, action }, signal)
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
    const expectedGen = this.#meta.get(target.id)?.generation ?? 0
    const run = await runCli(target, argv, signal)
    if ((this.#meta.get(target.id)?.generation ?? -1) !== expectedGen) {
      return {
        ...toToolResult(target.id, {
          ok: false,
          cliVersion: null,
          serverVersion: null,
          data: null,
          error: {
            code: 'SERVER_TARGET_CHANGED',
            message: 'server configuration changed while this query was running; stale result discarded',
          },
        }),
        untrusted: true,
      }
    }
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
