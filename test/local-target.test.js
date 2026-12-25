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

test('targets resolve ctx.subprocess lazily across late mount and reload', async () => {
  let current = undefined
  const registry = new ServerRegistry({
    config: Config({ servers: [local, remote] }),
    subprocess: () => current,
  })
  assert.equal(registry.require('lab-a').capabilities.runCommands, false)
  assert.equal(registry.require('lab-b').capabilities.runCommands, false)
  await assert.rejects(() => registry.probe('lab-a', signal), /no subprocess service/)
  await assert.rejects(() => registry.probe('lab-b', signal), /no subprocess service/)

  const first = fakeSubprocess()
  current = first
  assert.equal(registry.require('lab-a').capabilities.runCommands, true)
  assert.equal((await registry.probe('lab-a', signal)).success, true)
  assert.equal(first.calls.length, 1)

  const reloaded = fakeSubprocess()
  current = reloaded
  assert.equal((await registry.probe('lab-b', signal)).success, true)
  assert.equal(first.calls.length, 1)
  assert.equal(reloaded.calls.length, 1)
})

test('spawnCollected honors timeout and invokes terminate once without retry', async () => {
  let terminated = 0
  const calls = []
  const hanging = {
    async resolveExecutable(name) { return name },
    spawn({ argv }) {
      calls.push(argv)
      let finish = () => {}
      const done = new Promise((resolve) => {
        finish = () => resolve({ exitCode: null, signal: 'SIGTERM' })
      })
      return {
        done,
        terminate() {
          terminated += 1
          finish()
        },
        collected: {
          stdout: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
          stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
        },
      }
    },
  }
  const registry = new ServerRegistry({
    config: Config({ commandTimeoutSecs: 0.02, servers: [local] }),
    subprocess: () => hanging,
  })
  const result = await registry.probe('lab-a', signal)
  assert.equal(result.success, false)
  assert.equal(result.error.code, 'OPERATION_TIMEOUT')
  assert.equal(terminated, 1)
  assert.equal(calls.length, 1)
})

test('pre-aborted and in-flight AbortSignal propagate AbortError without misreporting JSON parse failure', async () => {
  const preAborted = new AbortController()
  preAborted.abort()
  const subprocess = fakeSubprocess()
  const { registry } = setup([local], subprocess)
  await assert.rejects(
    () => registry.probe('lab-a', preAborted.signal),
    (error) => error instanceof Error && error.name === 'AbortError',
  )
  assert.equal(subprocess.calls.length, 0)

  const midFlight = new AbortController()
  const cancelSubprocess = {
    async resolveExecutable(name) { return name },
    spawn({ signal: spawnSignal }) {
      let finish = () => {}
      const done = new Promise((resolve) => {
        finish = () => resolve({ exitCode: null, signal: 'SIGTERM' })
      })
      spawnSignal?.addEventListener('abort', finish, { once: true })
      return {
        done,
        terminate() { finish() },
        collected: {
          stdout: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
          stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
        },
      }
    },
  }
  const cancelRegistry = new ServerRegistry({
    config: Config({ commandTimeoutSecs: 5, servers: [local] }),
    subprocess: () => cancelSubprocess,
  })
  setTimeout(() => midFlight.abort(), 15)
  await assert.rejects(
    () => cancelRegistry.serviceStatus('lab-a', midFlight.signal),
    (error) => error instanceof Error && error.name === 'AbortError',
  )
})

test('permission denied spawn errors and stderr map to PERMISSION_DENIED with redaction', async () => {
  const eaccesSubprocess = {
    async resolveExecutable() {
      const error = Object.assign(new Error('EACCES: permission denied Bearer secret-token'), { code: 'EACCES' })
      throw error
    },
    spawn() { assert.fail('spawn must not run after resolveExecutable fails') },
  }
  const { registry: reg1 } = setup([local], eaccesSubprocess)
  const r1 = await reg1.serviceStatus('lab-a', signal)
  assert.equal(r1.success, false)
  assert.equal(r1.error.code, 'PERMISSION_DENIED')
  assert.equal(r1.error.message.includes('secret-token'), false)

  const stderrDenied = {
    async resolveExecutable(name) { return name },
    spawn() {
      return {
        done: Promise.resolve({ exitCode: 126 }),
        terminate() {},
        collected: {
          stdout: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
          stderr: { readFrom: () => ({ text: 'open /etc/fast-https/cert: permission denied Bearer secret-2', nextOffset: 0, lossy: false }) },
        },
      }
    },
  }
  const { registry: reg2 } = setup([local], stderrDenied)
  const r2 = await reg2.configTest('lab-a', signal)
  assert.equal(r2.success, false)
  assert.equal(r2.error.code, 'PERMISSION_DENIED')
  assert.equal(r2.error.message.includes('secret-2'), false)
})

