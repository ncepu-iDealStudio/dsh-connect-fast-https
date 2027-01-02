/**
 * Unit & security tests for FH-06B / FH-06B-R01 server onboarding backend:
 *   - R01: Trusted SSH identity references & strict rejection of client file paths
 *   - R02: Real DSH 0.3.0-rc.4 PeerScope binding (no fixed fallback strings), abort revocation, concurrency
 *   - R03: Bidirectional save/rollback verification, non-server field preservation, stale candidate guard
 *   - Override editability states ('editable' | 'overridden' | 'unknown' | 'unavailable')
 */

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Config } from '../lib/config.js'
import { ServerRegistry } from '../lib/service.js'
import { registerTools } from '../lib/tools.js'
import {
  ALL_WORKBENCH_RPC_ENDPOINTS,
  createWorkbenchRpcHandler,
  WORKBENCH_MANAGEMENT_RPC_ENDPOINTS,
  WORKBENCH_RPC_ENDPOINTS,
} from '../lib/workbench-rpc.js'
import {
  APPROVED_CLI_PRESETS,
  computeConfigRevision,
  computeConnectionFingerprint,
  projectDuplicateBaseConfig,
  TrustedSshIdentityCatalog,
} from '../lib/onboarding/validation.js'
import {
  ConnectionTester,
  VerificationTicketStore,
} from '../lib/onboarding/connection-tester.js'
import { InMemoryServerConfigRepository } from '../lib/onboarding/repository.js'
import { ServerOnboardingService } from '../lib/onboarding/service.js'

function makePeer(id = randomUUID(), extraPrincipal = {}, signal = undefined) {
  return {
    id,
    principal: { kind: 'owner', ...extraPrincipal },
    ...(signal ? { signal } : {}),
  }
}

const ownerA = makePeer('peer-owner-a')
const ownerB = makePeer('peer-owner-b')
const guestPeer = { id: 'peer-guest', principal: { kind: 'viewer' } }

function makeCatalog() {
  return new TrustedSshIdentityCatalog({
    identities: [
      {
        id: 'ops-ro-ed25519',
        label: '只读运维密钥',
        privateKeyPath: '/srv/secure/keys/fh_ro_ed25519',
        knownHostsFile: '/srv/secure/keys/known_hosts',
      },
      {
        id: 'edge-ro-ed25519',
        label: '边缘只读密钥',
        privateKeyPath: '/srv/secure/keys/edge_ro_ed25519',
      },
    ],
    hostKeyFiles: [
      {
        id: 'corp-known-hosts',
        label: '企业受信主机记录',
        knownHostsFile: '/srv/secure/keys/corp_known_hosts',
      },
    ],
    allowedAliases: ['stage-web-alias', 'lab-alias'],
  })
}

function makeSubprocess(handler) {
  const calls = []
  const subprocess = {
    async resolveExecutable(bin) {
      return bin
    },
    spawn(options) {
      calls.push(options)
      const outcome = handler ? handler(options, calls.length) : {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          command: 'service.version',
          cli_version: 'V1.7.1',
          data: { cli_version: 'V1.7.1', server_version: 'V1.7.1' },
        }),
        stderr: '',
      }
      if (outcome && outcome.promise) {
        return {
          done: outcome.promise,
          terminate() { outcome.onTerminate?.() },
          collected: {
            stdout: { readFrom: () => ({ text: outcome.getStdout?.() ?? '', lossy: false }) },
            stderr: { readFrom: () => ({ text: outcome.getStderr?.() ?? '', lossy: false }) },
          },
        }
      }
      return {
        done: Promise.resolve({ exitCode: outcome.exitCode ?? 0 }),
        terminate() {},
        collected: {
          stdout: { readFrom: () => ({ text: outcome.stdout ?? '', lossy: false }) },
          stderr: { readFrom: () => ({ text: outcome.stderr ?? '', lossy: false }) },
        },
      }
    },
  }
  return { subprocess, calls }
}

function makeEnv({
  initialServers = [],
  defaultServer = '',
  minCliVersion = '',
  commandTimeoutSecs = 30,
  subprocessHandler,
  repoHooks,
  clock,
  overrideMap,
  identityCatalog = makeCatalog(),
} = {}) {
  const { subprocess, calls } = makeSubprocess(subprocessHandler)
  const initialConfig = Config({
    servers: initialServers,
    defaultServer,
    minCliVersion,
    maxReadBytes: 262144,
    commandTimeoutSecs,
  })
  const registry = new ServerRegistry({ config: initialConfig, subprocess: () => subprocess })
  const repository = new InMemoryServerConfigRepository({
    registry,
    initialConfig,
    overrideMap,
    ...repoHooks,
  })
  const tickets = new VerificationTicketStore({ now: clock })
  const tester = new ConnectionTester({
    subprocess: () => subprocess,
    limits: { maxReadBytes: 262144, commandTimeoutSecs },
    minCliVersion,
    tickets,
  })
  const onboarding = new ServerOnboardingService({
    registry,
    repository,
    tester,
    identityCatalog,
  })
  const rpc = createWorkbenchRpcHandler(registry, { onboarding })
  return { registry, repository, tickets, tester, onboarding, rpc, calls, subprocess, identityCatalog }
}

