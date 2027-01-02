/**
 * Host-independent orchestration service for graphical server onboarding
 * (config-list, test-connection, create, update, delete).
 *
 * @module dsh-connect-fast-https/lib/onboarding/service
 */

import {
  assertCreateWrapperKeys,
  assertDeleteWrapperKeys,
  assertUpdateWrapperKeys,
  buildConfigSnapshot,
  deriveOwnerKey,
  normalizeCreateCandidate,
  normalizeTestCandidate,
  normalizeUpdateCandidate,
  OnboardingError,
  readOpaqueString,
} from './validation.js'

export class ServerOnboardingService {
  /**
   * @param {{
   *   registry: import('../service.js').ServerRegistry,
   *   repository: {
   *     isWritable: () => boolean,
   *     getConsistencyState: () => 'healthy' | 'inconsistent',
   *     readSnapshot: () => { config: Record<string, any>, revision: string, overrideMap: Map<string, 'home' | 'cli'> },
   *     commitMutation: (input: any) => Promise<any>,
   *   },
   *   tester: import('./connection-tester.js').ConnectionTester,
   * }} options
   */
  constructor({ registry, repository, tester }) {
    this.registry = registry
    this.repository = repository
    this.tester = tester
  }

  #snapshotView(snap = this.repository.readSnapshot()) {
    return buildConfigSnapshot({
      config: snap.config,
      revision: snap.revision,
      writable: this.repository.isWritable(),
      consistencyState: this.repository.getConsistencyState(),
      overrideMap: snap.overrideMap,
      getGeneration: (id) => this.registry.getGeneration(id),
    })
  }

  /**
   * Return the redacted management snapshot (R04).
   * @param {unknown} peer
   */
  async configList(peer) {
    deriveOwnerKey(peer)
    return this.#snapshotView()
  }

  /**
   * Run a controlled read-only connection test against an ephemeral target and
   * bind any issued verificationToken to `{ ownerKey, fingerprint, revision }`.
   *
   * @param {unknown} payload
   * @param {AbortSignal | undefined} signal
   * @param {unknown} peer
   */
  async testConnection(payload, signal, peer) {
    const ownerKey = deriveOwnerKey(peer)
    const candidate = normalizeTestCandidate(payload)
    const { revision } = this.repository.readSnapshot()
    return this.tester.test(candidate, {
      ownerKey,
      configRevision: revision,
      signal,
    })
  }

  /**
   * Create a new read-only server after verifying the single-use test token.
   * @param {unknown} payload
   * @param {AbortSignal | undefined} signal
   * @param {unknown} peer
   */
  async createServer(payload, signal, peer) {
    const ownerKey = deriveOwnerKey(peer)
    const obj = assertCreateWrapperKeys(payload)
    const expectedRevision = readOpaqueString(obj.expectedRevision, 'expectedRevision')
    const verificationToken = readOpaqueString(obj.verificationToken, 'verificationToken')

    // Pre-validate against current snapshot before acquiring write lock.
    const currentSnap = this.repository.readSnapshot()
    const { fingerprint } = normalizeCreateCandidate(obj.server, currentSnap.config.servers)

    const result = await this.repository.commitMutation({
      expectedRevision,
      signal,
      mutate: (currentConfig) => {
        const created = normalizeCreateCandidate(obj.server, currentConfig.servers)
        // Consume ticket inside the write critical section after ID/conflict/revision checks pass.
        this.tester.tickets.consume({
          token: verificationToken,
          ownerKey,
          fingerprint: created.fingerprint,
          configRevision: expectedRevision,
        })
        return {
          nextConfig: {
            ...currentConfig,
            servers: [...currentConfig.servers, created.entry],
          },
          meta: { createdId: created.entry.id, fingerprint },
        }
      },
    })

    return {
      snapshot: this.#snapshotView(result.snapshot),
      committed: result.committed,
      ...(result.cancelledAfterCommit ? { cancelledAfterCommit: true } : {}),
    }
  }

  /**
   * Update an existing server while preserving untouched fields, CLI target (R01),
   * and existing authorization (R03). Identity changes require a fresh ticket.
   *
   * @param {unknown} payload
   * @param {AbortSignal | undefined} signal
   * @param {unknown} peer
   */
  async updateServer(payload, signal, peer) {
    const ownerKey = deriveOwnerKey(peer)
    const obj = assertUpdateWrapperKeys(payload)
    const id = readOpaqueString(obj.id, 'id')
    const expectedRevision = readOpaqueString(obj.expectedRevision, 'expectedRevision')
    const verificationToken = obj.verificationToken === undefined
      ? undefined
      : readOpaqueString(obj.verificationToken, 'verificationToken')

    const result = await this.repository.commitMutation({
      expectedRevision,
      signal,
      mutate: (currentConfig, overrideMap) => {
        if (overrideMap.has(id)) {
          throw new OnboardingError('CONFIG_LAYER_OVERRIDE', 'this server is overridden by a higher configuration layer and cannot be edited here')
        }
        const index = currentConfig.servers.findIndex((s) => s.id === id)
        if (index < 0) {
          throw new OnboardingError('SERVER_NOT_FOUND', 'requested server does not exist')
        }
        const existing = currentConfig.servers[index]
        const updated = normalizeUpdateCandidate(existing, obj.patch)
        if (updated.identityChanged) {
          this.tester.tickets.consume({
            token: verificationToken,
            ownerKey,
            fingerprint: updated.fingerprint,
            configRevision: expectedRevision,
          })
        }
        const nextServers = [...currentConfig.servers]
        nextServers[index] = updated.entry
        return {
          nextConfig: {
            ...currentConfig,
            servers: nextServers,
          },
          meta: { invalidatedCache: updated.identityChanged },
        }
      },
    })

    return {
      snapshot: this.#snapshotView(result.snapshot),
      committed: result.committed,
      invalidatedCache: result.meta?.invalidatedCache === true,
      ...(result.cancelledAfterCommit ? { cancelledAfterCommit: true } : {}),
    }
  }

  /**
   * Remove a server connection entry from plugin config only (never deletes
   * local keys, known_hosts, or remote resources). Clears defaultServer if matched.
   *
   * @param {unknown} payload
   * @param {AbortSignal | undefined} signal
   * @param {unknown} peer
   */
  async deleteServer(payload, signal, peer) {
    deriveOwnerKey(peer)
    const obj = assertDeleteWrapperKeys(payload)
    const id = readOpaqueString(obj.id, 'id')
    const expectedRevision = readOpaqueString(obj.expectedRevision, 'expectedRevision')

    const result = await this.repository.commitMutation({
      expectedRevision,
      signal,
      mutate: (currentConfig, overrideMap) => {
        if (overrideMap.has(id)) {
          throw new OnboardingError('CONFIG_LAYER_OVERRIDE', 'this server is overridden by a higher configuration layer and cannot be removed here')
        }
        const exists = currentConfig.servers.some((s) => s.id === id)
        if (!exists) {
          throw new OnboardingError('SERVER_NOT_FOUND', 'requested server does not exist')
        }
        const clearedDefaultServer = currentConfig.defaultServer === id
        return {
          nextConfig: {
            ...currentConfig,
            defaultServer: clearedDefaultServer ? '' : currentConfig.defaultServer,
            servers: currentConfig.servers.filter((s) => s.id !== id),
          },
          meta: { clearedDefaultServer },
        }
      },
    })

    return {
      snapshot: this.#snapshotView(result.snapshot),
      committed: result.committed,
      clearedDefaultServer: result.meta?.clearedDefaultServer === true,
      ...(result.cancelledAfterCommit ? { cancelledAfterCommit: true } : {}),
    }
  }
}
