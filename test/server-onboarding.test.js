/**
 * Unit & security tests for FH-06B server onboarding backend:
 *   - lib/onboarding/validation.js
 *   - lib/onboarding/connection-tester.js
 *   - lib/onboarding/repository.js
 *   - lib/onboarding/service.js
 *   - lib/service.js dynamic reload & generation isolation
 *   - lib/workbench-rpc.js management RPC endpoints
 */

import assert from 'node:assert/strict'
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
  OnboardingError,
} from '../lib/onboarding/validation.js'
import {
  ConnectionTester,
  VerificationTicketStore,
} from '../lib/onboarding/connection-tester.js'
import { InMemoryServerConfigRepository } from '../lib/onboarding/repository.js'
import { ServerOnboardingService } from '../lib/onboarding/service.js'

const ownerA = { id: 'peer-owner-a', principal: { kind: 'owner', id: 'owner-1' } }
const ownerB = { id: 'peer-owner-b', principal: { kind: 'owner', id: 'owner-1' } }
const guestPeer = { id: 'peer-guest', principal: { kind: 'viewer', id: 'viewer-1' } }

function makeSubprocess(handler) {
  const calls = []
  const subprocess = {
    async resolveExecutable(bin) {
      return bin
    },
    spawn(options) {
      calls.push(options)
      const ac = new AbortController()
      if (options.signal?.aborted) ac.abort()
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
  subprocessHandler,
  repoHooks,
  clock,
  overrideMap,
} = {}) {
  const { subprocess, calls } = makeSubprocess(subprocessHandler)
  const initialConfig = Config({
    servers: initialServers,
    defaultServer,
    minCliVersion,
    maxReadBytes: 262144,
    commandTimeoutSecs: 30,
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
    limits: { maxReadBytes: 262144, commandTimeoutSecs: 30 },
    minCliVersion,
    tickets,
  })
  const onboarding = new ServerOnboardingService({
    registry,
    repository,
    tester,
  })
  const rpc = createWorkbenchRpcHandler(registry, { onboarding })
  return { registry, repository, tickets, tester, onboarding, rpc, calls, subprocess }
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
      privateKeyPath: '/synth/keys/fh_ro_ed25519',
      knownHostsFile: '/synth/keys/known_hosts',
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

test('ONB-A01 create local & SSH servers, update label, remove & clear defaultServer', async () => {
  const env = makeEnv()
  const sig = new AbortController().signal

  const list0 = await env.rpc('server/config-list', {}, sig, ownerA)
  assert.equal(list0.ok, true)
  assert.equal(list0.value.servers.length, 0)
  assert.equal(list0.value.writable, true)
  assert.equal(list0.value.consistencyState, 'healthy')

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
  assert.equal(cLocal.value.snapshot.servers[0].cliPreset, 'default')

  // Create SSH server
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

  // Update label only (no new verificationToken required, cache preserved)
  env.registry.versions.set('edge-01', 'V1.7.1')
  const uLabel = await env.rpc('server/update', {
    id: 'edge-01',
    patch: { label: '边缘节点（已改名）' },
    expectedRevision: cSsh.value.snapshot.revision,
  }, sig, ownerA)
  assert.equal(uLabel.ok, true)
  assert.equal(uLabel.value.invalidatedCache, false)
  assert.equal(env.registry.versions.get('edge-01'), 'V1.7.1')
  assert.equal(uLabel.value.snapshot.servers.find((s) => s.id === 'edge-01').label, '边缘节点（已改名）')

  // Delete server clears defaultServer when matching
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

  // Case-insensitive duplicate ID
  const dup = await env.rpc('server/create', {
    server: { id: 'edge-01', label: '重复', mode: 'local' },
    expectedRevision: rev,
    verificationToken: tok1,
  }, sig, ownerA)
  assert.equal(dup.ok, false)
  assert.equal(dup.error.code, 'SERVER_ID_CONFLICT')

  // Reserved selector "all"
  const badRes = await env.rpc('server/create', {
    server: { id: 'all', label: '保留字', mode: 'local' },
    expectedRevision: rev,
    verificationToken: tok1,
  }, sig, ownerA)
  assert.equal(badRes.ok, false)
  assert.equal(badRes.error.code, 'INVALID_SERVER_ID')

  // Layer override blocks edit and delete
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

  // Revision conflict
  const conflict = await env.rpc('server/update', {
    id: 'Edge-01',
    patch: { label: '过期写入' },
    expectedRevision: 'rev-0000000000000000',
  }, sig, ownerA)
  assert.equal(conflict.ok, false)
  assert.equal(conflict.error.code, 'CONFIG_CONFLICT')
})

// ---------- B. 权限安全与 R01 / R03 / R04 ----------

test('ONB-B01 enforces owner auth, R01 CLI preset allowlist, zero subprocess on bad input', async () => {
  const env = makeEnv()
  const sig = new AbortController().signal

  // Keep read-only list intact and separate management endpoints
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

  // R01: arbitrary cliPath, unknown cliPreset, extraArgs, process commands rejected with zero subprocess
  const badTests = [
    { mode: 'local', cliPath: '/tmp/evil.sh' },
    { mode: 'local', cliPreset: 'arbitrary' },
    { mode: 'ssh', cliPreset: 'default', ssh: { host: '203.0.113.10', user: 'fhreader', extraArgs: ['-o', 'ProxyCommand=id'] } },
    { mode: 'ssh', cliPreset: 'default', ssh: { host: '203.0.113.10', user: 'fhreader', passwordEnv: 'SECRET' } },
    { mode: 'local', process: { startCommand: 'whoami' } },
    { mode: 'local', allow: { read: true, writeConfig: true, lifecycle: true } },
    { mode: 'local', tested: true },
    { mode: 'local', testPassed: true },
    { mode: 'local', version: 'V1.7.1' },
    { mode: 'local', capabilities: { configRead: true } },
  ]
  for (const payload of badTests) {
    const res = await env.rpc('server/test-connection', payload, sig, ownerA)
    assert.equal(res.ok, false, `expected rejection for ${JSON.stringify(payload)}`)
    assert.equal(res.error.code, 'INVALID_ARGUMENT')
  }
  assert.equal(env.calls.length, 0)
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

  // R04: no private key path, known hosts path, or masked credential fragment in config-list
  const serialized = JSON.stringify(list)
  assert.doesNotMatch(serialized, /secret_key_never_expose|known_hosts_never_expose|\/opt\/fh|\/custom\/bin/)

  // R01: cannot change cliPath or cliPreset via update
  const badCli = await env.rpc('server/update', {
    id: 'denied-node',
    patch: { cliPreset: 'usr-bin' },
    expectedRevision: list.value.revision,
  }, sig, ownerA)
  assert.equal(badCli.ok, false)
  assert.equal(badCli.error.code, 'INVALID_ARGUMENT')

  // R03: editing label preserves allow.read=false AND custom cliPath
  const updDenied = await env.rpc('server/update', {
    id: 'denied-node',
    patch: { label: '禁止读取（已改名）' },
    expectedRevision: list.value.revision,
  }, sig, ownerA)
  assert.equal(updDenied.ok, true)
  const rawDenied = env.repository.getRawConfig().servers.find((s) => s.id === 'denied-node')
  assert.equal(rawDenied.allow.read, false)
  assert.equal(rawDenied.cliPath, '/custom/bin/fast-https')

  // R03: cannot pass allow field via update
  const badAllow = await env.rpc('server/update', {
    id: 'denied-node',
    patch: { allow: { read: true } },
    expectedRevision: updDenied.value.snapshot.revision,
  }, sig, ownerA)
  assert.equal(badAllow.ok, false)
  assert.equal(badAllow.error.code, 'INVALID_ARGUMENT')

  // R03: cannot change connection identity on elevated target (writeConfig/lifecycle=true)
  const cand = sampleSsh({ id: 'elevated-node', ssh: { host: '203.0.113.99', port: 22, user: 'ops', privateKeyPath: '/synth/secret_key_never_expose' } })
  const tok = (await testAndGetToken(env, cand)).verificationToken
  const blocked = await env.rpc('server/update', {
    id: 'elevated-node',
    patch: { ssh: { host: '203.0.113.99' } },
    expectedRevision: updDenied.value.snapshot.revision,
    verificationToken: tok,
  }, sig, ownerA)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.error.code, 'ELEVATED_PERMISSION_IDENTITY_LOCKED')

  // R03: AI tool count strictly remains 7 and no management tool exists
  const registeredNames = []
  registerTools({ register(def) { registeredNames.push(def.name); return () => {} } }, env.registry)
  assert.equal(registeredNames.length, 7)
  assert.ok(!registeredNames.some((n) => /create|update|delete|onboard|config_list/i.test(n)))
})

// ---------- C. 测试结果有效性 & 票据 ----------

test('ONB-C01 ticket invalidates on any connection parameter change, reuse, expiry, or peer mismatch', async () => {
  let nowMs = 1_000_000
  const env = makeEnv({ clock: () => nowMs })
  const sig = new AbortController().signal
  const rev = (await env.rpc('server/config-list', {}, sig, ownerA)).value.revision

  // Change host/port/user/privateKeyPath/knownHostsFile/mode each fails token check
  const mutations = [
    (s) => ({ ...s, ssh: { ...s.ssh, host: '203.0.113.99' } }),
    (s) => ({ ...s, ssh: { ...s.ssh, port: 2200 } }),
    (s) => ({ ...s, ssh: { ...s.ssh, user: 'other' } }),
    (s) => ({ ...s, ssh: { ...s.ssh, privateKeyPath: '/synth/keys/other' } }),
    (s) => ({ ...s, ssh: { ...s.ssh, knownHostsFile: '/synth/keys/other_kh' } }),
    (s) => ({ id: s.id, label: s.label, mode: 'local', cliPreset: 'default' }),
  ]

  for (const mutate of mutations) {
    const base = sampleSsh()
    const tok = (await testAndGetToken(env, base)).verificationToken
    const changed = mutate(base)
    const res = await env.rpc('server/create', {
      server: changed,
      expectedRevision: rev,
      verificationToken: tok,
    }, sig, ownerA)
    assert.equal(res.ok, false)
    assert.equal(res.error.code, 'TEST_TOKEN_STALE')
  }

  // Only label change keeps ticket valid!
  const base = sampleSsh({ id: 'label-ok', label: '原始名' })
  const labelTok = (await testAndGetToken(env, base)).verificationToken
  const renamed = { ...base, label: '仅修改显示名称' }
  const created = await env.rpc('server/create', {
    server: renamed,
    expectedRevision: rev,
    verificationToken: labelTok,
  }, sig, ownerA)
  assert.equal(created.ok, true)

  // Replay rejected
  const replay = await env.rpc('server/create', {
    server: { ...renamed, id: 'label-replay' },
    expectedRevision: created.value.snapshot.revision,
    verificationToken: labelTok,
  }, sig, ownerA)
  assert.equal(replay.ok, false)
  assert.ok(replay.error.code === 'TEST_TOKEN_REUSED' || replay.error.code === 'TEST_TOKEN_STALE')

  // Cross-peer session reuse rejected
  const peerBase = sampleSsh({ id: 'peer-test' })
  const peerTok = (await testAndGetToken(env, peerBase, ownerA)).verificationToken
  const crossPeer = await env.rpc('server/create', {
    server: peerBase,
    expectedRevision: created.value.snapshot.revision,
    verificationToken: peerTok,
  }, sig, ownerB)
  assert.equal(crossPeer.ok, false)
  assert.equal(crossPeer.error.code, 'TEST_TOKEN_OWNER_MISMATCH')

  // Expired ticket rejected
  const expBase = sampleSsh({ id: 'exp-test' })
  const expTok = (await testAndGetToken(env, expBase)).verificationToken
  nowMs += 300_001
  const expired = await env.rpc('server/create', {
    server: expBase,
    expectedRevision: created.value.snapshot.revision,
    verificationToken: expTok,
  }, sig, ownerA)
  assert.equal(expired.ok, false)
  assert.equal(expired.error.code, 'TEST_TOKEN_EXPIRED')
})

// ---------- D. 热更新、代际隔离、回滚与取消三阶段 ----------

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
  const gen2 = env.registry.getGeneration('reuse-id')
  assert.ok(gen2 > gen1)

  // Now resolve the stale gen1 subprocess
  resolveOld({ exitCode: 0 })
  const staleRes = await inFlight
  assert.equal(staleRes.success, false)
  assert.equal(staleRes.error.code, 'SERVER_TARGET_CHANGED')
  assert.equal(env.registry.versions.get('reuse-id'), undefined)
})