function sampleSsh(overrides = {}) {
  return {
    id: 'edge-01',
    label: '边缘节点 01',
    mode: 'ssh',
    cliPreset: 'default',
    ssh: {
      host: '203.0.113.10',
      port: 2222,
      user: 'fhreader',
      authMode: 'identity-ref',
      identityRefId: 'ops-ro-ed25519',
      hostKeyRefId: 'corp-known-hosts',
      connectTimeoutSecs: 10,
      ...(overrides.ssh ?? {}),
    },
    ...Object.fromEntries(Object.entries(overrides).filter(([k]) => k !== 'ssh')),
  }
}

async function testAndGetToken(env, candidate, peer = ownerA) {
  const res = await env.rpc(
    'server/test-connection',
    {
      mode: candidate.mode,
      ...(candidate.label ? { label: candidate.label } : {}),
      ...(candidate.cliPreset ? { cliPreset: candidate.cliPreset } : {}),
      ...(candidate.ssh ? { ssh: candidate.ssh } : {}),
    },
    new AbortController().signal,
    peer,
  )
  assert.equal(res.ok, true, `test-connection failed: ${JSON.stringify(res)}`)
  assert.equal(res.value.status, 'success', `expected success: ${JSON.stringify(res.value)}`)
  assert.equal(typeof res.value.verificationToken, 'string')
  return res.value
}

// ---------- A. 配置增删改与冲突 ----------

test('ONB-A01 create local & SSH servers via trusted refs, update label, remove & clear defaultServer', async () => {
  const env = makeEnv()
  const sig = new AbortController().signal

  const list0 = await env.rpc('server/config-list', {}, sig, ownerA)
  assert.equal(list0.ok, true)
  assert.equal(list0.value.servers.length, 0)
  assert.equal(list0.value.editabilityState, 'editable')
  assert.equal(list0.value.writable, true)
  assert.equal(list0.value.canAttemptWrite, true)
  assert.equal(list0.value.consistencyState, 'healthy')
  // R04: sshAuthOptions exposes only {id, label} and whitelisted aliases, never file paths
  assert.deepEqual(list0.value.sshAuthOptions, {
    identityRefs: [
      { id: 'ops-ro-ed25519', label: '只读运维密钥' },
      { id: 'edge-ro-ed25519', label: '边缘只读密钥' },
    ],
    hostKeyRefs: [
      { id: 'corp-known-hosts', label: '企业受信主机记录' },
    ],
    allowedAliases: ['stage-web-alias', 'lab-alias'],
  })
  assert.doesNotMatch(JSON.stringify(list0.value.sshAuthOptions), /\/srv\/secure\/keys/)

  // Create local server
  const localCand = { id: 'local-main', label: '本机节点', mode: 'local', cliPreset: 'default' }
  const tLocal = await testAndGetToken(env, localCand)
  const cLocal = await env.rpc('server/create', {
    server: localCand,
    expectedRevision: list0.value.revision,
    verificationToken: tLocal.verificationToken,
  }, sig, ownerA)
  assert.equal(cLocal.ok, true)
  assert.equal(cLocal.value.committed, true)
  assert.equal(cLocal.value.snapshot.servers.length, 1)

  // Create SSH server with trusted identityRefId & hostKeyRefId
  const sshCand = sampleSsh()
  const tSsh = await testAndGetToken(env, sshCand)
  const cSsh = await env.rpc('server/create', {
    server: sshCand,
    expectedRevision: cLocal.value.snapshot.revision,
    verificationToken: tSsh.verificationToken,
  }, sig, ownerA)
  assert.equal(cSsh.ok, true)
  assert.equal(cSsh.value.snapshot.servers.length, 2)
  assert.deepEqual(env.registry.list().map((s) => s.id), ['local-main', 'edge-01'])

  // Persisted raw config received server-resolved paths (never exposed back in DTO)
  const rawSsh = env.repository.getRawConfig().servers.find((s) => s.id === 'edge-01')
  assert.equal(rawSsh.ssh.privateKeyPath, '/srv/secure/keys/fh_ro_ed25519')
  assert.equal(rawSsh.ssh.knownHostsFile, '/srv/secure/keys/corp_known_hosts')
  assert.doesNotMatch(JSON.stringify(cSsh), /\/srv\/secure\/keys/)

  // Authorized alias mode works
  const aliasCand = {
    id: 'stage-alias',
    label: '预发布别名',
    mode: 'ssh',
    cliPreset: 'default',
    ssh: { host: 'stage-web-alias', port: 22, user: 'fhreader', authMode: 'ssh-alias', connectTimeoutSecs: 10 },
  }
  const tAlias = await testAndGetToken(env, aliasCand)
  const cAlias = await env.rpc('server/create', {
    server: aliasCand,
    expectedRevision: cSsh.value.snapshot.revision,
    verificationToken: tAlias.verificationToken,
  }, sig, ownerA)
  assert.equal(cAlias.ok, true)

  // Update label only (no new verificationToken required, cache & SSH identity preserved)
  env.registry.versions.set('edge-01', 'V1.7.1')
  const uLabel = await env.rpc('server/update', {
    id: 'edge-01',
    patch: { label: '边缘节点（已改名）' },
    expectedRevision: cAlias.value.snapshot.revision,
  }, sig, ownerA)
  assert.equal(uLabel.ok, true)
  assert.equal(uLabel.value.invalidatedCache, false)
  assert.equal(env.registry.versions.get('edge-01'), 'V1.7.1')
  const rawAfterRename = env.repository.getRawConfig().servers.find((s) => s.id === 'edge-01')
  assert.equal(rawAfterRename.ssh.privateKeyPath, '/srv/secure/keys/fh_ro_ed25519')

  // Duplicate base config strips identity refs & elevated permissions
  const dupBase = projectDuplicateBaseConfig(cSsh.value.snapshot.servers.find((s) => s.id === 'edge-01'))
  assert.equal(dupBase.id, '')
  assert.equal('identityRefId' in (dupBase.ssh ?? {}), false)
  assert.equal('hostKeyRefId' in (dupBase.ssh ?? {}), false)
  assert.equal('privateKeyPath' in (dupBase.ssh ?? {}), false)

  // Delete clears defaultServer
  const envDef = makeEnv({
    initialServers: [{ id: 'only-one', label: '唯一节点', mode: 'local', cliPath: 'fast-https', allow: { read: true, writeConfig: false, lifecycle: false } }],
    defaultServer: 'only-one',
  })
  const d0 = await envDef.rpc('server/config-list', {}, sig, ownerA)
  const del = await envDef.rpc('server/delete', { id: 'only-one', expectedRevision: d0.value.revision }, sig, ownerA)
  assert.equal(del.ok, true)
  assert.equal(del.value.clearedDefaultServer, true)
  assert.equal(del.value.snapshot.defaultServer, '')
  assert.equal(envDef.registry.list().length, 0)
})