test('nonzero exit with structured CLI JSON error preserves server error code', async () => {
  const configInvalidSubprocess = {
    async resolveExecutable(name) { return name },
    spawn() {
      return {
        done: Promise.resolve({ exitCode: 5 }),
        terminate() {},
        collected: {
          stdout: {
            readFrom: () => ({
              text: JSON.stringify({
                ok: false,
                command: 'config.validate',
                request_id: null,
                error: { code: 'CONFIG_INVALID', message: 'fixture invalid config' },
              }),
              nextOffset: 0,
              lossy: false,
            }),
          },
          stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
        },
      }
    },
  }
  const { registry } = setup([local], configInvalidSubprocess)
  const result = await registry.configTest('lab-a', signal)
  assert.equal(result.success, false)
  assert.equal(result.error.code, 'CONFIG_INVALID')
  assert.match(result.error.message, /fixture invalid config/)
})

test('abort during resolveExecutable and abort racing timeout both propagate AbortError cleanly', { timeout: 5000 }, async () => {
  const resolveController = new AbortController()
  let spawned = 0
  const slowResolve = {
    async resolveExecutable(name) {
      await new Promise((resolve) => setTimeout(resolve, 15))
      return name
    },
    spawn() {
      spawned += 1
      assert.fail('spawn must not run when signal aborted during resolveExecutable')
    },
  }
  const { registry: regResolve } = setup([local], slowResolve)
  setTimeout(() => resolveController.abort('caller cancelled'), 5)
  await assert.rejects(
    () => regResolve.probe('lab-a', resolveController.signal),
    (error) => error instanceof Error && error.name === 'AbortError',
  )
  assert.equal(spawned, 0)

  const raceController = new AbortController()
  let terminateCalls = 0
  const raceSubprocess = {
    async resolveExecutable(name) { return name },
    spawn({ signal: spawnSignal }) {
      let finish = () => {}
      const done = new Promise((resolve) => {
        finish = () => resolve({ exitCode: null, signal: 'SIGTERM' })
      })
      spawnSignal?.addEventListener('abort', () => setTimeout(finish, 30), { once: true })
      return {
        done,
        terminate() { terminateCalls += 1 },
        collected: {
          stdout: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
          stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
        },
      }
    },
  }
  const regRace = new ServerRegistry({
    config: Config({ commandTimeoutSecs: 0.02, servers: [local] }),
    subprocess: () => raceSubprocess,
  })
  setTimeout(() => raceController.abort(), 5)
  await assert.rejects(
    () => regRace.serviceStatus('lab-a', raceController.signal),
    (error) => error instanceof Error && error.name === 'AbortError' && error.hostResponded === true,
  )
  assert.equal(terminateCalls, 1)
})

test('spawnCollected bounds wait when a timed-out child never settles', async () => {
  const { spawnCollected } = await import('../lib/cli/spawn.js')
  let terminateCalls = 0
  const stuckSubprocess = {
    spawn() {
      return {
        done: new Promise(() => {}),
        terminate() { terminateCalls += 1 },
        collected: {
          stdout: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
          stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
        },
      }
    },
  }
  const res = await spawnCollected({
    subprocess: stuckSubprocess,
    argv: ['fast-https', 'service', 'status', '--json'],
    cwd: process.cwd(),
    signal,
    maxReadBytes: 4096,
    timeoutSecs: 0.015,
    graceMs: 20,
  })
  assert.equal(res.timedOut, true)
  assert.equal(res.exitCode, -1)
  assert.equal(terminateCalls, 1)
})

