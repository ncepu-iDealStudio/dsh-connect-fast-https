/**
 * Server registry and operations.
 *
 * One service owns every configured target and the operations the tools and a
 * future UI share. Tools stay thin: they validate arguments, call a method here,
 * and render the result. Keeping the logic here is what lets a Web UI action and
 * an agent tool perform exactly the same operation.
 *
 * @module dsh-connect-fast-https/lib/service
 */

import { createLocalTarget } from './local-target.js'
import { createSshTarget } from './ssh-target.js'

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
   * @param {object} options.config      Parsed plugin Config.
   * @param {() => object | undefined} options.fs           Resolve `ctx.fs` lazily.
   * @param {() => object | undefined} options.subprocess   Resolve `ctx.subprocess` lazily.
   * @param {() => object | undefined} options.credentials  Resolve `ctx.credentials` lazily.
   */
  constructor({ config, fs, subprocess, credentials }) {
    this.config = config
    this.getFs = fs
    this.getSubprocess = subprocess
    this.getCredentials = credentials
    this.limits = {
      maxReadBytes: config.maxReadBytes,
      commandTimeoutSecs: config.commandTimeoutSecs,
      backupBeforeWrite: config.backupBeforeWrite,
    }
    /** @type {Map<string, import('./transport.js').Target>} */
    this.targets = new Map()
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
   * Resolve one target, honouring the configured default.
   *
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
   * Gate an operation by what the target permits.
   *
   * @param {import('./transport.js').Target} target
   * @param {'read'|'write'|'lifecycle'|'command'} operation
   */
  static requireCapability(target, operation) {
    const allowed =
      operation === 'read' ? target.capabilities.readFiles
        : operation === 'write' ? target.capabilities.writeFiles
          : operation === 'lifecycle' ? target.capabilities.lifecycle
            : target.capabilities.runCommands
    if (!allowed) {
      throw new OperationRefusedError(
        `server "${target.id}" does not allow ${operation} operations; ` +
        'enable the matching flag under servers[].allow in the plugin configuration',
        'not-allowed',
      )
    }
  }
}
