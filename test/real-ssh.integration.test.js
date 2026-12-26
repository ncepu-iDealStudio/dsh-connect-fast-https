/**
 * Gated real SSH read-only integration tests (RSSH-01..RSSH-07).
 *
 * Explicitly gated behind `FAST_HTTPS_REAL_SSH=1`.
 * When disabled (default in ordinary CI):
 * - Zero network connections
 * - Zero SSH subprocesses
 * - Zero reads of personal ~/.ssh config, keys, or known_hosts
 * - Zero Docker commands
 * - Every test is explicitly reported as skipped (never counted as passing)
 *
 * When enabled (`FAST_HTTPS_REAL_SSH=1`):
 * - Strictly validates isolated loopback (`127.0.0.1`) configuration before
 *   spawning any subprocess; missing or unsafe config fails explicitly.
 * - Executes the real plugin chain:
 *   Config -> apply / ServerRegistry -> tool.execute -> SSH target -> runCli
 *   -> real OpenSSH subprocess -> remote Fast-Https CLI -> structured result
 *   -> output.render.
 */

import assert from 'node:assert/strict'
import { constants as fsConstants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { test } from 'node:test'
import {
  assertNoSshSensitiveLeak,
  buildPairedLocalServerEntry,
  buildRealSshServerEntry,
  isRealSshEnabled,
  loadRealSshConfig,
  REAL_SSH_SKIP_REASON,
} from './real-ssh-harness.js'
import { createRealSubprocess, mountPluginForTest } from './real-subprocess-helper.js'

const ENABLED = isRealSshEnabled(process.env)
const SKIP_REASON = ENABLED ? false : REAL_SSH_SKIP_REASON

/**
 * Unquote remote arguments passed after `-- <user@host>` in an OpenSSH argv.
 *
 * @param {readonly string[]} argv
 * @returns {string[]}
 */
function extractRemoteArgv(argv) {
  const sep = argv.indexOf('--')
  if (sep < 0 || sep + 2 > argv.length) return []
  return argv.slice(sep + 2).map((token) => (
    token.startsWith("'") && token.endsWith("'")
      ? token.slice(1, -1).replaceAll("'\\''", "'")
      : token
  ))
}

/**
 * Create an isolated real-subprocess test harness and mounted plugin for one test.
 *
 * @param {{
 *   includeDeniedSsh?: boolean,
 *   includeLocalTarget?: boolean,
 *   defaultServer?: string,
 * }} [options]
 */
async function setupRealSshEnv(options = {}) {
  const cfg = await loadRealSshConfig(process.env)
  const subprocess = createRealSubprocess({ allowedBareCommands: ['ssh'] })
  const servers = [buildRealSshServerEntry(cfg)]
  if (options.includeDeniedSsh) {
    servers.push(buildRealSshServerEntry(cfg, {
      id: 'ssh-denied',
      label: 'Read-Denied SSH Target',
      allowRead: false,
    }))
  }
  if (options.includeLocalTarget) {
    servers.unshift(buildPairedLocalServerEntry(cfg))
  }
  const ctx = mountPluginForTest({
    subprocess,
    config: {
      defaultServer: options.defaultServer ?? '',
      commandTimeoutSecs: cfg.commandTimeoutSecs,
      servers,
    },
  })

  return {
    cfg,
    ctx,
    subprocess,
    signal: AbortSignal.timeout(Math.max(15000, cfg.commandTimeoutSecs * 1000 + 5000)),
    async close() {
      ctx.teardown()
      await subprocess.cleanup()
      assert.equal(subprocess.activeCount, 0, 'no active child processes may remain after test')
    },
  }
}

/**
 * Assert `server_version` semantics without equating null with failure or
 * conflating `cli_version` with `server_version`.
 *
 * @param {unknown} serverVersion
 * @param {Awaited<ReturnType<typeof loadRealSshConfig>>['expectations']['serverVersion']} expectation
 */
function assertServerVersionExpectation(serverVersion, expectation) {
  assert.ok(
    serverVersion === null || (typeof serverVersion === 'string' && serverVersion.length > 0),
    'server_version must be either null or a non-empty string',
  )
  if (expectation.kind === 'null') {
    assert.equal(serverVersion, null, 'expected server_version to be null')
  } else if (expectation.kind === 'present') {
    assert.equal(typeof serverVersion, 'string', 'expected server_version to be present')
    assert.ok(serverVersion.length > 0)
  } else if (expectation.kind === 'exact') {
    assert.equal(serverVersion, expectation.value)
  }
}

/**
 * Check whether an absolute path exists and is executable locally.
 *
 * @param {string} filePath
 * @returns {Promise<boolean>}
 */
async function hasLocalExecutable(filePath) {
  try {
    const info = await stat(filePath)
    if (!info.isFile()) return false
    await access(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

test('RSSH-01 server list exposes only public fields of authorized SSH targets without connecting', { skip: SKIP_REASON }, async () => {
  const env = await setupRealSshEnv({ includeDeniedSsh: true })
  try {
    assert.deepEqual([...env.ctx.registered.keys()].sort(), [
      'fast_https_cert',
      'fast_https_config',
      'fast_https_runtime',
      'fast_https_server',
      'fast_https_service',
      'fast_https_site',
    ])
    for (const forbidden of ['fast_https_files', 'fast_https_logs', 'fast_https_lifecycle']) {
      assert.equal(env.ctx.registered.has(forbidden), false)
    }

    const serverTool = env.ctx.registered.get('fast_https_server')
    const listed = await serverTool.execute({ action: 'list' }, { signal: env.signal })
    assert.equal(listed.success, true)
    assert.equal(listed.server_id, '')
    assert.equal(listed.data.servers.length, 1)

    const entry = listed.data.servers[0]
    assert.deepEqual(Object.keys(entry).sort(), ['id', 'label', 'mode', 'operations'])
    assert.equal(entry.id, env.cfg.serverId)
    assert.equal(entry.mode, 'ssh')
    assert.equal(entry.operations, 'read-only')

    // list must not resolve ssh or spawn any subprocess.
    assert.equal(env.subprocess.resolveCalls.length, 0)
    assert.equal(env.subprocess.spawnCalls.length, 0)
    assert.equal(env.ctx.fsRequests, 0)
    assert.equal(env.ctx.credentialRequests, 0)

    const rendered = serverTool.output.render({ action: 'list' }, listed)
    assertNoSshSensitiveLeak(listed, env.cfg, 'RSSH-01 list result')
    assertNoSshSensitiveLeak(rendered[0].text, env.cfg, 'RSSH-01 list render')
  } finally {
    await env.close()
  }
})

test('RSSH-02 server probe over real SSH separates cli_version and server_version', { skip: SKIP_REASON }, async () => {
  const env = await setupRealSshEnv()
  try {
    const serverTool = env.ctx.registered.get('fast_https_server')
    const probed = await serverTool.execute(
      { action: 'probe', server: env.cfg.serverId },
      { signal: env.signal },
    )

    assert.equal(probed.success, true)
    assert.equal(probed.server_id, env.cfg.serverId)
    assert.equal(probed.untrusted, true)
    assert.equal(typeof probed.data.cli_version, 'string')
    assert.ok(probed.data.cli_version.length > 0)
    if (env.cfg.expectations.cliVersion) {
      assert.equal(probed.data.cli_version, env.cfg.expectations.cliVersion)
    }

    assertServerVersionExpectation(probed.data.server_version, env.cfg.expectations.serverVersion)
    assert.equal(env.subprocess.spawnCalls.length, 1)
    assert.deepEqual(extractRemoteArgv(env.subprocess.spawnCalls[0]), [
      env.cfg.cliPath,
      'service',
      'version',
      '--json',
    ])

    const rendered = serverTool.output.render({ action: 'probe', server: env.cfg.serverId }, probed)
    assert.match(rendered[0].text, /\[untrusted data\]/)
    assert.match(rendered[0].text, new RegExp(`server: ${env.cfg.serverId}`))
    assertNoSshSensitiveLeak(probed, env.cfg, 'RSSH-02 probe result')
    assertNoSshSensitiveLeak(rendered[0].text, env.cfg, 'RSSH-02 probe render')
  } finally {
    await env.close()
  }
})

test('RSSH-03 server info over real SSH verifies official config path contract without bypassing CLI', { skip: SKIP_REASON }, async () => {
  const env = await setupRealSshEnv()
  try {
    const serverTool = env.ctx.registered.get('fast_https_server')
    const info = await serverTool.execute(
      { action: 'info', server: env.cfg.serverId },
      { signal: env.signal },
    )

    assert.equal(info.success, true)
    assert.equal(info.server_id, env.cfg.serverId)
    assert.equal(info.untrusted, true)
    assert.equal(env.ctx.fsRequests, 0)
    assert.equal(env.ctx.credentialRequests, 0)

    for (const key of ['config', 'cert', 'log', 'pid']) {
      assert.equal(typeof info.data[key], 'string', `info.data.${key} must be a string`)
      assert.ok(isAbsolute(info.data[key]), `info.data.${key} must be an absolute path`)
    }
    assert.equal(info.data.cli_path, env.cfg.cliPath)
    assert.equal(typeof info.data.cli_version, 'string')
    assert.ok(info.data.cli_version.length > 0)
    if (env.cfg.expectations.cliVersion) {
      assert.equal(info.data.cli_version, env.cfg.expectations.cliVersion)
    }
    assertServerVersionExpectation(info.data.server_version, env.cfg.expectations.serverVersion)

    // Must run strictly two whitelisted official CLI queries: service version + config path.
    assert.equal(env.subprocess.spawnCalls.length, 2)
    assert.deepEqual(extractRemoteArgv(env.subprocess.spawnCalls[0]), [
      env.cfg.cliPath,
      'service',
      'version',
      '--json',
    ])
    assert.deepEqual(extractRemoteArgv(env.subprocess.spawnCalls[1]), [
      env.cfg.cliPath,
      'config',
      'path',
      '--json',
    ])

    const rendered = serverTool.output.render({ action: 'info', server: env.cfg.serverId }, info)
    assert.match(rendered[0].text, /\[untrusted data\]/)
    assert.match(rendered[0].text, new RegExp(`server: ${env.cfg.serverId}`))
    assertNoSshSensitiveLeak(info, env.cfg, 'RSSH-03 info result')
    assertNoSshSensitiveLeak(rendered[0].text, env.cfg, 'RSSH-03 info render')
  } finally {
    await env.close()
  }
})

test('RSSH-04 service status over real SSH distinguishes query success from runtime service state', { skip: SKIP_REASON }, async () => {
  const env = await setupRealSshEnv()
  try {
    const serviceTool = env.ctx.registered.get('fast_https_service')
    const status = await serviceTool.execute(
      { action: 'status', server: env.cfg.serverId },
      { signal: env.signal },
    )

    assert.equal(status.success, true)
    assert.equal(status.server_id, env.cfg.serverId)
    assert.equal(status.untrusted, true)
    assert.ok(
      env.cfg.expectations.serviceStatuses.includes(status.data.status),
      `unexpected service status "${status.data.status}"; expected one of: ${env.cfg.expectations.serviceStatuses.join(', ')}`,
    )
    assert.equal(typeof status.data.observed_at, 'string')
    assert.ok(status.data.observed_at.length > 0)
    assert.equal(typeof status.data.source, 'string')
    assert.ok(status.data.source.length > 0)
    assert.ok(Array.isArray(status.data.ports))
    for (const entry of status.data.ports) {
      assert.equal(typeof entry.port, 'number')
      assert.equal(typeof entry.reachable, 'boolean')
    }

    assert.equal(env.subprocess.spawnCalls.length, 1)
    assert.deepEqual(extractRemoteArgv(env.subprocess.spawnCalls[0]), [
      env.cfg.cliPath,
      'service',
      'status',
      '--json',
    ])

    const rendered = serviceTool.output.render({ action: 'status', server: env.cfg.serverId }, status)
    assert.match(rendered[0].text, /\[untrusted data\]/)
    assert.match(rendered[0].text, new RegExp(`server: ${env.cfg.serverId}`))
    assertNoSshSensitiveLeak(status, env.cfg, 'RSSH-04 service status result')
    assertNoSshSensitiveLeak(rendered[0].text, env.cfg, 'RSSH-04 service status render')
  } finally {
    await env.close()
  }
})

test('RSSH-05 config test over real SSH strictly matches expected valid result or expected business error', { skip: SKIP_REASON }, async () => {
  const env = await setupRealSshEnv()
  try {
    const configTool = env.ctx.registered.get('fast_https_config')
    const result = await configTool.execute(
      { action: 'test', server: env.cfg.serverId },
      { signal: env.signal },
    )

    assert.equal(result.server_id, env.cfg.serverId)
    assert.equal(result.untrusted, true)
    assert.equal(env.subprocess.spawnCalls.length, 1)
    assert.deepEqual(extractRemoteArgv(env.subprocess.spawnCalls[0]), [
      env.cfg.cliPath,
      'config',
      'validate',
      '--json',
    ])

    const expected = env.cfg.expectations.configTest
    if (expected.kind === 'valid') {
      assert.equal(result.success, true, `expected valid config test, got error ${result.error?.code ?? '(none)'}`)
      assert.equal(result.data.valid, true)
      assert.equal(typeof result.data.file, 'string')
      assert.ok(result.data.file.length > 0)
    } else {
      assert.equal(result.success, false, `expected business error ${expected.code}, got success`)
      assert.equal(result.error?.code, expected.code)
      assert.equal(typeof result.error?.message, 'string')
      assert.ok(result.error.message.length > 0)
    }

    const rendered = configTool.output.render({ action: 'test', server: env.cfg.serverId }, result)
    assert.match(rendered[0].text, /\[untrusted data\]/)
    assert.match(rendered[0].text, new RegExp(env.cfg.serverId))
    assertNoSshSensitiveLeak(result, env.cfg, 'RSSH-05 config test result')
    assertNoSshSensitiveLeak(rendered[0].text, env.cfg, 'RSSH-05 config test render')
  } finally {
    await env.close()
  }
})

test('RSSH-06 dual local + SSH configuration preserves strict server_id routing with no silent fallback', { skip: SKIP_REASON }, async () => {
  const env = await setupRealSshEnv({
    includeLocalTarget: true,
    defaultServer: 'local-lab',
  })
  try {
    const serverTool = env.ctx.registered.get('fast_https_server')
    const serviceTool = env.ctx.registered.get('fast_https_service')

    // 1. list shows both local and ssh targets without launching subprocesses.
    const listed = await serverTool.execute({ action: 'list' }, { signal: env.signal })
    assert.equal(listed.success, true)
    assert.deepEqual(
      listed.data.servers.map((server) => ({ id: server.id, mode: server.mode })),
      [
        { id: env.cfg.localServerId, mode: 'local' },
        { id: env.cfg.serverId, mode: 'ssh' },
      ],
    )
    assert.equal(env.subprocess.spawnCalls.length, 0)

    // 2. Multi-server setup must refuse omitted server id even when defaultServer is set.
    await assert.rejects(
      () => serviceTool.execute({ action: 'status' }, { signal: env.signal }),
      (error) => error?.name === 'ToolTargetError' && error?.code === 'SERVER_REQUIRED',
    )
    assert.equal(env.subprocess.spawnCalls.length, 0)

    // 3. Explicit SSH server id routes strictly through OpenSSH to the isolated target.
    const sshProbe = await serverTool.execute(
      { action: 'probe', server: env.cfg.serverId },
      { signal: env.signal },
    )
    assert.equal(sshProbe.success, true)
    assert.equal(sshProbe.server_id, env.cfg.serverId)
    assert.equal(env.subprocess.spawnCalls.length, 1)
    assert.ok(env.subprocess.resolveCalls[0] === 'ssh')
    assert.deepEqual(extractRemoteArgv(env.subprocess.spawnCalls[0]), [
      env.cfg.cliPath,
      'service',
      'version',
      '--json',
    ])

    // 4. Explicit local server id routes strictly to local CLI without falling back to SSH.
    const spawnCountBeforeLocal = env.subprocess.spawnCalls.length
    const localCliAvailable = await hasLocalExecutable(env.cfg.localCliPath)
    const localProbe = await serverTool.execute(
      { action: 'probe', server: env.cfg.localServerId },
      { signal: env.signal },
    )
    assert.equal(localProbe.server_id, env.cfg.localServerId)

    if (localCliAvailable) {
      assert.equal(localProbe.success, true)
      assert.equal(typeof localProbe.data.cli_version, 'string')
      assert.ok(localProbe.data.cli_version.length > 0)
      assert.equal(env.subprocess.spawnCalls.length, spawnCountBeforeLocal + 1)
      assert.equal(env.subprocess.spawnCalls[spawnCountBeforeLocal][0], env.cfg.localCliPath)
    } else {
      // Local CLI missing -> must report CLI_NOT_FOUND for local-lab and never spawn SSH.
      assert.equal(localProbe.success, false)
      assert.equal(localProbe.error?.code, 'CLI_NOT_FOUND')
      assert.equal(env.subprocess.spawnCalls.length, spawnCountBeforeLocal)
    }

    assertNoSshSensitiveLeak(sshProbe, env.cfg, 'RSSH-06 ssh probe result')
    assertNoSshSensitiveLeak(localProbe, env.cfg, 'RSSH-06 local probe result')
  } finally {
    await env.close()
  }
})

test('RSSH-07 full real SSH tool chain never leaks SSH paths, options, or raw diagnostics to model output', { skip: SKIP_REASON }, async () => {
  const env = await setupRealSshEnv()
  try {
    const serverTool = env.ctx.registered.get('fast_https_server')
    const serviceTool = env.ctx.registered.get('fast_https_service')
    const configTool = env.ctx.registered.get('fast_https_config')

    const checks = [
      { label: 'server.list', tool: serverTool, args: { action: 'list' } },
      { label: 'server.probe', tool: serverTool, args: { action: 'probe', server: env.cfg.serverId } },
      { label: 'server.info', tool: serverTool, args: { action: 'info', server: env.cfg.serverId } },
      { label: 'service.status', tool: serviceTool, args: { action: 'status', server: env.cfg.serverId } },
      { label: 'config.test', tool: configTool, args: { action: 'test', server: env.cfg.serverId } },
    ]

    for (const item of checks) {
      const result = await item.tool.execute(item.args, { signal: env.signal })
      const rendered = item.tool.output.render(item.args, result)
      assert.ok(Array.isArray(rendered) && rendered.length > 0)
      assert.equal(typeof rendered[0].text, 'string')
      assertNoSshSensitiveLeak(result, env.cfg, `RSSH-07 ${item.label} result`)
      assertNoSshSensitiveLeak(rendered[0].text, env.cfg, `RSSH-07 ${item.label} render`)
      if (item.args.server) {
        assert.equal(result.server_id, env.cfg.serverId)
        assert.match(rendered[0].text, /\[untrusted data\]/)
      }
    }
  } finally {
    await env.close()
  }
})