test('truncated stdout, missing executable (ENOENT), local "not known" text, and tool rendering stay accurate and redacted', async () => {
  const truncatedSubprocess = {
    async resolveExecutable(name) { return name },
    spawn() {
      return {
        done: Promise.resolve({ exitCode: 0 }),
        terminate() {},
        collected: {
          stdout: { readFrom: () => ({ text: JSON.stringify({ ok: true, data: { status: 'running' } }), nextOffset: 999999, lossy: true }) },
          stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
        },
      }
    },
  }
  const { registry: regTrunc } = setup([local], truncatedSubprocess)
  const truncRes = await regTrunc.serviceStatus('lab-a', signal)
  assert.equal(truncRes.success, false)
  assert.equal(truncRes.error.code, 'INVALID_ARGUMENT')
  assert.match(truncRes.error.message, /truncated/i)

  const missingBinSubprocess = {
    async resolveExecutable() {
      const error = Object.assign(new Error('ENOENT: not found token=secret-val'), { code: 'ENOENT' })
      throw error
    },
    spawn() { assert.fail('spawn must not run when executable is missing') },
  }
  const { registry: regMissing } = setup([local], missingBinSubprocess)
  const missingRes = await regMissing.probe('lab-a', signal)
  assert.equal(missingRes.success, false)
  assert.equal(missingRes.error.code, 'CLI_NOT_FOUND')
  assert.equal(missingRes.error.message.includes('secret-val'), false)

  const localNotKnownSubprocess = {
    async resolveExecutable(name) { return name },
    spawn() {
      return {
        done: Promise.resolve({ exitCode: 9 }),
        terminate() {},
        collected: {
          stdout: {
            readFrom: () => ({
              text: JSON.stringify({
                ok: false,
                error: { code: 'NOT_FOUND', message: 'domain demo.local is not known' },
              }),
              nextOffset: 0,
              lossy: false,
            }),
          },
          stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
        },
      }
    },
  }
  const { registry: regLocal } = setup([local], localNotKnownSubprocess)
  const localRes = await regLocal.certCheck('lab-a', 'demo.local', signal)
  assert.equal(localRes.success, false)
  assert.equal(localRes.error.code, 'NOT_FOUND')

  const { registerTools } = await import('../lib/tools.js')
  const registered = new Map()
  registerTools({ register(def) { registered.set(def.name, def); return () => registered.delete(def.name) } }, regLocal)
  const tool = registered.get('fast_https_service')
  const okRendered = tool.output.render({ action: 'status', server: 'lab-a' }, {
    success: true, server_id: 'lab-a', data: { status: 'stopped' }, untrusted: true,
  })
  assert.match(okRendered[0].text, /\[untrusted data\]/)
  assert.match(okRendered[0].text, /server: lab-a/)
  const errRendered = tool.output.render({ action: 'status', server: 'lab-a' }, {
    success: false, server_id: 'lab-a', error: { code: 'CONFIG_INVALID', message: 'bad' }, untrusted: true,
  })
  assert.match(errRendered[0].text, /\[untrusted data\]/)
  assert.match(errRendered[0].text, /lab-a: CONFIG_INVALID/)
})

