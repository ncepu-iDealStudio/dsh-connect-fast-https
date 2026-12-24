import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Config } from '../lib/config.js'
import { ServerRegistry } from '../lib/service.js'
import { runCli } from '../lib/cli/run.js'
import { fakeSubprocess } from './subprocess-stub.js'

const signal = new AbortController().signal
const local = { id: 'lab-a' }
const remote = { id: 'lab-b', mode: 'ssh', ssh: { host: 'example.org', user: 'reader' } }
function setup(servers, subprocess = fakeSubprocess()) {
  const registry = new ServerRegistry({
    config: Config({ servers }),
    subprocess: () => subprocess,
    fs: () => assert.fail('filesystem must not be requested'),
    credentials: () => assert.fail('credentials must not be requested'),
  })
  return { registry, calls: subprocess.calls }
}

test('duplicate, ambiguous and empty target ids fail before use', () => {
  for (const id of ['lab-a', 'LAB-A', ' lab-a ', ' ', 'ｌab-a']) {
    assert.throws(() => setup([local, { id }]), /Invalid or duplicate/)
  }
})

for (const entry of [local, remote]) {
  test(entry.id + ' has no filesystem or shell probe surface', async () => {
    const { registry, calls } = setup([entry])
    const target = registry.require(entry.id)
    for (const key of ['list', 'readFile', 'probe', 'setDiscoveredRoots']) assert.equal(target[key], undefined)
    assert.equal((await registry.readLogs(entry.id)).error.code, 'CAPABILITY_UNAVAILABLE')
    assert.equal(calls.length, 0)
    assert.equal((await registry.probe(entry.id, signal)).success, true)
    assert.equal(calls.length, 1)
    const expected = ['fast-https', 'service', 'version', '--json']
    if (entry.mode === 'ssh') {
      assert.deepEqual(calls[0].slice(-4), expected.map(arg => "'"+arg+"'"))
    } else assert.deepEqual(calls[0], expected)
  })

  test(entry.id + ' denied reads have no process side effects', async () => {
    const { registry, calls } = setup([{ ...entry, allow: { read: false } }])
    for (const method of ['probe', 'info', 'discover', 'configTest', 'serviceStatus', 'runtimeStatus', 'readLogs']) {
      await assert.rejects(() => registry[method](entry.id, signal), /does not allow/)
    }
    assert.equal(calls.length, 0)
  })
}

test('a failing runtime query cannot trigger an HTTP fallback', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected fetch'))
  const subprocess = fakeSubprocess()
  const { registry } = setup([{ ...local, apiBaseUrl: 'https://example.org' }], {
    ...subprocess,
    spawn({ argv }) {
      subprocess.calls.push(argv)
      return {
        done: Promise.resolve({ exitCode: 1 }),
        collected: { stdout: { readFrom: () => ({ text: 'invalid' }) } },
      }
    },
  })
  const result = await registry.runtimeStatus(local.id, signal)
  assert.equal(result.success, false)
  assert.equal(subprocess.calls.length, 1)
  assert.equal(fetch.mock.callCount(), 0)
})

test('bare path exception requires exact command, full shape and successful exit', async () => {
  const paths = { config: '/x', cert: '/c', log: '/l', pid: '/p', root_crt: '/r', state: '/s' }
  for (const [command, body, exitCode] of [
    ['service status', paths, 0], ['config path', paths, 1],
    ['config path', { ...paths, cert: '' }, 0], ['config validate', { ok: true, data: { valid: true } }, 5],
  ]) {
    const target = { execCli: async () => ({ stdout: JSON.stringify(body), stderr: '', exitCode }) }
    const result = await runCli(target, ['fast-https', ...command.split(' '), '--json'], signal)
    assert.equal(result.envelope.ok, false)
  }
})

test('mixed local and remote calls preserve explicit target ids', async () => {
  const { registry } = setup([local, remote])
  const results = await Promise.all([remote, local].map(entry => registry.info(entry.id, signal)))
  assert.deepEqual(results.map(r => r.server_id), ['lab-b', 'lab-a'])
  assert.ok(results.every(r => r.success))
})
