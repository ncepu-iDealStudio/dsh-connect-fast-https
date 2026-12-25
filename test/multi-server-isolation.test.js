/**
 * Multi-server target selection and permission isolation regression tests.
 *
 * Exercises the real plugin registration entry (`apply`), tool `execute`, and
 * `output.render`, as well as `ServerRegistry` concurrency and isolation.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { toolErrorMessage } from '@deepseek-ai/dsh-tools/pipeline'
import { apply, Config } from '../index.js'
import { OperationRefusedError, ServerRegistry } from '../lib/service.js'

const signal = new AbortController().signal

/** Pull remote argv out of an ssh command line. */
function unquoteRemote(argv) {
  const mark = argv.indexOf('--')
  return argv.slice(mark + 2).map((arg) => {
    if (arg.startsWith("'") && arg.endsWith("'")) return arg.slice(1, -1).replaceAll("'\\''", "'")
    return arg
  })
}

/** Extract `user@host` from an ssh command line. */
function sshDestination(argv) {
  const mark = argv.indexOf('--')
  return mark >= 0 ? argv[mark + 1] : ''
}

/**
 * Create a programmable subprocess stub that tracks both `resolveExecutable`
 * and `spawn` calls and can return server-specific payloads or delayed results.
 *
 * @param {(ctx: { argv: string[], mode: 'local' | 'ssh', target: string, remoteArgv: string[] }) => Promise<{ stdout?: string, stderr?: string, exitCode?: number }> | { stdout?: string, stderr?: string, exitCode?: number }} [handler]
 */
function createTrackingSubprocess(handler) {
  /** @type {string[]} */
  const resolvedExecutables = []
  /** @type {string[][]} */
  const spawnCalls = []

  const defaultHandler = ({ target, remoteArgv }) => {
    const joined = remoteArgv.slice(1).join(' ')
    const tag = target
    if (joined.startsWith('service version')) {
      return {
        stdout: JSON.stringify({
          ok: true,
          command: 'service.version',
          request_id: null,
          data: { cli_version: 'V1.7.1', server_version: `srv-${tag}` },
          warnings: [],
        }),
        exitCode: 0,
      }
    }
    if (joined.startsWith('config path')) {
      return {
        stdout: JSON.stringify({
          config: `/etc/${tag}/fast-https.json`,
          cert: `/etc/${tag}/cert`,
          log: `/var/log/${tag}`,
          pid: `/run/${tag}/fast-https.pid`,
          root_crt: `/etc/${tag}/root.crt`,
          state: `/var/lib/${tag}/state.json`,
        }),
        exitCode: 0,
      }
    }
    if (joined.startsWith('service status')) {
      return {
        stdout: JSON.stringify({
          ok: true,
          command: 'service.status',
          request_id: null,
          data: { status: 'running', source: tag, observed_at: '2026-12-26T00:00:00Z', ports: [443] },
        }),
        exitCode: 0,
      }
    }
    if (joined.startsWith('config show')) {
      return {
        stdout: JSON.stringify({
          ok: true,
          command: 'config.show',
          request_id: null,
          data: { server_tag: tag, http: { listen: 443 } },
        }),
        exitCode: 0,
      }
    }
    if (joined.startsWith('config validate')) {
      return {
        stdout: JSON.stringify({
          ok: true,
          command: 'config.validate',
          request_id: null,
          data: { valid: true, server_tag: tag },
        }),
        exitCode: 0,
      }
    }
    if (joined.startsWith('site list')) {
      return {
        stdout: JSON.stringify({
          ok: true,
          command: 'site.list',
          request_id: null,
          data: { sites: [{ host: `${tag}.example.org`, enabled: true }] },
        }),
        exitCode: 0,
      }
    }
    if (joined.startsWith('site show')) {
      return {
        stdout: JSON.stringify({
          ok: true,
          command: 'site.show',
          request_id: null,
          data: { host: remoteArgv[3], server_tag: tag, enabled: true },
        }),
        exitCode: 0,
      }
    }
    if (joined.startsWith('cert list')) {
      return {
        stdout: JSON.stringify({
          ok: true,
          command: 'cert.list',
          request_id: null,
          data: { certs: [{ domain: `${tag}.example.org` }] },
        }),
        exitCode: 0,
      }
    }
    if (joined.startsWith('cert check')) {
      return {
        stdout: JSON.stringify({
          ok: true,
          command: 'cert.check',
          request_id: null,
          data: { domain: remoteArgv[4], server_tag: tag, matches: true },
        }),
        exitCode: 0,
      }
    }
    if (joined.startsWith('runtime status')) {
      return {
        stdout: JSON.stringify({
          ok: true,
          command: 'runtime.status',
          request_id: null,
          data: { active_connections: 7, server_tag: tag },
        }),
        exitCode: 0,
      }
    }
    return {
      stdout: JSON.stringify({ ok: false, error: { code: 'UNKNOWN_OPERATION', message: joined } }),
      exitCode: 1,
    }
  }

  return {
    resolvedExecutables,
    spawnCalls,
    async resolveExecutable(name) {
      resolvedExecutables.push(name)
      return name
    },
    spawn({ argv }) {
      spawnCalls.push([...argv])
      const mode = argv[0] === 'ssh' ? 'ssh' : 'local'
      const remoteArgv = mode === 'ssh' ? unquoteRemote(argv) : [...argv]
      const target = mode === 'ssh' ? sshDestination(argv) : argv[0]
      let outStdout = ''
      let outStderr = ''
      const done = Promise.resolve()
        .then(() => (handler ? handler({ argv, mode, target, remoteArgv, defaultHandler }) : defaultHandler({ argv, mode, target, remoteArgv })))
        .then((res) => {
          outStdout = res.stdout ?? ''
          outStderr = res.stderr ?? ''
          return { exitCode: res.exitCode ?? 0 }
        })
      return {
        done,
        terminate() {},
        collected: {
          stdout: { readFrom: () => ({ text: outStdout, nextOffset: outStdout.length, lossy: false }) },
          stderr: { readFrom: () => ({ text: outStderr, nextOffset: outStderr.length, lossy: false }) },
        },
      }
    },
  }
}