test('R01 redaction covers structured naming variants, nested arrays, quoted values with spaces, headers, and keeps business fields', async () => {
  const { redactText, redactValue, isSensitiveKey } = await import('../lib/cli/redact.js')

  for (const key of ['api_key', 'apiKey', 'API_KEY', 'x-api-key', 'userPassword', 'passphrase', 'privateKey', 'ssl_certificate_key', 'accessToken', 'refresh_token', 'setCookie', 'cookie', 'Authorization', 'proxyAuthorization', 'clientSecret', 'credentials']) {
    assert.equal(isSensitiveKey(key), true, `expected ${key} to be sensitive`)
  }
  for (const safe of ['public_key', 'key_size', 'cwd', 'cli_version', 'server_version', 'status', 'server_name', 'listen', 'host', 'valid']) {
    assert.equal(isSensitiveKey(safe), false, `expected ${safe} to remain intact`)
  }

  const structured = {
    host: 'lab.example',
    cli_version: 'V1.7.1',
    public_key: 'ssh-ed25519-pub-demo',
    api_key: 'demo-api-key-1',
    apiKey: 'demo-api-key-2',
    nested: {
      clientSecret: 'demo-nested-secret',
      keep: 'visible',
      items: [
        { userPassword: 'demo pass with spaces', token: 'demo-tok', name: 'site-1' },
        'password="my secret with spaces" keep=yes',
        "passphrase='single quoted secret' ok=1",
        'Cookie: sid=demo-cookie-1; uid=demo-cookie-2',
      ],
    },
  }
  const cleaned = redactValue(structured)
  assert.equal(cleaned.redacted, true)
  const serialized = JSON.stringify(cleaned.value)
  for (const leaked of ['demo-api-key-1', 'demo-api-key-2', 'demo-nested-secret', 'demo pass with spaces', 'demo-tok', 'my secret with spaces', 'single quoted secret', 'demo-cookie-1', 'demo-cookie-2']) {
    assert.equal(serialized.includes(leaked), false, `secret leaked: ${leaked}`)
  }
  assert.equal(cleaned.value.host, 'lab.example')
  assert.equal(cleaned.value.public_key, 'ssh-ed25519-pub-demo')
  assert.equal(cleaned.value.nested.keep, 'visible')
  assert.equal(cleaned.value.nested.items[0].name, 'site-1')
  assert.match(cleaned.value.nested.items[1], /keep=yes/)

  // Conservative handling: unclosed quote, unclosed PEM, circular ref, and throwing getter
  const unclosed = redactText('password="unclosed secret tail\n-----BEGIN PRIVATE KEY-----\nRAWTRUNCATEDKEY')
  assert.equal(unclosed.redacted, true)
  assert.equal(unclosed.text.includes('unclosed secret tail'), false)
  assert.equal(unclosed.text.includes('RAWTRUNCATEDKEY'), false)

  const cyclic = { host: 'ok' }
  cyclic.self = cyclic
  Object.defineProperty(cyclic, 'broken', { enumerable: true, get() { throw new Error('getter boom') } })
  const cyclicResult = redactValue(cyclic)
  assert.equal(cyclicResult.redacted, true)
  assert.equal(cyclicResult.value.self, '[circular]')
  assert.equal(cyclicResult.value.broken, '[redacted unreadable value]')

  // Consistent protection across tool output, warnings, and rendered text
  const leakySubprocess = {
    async resolveExecutable(name) { return name },
    spawn() {
      return {
        done: Promise.resolve({ exitCode: 0 }),
        terminate() {},
        collected: {
          stdout: {
            readFrom: () => ({
              text: JSON.stringify({
                ok: true,
                command: 'service.status',
                data: { status: 'stopped', apiKey: 'leak-in-data', note: 'password="leak in note"' },
                warnings: ['Authorization: Basic bGVhay1pbi13YXJu', 'api_key="leak in warn"'],
              }),
              nextOffset: 0,
              lossy: false,
            }),
          },
          stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
        },
      }
    },
  }
  const { registry } = setup([local], leakySubprocess)
  const { registerTools } = await import('../lib/tools.js')
  const tools = new Map()
  registerTools({ register(def) { tools.set(def.name, def); return () => tools.delete(def.name) } }, registry)
  const svcTool = tools.get('fast_https_service')
  const toolVal = await svcTool.execute({ action: 'status', server: 'lab-a' }, { signal })
  const rendered = svcTool.output.render({ action: 'status', server: 'lab-a' }, toolVal)[0].text
  for (const leaked of ['leak-in-data', 'leak in note', 'bGVhay1pbi13YXJu', 'leak in warn']) {
    assert.equal(JSON.stringify(toolVal).includes(leaked), false)
    assert.equal(rendered.includes(leaked), false)
  }
})

test('R02 abort bounds wait when host never settles, handles reject, and ignores late host settlement', { timeout: 5000 }, async () => {
  const { spawnCollected } = await import('../lib/cli/spawn.js')

  // 1. User abort while handle.done never settles -> bounded AbortError with hostResponded=false
  const stuckCtrl = new AbortController()
  let stuckTerminate = 0
  const stuckSubprocess = {
    spawn() {
      return {
        done: new Promise(() => {}),
        terminate() { stuckTerminate += 1 },
        collected: {
          stdout: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
          stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
        },
      }
    },
  }
  setTimeout(() => stuckCtrl.abort(), 10)
  await assert.rejects(
    () => spawnCollected({
      subprocess: stuckSubprocess,
      argv: ['fast-https', 'service', 'status', '--json'],
      cwd: process.cwd(),
      signal: stuckCtrl.signal,
      maxReadBytes: 4096,
      timeoutSecs: 5,
      graceMs: 20,
    }),
    (error) => error instanceof Error
      && error.name === 'AbortError'
      && error.hostResponded === false
      && /without confirmed process exit/i.test(error.message),
  )
  assert.equal(stuckTerminate, 1)

  // 2. User abort where handle.done rejects -> propagates AbortError with hostResponded=true
  const rejectCtrl = new AbortController()
  const rejectSubprocess = {
    spawn({ signal: spawnSignal }) {
      let fail = () => {}
      const done = new Promise((_, reject) => { fail = reject })
      spawnSignal?.addEventListener('abort', () => fail(new Error('killed by signal')), { once: true })
      return {
        done,
        terminate() {},
        collected: {
          stdout: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
          stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
        },
      }
    },
  }
  setTimeout(() => rejectCtrl.abort(), 10)
  await assert.rejects(
    () => spawnCollected({
      subprocess: rejectSubprocess,
      argv: ['fast-https', 'service', 'status', '--json'],
      cwd: process.cwd(),
      signal: rejectCtrl.signal,
      maxReadBytes: 4096,
      timeoutSecs: 5,
      graceMs: 20,
    }),
    (error) => error instanceof Error && error.name === 'AbortError' && error.hostResponded === true,
  )

  // 3. User abort where host settles late (resolve or reject) after bounded fallback -> no unhandled rejection
  const lateCtrl = new AbortController()
  let rejectLate = () => {}
  const lateSubprocess = {
    spawn() {
      const done = new Promise((_, reject) => { rejectLate = reject })
      return {
        done,
        terminate() {},
        collected: {
          stdout: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
          stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
        },
      }
    },
  }
  setTimeout(() => lateCtrl.abort(), 5)
  setTimeout(() => rejectLate(new Error('late host failure')), 80)
  await assert.rejects(
    () => spawnCollected({
      subprocess: lateSubprocess,
      argv: ['fast-https', 'service', 'status', '--json'],
      cwd: process.cwd(),
      signal: lateCtrl.signal,
      maxReadBytes: 4096,
      timeoutSecs: 5,
      graceMs: 15,
    }),
    (error) => error instanceof Error && error.name === 'AbortError' && error.hostResponded === false,
  )
  await new Promise((resolve) => setTimeout(resolve, 60))
})