test('ONB-A02 rejects duplicate/NFKC/reserved IDs, layer overrides, and revision conflicts', async () => {
  const env = makeEnv({
    initialServers: [
      { id: 'Edge-01', label: '已存在', mode: 'local', cliPath: 'fast-https', allow: { read: true, writeConfig: false, lifecycle: false } },
      { id: 'cli-locked', label: '覆写', mode: 'local', cliPath: 'fast-https', allow: { read: true, writeConfig: false, lifecycle: false } },
    ],
    overrideMap: new Map([['cli-locked', 'cli']]),
  })
  const sig = new AbortController().signal
  const rev = (await env.rpc('server/config-list', {}, sig, ownerA)).value.revision
  const tok1 = (await testAndGetToken(env, { mode: 'local' })).verificationToken

  const dup = await env.rpc('server/create', {
    server: { id: 'edge-01', label: '重复', mode: 'local' },
    expectedRevision: rev,
    verificationToken: tok1,
  }, sig, ownerA)
  assert.equal(dup.ok, false)
  assert.equal(dup.error.code, 'SERVER_ID_CONFLICT')

  const badRes = await env.rpc('server/create', {
    server: { id: 'all', label: '保留字', mode: 'local' },
    expectedRevision: rev,
    verificationToken: tok1,
  }, sig, ownerA)
  assert.equal(badRes.ok, false)
  assert.equal(badRes.error.code, 'INVALID_SERVER_ID')

  const ovEdit = await env.rpc('server/update', {
    id: 'cli-locked',
    patch: { label: '试图改写' },
    expectedRevision: rev,
  }, sig, ownerA)
  assert.equal(ovEdit.ok, false)
  assert.equal(ovEdit.error.code, 'CONFIG_LAYER_OVERRIDE')

  const ovDel = await env.rpc('server/delete', { id: 'cli-locked', expectedRevision: rev }, sig, ownerA)
  assert.equal(ovDel.ok, false)
  assert.equal(ovDel.error.code, 'CONFIG_LAYER_OVERRIDE')

  const conflict = await env.rpc('server/update', {
    id: 'Edge-01',
    patch: { label: '过期写入' },
    expectedRevision: 'rev-0000000000000000',
  }, sig, ownerA)
  assert.equal(conflict.ok, false)
  assert.equal(conflict.error.code, 'CONFIG_CONFLICT')
})

// ---------- B. R01 SSH 身份引用限制与 R03/R04 权限边界 ----------