/** Mount the real plugin entry on a stub Cordis context. */
function mountPlugin(configInput, subprocess = createTrackingSubprocess()) {
  const registered = new Map()
  const effects = []
  let fsRequests = 0
  let credentialRequests = 0
  const ctx = {
    registered,
    subprocess,
    get fsRequests() { return fsRequests },
    get credentialRequests() { return credentialRequests },
    tools: {
      register(definition) {
        registered.set(definition.name, definition)
        return () => registered.delete(definition.name)
      },
    },
    effect(factory) {
      effects.push(factory())
    },
    get(service) {
      if (service === 'subprocess') return subprocess
      if (service === 'fs') {
        fsRequests += 1
        assert.fail('filesystem service must not be requested')
      }
      if (service === 'credentials') {
        credentialRequests += 1
        assert.fail('credentials service must not be requested')
      }
      return undefined
    },
    logger() {
      return { info() {}, warn() {}, error() {} }
    },
    teardown() {
      for (const dispose of effects) if (typeof dispose === 'function') dispose()
    },
  }
  apply(ctx, Config(configInput))
  return ctx
}

const THREE_SERVERS = {
  defaultServer: 'lab-a',
  servers: [
    {
      id: 'lab-a',
      label: 'Local Lab A',
      mode: 'local',
      cliPath: '/opt/a/fast-https',
      allow: { read: true, writeConfig: false, lifecycle: false },
    },
    {
      id: 'lab-b',
      label: 'Remote Lab B',
      mode: 'ssh',
      cliPath: '/opt/b/fast-https',
      ssh: {
        host: 'lab-b.example.org',
        port: 2222,
        user: 'fhreader',
        knownHostsFile: '/etc/secret-b/known_hosts',
        privateKeyPath: '/etc/secret-b/id_ed25519',
        passphraseEnv: 'LAB_B_PASSPHRASE_ENV',
      },
      apiBaseUrl: 'https://internal-b.example.org',
      apiTokenEnv: 'LAB_B_API_TOKEN_ENV',
      allow: { read: true, writeConfig: false, lifecycle: false },
    },
    {
      id: 'lab-denied',
      label: 'DENIED_SECRET_LABEL',
      mode: 'local',
      cliPath: '/opt/denied/fast-https',
      ssh: {
        host: 'denied.internal',
        user: 'denied-user',
        knownHostsFile: '/etc/denied/known_hosts',
        privateKeyPath: '/etc/denied/id_rsa',
        passwordEnv: 'DENIED_SSH_PASSWORD_ENV',
      },
      apiTokenEnv: 'DENIED_API_TOKEN_ENV',
      allow: { read: false, writeConfig: false, lifecycle: false },
    },
    {
      id: 'lab-denied-ssh',
      label: 'DENIED_SSH_SECRET_LABEL',
      mode: 'ssh',
      cliPath: '/opt/denied-ssh/fast-https',
      ssh: {
        host: 'denied-ssh.internal',
        user: 'denied-ssh-user',
        knownHostsFile: '/etc/denied-ssh/known_hosts',
        privateKeyPath: '/etc/denied-ssh/id_ed25519',
        passwordEnv: 'DENIED_SSH_REAL_PASS_ENV',
      },
      allow: { read: false, writeConfig: false, lifecycle: false },
    },
  ],
}

test('MTS-01 list returns empty servers array when no server is configured', async () => {
  const ctx = mountPlugin({ servers: [] })
  try {
    const tool = ctx.registered.get('fast_https_server')
    const result = await tool.execute({ action: 'list' }, { signal })
    assert.equal(result.success, true)
    assert.equal(result.server_id, '')
    assert.deepEqual(result.data.servers, [])
    const rendered = tool.output.render({ action: 'list' }, result)[0].text
    assert.equal(rendered.includes('server:'), false)
  } finally {
    ctx.teardown()
  }
})

test('MTS-02 list exposes only read-allowed servers and only approved public fields', async () => {
  const ctx = mountPlugin(THREE_SERVERS)
  try {
    const tool = ctx.registered.get('fast_https_server')
    const result = await tool.execute({ action: 'list' }, { signal })
    assert.equal(result.success, true)
    assert.deepEqual(result.data.servers, [
      { id: 'lab-a', label: 'Local Lab A', mode: 'local', operations: 'read-only' },
      { id: 'lab-b', label: 'Remote Lab B', mode: 'ssh', operations: 'read-only' },
    ])
    for (const item of result.data.servers) {
      assert.deepEqual(Object.keys(item).sort(), ['id', 'label', 'mode', 'operations'])
    }
    const serialized = JSON.stringify(result)
    for (const secret of [
      'lab-denied',
      'lab-denied-ssh',
      'DENIED_SECRET_LABEL',
      'DENIED_SSH_SECRET_LABEL',
      '/etc/secret-b/known_hosts',
      '/etc/secret-b/id_ed25519',
      'LAB_B_PASSPHRASE_ENV',
      'LAB_B_API_TOKEN_ENV',
      'lab-b.example.org',
      'fhreader',
      'internal-b.example.org',
      'DENIED_SSH_PASSWORD_ENV',
      'DENIED_API_TOKEN_ENV',
    ]) {
      assert.equal(serialized.includes(secret), false, `list must not expose ${secret}`)
    }
  } finally {
    ctx.teardown()
  }
})

