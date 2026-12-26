/**
 * Real Fast-Https CLI integration tests.
 *
 * Explicitly gated by FAST_HTTPS_REAL_CLI=1 so ordinary CI environments without
 * a local fast-https binary neither fail falsely nor count skipped checks as
 * passing. Never escalates privileges or mutates system configuration.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Config } from '../index.js'
import { parseCliEnvelope } from '../lib/cli/envelope.js'
import { ServerRegistry } from '../lib/service.js'
import { createRealSubprocess, mountPluginForTest } from './real-subprocess-helper.js'

const ENABLED = process.env.FAST_HTTPS_REAL_CLI === '1'
const CLI_PATH = process.env.FAST_HTTPS_CLI_PATH || '/usr/bin/fast-https'
const SKIP_REASON = ENABLED
  ? false
  : 'Set FAST_HTTPS_REAL_CLI=1 to run real Fast-Https CLI integration tests'

function mountPlugin(subprocess) {
  return mountPluginForTest({
    subprocess,
    config: {
      defaultServer: '',
      commandTimeoutSecs: 30,
      servers: [{
        id: 'local-lab',
        label: '本机实验站',
        mode: 'local',
        cliPath: CLI_PATH,
        allow: { read: true, writeConfig: false, lifecycle: false },
      }],
    },
  })
}

test('REAL-CLI-01 plugin mounts and executes list, probe, info, service status, and config test against real fast-https', { skip: SKIP_REASON }, async () => {
  const subprocess = createRealSubprocess()
  const ctx = mountPlugin(subprocess)
  try {
    assert.deepEqual([...ctx.registered.keys()].sort(), [
      'fast_https_cert',
      'fast_https_config',
      'fast_https_runtime',
      'fast_https_server',
      'fast_https_service',
      'fast_https_site',
    ])
    for (const forbidden of ['fast_https_files', 'fast_https_logs', 'fast_https_lifecycle']) {
      assert.equal(ctx.registered.has(forbidden), false)
    }

    const signal = AbortSignal.timeout(15000)
    const serverTool = ctx.registered.get('fast_https_server')
    const serviceTool = ctx.registered.get('fast_https_service')
    const configTool = ctx.registered.get('fast_https_config')

    const listed = await serverTool.execute({ action: 'list' }, { signal })
    assert.equal(listed.success, true)
    assert.equal(listed.data.servers.length, 1)
    assert.equal(listed.data.servers[0].id, 'local-lab')
    assert.equal(listed.data.servers[0].operations, 'read-only')

    const probed = await serverTool.execute({ action: 'probe', server: 'local-lab' }, { signal })
    assert.equal(probed.success, true)
    assert.equal(typeof probed.data.cli_version, 'string')
    assert.ok(probed.data.cli_version.length > 0)
    assert.ok(probed.data.server_version === null || typeof probed.data.server_version === 'string')

    const info = await serverTool.execute({ action: 'info', server: 'local-lab' }, { signal })
    assert.equal(info.success, true)
    assert.equal(typeof info.data.config, 'string')
    assert.equal(typeof info.data.cert, 'string')
    assert.equal(typeof info.data.log, 'string')
    assert.equal(typeof info.data.pid, 'string')
    assert.equal(info.data.cli_version, probed.data.cli_version)

    const status = await serviceTool.execute({ action: 'status', server: 'local-lab' }, { signal })
    assert.equal(status.success, true)
    assert.ok(['running', 'stopped'].includes(status.data.status))
    assert.equal(typeof status.data.observed_at, 'string')
    assert.equal(typeof status.data.source, 'string')
    assert.ok(Array.isArray(status.data.ports))

    const configTest = await configTool.execute({ action: 'test', server: 'local-lab' }, { signal })
    const directValidate = spawnSync(CLI_PATH, ['config', 'validate', '--json'], { encoding: 'utf8', timeout: 10000 })
    const directEnv = parseCliEnvelope(directValidate.stdout, {
      command: 'config validate',
      exitCode: directValidate.status ?? -1,
    })
    assert.equal(configTest.server_id, 'local-lab')
    assert.equal(configTest.success, directEnv.ok)
    if (configTest.success) {
      assert.equal(configTest.data.valid, true)
    } else {
      assert.equal(configTest.error?.code, directEnv.error?.code)
      assert.ok(typeof configTest.error?.message === 'string' && configTest.error.message.length > 0)
    }

    const renderedStatus = serviceTool.output.render({ action: 'status', server: 'local-lab' }, status)
    assert.match(renderedStatus[0].text, /\[untrusted data\]/)
    assert.match(renderedStatus[0].text, /server: local-lab/)
    const renderedConfig = configTool.output.render({ action: 'test', server: 'local-lab' }, configTest)
    assert.match(renderedConfig[0].text, /\[untrusted data\]/)
    assert.match(renderedConfig[0].text, /local-lab/)
  } finally {
    ctx.teardown()
    await subprocess.cleanup()
  }
})

test('REAL-CLI-02 isolated candidate validation covers valid, invalid, and permission-denied configs without privileges', { skip: SKIP_REASON }, async () => {
  const base = await mkdtemp(join(tmpdir(), 'fh-real-cli-test-'))
  try {
    // 1. Valid candidate
    const validDir = join(base, 'valid')
    const validConfD = join(validDir, 'conf.d')
    const validWww = join(validDir, 'www')
    await mkdir(validConfD, { recursive: true })
    await mkdir(validWww, { recursive: true })
    await writeFile(join(validDir, 'fast-https.json'), JSON.stringify({ http: { include: ['./conf.d'] } }))
    await writeFile(join(validConfD, 'site.json'), JSON.stringify({
      listen: '18080',
      server_name: 'lab.local',
      location: [{ url: '/', root: validWww }],
    }))

    const validRun = spawnSync(CLI_PATH, ['config', 'validate', '--candidate', validDir, '--json'], { encoding: 'utf8', timeout: 10000 })
    assert.equal(validRun.status, 0)
    const validEnv = parseCliEnvelope(validRun.stdout, { command: 'config validate', exitCode: validRun.status })
    assert.equal(validEnv.ok, true)
    assert.equal(validEnv.data.valid, true)
    assert.equal(validEnv.data.candidate, true)

    // 2. Invalid candidate
    const invalidDir = join(base, 'invalid')
    await mkdir(invalidDir, { recursive: true })
    await writeFile(join(invalidDir, 'fast-https.json'), '{ invalid json')
    const invalidRun = spawnSync(CLI_PATH, ['config', 'validate', '--candidate', invalidDir, '--json'], { encoding: 'utf8', timeout: 10000 })
    assert.equal(invalidRun.status, 5)
    const invalidEnv = parseCliEnvelope(invalidRun.stdout, { command: 'config validate', exitCode: invalidRun.status })
    assert.equal(invalidEnv.ok, false)
    assert.equal(invalidEnv.error.code, 'CONFIG_INVALID')

    // 3. Unreadable config (skip chmod assertion if running as uid 0)
    if (process.getuid?.() !== 0) {
      const deniedDir = join(base, 'denied')
      await mkdir(deniedDir, { recursive: true })
      const deniedFile = join(deniedDir, 'fast-https.json')
      await writeFile(deniedFile, '{}')
      await chmod(deniedFile, 0o000)
      try {
        const deniedRun = spawnSync(CLI_PATH, ['config', 'validate', '--config', deniedFile, '--json'], { encoding: 'utf8', timeout: 10000 })
        assert.notEqual(deniedRun.status, 0)
        const deniedEnv = parseCliEnvelope(deniedRun.stdout, { command: 'config validate', exitCode: deniedRun.status })
        assert.equal(deniedEnv.ok, false)
        assert.match(deniedEnv.error.message, /permission denied/i)
      } finally {
        await chmod(deniedFile, 0o600)
      }
    }
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('REAL-CLI-03 pre-aborted signal prevents spawning real fast-https', { skip: SKIP_REASON }, async () => {
  const registry = new ServerRegistry({
    config: Config({
      servers: [{ id: 'local-lab', mode: 'local', cliPath: CLI_PATH }],
    }),
    subprocess: () => createRealSubprocess(),
  })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () => registry.serviceStatus('local-lab', controller.signal),
    (error) => error instanceof Error && error.name === 'AbortError',
  )
})