test('ONB-B01 R01 rejects client privateKeyPath, knownHostsFile, unauthorized refs, and unauthorized aliases across all 3 endpoints with zero subprocess', async () => {
  const env = makeEnv({
    initialServers: [
      {
        id: 'existing-ssh',
        label: '存量手工 SSH',
        mode: 'ssh',
        cliPath: '/custom/fast-https',
        ssh: {
          host: '203.0.113.50',
          port: 22,
          user: 'manual',
          privateKeyPath: '/manual/admin/key_ed25519',
          knownHostsFile: '/manual/admin/known_hosts',
          connectTimeoutSecs: 10,
        },
        allow: { read: true, writeConfig: false, lifecycle: false },
      },
    ],
  })
  const sig = new AbortController().signal
  const list = await env.rpc('server/config-list', {}, sig, ownerA)
  const rev = list.value.revision

  // Existing hand-written YAML config continues to work and DTO leaks NO paths
  assert.equal(list.ok, true)
  assert.doesNotMatch(JSON.stringify(list), /\/manual\/admin|key_ed25519|known_hosts|\/custom\/fast-https/)

  assert.equal(WORKBENCH_RPC_ENDPOINTS.length, 11)
  assert.equal(WORKBENCH_MANAGEMENT_RPC_ENDPOINTS.length, 5)
  assert.equal(ALL_WORKBENCH_RPC_ENDPOINTS.length, 16)

  for (const ep of WORKBENCH_MANAGEMENT_RPC_ENDPOINTS) {
    for (const peer of [undefined, null, guestPeer]) {
      const res = await env.rpc(ep, {}, sig, peer)
      assert.equal(res.ok, false)
      assert.equal(res.error.code, 'FORBIDDEN')
    }
  }

  const badSshCases = [
    { label: 'custom privateKeyPath', ssh: { host: '203.0.113.10', user: 'fhreader', privateKeyPath: '/etc/shadow' }, code: 'INVALID_ARGUMENT' },
    { label: 'custom knownHostsFile', ssh: { host: '203.0.113.10', user: 'fhreader', knownHostsFile: '/tmp/fake_kh' }, code: 'INVALID_ARGUMENT' },
    { label: 'unauthorized identityRefId', ssh: { host: '203.0.113.10', user: 'fhreader', authMode: 'identity-ref', identityRefId: 'evil-key' }, code: 'UNAUTHORIZED_IDENTITY_REF' },
    { label: 'unauthorized hostKeyRefId', ssh: { host: '203.0.113.10', user: 'fhreader', authMode: 'identity-ref', identityRefId: 'ops-ro-ed25519', hostKeyRefId: 'evil-kh' }, code: 'UNAUTHORIZED_HOST_KEY_REF' },
    { label: 'unauthorized ssh alias', ssh: { host: 'unlisted-host-alias', user: 'fhreader', authMode: 'ssh-alias' }, code: 'UNAUTHORIZED_SSH_ALIAS' },
    { label: 'path traversal identityRefId', ssh: { host: '203.0.113.10', user: 'fhreader', authMode: 'identity-ref', identityRefId: '../root' }, code: 'UNAUTHORIZED_IDENTITY_REF' },
  ]

  for (const tc of badSshCases) {
    // 1) test-connection
    const rTest = await env.rpc('server/test-connection', { mode: 'ssh', ssh: tc.ssh }, sig, ownerA)
    assert.equal(rTest.ok, false, `test-connection should reject ${tc.label}`)
    assert.equal(rTest.error.code, tc.code, `${tc.label}: got ${rTest.error.code}`)
    assert.doesNotMatch(rTest.error.message, /\/etc\/shadow|\/tmp\/fake_kh|\/srv\/secure/)

    // 2) create
    const rCreate = await env.rpc('server/create', {
      server: { id: 'bad-ssh', label: 'bad', mode: 'ssh', ssh: tc.ssh },
      expectedRevision: rev,
      verificationToken: 'dummy-token',
    }, sig, ownerA)
    assert.equal(rCreate.ok, false, `create should reject ${tc.label}`)
    assert.equal(rCreate.error.code, tc.code)

    // 3) update
    const rUpdate = await env.rpc('server/update', {
      id: 'existing-ssh',
      patch: { ssh: tc.ssh },
      expectedRevision: rev,
      verificationToken: 'dummy-token',
    }, sig, ownerA)
    assert.equal(rUpdate.ok, false, `update should reject ${tc.label}`)
    assert.equal(rUpdate.error.code, tc.code)
  }

  // Zero subprocess calls across all rejected attempts!
  assert.equal(env.calls.length, 0)

  // Editing Chinese display label only on hand-written SSH target:
  // no verificationToken needed, zero SSH subprocess, cache & identity/allow preserved.
  env.registry.versions.set('existing-ssh', 'V1.7.1')
  const renameRes = await env.rpc('server/update', {
    id: 'existing-ssh',
    patch: { label: '手工配置中文显示名' },
    expectedRevision: rev,
  }, sig, ownerA)
  assert.equal(renameRes.ok, true)
  assert.equal(renameRes.value.invalidatedCache, false)
  assert.equal(env.calls.length, 0)
  assert.equal(env.registry.versions.get('existing-ssh'), 'V1.7.1')
  const rawKept = env.repository.getRawConfig().servers.find((s) => s.id === 'existing-ssh')
  assert.equal(rawKept.label, '手工配置中文显示名')
  assert.equal(rawKept.ssh.privateKeyPath, '/manual/admin/key_ed25519')
  assert.equal(rawKept.ssh.knownHostsFile, '/manual/admin/known_hosts')
  assert.equal(rawKept.allow.read, true)
  assert.deepEqual(Object.keys(APPROVED_CLI_PRESETS).sort(), ['default', 'usr-bin', 'usr-local-bin'])
})