test('MTS-03 list returns empty when all configured servers disallow read', async () => {
  const ctx = mountPlugin({
    defaultServer: 'denied-a',
    servers: [
      { id: 'denied-a', label: 'Denied A', mode: 'local', allow: { read: false } },
      { id: 'denied-b', label: 'Denied B', mode: 'ssh', ssh: { host: 'h.example', user: 'u' }, allow: { read: false } },
    ],
  })
  try {
    const tool = ctx.registered.get('fast_https_server')
    const result = await tool.execute({ action: 'list' }, { signal })
    assert.equal(result.success, true)
    assert.equal(result.server_id, '')
    assert.deepEqual(result.data.servers, [])
    assert.equal(ctx.subprocess.resolvedExecutables.length, 0)
    assert.equal(ctx.subprocess.spawnCalls.length, 0)
  } finally {
    ctx.teardown()
  }
})

test('MTS-04 unknown server error never leaks unauthorized server ids', async () => {
  const ctx = mountPlugin(THREE_SERVERS)
  try {
    const serverTool = ctx.registered.get('fast_https_server')
    let captured
    await assert.rejects(
      () => serverTool.execute({ action: 'probe', server: 'nonexistent-host' }, { signal }),
      (error) => {
        captured = error
        return error instanceof Error && error.name === 'ToolTargetError' && error.code === 'SERVER_UNAVAILABLE'
      },
    )
    assert.match(captured.message, /lab-a/)
    assert.match(captured.message, /lab-b/)
    assert.equal(captured.message.includes('lab-denied'), false)
    assert.equal(captured.message.includes('DENIED_SECRET_LABEL'), false)
    assert.equal('cause' in captured, false)
  } finally {
    ctx.teardown()
  }
})

test('MTS-05 unauthorized server id triggers zero external side effects across all read tools and is indistinguishable from unknown at tool boundary', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', () => assert.fail('fetch must not be called'))
  const ctxWithDenied = mountPlugin(THREE_SERVERS)
  const ctxWithoutDenied = mountPlugin({
    defaultServer: 'lab-a',
    servers: THREE_SERVERS.servers.filter((server) => server.allow?.read !== false),
  })
  try {
    const invocations = [
      ['fast_https_server', { action: 'probe', server: 'lab-denied' }],
      ['fast_https_server', { action: 'info', server: 'lab-denied' }],
      ['fast_https_service', { action: 'status', server: 'lab-denied' }],
      ['fast_https_config', { action: 'show', server: 'lab-denied' }],
      ['fast_https_config', { action: 'test', server: 'lab-denied' }],
      ['fast_https_site', { action: 'list', server: 'lab-denied' }],
      ['fast_https_site', { action: 'show', server: 'lab-denied', name: 'example.org' }],
      ['fast_https_cert', { action: 'list', server: 'lab-denied' }],
      ['fast_https_cert', { action: 'check', server: 'lab-denied', name: 'example.org' }],
      ['fast_https_runtime', { action: 'status', server: 'lab-denied' }],
      ['fast_https_server', { action: 'probe', server: 'lab-denied-ssh' }],
      ['fast_https_service', { action: 'status', server: 'lab-denied-ssh' }],
    ]

    for (const [toolName, args] of invocations) {
      let deniedErr
      let unknownErr
      await assert.rejects(
        () => ctxWithDenied.registered.get(toolName).execute(args, { signal }),
        (error) => {
          deniedErr = error
          return true
        },
      )
      await assert.rejects(
        () => ctxWithoutDenied.registered.get(toolName).execute(args, { signal }),
        (error) => {
          unknownErr = error
          return true
        },
      )

      assert.equal(deniedErr.name, 'ToolTargetError', `${toolName} must throw ToolTargetError`)
      assert.equal(deniedErr.name, unknownErr.name, `${toolName} error name must match`)
      assert.equal(deniedErr.code, 'SERVER_UNAVAILABLE', `${toolName} must unify public error code`)
      assert.equal(deniedErr.code, unknownErr.code, `${toolName} error code must match`)
      assert.equal(deniedErr.message, unknownErr.message, `${toolName} error message must match`)
      assert.deepEqual(Object.keys(deniedErr), Object.keys(unknownErr), `${toolName} enumerable keys must match`)
      assert.deepEqual(
        Object.getOwnPropertyNames(deniedErr).filter((k) => k !== 'stack'),
        Object.getOwnPropertyNames(unknownErr).filter((k) => k !== 'stack'),
        `${toolName} own properties must match`,
      )
      assert.equal(JSON.stringify(deniedErr), JSON.stringify(unknownErr), `${toolName} JSON serialization must match`)
      assert.equal(
        toolErrorMessage(deniedErr),
        toolErrorMessage(unknownErr),
        `${toolName} dsh-tools rendered error text must match`,
      )
      for (const forbiddenProp of ['cause', 'details', 'metadata']) {
        assert.equal(forbiddenProp in deniedErr, false, `${toolName} must not attach ${forbiddenProp}`)
        assert.equal(forbiddenProp in unknownErr, false, `${toolName} must not attach ${forbiddenProp}`)
      }
      for (const forbiddenText of ['not-allowed', 'does not allow', 'DENIED_SECRET_LABEL', 'DENIED_SSH_SECRET_LABEL', 'passwordEnv', '/opt/denied']) {
        assert.equal(deniedErr.message.includes(forbiddenText), false, `${toolName} must not leak ${forbiddenText}`)
      }
    }

    assert.equal(ctxWithDenied.subprocess.resolvedExecutables.length, 0)
    assert.equal(ctxWithDenied.subprocess.spawnCalls.length, 0)
    assert.equal(ctxWithDenied.fsRequests, 0)
    assert.equal(ctxWithDenied.credentialRequests, 0)
    assert.equal(ctxWithoutDenied.subprocess.resolvedExecutables.length, 0)
    assert.equal(ctxWithoutDenied.subprocess.spawnCalls.length, 0)
    assert.equal(fetchMock.mock.callCount(), 0)
  } finally {
    ctxWithDenied.teardown()
    ctxWithoutDenied.teardown()
  }
})

