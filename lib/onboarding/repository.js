/**
 * Host-independent ServerConfigRepository contract plus:
 *   - DshConfigEditorRepository: backed by DSH 0.3.0-rc.4 ctx.configEditor
 *   - InMemoryServerConfigRepository: deterministic test double with identical
 *     R03 locking, field-scoped patching (preserving concurrent non-server
 *     fields), bidirectional save/rollback verification, stale-candidate guard,
 *     inconsistent-state circuit breaker, and abort-phase semantics.
 *
 * @module dsh-connect-fast-https/lib/onboarding/repository
 */

import { computeConfigRevision, OnboardingError } from './validation.js'

/**
 * Patch only server-domain fields (`servers`, `defaultServer`) onto the latest
 * locked config object so concurrent edits to non-server fields
 * (`commandTimeoutSecs`, `maxReadBytes`, `minCliVersion`, etc.) survive intact.
 *
 * @param {Record<string, any>} latestRaw
 * @param {{ servers: any[], defaultServer: string }} serverState
 */
function applyServerFieldsOnly(latestRaw, serverState) {
  return {
    ...structuredClone(latestRaw),
    servers: structuredClone(serverState.servers),
    defaultServer: String(serverState.defaultServer ?? ''),
  }
}

/**
 * Shared R03 bidirectional verification & safe rollback coordinator.
 * Never reports rolledBack=true or healthy unless BOTH persisted effective
 * config AND live ServerRegistry are re-read and proven to match previousRevision.
 *
 * @param {{
 *   registry: import('../service.js').ServerRegistry,
 *   candidate: any,
 *   previousServerState: { servers: any[], defaultServer: string },
 *   previousRevision: string,
 *   readPersistedRevision: () => { revision: string, config: Record<string, any> },
 *   writeRollback: (expectedDiskRevision: string, priorServerState: { servers: any[], defaultServer: string }) => Promise<'ok' | 'conflict' | 'failed'>,
 *   onInconsistent: () => void,
 * }} input
 */
async function verifyAndRollbackIfNeeded({
  registry,
  candidate,
  previousServerState,
  previousRevision,
  readPersistedRevision,
  writeRollback,
  onInconsistent,
}) {
  // 1) Verify both persisted config and live runtime converged to candidate.revision.
  const persistedAfterSave = readPersistedRevision()
  if (persistedAfterSave.revision === candidate.revision && registry.getRevision() === candidate.revision) {
    return
  }

  // If only runtime lagged (internal/update skipped), attempt explicit candidate commit.
  if (persistedAfterSave.revision === candidate.revision && registry.getRevision() !== candidate.revision) {
    try {
      registry.commitReload(candidate)
      if (readPersistedRevision().revision === candidate.revision && registry.getRevision() === candidate.revision) {
        return
      }
    } catch {
      // Proceed to guarded rollback below.
    }
  }

  // 2) Guarded rollback writing ONLY servers + defaultServer.
  let rollbackOutcome = 'failed'
  try {
    rollbackOutcome = await writeRollback(candidate.revision, previousServerState)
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
      'runtime activation failed and rollback write failed; writes are paused',
      { rolledBack: false, consistencyState: 'inconsistent' },
    )
  }

  // 3) Re-read persisted state AND verify runtime Registry actually matches previousRevision.
  let postRollback
  try {
    postRollback = readPersistedRevision()
  } catch {
    onInconsistent()
    throw new OnboardingError(
      'ROLLBACK_FAILED',
      'could not verify persisted state after rollback; writes are paused',
      { rolledBack: false, consistencyState: 'inconsistent' },
    )
  }

  if (postRollback.revision !== previousRevision) {
    onInconsistent()
    throw new OnboardingError(
      'ROLLBACK_FAILED',
      'persisted configuration after rollback does not match prior state; writes are paused',
      { rolledBack: false, consistencyState: 'inconsistent' },
    )
  }

  // Ensure runtime Registry matches previousRevision (sync non-server fields too if changed).
  if (registry.getRevision() !== previousRevision) {
    try {
      const recoverCandidate = registry.prepareReload(postRollback.config)
      registry.commitReload(recoverCandidate)
    } catch {
      onInconsistent()
      throw new OnboardingError(
        'ROLLBACK_FAILED',
        'persisted configuration rolled back but runtime registry could not recover; writes are paused',
        { rolledBack: false, consistencyState: 'inconsistent' },
      )
    }
  }

  if (registry.getRevision() !== previousRevision) {
    onInconsistent()
    throw new OnboardingError(
      'ROLLBACK_FAILED',
      'runtime registry does not match prior revision after rollback; writes are paused',
      { rolledBack: false, consistencyState: 'inconsistent' },
    )
  }

  throw new OnboardingError(
    'HOT_RELOAD_FAILED',
    'new configuration failed to activate in runtime and was verified rolled back',
    { rolledBack: true, consistencyState: 'healthy' },
  )
}