test('ONB-B02 R03 preserves read=false and blocks identity change on elevated targets, R04 minimizes DTO', async () => {
  const env = makeEnv({
    initialServers: [
      {
        id: 'denied-node',
        label: '禁止读取节点',
        mode: 'local',
        cliPath: '/custom/bin/fast-https',
        allow: { read: false, writeConfig: false, lifecycle: false },
      },
      {
        id: 'elevated-node',
        label: '高权限节点',
        mode: 'ssh',
        cliPath: '/opt/fh/fast-https',
        ssh: {
          host: '203.0.113.55',
          port: 22,
          user: 'ops',
          privateKeyPath: '/synth/secret_key_never_expose',
          knownHostsFile: '/synth/known_hosts_never_expose',
          connectTimeoutSecs: 10,
        },
        allow: { read: true, writeConfig: true, lifecycle: true },
      },
    ],
  })
  const sig = new AbortController().signal
  const list = await env.rpc('server/config-list', {}, sig, ownerA)
  assert.equal(list.ok, true)
  assert.doesNotMatch(JSON.stringify(list), /secret_key_never_expose|known_hosts_never_expose|\/opt\/fh|\/custom\/bin/)

  const updDenied = await env.rpc('server/update', {
    id: 'denied-node',
    patch: { label: '禁止读取（已改名）' },
    expectedRevision: list.value.revision,
  }, sig, ownerA)
  assert.equal(updDenied.ok, true)
  const rawDenied = env.repository.getRawConfig().servers.find((s) => s.id === 'denied-node')
  assert.equal(rawDenied.allow.read, false)
  assert.equal(rawDenied.cliPath, '/custom/bin/fast-https')

  const cand = sampleSsh({ id: 'elevated-node', ssh: { host: '203.0.113.99', port: 22, user: 'ops', authMode: 'identity-ref', identityRefId: 'ops-ro-ed25519' } })
  const tok = (await testAndGetToken(env, cand)).verificationToken
  const blocked = await env.rpc('server/update', {
    id: 'elevated-node',
    patch: { ssh: cand.ssh },
    expectedRevision: updDenied.value.snapshot.revision,
    verificationToken: tok,
  }, sig, ownerA)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.error.code, 'ELEVATED_PERMISSION_IDENTITY_LOCKED')

  const registeredNames = []
  registerTools({ register(def) { registeredNames.push(def.name); return () => {} } }, env.registry)
  assert.equal(registeredNames.length, 7)
  assert.ok(!registeredNames.some((n) => /create|update|delete|onboard|config_list/i.test(n)))
})

// ---------- C. R02 真实 DSH PeerScope 绑定、并发消费、失效 ----------

test('ONB-C01 R02 real DSH PeerScope binding (no principal.id, unique peer.id, reject missing peer.id, abort revocation, concurrent consume)', async () => {
  let nowMs = 1_000_000
  const env = makeEnv({ clock: () => nowMs })
  const sig = new AbortController().signal
  const rev = (await env.rpc('server/config-list', {}, sig, ownerA)).value.revision

  // 1) Missing/blank peer.id is strictly rejected (never falls back to 'default-peer')
  for (const badPeer of [
    { principal: { kind: 'owner' } },
    { id: '', principal: { kind: 'owner' } },
    { id: '   ', principal: { kind: 'owner' } },
  ]) {
    const r = await env.rpc('server/config-list', {}, sig, badPeer)
    assert.equal(r.ok, false)
    assert.equal(r.error.code, 'SESSION_IDENTITY_REQUIRED')
  }

  // 2) Client-supplied ownerId/sessionId/peerId rejected
  for (const forged of [
    { mode: 'local', ownerId: 'admin' },
    { mode: 'local', sessionId: 'sess-1' },
    { mode: 'local', peerId: 'peer-owner-a' },
    { mode: 'local', principal: { kind: 'owner' } },
  ]) {
    const r = await env.rpc('server/test-connection', forged, sig, ownerA)
    assert.equal(r.ok, false)
    assert.equal(r.error.code, 'INVALID_ARGUMENT')
  }

  // 3) Real DSH PeerScope shape (no principal.id, UUID peer.id, AbortSignal lifetime)
  const peerLife = new AbortController()
  const dshPeer1 = makePeer(randomUUID(), {}, peerLife.signal)
  const dshPeer2 = makePeer(randomUUID(), {})
  const sshCand = sampleSsh({ id: 'peer-iso' })
  const tokLife = (await testAndGetToken(env, sshCand, dshPeer1)).verificationToken

  // Different peer (same owner kind, no principal.id) rejected
  const cross = await env.rpc('server/create', {
    server: sshCand,
    expectedRevision: rev,
    verificationToken: tokLife,
  }, sig, dshPeer2)
  assert.equal(cross.ok, false)
  assert.equal(cross.error.code, 'TEST_TOKEN_OWNER_MISMATCH')

  // Different owner principal rejected even if peer.id matched
  const otherOwner = makePeer(dshPeer1.id, { id: 'owner-2' })
  const diffOwner = await env.rpc('server/create', {
    server: sshCand,
    expectedRevision: rev,
    verificationToken: tokLife,
  }, sig, otherOwner)
  assert.equal(diffOwner.ok, false)
  assert.equal(diffOwner.error.code, 'TEST_TOKEN_OWNER_MISMATCH')

  // Peer disconnect (signal abort) revokes unused ticket immediately
  peerLife.abort()
  const revoked = await env.rpc('server/create', {
    server: sshCand,
    expectedRevision: rev,
    verificationToken: tokLife,
  }, sig, dshPeer1)
  assert.equal(revoked.ok, false)
  assert.ok(revoked.error.code === 'TEST_TOKEN_INVALID' || revoked.error.code === 'SESSION_IDENTITY_REQUIRED')

  // 4) Concurrent consumption: exactly 1 succeeds
  const raceCand = sampleSsh({ id: 'race-node' })
  const raceTok = (await testAndGetToken(env, raceCand, ownerA)).verificationToken
  const [r1, r2] = await Promise.all([
    env.rpc('server/create', { server: raceCand, expectedRevision: rev, verificationToken: raceTok }, sig, ownerA),
    env.rpc('server/create', { server: { ...raceCand, id: 'race-node-2' }, expectedRevision: rev, verificationToken: raceTok }, sig, ownerA),
  ])
  const okCount = [r1, r2].filter((r) => r.ok).length
  assert.equal(okCount, 1)
  const failedRace = r1.ok ? r2 : r1
  assert.ok(['TEST_TOKEN_REUSED', 'CONFIG_CONFLICT'].includes(failedRace.error.code))

  // 5) Identity param change invalidates ticket
  const revAfter = (await env.rpc('server/config-list', {}, sig, ownerA)).value.revision
  const base = sampleSsh({ id: 'stale-check' })
  const tokS = (await testAndGetToken(env, base, ownerA)).verificationToken
  const changed = await env.rpc('server/create', {
    server: { ...base, ssh: { ...base.ssh, identityRefId: 'edge-ro-ed25519' } },
    expectedRevision: revAfter,
    verificationToken: tokS,
  }, sig, ownerA)
  assert.equal(changed.ok, false)
  assert.equal(changed.error.code, 'TEST_TOKEN_STALE')

  // 6) Expiry
  const expTok = (await testAndGetToken(env, base, ownerA)).verificationToken
  nowMs += 300_001
  const expired = await env.rpc('server/create', {
    server: base,
    expectedRevision: revAfter,
    verificationToken: expTok,
  }, sig, ownerA)
  assert.equal(expired.ok, false)
  assert.equal(expired.error.code, 'TEST_TOKEN_EXPIRED')
})