test('MTS-06 omitting server is refused when multiple servers are configured without defaultServer', async () => {
  const ctx = mountPlugin({
    defaultServer: '',
    servers: THREE_SERVERS.servers,
  })
  try {
    const serviceTool = ctx.registered.get('fast_https_service')
    await assert.rejects(
      () => serviceTool.execute({ action: 'status' }, { signal }),
      (error) => {
        assert.equal(error.name, 'ToolTargetError')
        assert.equal(error.code, 'SERVER_REQUIRED')
        assert.match(error.message, /lab-a/)
        assert.match(error.message, /lab-b/)
        assert.equal(error.message.includes('lab-denied'), false)
        return true
      },
    )
    assert.equal(ctx.subprocess.resolvedExecutables.length, 0)
    assert.equal(ctx.subprocess.spawnCalls.length, 0)
  } finally {
    ctx.teardown()
  }
})

test('MTS-07 multi-server config refuses omitted server even when defaultServer is set', async () => {
  const ctx = mountPlugin(THREE_SERVERS)
  try {
    const calls = [
      ['fast_https_server', { action: 'probe' }],
      ['fast_https_server', { action: 'info' }],
      ['fast_https_service', { action: 'status' }],
      ['fast_https_config', { action: 'show' }],
      ['fast_https_config', { action: 'test' }],
      ['fast_https_site', { action: 'list' }],
      ['fast_https_site', { action: 'show', name: 'example.org' }],
      ['fast_https_cert', { action: 'list' }],
      ['fast_https_cert', { action: 'check', name: 'example.org' }],
      ['fast_https_runtime', { action: 'status' }],
    ]
    for (const [toolName, args] of calls) {
      await assert.rejects(
        () => ctx.registered.get(toolName).execute(args, { signal }),
        (error) => {
          assert.equal(error.name, 'ToolTargetError', `${toolName} must refuse omitted server with ToolTargetError`)
          assert.equal(error.code, 'SERVER_REQUIRED')
          assert.match(error.message, /lab-a/)
          assert.match(error.message, /lab-b/)
          assert.equal(error.message.includes('lab-denied'), false)
          return true
        },
      )
    }
    assert.equal(ctx.subprocess.resolvedExecutables.length, 0)
    assert.equal(ctx.subprocess.spawnCalls.length, 0)
  } finally {
    ctx.teardown()
  }

  // Multi-server config with only 1 readable + 1 denied must still require explicit server id without leaking hidden server count or id.
  const mixedHidden = mountPlugin({
    defaultServer: 'lab-a',
    servers: [THREE_SERVERS.servers[0], THREE_SERVERS.servers[2]],
  })
  try {
    const serviceTool = mixedHidden.registered.get('fast_https_service')
    await assert.rejects(
      () => serviceTool.execute({ action: 'status' }, { signal }),
      (error) => {
        assert.equal(error.name, 'ToolTargetError')
        assert.equal(error.code, 'SERVER_REQUIRED')
        assert.match(error.message, /lab-a/)
        assert.equal(error.message.includes('lab-denied'), false)
        assert.equal(/multiple/i.test(error.message), false)
        return true
      },
    )
    assert.equal(mixedHidden.subprocess.spawnCalls.length, 0)
  } finally {
    mixedHidden.teardown()
  }
})

test('MTS-08 single-server valid defaultServer stays compatible while empty defaultServer still requires explicit id', async () => {
  const withDefault = mountPlugin({
    defaultServer: 'lab-a',
    servers: [THREE_SERVERS.servers[0]],
  })
  try {
    const serviceTool = withDefault.registered.get('fast_https_service')
    const result = await serviceTool.execute({ action: 'status' }, { signal })
    assert.equal(result.success, true)
    assert.equal(result.server_id, 'lab-a')
    assert.equal(withDefault.subprocess.spawnCalls.length, 1)
  } finally {
    withDefault.teardown()
  }

  const withoutDefault = mountPlugin({
    defaultServer: '',
    servers: [THREE_SERVERS.servers[0]],
  })
  try {
    const serviceTool = withoutDefault.registered.get('fast_https_service')
    await assert.rejects(
      () => serviceTool.execute({ action: 'status' }, { signal }),
      (error) => error.name === 'ToolTargetError' && error.code === 'SERVER_REQUIRED' && error.message.includes('lab-a'),
    )
    assert.equal(withoutDefault.subprocess.spawnCalls.length, 0)
  } finally {
    withoutDefault.teardown()
  }
})

test('MTS-09 servers sharing the same label with different ids stay isolated and cannot be selected by label', async () => {
  const ctx = mountPlugin({
    servers: [
      { id: 'edge-1', label: '生产边缘节点', mode: 'local', cliPath: '/opt/edge1/fast-https', allow: { read: true } },
      { id: 'edge-2', label: '生产边缘节点', mode: 'local', cliPath: '/opt/edge2/fast-https', allow: { read: true } },
    ],
  })
  try {
    const serverTool = ctx.registered.get('fast_https_server')
    const listed = await serverTool.execute({ action: 'list' }, { signal })
    assert.deepEqual(listed.data.servers, [
      { id: 'edge-1', label: '生产边缘节点', mode: 'local', operations: 'read-only' },
      { id: 'edge-2', label: '生产边缘节点', mode: 'local', operations: 'read-only' },
    ])

    await assert.rejects(
      () => serverTool.execute({ action: 'probe', server: '生产边缘节点' }, { signal }),
      (error) => error.name === 'ToolTargetError' && error.code === 'SERVER_UNAVAILABLE',
    )
    assert.equal(ctx.subprocess.spawnCalls.length, 0)

    const info1 = await serverTool.execute({ action: 'info', server: 'edge-1' }, { signal })
    const info2 = await serverTool.execute({ action: 'info', server: 'edge-2' }, { signal })
    assert.equal(info1.server_id, 'edge-1')
    assert.equal(info1.data.cli_path, '/opt/edge1/fast-https')
    assert.equal(info1.data.config, '/etc//opt/edge1/fast-https/fast-https.json')
    assert.equal(info2.server_id, 'edge-2')
    assert.equal(info2.data.cli_path, '/opt/edge2/fast-https')
    assert.equal(info2.data.config, '/etc//opt/edge2/fast-https/fast-https.json')
  } finally {
    ctx.teardown()
  }
})