test('R03 timeout stays OPERATION_TIMEOUT when terminate throws, handle.done rejects, or abort arrives later', { timeout: 5000 }, async () => {
  // 1. Timeout triggers terminate(), which throws, and handle.done rejects with generic Error -> OPERATION_TIMEOUT, no retry
  let calls = 0
  let terminateCalls = 0
  const rejectOnTimeout = {
    async resolveExecutable(name) { return name },
    spawn() {
      calls += 1
      let fail = () => {}
      const done = new Promise((_, reject) => { fail = reject })
      return {
        done,
        terminate() {
          terminateCalls += 1
          setTimeout(() => fail(new Error('transport terminated abruptly')), 5)
          throw new Error('terminate failed')
        },
        collected: {
          stdout: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
          stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
        },
      }
    },
  }
  const reg = new ServerRegistry({
    config: Config({ commandTimeoutSecs: 0.015, servers: [local] }),
    subprocess: () => rejectOnTimeout,
  })
  const res = await reg.serviceStatus('lab-a', signal)
  assert.equal(res.success, false)
  assert.equal(res.error.code, 'OPERATION_TIMEOUT')
  assert.equal(calls, 1)
  assert.equal(terminateCalls, 1)

  // 2. Timeout triggers first, then caller aborts while waiting for exit -> first cause (timeout) wins
  const lateAbort = new AbortController()
  const timeoutThenAbort = {
    async resolveExecutable(name) { return name },
    spawn() {
      let finish = () => {}
      const done = new Promise((resolve) => { finish = () => resolve({ exitCode: null, signal: 'SIGKILL' }) })
      return {
        done,
        terminate() {
          setTimeout(() => lateAbort.abort(), 5)
          setTimeout(finish, 20)
        },
        collected: {
          stdout: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
          stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
        },
      }
    },
  }
  const reg2 = new ServerRegistry({
    config: Config({ commandTimeoutSecs: 0.015, servers: [local] }),
    subprocess: () => timeoutThenAbort,
  })
  const res2 = await reg2.serviceStatus('lab-a', lateAbort.signal)
  assert.equal(res2.success, false)
  assert.equal(res2.error.code, 'OPERATION_TIMEOUT')
})