/**
 * In-memory ServerConfigRepository mirroring DshConfigEditorRepository invariants.
 */
export class InMemoryServerConfigRepository {
  constructor({
    registry,
    initialConfig,
    overrideMap = new Map(),
    editabilityState = 'editable',
    failHotReloadOnce = false,
    simulateExternalChangeBeforeRollback = false,
    mutateNonServerFieldBeforeRollback = null,
    corruptPersistedAfterRollback = false,
    driftRuntimeBeforeRollbackVerify = false,
    failRollbackWrite = false,
    onAfterDiskWrite,
  }) {
    this.registry = registry
    this.persisted = structuredClone(initialConfig)
    this.overrideMap = new Map(overrideMap)
    this.editabilityState = editabilityState
    this.consistencyState = 'healthy'
    this.failHotReloadOnce = failHotReloadOnce
    this.simulateExternalChangeBeforeRollback = simulateExternalChangeBeforeRollback
    this.mutateNonServerFieldBeforeRollback = mutateNonServerFieldBeforeRollback
    this.corruptPersistedAfterRollback = corruptPersistedAfterRollback
    this.driftRuntimeBeforeRollbackVerify = driftRuntimeBeforeRollbackVerify
    this.failRollbackWrite = failRollbackWrite
    this.onAfterDiskWrite = onAfterDiskWrite
    this.lockChain = Promise.resolve()
  }

  getEditabilityState() {
    return this.consistencyState === 'inconsistent' ? 'unavailable' : this.editabilityState
  }

  isWritable() {
    return this.getEditabilityState() === 'editable'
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

  async commitMutation({ expectedRevision, mutate, signal }) {
    if (this.editabilityState === 'unavailable') {
      throw new OnboardingError('CONFIG_EDITOR_UNAVAILABLE', 'configuration editing is not available in this host')
    }
    if (this.editabilityState === 'overridden') {
      throw new OnboardingError('CONFIG_LAYER_OVERRIDE', 'configuration is overridden by a higher layer')
    }
    if (this.consistencyState === 'inconsistent') {
      throw new OnboardingError('CONFIG_INCONSISTENT', 'configuration is in an inconsistent state; further writes are blocked')
    }
    if (signal?.aborted) {
      throw new OnboardingError('ABORTED', 'operation was cancelled before acquiring lock')
    }

    let committedToDisk = false
    let previousServerState = null
    let previousRevision = ''
    let candidate = null
    let meta = {}

    await this.#exclusive(async () => {
      if (this.consistencyState === 'inconsistent') {
        throw new OnboardingError('CONFIG_INCONSISTENT', 'configuration is in an inconsistent state; further writes are blocked')
      }
      if (signal?.aborted) {
        throw new OnboardingError('ABORTED', 'operation was cancelled before writing configuration')
      }

      const current = structuredClone(this.persisted)
      previousRevision = computeConfigRevision(current)
      previousServerState = {
        servers: structuredClone(current.servers ?? []),
        defaultServer: String(current.defaultServer ?? ''),
      }
      if (previousRevision !== expectedRevision) {
        throw new OnboardingError('CONFIG_CONFLICT', 'configuration changed since it was last read; reload and try again', {
          expectedRevision,
          actualRevision: previousRevision,
        })
      }

      const result = mutate(structuredClone(current), this.getOverrideMap())
      meta = result.meta ?? {}
      // Patch ONLY servers + defaultServer onto the latest locked snapshot.
      const patched = applyServerFieldsOnly(current, {
        servers: result.nextConfig.servers,
        defaultServer: result.nextConfig.defaultServer,
      })
      candidate = this.registry.prepareReload(patched)

      // Atomic disk write boundary.
      this.persisted = structuredClone(patched)
      committedToDisk = true
      this.onAfterDiskWrite?.()

      if (this.failHotReloadOnce) {
        this.failHotReloadOnce = false
        if (this.mutateNonServerFieldBeforeRollback) {
          this.persisted = {
            ...structuredClone(this.persisted),
            ...structuredClone(this.mutateNonServerFieldBeforeRollback),
          }
        }
        if (this.simulateExternalChangeBeforeRollback) {
          this.persisted = {
            ...structuredClone(this.persisted),
            defaultServer: '__external_writer__',
          }
        }
      } else {
        this.registry.commitReload(candidate)
      }
    })

    const registryProxy = (this.driftRuntimeBeforeRollbackVerify)
      ? {
          getRevision: () => 'rev-drifted-runtime',
          prepareReload: (c) => this.registry.prepareReload(c),
          commitReload: () => { throw new Error('simulated runtime recovery failure') },
        }
      : {
          getRevision: () => this.registry.getRevision(),
          prepareReload: (c) => this.registry.prepareReload(c),
          commitReload: () => {
            if (this.registry.getRevision() !== candidate.revision) {
              throw new Error('simulated hot reload failure')
            }
          },
        }