test('MTS-10 wrong-case, padded, or NFKC-variant server ids are never guessed', async () => {
  const ctx = mountPlugin({
    defaultServer: 'lab-a',
    servers: [THREE_SERVERS.servers[0]],
  })
  try {
    const serviceTool = ctx.registered.get('fast_https_service')
    for (const badId of ['LAB-A', 'Lab-A', ' lab-a', 'lab-a ', ' lab-a ', 'ｌab-a']) {
      await assert.rejects(
        () => serviceTool.execute({ action: 'status', server: badId }, { signal }),
        (error) => error.name === 'ToolTargetError' && error.code === 'SERVER_UNAVAILABLE',
        `must refuse non-exact server id ${JSON.stringify(badId)}`,
      )
    }
    assert.equal(ctx.subprocess.resolvedExecutables.length, 0)
    assert.equal(ctx.subprocess.spawnCalls.length, 0)
  } finally {
    ctx.teardown()
  }
})

test('MTS-11 all and wildcard or batch selectors are never expanded', async () => {
  const ctx = mountPlugin(THREE_SERVERS)
  try {
    const serviceTool = ctx.registered.get('fast_https_service')
    for (const expr of ['all', 'ALL', 'All', 'ａｌｌ', 'Ａｎｙ', '*', '＊', 'lab-*', 'lab-?', 'lab-[ab]', 'lab-a,lab-b', 'lab-a，lab-b', 'lab-a lab-b', '{lab-a,lab-b}', 'lab-a|lab-b']) {
      await assert.rejects(
        () => serviceTool.execute({ action: 'status', server: expr }, { signal }),
        (error) => {
          assert.equal(error.name, 'ToolTargetError')
          assert.equal(error.code, 'INVALID_SERVER')
          assert.match(error.message, /batch or wildcard/i)
          assert.match(error.message, /lab-a/)
          assert.match(error.message, /lab-b/)
          assert.equal(error.message.includes('lab-denied'), false)
          return true
        },
        `must refuse batch/wildcard selector ${JSON.stringify(expr)}`,
      )
    }
    assert.equal(ctx.subprocess.resolvedExecutables.length, 0)
    assert.equal(ctx.subprocess.spawnCalls.length, 0)
  } finally {
    ctx.teardown()
  }
})

test('MTS-12 interleaved local and SSH queries remain isolated across transport and payloads', async () => {
  const ctx = mountPlugin(THREE_SERVERS)
  try {
    const serviceTool = ctx.registered.get('fast_https_service')
    const siteTool = ctx.registered.get('fast_https_site')
    const certTool = ctx.registered.get('fast_https_cert')
    const configTool = ctx.registered.get('fast_https_config')

    const r1 = await serviceTool.execute({ action: 'status', server: 'lab-a' }, { signal })
    const r2 = await serviceTool.execute({ action: 'status', server: 'lab-b' }, { signal })
    const r3 = await siteTool.execute({ action: 'list', server: 'lab-a' }, { signal })
    const r4 = await certTool.execute({ action: 'check', server: 'lab-b', name: 'b.example.org' }, { signal })
    const r5 = await configTool.execute({ action: 'show', server: 'lab-a' }, { signal })

    assert.equal(r1.server_id, 'lab-a')
    assert.equal(r1.data.source, '/opt/a/fast-https')
    assert.equal(r2.server_id, 'lab-b')
    assert.equal(r2.data.source, 'fhreader@lab-b.example.org')
    assert.equal(r3.server_id, 'lab-a')
    assert.equal(r3.data.sites[0].host, '/opt/a/fast-https.example.org')
    assert.equal(r4.server_id, 'lab-b')
    assert.equal(r4.data.server_tag, 'fhreader@lab-b.example.org')
    assert.equal(r5.server_id, 'lab-a')
    assert.equal(r5.data.server_tag, '/opt/a/fast-https')

    assert.equal(ctx.subprocess.spawnCalls[0][0], '/opt/a/fast-https')
    assert.equal(ctx.subprocess.spawnCalls[1][0], 'ssh')
    assert.ok(ctx.subprocess.spawnCalls[1].includes('fhreader@lab-b.example.org'))
  } finally {
    ctx.teardown()
  }
})