test('R04 SSH target preserves valid JSON containing "not known" and still catches real host key failures', async () => {
  // 1. Valid ok:true JSON containing "not known" -> success, NOT CONNECTION_FAILED
  const okNotKnown = {
    async resolveExecutable(name) { return name },
    spawn() {
      return {
        done: Promise.resolve({ exitCode: 0 }),
        terminate() {},
        collected: {
          stdout: {
            readFrom: () => ({
              text: JSON.stringify({
                ok: true,
                command: 'service.status',
                data: { status: 'stopped', note: 'peer state is not known yet' },
                warnings: [],
              }),
              nextOffset: 0,
              lossy: false,
            }),
          },
          stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
        },
      }
    },
  }
  const { registry: regOk } = setup([remote], okNotKnown)
  const okRes = await regOk.serviceStatus('lab-b', signal)
  assert.equal(okRes.success, true)
  assert.equal(okRes.data.note, 'peer state is not known yet')

  // 2. Valid ok:false business JSON containing "not known" -> preserves business error code
  const errNotKnown = {
    async resolveExecutable(name) { return name },
    spawn() {
      return {
        done: Promise.resolve({ exitCode: 9 }),
        terminate() {},
        collected: {
          stdout: {
            readFrom: () => ({
              text: JSON.stringify({
                ok: false,
                command: 'cert.check',
                error: { code: 'NOT_FOUND', message: 'domain demo.org is not known' },
              }),
              nextOffset: 0,
              lossy: false,
            }),
          },
          stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
        },
      }
    },
  }
  const { registry: regBizErr } = setup([remote], errNotKnown)
  const bizRes = await regBizErr.certCheck('lab-b', 'demo.org', signal)
  assert.equal(bizRes.success, false)
  assert.equal(bizRes.error.code, 'NOT_FOUND')

  // 3. Real OpenSSH host key verification failure (exit 255 + stderr) -> CONNECTION_FAILED
  const hostKeyFail = {
    calls: [],
    async resolveExecutable(name) { return name },
    spawn({ argv }) {
      this.calls.push(argv)
      return {
        done: Promise.resolve({ exitCode: 255 }),
        terminate() {},
        collected: {
          stdout: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
          stderr: { readFrom: () => ({ text: 'REMOTE HOST IDENTIFICATION HAS CHANGED!\nHost key verification failed.\n', nextOffset: 0, lossy: false }) },
        },
      }
    },
  }
  const { registry: regHostKey } = setup([remote], hostKeyFail)
  const hkRes = await regHostKey.serviceStatus('lab-b', signal)
  assert.equal(hkRes.success, false)
  assert.equal(hkRes.error.code, 'CONNECTION_FAILED')
  assert.ok(hostKeyFail.calls[0].includes('StrictHostKeyChecking=yes'))
})

test('R05 truncated stderr never leaks raw tail while preserving error classification and complete JSON stdout', async () => {
  // 1. Truncated stderr with permission denied + simulated split secret -> PERMISSION_DENIED with fixed safe message
  const truncDenied = {
    async resolveExecutable(name) { return name },
    spawn() {
      return {
        done: Promise.resolve({ exitCode: 126 }),
        terminate() {},
        collected: {
          stdout: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
          stderr: { readFrom: () => ({ text: 'SPLIT_SECRET_TAIL_98765 permission denied', nextOffset: 999999, lossy: true }) },
        },
      }
    },
  }
  const { registry: regDenied } = setup([local], truncDenied)
  const deniedRes = await regDenied.configTest('lab-a', signal)
  assert.equal(deniedRes.success, false)
  assert.equal(deniedRes.error.code, 'PERMISSION_DENIED')
  assert.equal(deniedRes.error.message.includes('SPLIT_SECRET_TAIL_98765'), false)
  assert.match(deniedRes.error.message, /truncated and omitted/i)

  // 2. Truncated stderr with generic non-JSON failure + split secret -> INVALID_ARGUMENT with fixed safe message
  const truncGeneric = {
    async resolveExecutable(name) { return name },
    spawn() {
      return {
        done: Promise.resolve({ exitCode: 2 }),
        terminate() {},
        collected: {
          stdout: { readFrom: () => ({ text: 'not json', nextOffset: 8, lossy: false }) },
          stderr: { readFrom: () => ({ text: 'UNPREFIXED_KEY_FRAGMENT_54321 crash', nextOffset: 999999, lossy: true }) },
        },
      }
    },
  }
  const { registry: regGeneric } = setup([local], truncGeneric)
  const genericRes = await regGeneric.configTest('lab-a', signal)
  assert.equal(genericRes.success, false)
  assert.equal(genericRes.error.code, 'INVALID_ARGUMENT')
  assert.equal(genericRes.error.message.includes('UNPREFIXED_KEY_FRAGMENT_54321'), false)
  assert.match(genericRes.error.message, /truncated and omitted/i)

  // 3. Truncated stderr alongside valid complete JSON stdout -> valid business response preserved
  const truncStderrValidStdout = {
    async resolveExecutable(name) { return name },
    spawn() {
      return {
        done: Promise.resolve({ exitCode: 0 }),
        terminate() {},
        collected: {
          stdout: {
            readFrom: () => ({
              text: JSON.stringify({ ok: true, command: 'service.status', data: { status: 'running' }, warnings: [] }),
              nextOffset: 80,
              lossy: false,
            }),
          },
          stderr: { readFrom: () => ({ text: 'SPLIT_SECRET_IGNORED_000', nextOffset: 999999, lossy: true }) },
        },
      }
    },
  }
  const { registry: regValid } = setup([local], truncStderrValidStdout)
  const validRes = await regValid.serviceStatus('lab-a', signal)
  assert.equal(validRes.success, true)
  assert.equal(validRes.data.status, 'running')
  assert.equal(JSON.stringify(validRes).includes('SPLIT_SECRET_IGNORED_000'), false)
})

