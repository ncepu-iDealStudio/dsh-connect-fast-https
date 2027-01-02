/**
 * Host-independent ServerConfigRepository contract plus:
 *   - DshConfigEditorRepository: backed by DSH 0.3.0-rc.4 ctx.configEditor
 *   - InMemoryServerConfigRepository: deterministic test double with identical
 *     R02 locking, pre-write validation, post-write verification, rollback
 *     conflict detection, inconsistent-state circuit breaker, and abort phases.
 *
 * @module dsh-connect-fast-https/lib/onboarding/repository
 */

import { computeConfigRevision, OnboardingError } from './validation.js'

/**
 * Shared R02 rollback & runtime consistency coordinator.
 *
 * @param {{
 *   registry: import('../service.js').ServerRegistry,
 *   candidate: object,
 *   previousConfig: Record<string, any>,
 *   writeRollback: (expectedDiskRevision: string, previousConfig: Record<string, any>) => Promise<'ok' | 'conflict' | 'failed'>,
 *   onInconsistent: () => void,
 * }} input
 */
async function ensureRuntimeAndRollbackOnFailure({
  registry,
  candidate,
  previousConfig,
  writeRollback,
  onInconsistent,
}) {
  if (registry.getRevision() === candidate.revision) {
    return
  }
  // If internal/update did not apply (or failed silently), explicitly commit the pre-validated candidate.
  try {
    registry.commitReload(candidate)
    if (registry.getRevision() === candidate.revision) {
      return
    }
  } catch {
    // Fall through to safe rollback below.
  }

  // Runtime activation failed; attempt revision-guarded rollback.
  let rollbackOutcome = 'failed'
  try {
    rollbackOutcome = await writeRollback(candidate.revision, previousConfig)
  } catch {
    rollbackOutcome = 'failed'
  }

  if (rollbackOutcome === 'conflict') {
    onInconsistent()
    throw new OnboardingError(
      'ROLLBACK_CONFLICT',
      'configuration changed concurrently before rollback could complete; manual review required',
      { rolledBack: false, consistencyState: 'inconsistent' },
    )
  }
  if (rollbackOutcome !== 'ok') {
    onInconsistent()
    throw new OnboardingError(
      'ROLLBACK_FAILED',
      'runtime reload failed and rollback could not restore prior configuration; writes are paused',
      { rolledBack: false, consistencyState: 'inconsistent' },
    )
  }
  throw new OnboardingError(
    'HOT_RELOAD_FAILED',
    'new configuration failed to activate in runtime and was safely rolled back',
    { rolledBack: true, consistencyState: 'healthy' },
  )
}

/**
 * In-memory ServerConfigRepository implementing the exact same consistency,
 * locking, rollback, and abort-phase semantics as DshConfigEditorRepository.
 */
export class InMemoryServerConfigRepository {
  /**
   * @param {{
   *   registry: import('../service.js').ServerRegistry,
   *   initialConfig: Record<string, any>,
   *   overrideMap?: Map<string, 'home' | 'cli'>,
   *   writable?: boolean,
   *   failHotReloadOnce?: boolean,
   *   simulateExternalChangeBeforeRollback?: boolean,
   *   failRollbackWrite?: boolean,
   *   onAfterDiskWrite?: () => void,
   * }} options
   */
  constructor({
    registry,
    initialConfig,
    overrideMap = new Map(),
    writable = true,
    failHotReloadOnce = false,
    simulateExternalChangeBeforeRollback = false,
    failRollbackWrite = false,
    onAfterDiskWrite,
  }) {
    this.registry = registry
    this.persisted = structuredClone(initialConfig)
    this.overrideMap = new Map(overrideMap)
    this.writable = writable
    this.consistencyState = 'healthy'
    this.failHotReloadOnce = failHotReloadOnce
    this.simulateExternalChangeBeforeRollback = simulateExternalChangeBeforeRollback
    this.failRollbackWrite = failRollbackWrite
    this.onAfterDiskWrite = onAfterDiskWrite
    this.lockChain = Promise.resolve()
  }

  isWritable() {
    return this.writable
  }

  getConsistencyState() {
    return this.consistencyState
  }

  getRawConfig() {
    return structuredClone(this.persisted)
  }

  getOverrideMap() {
    return new Map(this.overrideMap)
  }

  readSnapshot() {
    const config = this.getRawConfig()
    return {
      config,
      revision: computeConfigRevision(config),
      overrideMap: this.getOverrideMap(),
    }
  }