test('MTS-13 CLI version caches and version warnings remain independent per server', async () => {
  const subprocess = createTrackingSubprocess(({ mode, target, remoteArgv, defaultHandler }) => {
    const joined = remoteArgv.slice(1).join(' ')
    if (joined.startsWith('service version')) {
      const cliVersion = mode === 'local' ? 'V1.6.0' : 'V1.7.2'
      return {
        stdout: JSON.stringify({
          ok: true,
          command: 'service.version',
          request_id: null,
          data: { cli_version: cliVersion, server_version: mode === 'local' ? 'V1.6.0' : 'V1.7.2' },
          warnings: [],
        }),
        exitCode: 0,
      }
    }
    return defaultHandler({ mode, target, remoteArgv })
  })

  const ctx = mountPlugin({
    ...THREE_SERVERS,
    minCliVersion: 'V1.7.0',
  }, subprocess)

  try {
    const serverTool = ctx.registered.get('fast_https_server')
    const serviceTool = ctx.registered.get('fast_https_service')

    const infoA = await serverTool.execute({ action: 'info', server: 'lab-a' }, { signal })
    const infoB = await serverTool.execute({ action: 'info', server: 'lab-b' }, { signal })
    assert.equal(infoA.data.cli_version, 'V1.6.0')
    assert.match(infoA.warning, /V1\.6\.0 is older than the minimum V1\.7\.0/)
    assert.equal(infoB.data.cli_version, 'V1.7.2')
    assert.equal(infoB.warning, undefined)

    // Subsequent status calls do not return cli_version; cached versions must not cross-contaminate.
    const statusA = await serviceTool.execute({ action: 'status', server: 'lab-a' }, { signal })
    const statusB = await serviceTool.execute({ action: 'status', server: 'lab-b' }, { signal })
    assert.match(statusA.warning, /V1\.6\.0 is older than the minimum V1\.7\.0/)
    assert.equal(statusB.warning, undefined)
  } finally {
    ctx.teardown()
  }
})

test('MTS-14 failure on one server does not affect queries to another server', async () => {
  const subprocess = createTrackingSubprocess(({ mode, target, remoteArgv, defaultHandler }) => {
    if (mode === 'ssh') {
      return {
        stdout: '',
        stderr: 'Host key verification failed.\r\n',
        exitCode: 255,
      }
    }
    return defaultHandler({ mode, target, remoteArgv })
  })

  const ctx = mountPlugin(THREE_SERVERS, subprocess)
  try {
    const serviceTool = ctx.registered.get('fast_https_service')
    const [failedB, okA] = await Promise.all([
      serviceTool.execute({ action: 'status', server: 'lab-b' }, { signal }),
      serviceTool.execute({ action: 'status', server: 'lab-a' }, { signal }),
    ])
    assert.equal(failedB.success, false)
    assert.equal(failedB.server_id, 'lab-b')
    assert.equal(failedB.error.code, 'CONNECTION_FAILED')

    assert.equal(okA.success, true)
    assert.equal(okA.server_id, 'lab-a')
    assert.equal(okA.data.status, 'running')
    assert.equal(okA.error, undefined)
  } finally {
    ctx.teardown()
  }
})

test('MTS-15 concurrent out-of-order responses keep exact server_id and payloads', async () => {
  const subprocess = createTrackingSubprocess(async ({ mode, target, remoteArgv, defaultHandler }) => {
    // Make local slower than SSH so lab-b finishes before lab-a.
    const delayMs = mode === 'local' ? 40 : 5
    await new Promise((resolve) => setTimeout(resolve, delayMs))
    return defaultHandler({ mode, target, remoteArgv })
  })

  const ctx = mountPlugin(THREE_SERVERS, subprocess)
  try {
    const serverTool = ctx.registered.get('fast_https_server')
    const configTool = ctx.registered.get('fast_https_config')

    const [infoA, infoB, showA, showB] = await Promise.all([
      serverTool.execute({ action: 'info', server: 'lab-a' }, { signal }),
      serverTool.execute({ action: 'info', server: 'lab-b' }, { signal }),
      configTool.execute({ action: 'show', server: 'lab-a' }, { signal }),
      configTool.execute({ action: 'show', server: 'lab-b' }, { signal }),
    ])

    assert.equal(infoA.server_id, 'lab-a')
    assert.equal(infoA.data.cli_path, '/opt/a/fast-https')
    assert.equal(infoA.data.config, '/etc//opt/a/fast-https/fast-https.json')

    assert.equal(infoB.server_id, 'lab-b')
    assert.equal(infoB.data.cli_path, '/opt/b/fast-https')
    assert.equal(infoB.data.config, '/etc/fhreader@lab-b.example.org/fast-https.json')

    assert.equal(showA.server_id, 'lab-a')
    assert.equal(showA.data.server_tag, '/opt/a/fast-https')

    assert.equal(showB.server_id, 'lab-b')
    assert.equal(showB.data.server_tag, 'fhreader@lab-b.example.org')
  } finally {
    ctx.teardown()
  }
})