test('R01-A043 ServerRegistry.configShow redacts unseparated/suffixed keys, multiline quoted values, warnings, and errors while preserving business fields', async () => {
  const { registerTools } = await import('../lib/tools.js')
  const synthetic = {
    priv1: 'SYNTH_PRIVKEY_001',
    priv2: 'SYNTH_PRIVKEY_PEM_002',
    priv3: 'SYNTH_PRIVKEY_CAMEL_003',
    api1: 'SYNTH_APIKEY_004',
    tok1: 'SYNTH_ACCESSTOKEN_005',
    tok2: 'SYNTH_REFRESHTOKEN_006',
    sec1: 'SYNTH_CLIENTSECRET_007',
    pwd1: 'SYNTH_USERPASSWORD_008',
    multiline: 'SYNTH_MULTILINE_LINE2_009',
    warnSecret: 'SYNTH_WARN_LINE2_010',
    errSecret: 'SYNTH_ERR_LINE2_011',
    cookie1: 'SYNTH_COOKIE_012',
    cred1: 'SYNTH_CREDENTIAL_013',
    unclosedMulti: 'SYNTH_UNCLOSED_LINE2_014',
    auth1: 'SYNTH_AUTH_015',
    setCookie1: 'SYNTH_SETCOOKIE_016',
    clientSec2: 'SYNTH_CLIENT_SECRET_017',
    privKey2: 'SYNTH_PRIVATE_KEY_018',
    pwd2: 'SYNTH_PASSWORD_019',
  }

  const configShowSubprocess = {
    async resolveExecutable(name) { return name },
    spawn() {
      return {
        done: Promise.resolve({ exitCode: 0 }),
        terminate() {},
        collected: {
          stdout: {
            readFrom: () => ({
              text: JSON.stringify({
                ok: true,
                command: 'config.show',
                data: {
                  status: 'active',
                  server_name: 'lab.example',
                  cli_version: 'V1.7.1',
                  server_version: 'V1.7.1',
                  public_key: 'pub-demo-visible',
                  key_size: 2048,
                  cwd: '/srv/demo',
                  valid: true,
                  privatekey: synthetic.priv1,
                  private_key: synthetic.privKey2,
                  private_key_pem: synthetic.priv2,
                  privateKeyPem: synthetic.priv3,
                  apikey: synthetic.api1,
                  accesstoken: synthetic.tok1,
                  refreshtoken: synthetic.tok2,
                  clientsecret: synthetic.sec1,
                  client_secret: synthetic.clientSec2,
                  userpassword: synthetic.pwd1,
                  password: synthetic.pwd2,
                  authorization: synthetic.auth1,
                  cookie: synthetic.cookie1,
                  setCookie: synthetic.setCookie1,
                  credential: synthetic.cred1,
                  nested: {
                    items: [
                      {
                        server_name: 'nested.example',
                        privatekey: synthetic.priv1,
                        note: `error: password="demo\n${synthetic.multiline}" keep=ok`,
                        truncated: `password="demo\n${synthetic.unclosedMulti}`,
                      },
                    ],
                  },
                },
                warnings: [
                  `upstream hint: password="first\n${synthetic.warnSecret}"`,
                ],
              }),
              nextOffset: 0,
              lossy: false,
            }),
          },
          stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
        },
      }
    },
  }

  const { registry } = setup([local], configShowSubprocess)
  const result = await registry.configShow('lab-a', signal)
  assert.equal(result.success, true)
  assert.equal(result.data.public_key, 'pub-demo-visible')
  assert.equal(result.data.key_size, 2048)
  assert.equal(result.data.status, 'active')
  assert.equal(result.data.server_name, 'lab.example')
  assert.equal(result.data.cli_version, 'V1.7.1')
  assert.equal(result.data.server_version, 'V1.7.1')
  assert.equal(result.data.cwd, '/srv/demo')
  assert.equal(result.data.valid, true)
  assert.equal(result.data.nested.items[0].server_name, 'nested.example')
  assert.match(result.data.nested.items[0].note, /keep=ok/)

  const tools = new Map()
  registerTools({ register(def) { tools.set(def.name, def); return () => tools.delete(def.name) } }, registry)
  const cfgTool = tools.get('fast_https_config')
  const toolRes = await cfgTool.execute({ action: 'show', server: 'lab-a' }, { signal })
  const rendered = cfgTool.output.render({ action: 'show', server: 'lab-a' }, toolRes)[0].text
  const allSerialized = JSON.stringify(result) + '\n' + JSON.stringify(toolRes) + '\n' + rendered

  for (const [label, marker] of Object.entries(synthetic)) {
    if (label === 'errSecret') continue
    assert.equal(allSerialized.includes(marker), false, `synthetic secret leaked (${label}: ${marker})`)
  }

  // Also verify error.message multiline secret redaction through ServerRegistry + tool render
  const errSubprocess = {
    async resolveExecutable(name) { return name },
    spawn() {
      return {
        done: Promise.resolve({ exitCode: 5 }),
        terminate() {},
        collected: {
          stdout: {
            readFrom: () => ({
              text: JSON.stringify({
                ok: false,
                command: 'config.validate',
                error: {
                  code: 'CONFIG_INVALID',
                  message: `bad block password="line1\n${synthetic.errSecret}"`,
                },
              }),
              nextOffset: 0,
              lossy: false,
            }),
          },
          stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
        },
      }
    },
  }
  const { registry: errReg } = setup([local], errSubprocess)
  const errTools = new Map()
  registerTools({ register(def) { errTools.set(def.name, def); return () => errTools.delete(def.name) } }, errReg)
  const errToolRes = await errTools.get('fast_https_config').execute({ action: 'test', server: 'lab-a' }, { signal })
  const errRendered = errTools.get('fast_https_config').output.render({ action: 'test', server: 'lab-a' }, errToolRes)[0].text
  assert.equal(errToolRes.success, false)
  assert.equal(errToolRes.error.code, 'CONFIG_INVALID')
  assert.equal(JSON.stringify(errToolRes).includes(synthetic.errSecret), false)
  assert.equal(errRendered.includes(synthetic.errSecret), false)
})