// ---------- D. R03 持久化双向验证、非服务器字段保护、迟到候选防护 ----------

test('ONB-D01 generation isolation drops late response after delete + re-add of same ID', async () => {
  let resolveOld
  const env = makeEnv({
    initialServers: [{ id: 'reuse-id', label: '第一代', mode: 'local', cliPath: 'fast-https', allow: { read: true, writeConfig: false, lifecycle: false } }],
    subprocessHandler: (_opts, callNum) => {
      if (callNum === 1) {
        return {
          promise: new Promise((resolve) => { resolveOld = resolve }),
          getStdout: () => JSON.stringify({ ok: true, command: 'service.version', cli_version: 'V1.6.0', data: { cli_version: 'V1.6.0', server_version: 'V1.6.0' } }),
          getStderr: () => '',
        }
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, command: 'service.version', cli_version: 'V1.7.1', data: { cli_version: 'V1.7.1', server_version: 'V1.7.1' } }),
        stderr: '',
      }
    },
  })

  const gen1 = env.registry.getGeneration('reuse-id')
  const inFlight = env.registry.probe('reuse-id', new AbortController().signal)
  const sig = new AbortController().signal
  const rev0 = (await env.rpc('server/config-list', {}, sig, ownerA)).value.revision
  const del = await env.rpc('server/delete', { id: 'reuse-id', expectedRevision: rev0 }, sig, ownerA)
  assert.equal(del.ok, true)

  const tok = (await testAndGetToken(env, { mode: 'local' })).verificationToken
  const readd = await env.rpc('server/create', {
    server: { id: 'reuse-id', label: '第二代', mode: 'local' },
    expectedRevision: del.value.snapshot.revision,
    verificationToken: tok,
  }, sig, ownerA)
  assert.equal(readd.ok, true)
  assert.ok(env.registry.getGeneration('reuse-id') > gen1)

  resolveOld({ exitCode: 0 })
  const staleRes = await inFlight
  assert.equal(staleRes.success, false)
  assert.equal(staleRes.error.code, 'SERVER_TARGET_CHANGED')
  assert.equal(env.registry.versions.get('reuse-id'), undefined)
})