test('MTS-16 invalid or unreadable defaultServer is handled safely without leakage or side effects', async () => {
  // 1. defaultServer references non-existent id on a single-server config
  const missingDefault = mountPlugin({
    defaultServer: 'does-not-exist',
    servers: [THREE_SERVERS.servers[0]],
  })
  try {
    const serverTool = missingDefault.registered.get('fast_https_server')
    const listed = await serverTool.execute({ action: 'list' }, { signal })
    assert.equal(listed.server_id, '')
    assert.equal(listed.data.servers.length, 1)

    await assert.rejects(
      () => serverTool.execute({ action: 'probe' }, { signal }),
      (error) => {
        assert.equal(error.name, 'ToolTargetError')
        assert.equal(error.code, 'SERVER_REQUIRED')
        assert.match(error.message, /lab-a/)
        assert.equal(error.message.includes('does-not-exist'), false)
        return true
      },
    )
    assert.equal(missingDefault.subprocess.spawnCalls.length, 0)

    // Explicit valid server id still works.
    const explicit = await serverTool.execute({ action: 'probe', server: 'lab-a' }, { signal })
    assert.equal(explicit.success, true)
    assert.equal(explicit.server_id, 'lab-a')
  } finally {
    missingDefault.teardown()
  }

  // 2. defaultServer references an unreadable server (allow.read=false)
  const deniedDefault = mountPlugin({
    defaultServer: 'lab-denied',
    servers: [THREE_SERVERS.servers[2]],
  })
  try {
    const serverTool = deniedDefault.registered.get('fast_https_server')
    const listed = await serverTool.execute({ action: 'list' }, { signal })
    assert.equal(listed.server_id, '')
    assert.deepEqual(listed.data.servers, [])

    await assert.rejects(
      () => serverTool.execute({ action: 'probe' }, { signal }),
      (error) => {
        assert.equal(error.name, 'ToolTargetError')
        assert.equal(error.code, 'SERVER_UNAVAILABLE')
        assert.equal(error.message.includes('lab-denied'), false)
        assert.equal(error.message.includes('DENIED_SECRET_LABEL'), false)
        assert.equal(error.message.includes('defaultServer'), false)
        return true
      },
    )
    assert.equal(deniedDefault.subprocess.resolvedExecutables.length, 0)
    assert.equal(deniedDefault.subprocess.spawnCalls.length, 0)
  } finally {
    deniedDefault.teardown()
  }

  // 3. Non-exact / padded / wildcard defaultServer on single server is refused without auto-selecting
  for (const badDefault of ['LAB-A', ' lab-a ', 'all', '*']) {
    const invalidDefault = mountPlugin({
      defaultServer: badDefault,
      servers: [THREE_SERVERS.servers[0]],
    })
    try {
      const serverTool = invalidDefault.registered.get('fast_https_server')
      await assert.rejects(
        () => serverTool.execute({ action: 'probe' }, { signal }),
        (error) => error.name === 'ToolTargetError' && error.code === 'SERVER_REQUIRED' && error.message.includes('lab-a'),
        `must refuse invalid defaultServer ${JSON.stringify(badDefault)}`,
      )
      assert.equal(invalidDefault.subprocess.spawnCalls.length, 0)
    } finally {
      invalidDefault.teardown()
    }
  }

  // 4. Duplicate / empty / padded / NFKC-conflicting server ids still fail fast
  for (const badId of ['lab-a', 'LAB-A', ' lab-a ', '', '   ', 'ｌab-a']) {
    assert.throws(
      () => new ServerRegistry({
        config: Config({ servers: [{ id: 'lab-a' }, { id: badId }] }),
        subprocess: () => createTrackingSubprocess(),
      }),
      /Invalid or duplicate/,
    )
  }
})

test('MTS-17 list result never binds defaultServer or caller-supplied server as server_id', async () => {
  const ctx = mountPlugin(THREE_SERVERS)
  try {
    const serverTool = ctx.registered.get('fast_https_server')

    const listDefault = await serverTool.execute({ action: 'list' }, { signal })
    assert.equal(listDefault.server_id, '')
    const renderedDefault = serverTool.output.render({ action: 'list' }, listDefault)[0].text
    assert.equal(renderedDefault.includes('server: lab-a'), false)

    const listWithCallerArg = await serverTool.execute({ action: 'list', server: 'lab-b' }, { signal })
    assert.equal(listWithCallerArg.server_id, '')
    const renderedWithArg = serverTool.output.render({ action: 'list', server: 'lab-b' }, listWithCallerArg)[0].text
    assert.equal(renderedWithArg.includes('server: lab-b'), false)

    const listWithDeniedArg = await serverTool.execute({ action: 'list', server: 'lab-denied' }, { signal })
    assert.equal(listWithDeniedArg.server_id, '')
    const renderedWithDenied = serverTool.output.render({ action: 'list', server: 'lab-denied' }, listWithDeniedArg)[0].text
    assert.equal(renderedWithDenied.includes('lab-denied'), false)
  } finally {
    ctx.teardown()
  }
})

test('MTS-18 final tool output rendering never leaks unauthorized server info or internal secrets', async () => {
  const ctx = mountPlugin(THREE_SERVERS)
  try {
    const serverTool = ctx.registered.get('fast_https_server')
    const serviceTool = ctx.registered.get('fast_https_service')

    const listResult = await serverTool.execute({ action: 'list' }, { signal })
    const listText = serverTool.output.render({ action: 'list' }, listResult)[0].text

    const statusResult = await serviceTool.execute({ action: 'status', server: 'lab-b' }, { signal })
    const statusText = serviceTool.output.render({ action: 'status', server: 'lab-b' }, statusResult)[0].text

    const combinedRendered = `${listText}\n${statusText}`
    for (const forbidden of [
      'lab-denied',
      'DENIED_SECRET_LABEL',
      'denied.internal',
      'DENIED_SSH_PASSWORD_ENV',
      'DENIED_API_TOKEN_ENV',
      '/etc/denied/id_rsa',
      '/etc/denied/known_hosts',
      '/etc/secret-b/id_ed25519',
      '/etc/secret-b/known_hosts',
      'LAB_B_PASSPHRASE_ENV',
      'LAB_B_API_TOKEN_ENV',
    ]) {
      assert.equal(combinedRendered.includes(forbidden), false, `rendered output must not leak ${forbidden}`)
    }
    assert.match(listText, /lab-a/)
    assert.match(listText, /lab-b/)
    assert.match(statusText, /server: lab-b/)
  } finally {
    ctx.teardown()
  }
})