test('R04-A043 SSH mode preserves CONFIG_INVALID (exit 5) and NOT_FOUND (exit 9) even when stderr says Name or service not known, and maps exit 255 host key failure to CONNECTION_FAILED', async () => {
  // Scenario A: mode=ssh, exitCode=5, valid ok:false CONFIG_INVALID, stderr has "lookup: Name or service not known"
  const scenarioA = {
    async resolveExecutable(name) { return name },
    spawn() {
      return {
        done: Promise.resolve({ exitCode: 5 }),
        terminate() {},
        collected: {
          stdout: {
            readFrom: () => ({
              text: JSON.stringify({
                ok: false,
                command: 'config.validate',
                error: { code: 'CONFIG_INVALID', message: 'upstream host lookup failed' },
              }),
              nextOffset: 0,
              lossy: false,
            }),
          },
          stderr: { readFrom: () => ({ text: 'lookup: Name or service not known\n', nextOffset: 0, lossy: false }) },
        },
      }
    },
  }
  const { registry: regA } = setup([remote], scenarioA)
  const resA = await regA.configTest('lab-b', signal)
  assert.equal(resA.success, false)
  assert.equal(resA.error.code, 'CONFIG_INVALID')

  // Scenario B: mode=ssh, exitCode=9, valid ok:false NOT_FOUND, stderr has "lookup: Name or service not known"
  const scenarioB = {
    async resolveExecutable(name) { return name },
    spawn() {
      return {
        done: Promise.resolve({ exitCode: 9 }),
        terminate() {},
        collected: {
          stdout: {
            readFrom: () => ({
              text: JSON.stringify({
                ok: false,
                command: 'cert.check',
                error: { code: 'NOT_FOUND', message: 'domain not found in config' },
              }),
              nextOffset: 0,
              lossy: false,
            }),
          },
          stderr: { readFrom: () => ({ text: 'lookup: Name or service not known\n', nextOffset: 0, lossy: false }) },
        },
      }
    },
  }
  const { registry: regB } = setup([remote], scenarioB)
  const resB = await regB.certCheck('lab-b', 'demo.example', signal)
  assert.equal(resB.success, false)
  assert.equal(resB.error.code, 'NOT_FOUND')

  // Scenario C: mode=ssh, exitCode=255, empty stdout, stderr="Host key verification failed."
  const scenarioC = {
    calls: [],
    async resolveExecutable(name) { return name },
    spawn({ argv }) {
      this.calls.push(argv)
      return {
        done: Promise.resolve({ exitCode: 255 }),
        terminate() {},
        collected: {
          stdout: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
          stderr: { readFrom: () => ({ text: 'Host key verification failed.\n', nextOffset: 0, lossy: false }) },
        },
      }
    },
  }
  const { registry: regC } = setup([remote], scenarioC)
  const resC = await regC.serviceStatus('lab-b', signal)
  assert.equal(resC.success, false)
  assert.equal(resC.error.code, 'CONNECTION_FAILED')
  assert.ok(scenarioC.calls[0].includes('StrictHostKeyChecking=yes'))
})