    await verifyAndRollbackIfNeeded({
      registry: registryProxy,
      candidate,
      previousServerState,
      previousRevision,
      readPersistedRevision: () => ({
        config: this.getRawConfig(),
        revision: computeConfigRevision(this.persisted),
      }),
      onInconsistent: () => { this.consistencyState = 'inconsistent' },
      writeRollback: async (expectedDiskRev, priorState) => {
        return this.#exclusive(async () => {
          if (this.failRollbackWrite) return 'failed'
          const diskRev = computeConfigRevision(this.persisted)
          if (diskRev !== expectedDiskRev) return 'conflict'
          // Preserve concurrent edits to non-server fields!
          this.persisted = applyServerFieldsOnly(this.persisted, priorState)
          if (this.corruptPersistedAfterRollback) {
            this.persisted = {
              ...structuredClone(this.persisted),
              defaultServer: '__corrupted_after_rollback__',
            }
          }
          return 'ok'
        })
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

/**
 * DSH 0.3.0-rc.4 official ConfigEditor-backed repository.
 *
 * Editability honesty: ConfigEditor.configuration() does not expose higher-layer
 * CLI `--patch` overrides ahead of time, so we report `'unknown'` (`writable: false`,
 * `canAttemptWrite: true`) and rely on ConfigEditor's lock-time override check
 * (`CONFIG_LAYER_OVERRIDE`) as the authoritative boundary.
 */
export class DshConfigEditorRepository {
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

  getEditabilityState() {
    if (this.consistencyState === 'inconsistent') return 'unavailable'
    const editor = this.#configEditor()
    if (!editor || typeof editor.edit !== 'function') return 'unavailable'
    // DSH 0.3.0-rc.4 cannot reliably pre-classify CLI/home overrides before write lock.
    return 'unknown'
  }

  isWritable() {
    return this.getEditabilityState() === 'editable'
  }

  getConsistencyState() {
    return this.consistencyState
  }

  readSnapshot() {
    const editor = this.#configEditor()
    const entry = editor?.entries?.().find((row) => row.options?.id === this.entryId)
    const rawConfig = structuredClone(entry?.options?.config ?? this.registry.getRawConfig())
    const normalized = {
      ...rawConfig,
      defaultServer: String(rawConfig.defaultServer ?? ''),
      servers: Array.isArray(rawConfig.servers) ? rawConfig.servers : [],
    }
    return {
      config: normalized,
      revision: computeConfigRevision(normalized),
      overrideMap: new Map(),
    }
  }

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
    let previousServerState = null
    let previousRevision = ''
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

        const current = {
          ...this.registry.getRawConfig(),
          ...rawCurrent,
          defaultServer: String(rawCurrent?.defaultServer ?? this.registry.getRawConfig().defaultServer ?? ''),
          servers: Array.isArray(rawCurrent?.servers) ? rawCurrent.servers : [],
        }
        previousRevision = computeConfigRevision(current)
        previousServerState = {
          servers: structuredClone(current.servers),
          defaultServer: String(current.defaultServer ?? ''),
        }
        if (previousRevision !== expectedRevision) {
          throw new OnboardingError('CONFIG_CONFLICT', 'configuration changed since it was last read; reload and try again', {
            expectedRevision,
            actualRevision: previousRevision,
          })
        }

        const result = mutate(structuredClone(current), new Map())
        meta = result.meta ?? {}
        // Patch ONLY server fields onto rawCurrent so non-server fields survive intact.
        const patched = applyServerFieldsOnly(rawCurrent ?? current, {
          servers: result.nextConfig.servers,
          defaultServer: result.nextConfig.defaultServer,
        })
        candidate = this.registry.prepareReload(patched)
        return patched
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

    await verifyAndRollbackIfNeeded({
      registry: this.registry,
      candidate,
      previousServerState,
      previousRevision,
      readPersistedRevision: () => {
        const snap = this.readSnapshot()
        return { config: snap.config, revision: snap.revision }
      },
      onInconsistent: () => { this.consistencyState = 'inconsistent' },
      writeRollback: async (expectedDiskRev, priorState) => {
        try {
          const currentEntry = this.#findEntry(editor)
          await editor.edit(currentEntry, (rawNow) => {
            const diskRev = computeConfigRevision({
              defaultServer: String(rawNow?.defaultServer ?? ''),
              servers: Array.isArray(rawNow?.servers) ? rawNow.servers : [],
            })
            if (diskRev !== expectedDiskRev) {
              throw new Error('__ROLLBACK_CONFLICT__')
            }
            return applyServerFieldsOnly(rawNow ?? {}, priorState)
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
