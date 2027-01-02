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
  deriveOwnerSessionBinding,
  EMPTY_SSH_IDENTITY_CATALOG,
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
   *     getEditabilityState: () => 'editable' | 'overridden' | 'unknown' | 'unavailable',
   *     getConsistencyState: () => 'healthy' | 'inconsistent',
   *     readSnapshot: () => { config: Record<string, any>, revision: string, overrideMap: Map<string, 'home' | 'cli'> },
   *     commitMutation: (input: any) => Promise<any>,
   *   },
   *   tester: import('./connection-tester.js').ConnectionTester,
   *   identityCatalog?: import('./validation.js').TrustedSshIdentityCatalog,
   * }} options
   */
  constructor({ registry, repository, tester, identityCatalog = EMPTY_SSH_IDENTITY_CATALOG }) {
    this.registry = registry
    this.repository = repository
    this.tester = tester
    this.identityCatalog = identityCatalog
  }

  #snapshotView(snap = this.repository.readSnapshot()) {
    return buildConfigSnapshot({
      config: snap.config,
      revision: snap.revision,
      editabilityState: this.repository.getEditabilityState(),
      consistencyState: this.repository.getConsistencyState(),
      overrideMap: snap.overrideMap,
      getGeneration: (id) => this.registry.getGeneration(id),
      sshAuthOptions: this.identityCatalog.listPublicOptions(),
    })
  }

  async configList(peer) {
    deriveOwnerSessionBinding(peer)
    return this.#snapshotView()
  }

  async testConnection(payload, signal, peer) {
    const { ownerKey, signal: sessionSignal } = deriveOwnerSessionBinding(peer)
    const candidate = normalizeTestCandidate(payload, this.identityCatalog)
    const { revision } = this.repository.readSnapshot()
    return this.tester.test(candidate, {
      ownerKey,
      sessionSignal,
      configRevision: revision,
      signal,
    })
  }

  async createServer(payload, signal, peer) {
    const { ownerKey } = deriveOwnerSessionBinding(peer)
    const obj = assertCreateWrapperKeys(payload)
    const expectedRevision = readOpaqueString(obj.expectedRevision, 'expectedRevision')
    const verificationToken = readOpaqueString(obj.verificationToken, 'verificationToken')

    // Pre-validate against current snapshot before acquiring write lock.
    const currentSnap = this.repository.readSnapshot()
    normalizeCreateCandidate(obj.server, currentSnap.config.servers, this.identityCatalog)

    const result = await this.repository.commitMutation({
      expectedRevision,
      signal,
      mutate: (currentConfig) => {
        const created = normalizeCreateCandidate(obj.server, currentConfig.servers, this.identityCatalog)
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
          meta: { createdId: created.entry.id },
        }
      },
    })

    return {
      snapshot: this.#snapshotView(result.snapshot),
      committed: result.committed,
      ...(result.cancelledAfterCommit ? { cancelledAfterCommit: true } : {}),
    }
  }

  async updateServer(payload, signal, peer) {
    const { ownerKey } = deriveOwnerSessionBinding(peer)
    const obj = assertUpdateWrapperKeys(payload)
    const id = readOpaqueString(obj.id, 'id')
    const expectedRevision = readOpaqueString(obj.expectedRevision, 'expectedRevision')
    const verificationToken = obj.verificationToken === undefined
      ? undefined
      : readOpaqueString(obj.verificationToken, 'verificationToken')

    // Pre-validate input shape & authorized identity refs before locking.
    const snapBefore = this.repository.readSnapshot()
    const existingBefore = snapBefore.config.servers.find((s) => s.id === id)
    if (existingBefore) {
      normalizeUpdateCandidate(existingBefore, obj.patch, this.identityCatalog)
    }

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
        const updated = normalizeUpdateCandidate(existing, obj.patch, this.identityCatalog)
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

  async deleteServer(payload, signal, peer) {
    deriveOwnerSessionBinding(peer)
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
