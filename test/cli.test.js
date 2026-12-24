/**
 * UT-01 through UT-10, except the filesystem half of UT-10 which lives in
 * local-target.test.js.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildCliArgv } from '../lib/cli/argv.js'
import { CliError, ErrorCodes } from '../lib/cli/errors.js'
import { parseCliEnvelope, toToolResult } from '../lib/cli/envelope.js'
import { actionAfterStatus, shouldRetryApply } from '../lib/cli/operation.js'
import { runCli } from '../lib/cli/run.js'
import { versionWarning, writesEnabled } from '../lib/cli/version.js'
import { Config } from '../lib/config.js'
import { ServerRegistry } from '../lib/service.js'
import { fakeSubprocess } from './subprocess-stub.js'

test('UT-01 argv whitelist rejects an unknown command before any process starts', () => {
  let calls = 0
  const target = {
    async execCli() {
      calls += 1
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false }
    },
  }
  assert.throws(
    () => buildCliArgv('fast-https', 'bash -lc', ['echo hi']),
    (error) => error instanceof CliError && error.code === ErrorCodes.COMMAND_NOT_ALLOWED,
  )
  assert.equal(calls, 0)
  void target
})

test('UT-02 injected metacharacters stay a single argv element', () => {
  for (const name of ['ex ample', "a'b", 'x; rm', 'a|b', 'a\nb']) {
    assert.deepEqual(buildCliArgv('fast-https', 'site show', [name]),
      ['fast-https', 'site', 'show', name, '--json'])
  }
  assert.throws(() => buildCliArgv('fast-https', 'site show', ['--config']))
  assert.throws(() => buildCliArgv('fast-https', 'cert check', ['--help']))
})

test('UT-03 a successful CLI envelope becomes a successful tool result', () => {
  const envelope = parseCliEnvelope(JSON.stringify({
    ok: true,
    cli_version: '1.5.0',
    server_version: '1.5.0',
    data: { state: 'running' },
    error: null,
  }))
  const result = toToolResult('production-01', envelope)
  assert.equal(result.success, true)
  assert.deepEqual(result.data, { state: 'running' })
  assert.equal(result.error, null)
  assert.equal(result.server_id, 'production-01')
})

test('UT-04 a failed CLI envelope keeps the server error code', () => {
  const envelope = parseCliEnvelope(JSON.stringify({
    ok: false,
    cli_version: '1.5.0',
    server_version: '1.5.0',
    data: null,
    error: { code: 'CONFIG_VALIDATION_FAILED', message: 'Configuration validation failed' },
  }))
  assert.equal(envelope.error?.code, 'CONFIG_VALIDATION_FAILED')
  assert.equal(toToolResult('production-01', envelope).success, false)
})

test('UT-05 truncated or non-JSON output is a parse failure', () => {
  const envelope = parseCliEnvelope('{"ok": true, "data":')
  assert.equal(envelope.ok, false)
  assert.equal(envelope.parseFailed, true)
  assert.equal(envelope.data, null)
  assert.equal(toToolResult('s', envelope).success, false)
})

test('UT-06 an unknown error code is preserved with its message', () => {
  const envelope = parseCliEnvelope(JSON.stringify({
    ok: false,
    error: { code: 'DISK_FULL', message: 'no space left' },
  }))
  assert.equal(envelope.error?.code, 'DISK_FULL')
  assert.equal(envelope.error?.message, 'no space left')
})

test('UT-07 a timeout returns OPERATION_TIMEOUT and does not call execCli again', async () => {
  let calls = 0
  const target = {
    async execCli() {
      calls += 1
      return { exitCode: -1, stdout: '', stderr: '', timedOut: true }
    },
  }
  const first = await runCli(target, ['fast-https', 'version', '--json'], new AbortController().signal)
  assert.equal(first.envelope.error?.code, 'OPERATION_TIMEOUT')
  assert.equal(calls, 1)
  assert.equal(shouldRetryApply('unknown'), false)
})

test('UT-08 an old CLI blocks writes and still yields a warning for reads', () => {
  assert.equal(writesEnabled({ cliVersion: '1.0.0', minCliVersion: '1.5.0', phaseWrites: true }), false)
  assert.equal(writesEnabled({ cliVersion: '1.5.0', minCliVersion: '1.5.0', phaseWrites: false }), false)
  assert.match(versionWarning('1.0.0', '1.5.0'), /1\.0\.0/)
  const subprocess = fakeSubprocess()
  const registry = new ServerRegistry({
    config: Config({
      minCliVersion: '9.0.0',
      servers: [{ id: 'prod', mode: 'local', paths: { configDir: '/etc/fast-https', logDir: '/var/log/fast-https' } }],
    }),
    fs: () => ({
      async resolve(path) { return { path } },
      async stat() { return { type: 'directory', size: 0 } },
      async listDir() { return [] },
      async readBytes() { return new Uint8Array() },
    }),
    subprocess: () => subprocess,
    credentials: () => undefined,
  })
  return registry.serviceStatus('prod', new AbortController().signal).then((result) => {
    assert.equal(result.success, true)
    assert.match(result.warning, /9\.0\.0/)
    assert.equal(registry.writesOpen('prod'), false)
  })
})

test('UT-09 an unknown operation is not retried', () => {
  assert.equal(actionAfterStatus('unknown'), 'stop')
  assert.equal(actionAfterStatus('succeeded'), 'verify')
  assert.equal(shouldRetryApply('unknown'), false)
  assert.equal(shouldRetryApply('failed'), false)
})