  async #exclusive(fn) {
    const run = this.lockChain.then(fn, fn)
    this.lockChain = run.then(() => {}, () => {})
    return run
  }

  /**
   * @param {{
   *   expectedRevision: string,
   *   mutate: (currentConfig: Record<string, any>, overrideMap: Map<string, 'home' | 'cli'>) => { nextConfig: Record<string, any>, meta?: Record<string, any> },
   *   signal?: AbortSignal,
   * }} input
   */
  async commitMutation({ expectedRevision, mutate, signal }) {
    if (!this.writable) {
      throw new OnboardingError('CONFIG_EDITOR_UNAVAILABLE', 'configuration editing is not available in this host')
    }
    if (this.consistencyState === 'inconsistent') {
      throw new OnboardingError('CONFIG_INCONSISTENT', 'configuration is in an inconsistent state; further writes are blocked')
    }
    if (signal?.aborted) {
      throw new OnboardingError('ABORTED', 'operation was cancelled before acquiring lock')
    }

    let committedToDisk = false
    let previousConfig = null
    let candidate = null
    let meta = {}

    await this.#exclusive(async () => {
      if (this.consistencyState === 'inconsistent') {
        throw new OnboardingError('CONFIG_INCONSISTENT', 'configuration is in an inconsistent state; further writes are blocked')
      }
      if (signal?.aborted) {
        throw new OnboardingError('ABORTED', 'operation was cancelled before writing configuration')
      }

      previousConfig = structuredClone(this.persisted)
      const currentRevision = computeConfigRevision(previousConfig)
      if (currentRevision !== expectedRevision) {
        throw new OnboardingError('CONFIG_CONFLICT', 'configuration changed since it was last read; reload and try again', {
          expectedRevision,
          actualRevision: currentRevision,
        })
      }

      const result = mutate(structuredClone(previousConfig), this.getOverrideMap())
      meta = result.meta ?? {}
      candidate = this.registry.prepareReload(result.nextConfig)

      // Atomic disk write boundary.
      this.persisted = structuredClone(result.nextConfig)
      committedToDisk = true
      this.onAfterDiskWrite?.()

      // Simulate internal/update behavior.
      if (this.failHotReloadOnce) {
        this.failHotReloadOnce = false
        if (this.simulateExternalChangeBeforeRollback) {
          this.persisted = {
            ...structuredClone(this.persisted),
            defaultServer: '__external_writer__',
          }
        }
        // Leave runtime untouched to emulate a failed hot reload.
      } else {
        this.registry.commitReload(candidate)
      }
    })

    // Ensure runtime matches persisted candidate (or safely roll back).
    if (this.registry.getRevision() !== candidate.revision) {
      await ensureRuntimeAndRollbackOnFailure({
        registry: {
          getRevision: () => this.registry.getRevision(),
          commitReload: () => {
            throw new Error('simulated hot reload failure')
          },
        },
        candidate,
        previousConfig,
        onInconsistent: () => { this.consistencyState = 'inconsistent' },
        writeRollback: async (expectedDiskRev, prior) => {
          return this.#exclusive(async () => {
            if (this.failRollbackWrite) return 'failed'
            const diskRev = computeConfigRevision(this.persisted)
            if (diskRev !== expectedDiskRev) return 'conflict'
            this.persisted = structuredClone(prior)
            return 'ok'
          })
        },
      })
    }

    return {
      committed: committedToDisk,
      cancelledAfterCommit: committedToDisk && Boolean(signal?.aborted),
      revision: candidate.revision,
      snapshot: this.readSnapshot(),
      meta,
    }
  }
}

/**
 * DSH 0.3.0-rc.4 official ConfigEditor-backed repository.
 *
 * Guarantees Case B protection: ALL business validation and candidate
 * ServerRegistry construction happen inside ConfigEditor.edit()'s `change()`
 * callback BEFORE `writeFileAtomic()` touches disk.
 */
export class DshConfigEditorRepository {
  /**
   * @param {{
   *   ctx: any,
   *   registry: import('../service.js').ServerRegistry,
   *   entryId?: string,
   * }} options
   */
  constructor({ ctx, registry, entryId = 'connect-fast-https' }) {
    this.ctx = ctx
    this.registry = registry
    this.entryId = entryId
    this.consistencyState = 'healthy'
  }