test('ONB-D02 R03 bidirectional verification, non-server field preservation, stale candidate rejection, and inconsistent lock', async () => {
  // 1) Hot reload fails + non-server field changed concurrently -> rollback succeeds AND preserves non-server field!
  {
    const env = makeEnv({
      commandTimeoutSecs: 30,
      initialServers: [{ id: 'keep-me', label: '保留节点', mode: 'local', cliPath: 'fast-https', allow: { read: true, writeConfig: false, lifecycle: false } }],
      repoHooks: {
        failHotReloadOnce: true,
        mutateNonServerFieldBeforeRollback: { commandTimeoutSecs: 90, maxReadBytes: 524288, minCliVersion: '1.7.1' },
      },
    })
    env.registry.versions.set('keep-me', 'V1.7.1')
    const sig = new AbortController().signal
    const rev0 = (await env.rpc('server/config-list', {}, sig, ownerA)).value.revision
    const tok = (await testAndGetToken(env, { mode: 'local' })).verificationToken
    const res = await env.rpc('server/create', {
      server: { id: 'rb-ok', label: '回滚测试', mode: 'local' },
      expectedRevision: rev0,
      verificationToken: tok,
    }, sig, ownerA)
    assert.equal(res.ok, false)
    assert.equal(res.error.code, 'HOT_RELOAD_FAILED')
    assert.equal(res.error.details.rolledBack, true)
    assert.equal(env.repository.getConsistencyState(), 'healthy')
    assert.deepEqual(env.repository.getRawConfig().servers.map((s) => s.id), ['keep-me'])
    // Non-server fields modified by another process MUST be preserved!
    assert.equal(env.repository.getRawConfig().commandTimeoutSecs, 90)
    assert.equal(env.repository.getRawConfig().maxReadBytes, 524288)
    assert.equal(env.repository.getRawConfig().minCliVersion, '1.7.1')
    // Existing authorization & cache preserved!
    assert.equal(env.registry.versions.get('keep-me'), 'V1.7.1')
  }

  // 2) Rollback disk write succeeds, but post-rollback persisted revision mismatches -> ROLLBACK_FAILED + inconsistent
  {
    const env = makeEnv({
      repoHooks: {
        failHotReloadOnce: true,
        corruptPersistedAfterRollback: true,
      },
    })
    const sig = new AbortController().signal
    const rev0 = (await env.rpc('server/config-list', {}, sig, ownerA)).value.revision
    const tok = (await testAndGetToken(env, { mode: 'local' })).verificationToken
    const res = await env.rpc('server/create', {
      server: { id: 'rb-mismatch', label: '磁盘校验失配', mode: 'local' },
      expectedRevision: rev0,
      verificationToken: tok,
    }, sig, ownerA)
    assert.equal(res.ok, false)
    assert.equal(res.error.code, 'ROLLBACK_FAILED')
    assert.equal(res.error.details.rolledBack, false)
    assert.equal(env.repository.getConsistencyState(), 'inconsistent')
  }

  // 3) Rollback disk write succeeds, but runtime Registry fails to match -> ROLLBACK_FAILED + inconsistent
  {
    const env = makeEnv({
      repoHooks: {
        failHotReloadOnce: true,
        driftRuntimeBeforeRollbackVerify: true,
      },
    })
    const sig = new AbortController().signal
    const rev0 = (await env.rpc('server/config-list', {}, sig, ownerA)).value.revision
    const tok = (await testAndGetToken(env, { mode: 'local' })).verificationToken
    const res = await env.rpc('server/create', {
      server: { id: 'rb-drift', label: '运行态未恢复', mode: 'local' },
      expectedRevision: rev0,
      verificationToken: tok,
    }, sig, ownerA)
    assert.equal(res.ok, false)
    assert.equal(res.error.code, 'ROLLBACK_FAILED')
    assert.equal(res.error.details.rolledBack, false)
    assert.equal(env.repository.getConsistencyState(), 'inconsistent')
  }

  // 4) Concurrent server-field edit before rollback -> ROLLBACK_CONFLICT + inconsistent lock blocks subsequent writes
  {
    const env = makeEnv({
      repoHooks: {
        failHotReloadOnce: true,
        simulateExternalChangeBeforeRollback: true,
      },
    })
    const sig = new AbortController().signal
    const rev0 = (await env.rpc('server/config-list', {}, sig, ownerA)).value.revision
    const tok = (await testAndGetToken(env, { mode: 'local' })).verificationToken
    const res = await env.rpc('server/create', {
      server: { id: 'rb-conflict', label: '回滚冲突', mode: 'local' },
      expectedRevision: rev0,
      verificationToken: tok,
    }, sig, ownerA)
    assert.equal(res.ok, false)
    assert.equal(res.error.code, 'ROLLBACK_CONFLICT')
    assert.equal(res.error.details.rolledBack, false)
    assert.equal(env.repository.getConsistencyState(), 'inconsistent')

    const tok2 = (await testAndGetToken(env, { mode: 'local' })).verificationToken
    const blocked = await env.rpc('server/create', {
      server: { id: 'after-inc', label: '应被拒绝', mode: 'local' },
      expectedRevision: rev0,
      verificationToken: tok2,
    }, sig, ownerA)
    assert.equal(blocked.ok, false)
    assert.equal(blocked.error.code, 'CONFIG_INCONSISTENT')
  }

  // 5) Late/stale reload candidate cannot overwrite newer committed Registry
  {
    const env = makeEnv({
      initialServers: [{ id: 's1', label: 'v1', mode: 'local', cliPath: 'fast-https', allow: { read: true, writeConfig: false, lifecycle: false } }],
    })
    const staleCandidate = env.registry.prepareReload({
      ...env.registry.getRawConfig(),
      servers: [{ id: 'stale', label: 'stale', mode: 'local', cliPath: 'fast-https', allow: { read: true, writeConfig: false, lifecycle: false } }],
    })
    const freshCandidate = env.registry.prepareReload({
      ...env.registry.getRawConfig(),
      servers: [{ id: 'fresh', label: 'fresh', mode: 'local', cliPath: 'fast-https', allow: { read: true, writeConfig: false, lifecycle: false } }],
    })
    env.registry.commitReload(freshCandidate)
    assert.throws(() => env.registry.commitReload(staleCandidate), /STALE_RELOAD_CANDIDATE|stale/)
    assert.deepEqual(env.registry.list().map((s) => s.id), ['fresh'])
  }
})