test('ONB-D02 hot reload failure rollback, rollback conflict, rollback failure, and inconsistent lock', async () => {
  // 1) Hot reload fails -> rollback succeeds
  {
    const env = makeEnv({
      repoHooks: {
        failHotReloadOnce: true,
      },
    })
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
    assert.equal(env.repository.getRawConfig().servers.length, 0)
    assert.equal(env.registry.list().length, 0)
  }

  // 2) Hot reload fails + concurrent edit before rollback -> ROLLBACK_CONFLICT + inconsistent lock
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
    assert.equal(env.repository.getConsistencyState(), 'inconsistent')

    // Subsequent writes are blocked while inconsistent
    const blocked = await env.rpc('server/config-list', {}, sig, ownerA)
    assert.equal(blocked.value.consistencyState, 'inconsistent')
    const tok2 = (await testAndGetToken(env, { mode: 'local' })).verificationToken
    const writeBlocked = await env.rpc('server/create', {
      server: { id: 'after-inc', label: '应被拒绝', mode: 'local' },
      expectedRevision: blocked.value.revision,
      verificationToken: tok2,
    }, sig, ownerA)
    assert.equal(writeBlocked.ok, false)
    assert.equal(writeBlocked.error.code, 'CONFIG_INCONSISTENT')
  }

  // 3) Hot reload fails + rollback write fails -> ROLLBACK_FAILED + inconsistent lock
  {
    const env = makeEnv({
      repoHooks: {
        failHotReloadOnce: true,
        failRollbackWrite: true,
      },
    })
    const sig = new AbortController().signal
    const rev0 = (await env.rpc('server/config-list', {}, sig, ownerA)).value.revision
    const tok = (await testAndGetToken(env, { mode: 'local' })).verificationToken
    const res = await env.rpc('server/create', {
      server: { id: 'rb-fail', label: '回滚失败', mode: 'local' },
      expectedRevision: rev0,
      verificationToken: tok,
    }, sig, ownerA)
    assert.equal(res.ok, false)
    assert.equal(res.error.code, 'ROLLBACK_FAILED')
    assert.equal(env.repository.getConsistencyState(), 'inconsistent')
  }
})