  #configEditor() {
    return typeof this.ctx?.get === 'function' ? this.ctx.get('configEditor') : this.ctx?.configEditor
  }

  #findEntry(editor) {
    const entry = editor?.entries?.().find((row) => row.options?.id === this.entryId)
    if (!entry) {
      throw new OnboardingError('CONFIG_EDITOR_UNAVAILABLE', 'plugin configuration entry could not be located')
    }
    return entry
  }

  #computeOverrideMap(editor) {
    /** @type {Map<string, 'home' | 'cli'>} */
    const overrides = new Map()
    const entry = editor?.entries?.().find((row) => row.options?.id === this.entryId)
    if (!entry || typeof editor.configuration !== 'function') return overrides
    const row = editor.configuration().find((item) => item.entry === entry)
    if (!row) return overrides
    // Check if an entire plugin row is overridden above profile layer by trying dry detection metadata if exposed.
    if (row.overrideLayer === 'home' || row.overrideLayer === 'cli') {
      const rawServers = Array.isArray(entry.options?.config?.servers) ? entry.options.config.servers : []
      for (const s of rawServers) overrides.set(s.id, row.overrideLayer)
    }
    return overrides
  }

  isWritable() {
    const editor = this.#configEditor()
    return Boolean(editor && typeof editor.edit === 'function')
  }

  getConsistencyState() {
    return this.consistencyState
  }

  readSnapshot() {
    const editor = this.#configEditor()
    const entry = editor?.entries?.().find((row) => row.options?.id === this.entryId)
    const rawConfig = structuredClone(entry?.options?.config ?? this.registry.getRawConfig())
    const normalized = {
      defaultServer: String(rawConfig.defaultServer ?? ''),
      servers: Array.isArray(rawConfig.servers) ? rawConfig.servers : [],
      ...rawConfig,
    }
    return {
      config: normalized,
      revision: computeConfigRevision(normalized),
      overrideMap: editor ? this.#computeOverrideMap(editor) : new Map(),
    }
  }

  /**
   * @param {{
   *   expectedRevision: string,
   *   mutate: (currentConfig: Record<string, any>, overrideMap: Map<string, 'home' | 'cli'>) => { nextConfig: Record<string, any>, meta?: Record<string, any> },
   *   signal?: AbortSignal,
   * }} input
   */
  async commitMutation({ expectedRevision, mutate, signal }) {
    const editor = this.#configEditor()
    if (!editor || typeof editor.edit !== 'function') {
      throw new OnboardingError('CONFIG_EDITOR_UNAVAILABLE', 'host does not expose ConfigEditor service')
    }
    if (this.consistencyState === 'inconsistent') {
      throw new OnboardingError('CONFIG_INCONSISTENT', 'configuration is in an inconsistent state; further writes are blocked')
    }
    if (signal?.aborted) {
      throw new OnboardingError('ABORTED', 'operation was cancelled before acquiring lock')
    }

    const entry = this.#findEntry(editor)
    let previousConfig = null
    let candidate = null
    let meta = {}
    let committedToDisk = false

    try {
      await editor.edit(entry, (rawCurrent) => {
        if (this.consistencyState === 'inconsistent') {
          throw new OnboardingError('CONFIG_INCONSISTENT', 'configuration is in an inconsistent state; further writes are blocked')
        }
        if (signal?.aborted) {
          throw new OnboardingError('ABORTED', 'operation was cancelled before writing configuration')
        }

        previousConfig = structuredClone({
          ...this.registry.getRawConfig(),
          ...rawCurrent,
          defaultServer: String(rawCurrent?.defaultServer ?? this.registry.getRawConfig().defaultServer ?? ''),
          servers: Array.isArray(rawCurrent?.servers) ? rawCurrent.servers : [],
        })

        const actualRevision = computeConfigRevision(previousConfig)
        if (actualRevision !== expectedRevision) {
          throw new OnboardingError('CONFIG_CONFLICT', 'configuration changed since it was last read; reload and try again', {
            expectedRevision,
            actualRevision,
          })
        }

        const result = mutate(structuredClone(previousConfig), this.#computeOverrideMap(editor))
        meta = result.meta ?? {}
        // Pre-validate full business rules & build candidate BEFORE writeFileAtomic (prevents Case B).
        candidate = this.registry.prepareReload(result.nextConfig)
        return result.nextConfig
      })
      committedToDisk = true
    } catch (error) {
      if (error instanceof OnboardingError) throw error
      const msg = error instanceof Error ? error.message : String(error)
      if (/overridden by a home patch or command-line overlay/i.test(msg)) {
        throw new OnboardingError('CONFIG_LAYER_OVERRIDE', 'configuration is overridden by a higher layer and cannot be edited here')
      }
      throw new OnboardingError('SAVE_FAILED', 'failed to persist server configuration; previous configuration was preserved')
    }

    // Never trust editor.edit() alone: verify runtime ServerRegistry actually converged.
    await ensureRuntimeAndRollbackOnFailure({
      registry: this.registry,
      candidate,
      previousConfig,
      onInconsistent: () => { this.consistencyState = 'inconsistent' },
      writeRollback: async (expectedDiskRev, prior) => {
        try {
          const currentEntry = this.#findEntry(editor)
          await editor.edit(currentEntry, (rawNow) => {
            const diskRev = computeConfigRevision({
              defaultServer: String(rawNow?.defaultServer ?? ''),
              servers: Array.isArray(rawNow?.servers) ? rawNow.servers : [],
            })
            if (diskRev !== expectedDiskRev) {
              const conflict = new Error('__ROLLBACK_CONFLICT__')
              throw conflict
            }
            return prior
          })
          return 'ok'
        } catch (err) {
          if (err instanceof Error && err.message === '__ROLLBACK_CONFLICT__') {
            return 'conflict'
          }
          return 'failed'
        }
      },
    })

    return {
      committed: committedToDisk,
      cancelledAfterCommit: committedToDisk && Boolean(signal?.aborted),
      revision: candidate.revision,
      snapshot: this.readSnapshot(),
      meta,
    }
  }
}