test('ONB-D03 abort before write leaves no side effects; abort after commit reports committed=true', async () => {
  const env1 = makeEnv()
  const rev0 = (await env1.rpc('server/config-list', {}, new AbortController().signal, ownerA)).value.revision
  const tok1 = (await testAndGetToken(env1, { mode: 'local' })).verificationToken
  const ac1 = new AbortController()
  ac1.abort()
  const aborted = await env1.rpc('server/create', {
    server: { id: 'never-saved', label: '提前取消', mode: 'local' },
    expectedRevision: rev0,
    verificationToken: tok1,
  }, ac1.signal, ownerA)
  assert.equal(aborted.ok, false)
  assert.equal(aborted.error.code, 'ABORTED')
  assert.equal(env1.repository.getRawConfig().servers.length, 0)

  const ac2 = new AbortController()
  const env2 = makeEnv({
    repoHooks: { onAfterDiskWrite: () => { ac2.abort() } },
  })
  const rev2 = (await env2.rpc('server/config-list', {}, new AbortController().signal, ownerA)).value.revision
  const tok2 = (await testAndGetToken(env2, { mode: 'local' })).verificationToken
  const res2 = await env2.rpc('server/create', {
    server: { id: 'already-saved', label: '提交后取消', mode: 'local' },
    expectedRevision: rev2,
    verificationToken: tok2,
  }, ac2.signal, ownerA)
  assert.equal(res2.ok, true)
  assert.equal(res2.value.committed, true)
  assert.equal(res2.value.cancelledAfterCommit, true)
  assert.equal(env2.registry.list().length, 1)
})

// ---------- E. ConnectionTester & editabilityState ----------

test('ONB-E01 ConnectionTester reports not_tested honestly, separates cancel vs timeout, blocks changed host key', async () => {
  const envOk = makeEnv()
  const resOk = await envOk.rpc('server/test-connection', { mode: 'ssh', ssh: sampleSsh().ssh }, new AbortController().signal, ownerA)
  assert.equal(resOk.ok, true)
  assert.equal(resOk.value.status, 'success')
  assert.equal(resOk.value.evidence.connection, 'verified')
  assert.equal(resOk.value.evidence.hostKey, 'verified')
  assert.equal(resOk.value.evidence.serviceStatus, 'not_tested')
  assert.equal(resOk.value.evidence.configRead, 'not_tested')
  assert.equal(resOk.value.evidence.siteRead, 'not_tested')
  assert.equal(resOk.value.evidence.certRead, 'not_tested')
  assert.equal(resOk.value.evidence.logsRead, 'not_tested')
  assert.equal(envOk.registry.list().length, 0)
  assert.equal(envOk.registry.versions.size, 0)

  const envChanged = makeEnv({
    subprocessHandler: () => ({
      exitCode: 255,
      stdout: '',
      stderr: 'WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!',
    }),
  })
  const resChanged = await envChanged.rpc('server/test-connection', { mode: 'ssh', ssh: sampleSsh().ssh }, new AbortController().signal, ownerA)
  assert.equal(resChanged.value.status, 'failed')
  assert.equal(resChanged.value.error.code, 'HOST_KEY_CHANGED')
  assert.equal(resChanged.value.verificationToken, undefined)

  const envTimeout = makeEnv({
    subprocessHandler: () => ({
      exitCode: 255,
      stdout: '',
      stderr: 'ssh: connect to host 203.0.113.10 port 2222: Connection timed out',
    }),
  })
  const resTimeout = await envTimeout.rpc('server/test-connection', { mode: 'ssh', ssh: sampleSsh().ssh }, new AbortController().signal, ownerA)
  assert.equal(resTimeout.value.status, 'failed')
  assert.equal(resTimeout.value.error.code, 'OPERATION_TIMEOUT')

  const ac = new AbortController()
  ac.abort()
  const resCancel = await envOk.rpc('server/test-connection', { mode: 'local' }, ac.signal, ownerA)
  assert.equal(resCancel.ok, false)
  assert.equal(resCancel.error.code, 'ABORTED')

  const envOld = makeEnv({
    minCliVersion: '1.7.1',
    subprocessHandler: () => ({
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, command: 'service.version', cli_version: 'V1.6.9', data: { cli_version: 'V1.6.9', server_version: 'V1.6.9' } }),
      stderr: '',
    }),
  })
  const resOld = await envOld.rpc('server/test-connection', { mode: 'local' }, new AbortController().signal, ownerA)
  assert.equal(resOld.value.status, 'failed')
  assert.equal(resOld.value.evidence.versionCompatible, 'incompatible')
  assert.equal(resOld.value.error.code, 'CLI_VERSION_INCOMPATIBLE')
  assert.equal(resOld.value.verificationToken, undefined)

  assert.equal(
    computeConnectionFingerprint({ mode: 'local', cliPath: 'fast-https' }),
    computeConnectionFingerprint({ mode: 'local', cliPath: 'fast-https' }),
  )
  assert.ok(computeConfigRevision({ servers: [], defaultServer: '' }).startsWith('rev-'))
})