test('R01-01 business layer preserves internal error codes while tool boundary unifies them and sanitizes control/multiline input', async () => {
  const registry = new ServerRegistry({
    config: Config(THREE_SERVERS),
    subprocess: () => createTrackingSubprocess(),
  })

  // Internal business layer still differentiates not-allowed vs unknown-server.
  assert.throws(
    () => registry.require('lab-denied', 'read'),
    (error) => error instanceof OperationRefusedError && error.code === 'not-allowed',
  )
  assert.throws(
    () => registry.require('ghost-server', 'read'),
    (error) => error instanceof OperationRefusedError && error.code === 'unknown-server',
  )

  // Tool boundary sanitizes control characters / multiline inputs and preserves AbortError.
  const ctx = mountPlugin(THREE_SERVERS)
  try {
    const serviceTool = ctx.registered.get('fast_https_service')
    for (const hostile of ['lab\ninjected', 'lab\r\n\x1b[31mred', 'all\ninjected', 'bad\x00id']) {
      await assert.rejects(
        () => serviceTool.execute({ action: 'status', server: hostile }, { signal }),
        (error) => {
          assert.equal(error.name, 'ToolTargetError')
          assert.equal(/[\u0000-\u001f\u007f-\u009f\r\n]/.test(error.message), false, 'error message must not echo control chars or newlines')
          assert.equal(error.message.includes('injected'), false, 'error message must not echo hostile multiline payload')
          assert.equal('cause' in error, false)
          return true
        },
      )
    }

    // AbortError stays untouched across tool boundary.
    const aborted = new AbortController()
    aborted.abort()
    await assert.rejects(
      () => serviceTool.execute({ action: 'status', server: 'lab-a' }, { signal: aborted.signal }),
      (error) => error instanceof Error && error.name === 'AbortError',
    )
    assert.equal(ctx.subprocess.spawnCalls.length, 0)
  } finally {
    ctx.teardown()
  }
})

test('R02-01 config registration rejects reserved, wildcard, whitespace, control, and NFKC-conflicting ids while keeping valid ASCII/Unicode ids and rich labels', () => {
  const invalidIds = [
    'all',
    'ALL',
    'All',
    'any',
    'ANY',
    'Any',
    'ａｌｌ',
    'ＡＬＬ',
    'Ａｎｙ',
    '*',
    '＊',
    'lab?',
    'lab？',
    'lab,1',
    'lab，1',
    'lab;1',
    'lab；1',
    'lab|1',
    'lab｜1',
    '{lab}',
    '｛lab｝',
    'lab[1]',
    'lab［1］',
    'lab west',
    'lab\twest',
    'lab\u3000west',
    'lab\nwest',
    'lab\rwest',
    'lab\x00west',
    'lab\x1bwest',
    '',
    '   ',
    ' lab-a',
    'lab-a ',
  ]

  for (const badId of invalidIds) {
    assert.throws(
      () => new ServerRegistry({
        config: Config({
          servers: [{
            id: badId,
            mode: 'ssh',
            ssh: {
              host: 'secret-host.internal',
              user: 'ops',
              privateKeyPath: '/etc/secret/id_ed25519',
              passwordEnv: 'SECRET_SSH_PW',
            },
            apiTokenEnv: 'SECRET_API_TOKEN',
          }],
        }),
        subprocess: () => createTrackingSubprocess(),
      }),
      (error) => {
        assert.match(error.message, /Invalid or duplicate server id/)
        for (const secret of ['secret-host.internal', '/etc/secret/id_ed25519', 'SECRET_SSH_PW', 'SECRET_API_TOKEN']) {
          assert.equal(error.message.includes(secret), false, `config error must not expose ${secret}`)
        }
        return true
      },
      `config registration must reject unusable server id ${JSON.stringify(badId)}`,
    )
  }

  // Valid English & Unicode IDs plus labels containing Chinese, spaces, and punctuation stay accepted.
  const validConfig = Config({
    servers: [
      { id: 'prod-web_01.edge', label: '生产 节点 (主), all', mode: 'local', allow: { read: true } },
      { id: '北京节点-1', label: '北京 实验站 1', mode: 'local', allow: { read: true } },
      { id: '节点A', label: 'All Nodes', mode: 'ssh', ssh: { host: 'cn.example.org', user: 'fhreader' }, allow: { read: true } },
    ],
  })
  const registry = new ServerRegistry({
    config: validConfig,
    subprocess: () => createTrackingSubprocess(),
  })
  assert.deepEqual(
    registry.list().map((s) => s.id),
    ['prod-web_01.edge', '北京节点-1', '节点A'],
  )
  // Labels must never work as executable target IDs.
  assert.throws(
    () => registry.require('生产 节点 (主), all', 'read'),
    (error) => error instanceof OperationRefusedError,
  )
  assert.throws(
    () => registry.require('北京 实验站 1', 'read'),
    (error) => error instanceof OperationRefusedError,
  )
})

test('R02-02 every id returned by list() resolves cleanly through require(id, read) and tool probe', async () => {
  const mixedConfig = {
    servers: [
      { id: 'lab-a', label: 'Local Lab A', mode: 'local', cliPath: '/opt/a/fast-https', allow: { read: true } },
      { id: 'prod_02.edge', label: 'Edge 02, Primary', mode: 'ssh', cliPath: '/opt/e/fast-https', ssh: { host: 'e2.example.org', user: 'fhreader' }, allow: { read: true } },
      { id: '北京节点-1', label: '北京 机房 1', mode: 'local', cliPath: '/opt/bj/fast-https', allow: { read: true } },
      { id: 'hidden-denied', label: 'Hidden Denied', mode: 'local', allow: { read: false } },
    ],
  }

  const subprocess = createTrackingSubprocess()
  const registry = new ServerRegistry({
    config: Config(mixedConfig),
    subprocess: () => subprocess,
  })

  const listed = registry.list()
  assert.equal(listed.length, 3)
  for (const item of listed) {
    const resolved = registry.require(item.id, 'read')
    assert.equal(resolved.id, item.id)
  }

  const ctx = mountPlugin(mixedConfig)
  try {
    const serverTool = ctx.registered.get('fast_https_server')
    const toolList = await serverTool.execute({ action: 'list' }, { signal })
    assert.equal(toolList.data.servers.length, 3)
    for (const item of toolList.data.servers) {
      const probed = await serverTool.execute({ action: 'probe', server: item.id }, { signal })
      assert.equal(probed.success, true)
      assert.equal(probed.server_id, item.id)
    }
  } finally {
    ctx.teardown()
  }
})