test('ONB-D03 abort before write leaves no side effects; abort after commit reports committed=true', async () => {
  // Abort before write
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

  // Abort during/after commit reports committed=true
  const ac2 = new AbortController()
  const env2 = makeEnv({
    repoHooks: {
      onAfterDiskWrite: () => { ac2.abort() },
    },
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

// ---------- E. ConnectionTester 逐项证据、指纹、取消与超时 ----------

test('ONB-E01 ConnectionTester reports not_tested honestly, separates cancel vs timeout, blocks changed host key', async () => {
  // Version-only success -> other capabilities strictly not_tested; zero side effects on registry
  const envOk = makeEnv()
  const resOk = await envOk.rpc('server/test-connection', { mode: 'ssh', ssh: sampleSsh().ssh }, new AbortController().signal, ownerA)
  assert.equal(resOk.ok, true)
  assert.equal(resOk.value.status, 'success')
  assert.equal(resOk.value.evidence.connection, 'verified')
  assert.equal(resOk.value.evidence.hostKey, 'verified')
  assert.equal(resOk.value.evidence.cliVersion, 'V1.7.1')
  assert.equal(resOk.value.evidence.serverVersion, 'V1.7.1')
  assert.equal(resOk.value.evidence.serviceStatus, 'not_tested')
  assert.equal(resOk.value.evidence.configRead, 'not_tested')
  assert.equal(resOk.value.evidence.siteRead, 'not_tested')
  assert.equal(resOk.value.evidence.certRead, 'not_tested')
  assert.equal(resOk.value.evidence.logsRead, 'not_tested')
  assert.equal(envOk.registry.list().length, 0)
  assert.equal(envOk.registry.versions.size, 0)

  // Host key changed -> HOST_KEY_CHANGED, NO verificationToken issued
  const envChanged = makeEnv({
    subprocessHandler: () => ({
      exitCode: 255,
      stdout: '',
      stderr: 'WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!',
    }),
  })
  const resChanged = await envChanged.rpc('server/test-connection', { mode: 'ssh', ssh: sampleSsh().ssh }, new AbortController().signal, ownerA)
  assert.equal(resChanged.ok, true)
  assert.equal(resChanged.value.status, 'failed')
  assert.equal(resChanged.value.evidence.hostKey, 'changed')
  assert.equal(resChanged.value.error.code, 'HOST_KEY_CHANGED')
  assert.equal(resChanged.value.verificationToken, undefined)

  // Timeout vs Cancel strictly separated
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

  // Version incompatible -> CLI_VERSION_INCOMPATIBLE, no verificationToken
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

  // Compute fingerprint determinism sanity
  assert.equal(
    computeConnectionFingerprint({ mode: 'local', cliPath: 'fast-https' }),
    computeConnectionFingerprint({ mode: 'local', cliPath: 'fast-https' }),
  )
  assert.ok(computeConfigRevision({ servers: [], defaultServer: '' }).startsWith('rev-'))
})
