/**
 * SSH transport hardening and error-classification regression tests (SSH-01..SSH-22).
 *
 * Uses simulated subprocess stubs only — never connects to real remote hosts,
 * never reads user SSH keys or ~/.ssh/config, and never modifies known_hosts.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply, Config } from '../index.js'
import { ErrorCodes } from '../lib/cli/errors.js'
import { classifySshFailure, isHostKeyFailure, runCli } from '../lib/cli/run.js'
import { ServerRegistry } from '../lib/service.js'
import { createSshTarget, shellQuote, sshArgv, validateSshConfig } from '../lib/ssh-target.js'

const signal = new AbortController().signal

/**
 * Create a stubbed SSH subprocess with full call tracking.
 *
 * @param {(ctx: { argv: string[], index: number, signal?: AbortSignal }) => {
 *   exitCode?: number,
 *   stdout?: string,
 *   stderr?: string,
 *   stdoutLossy?: boolean,
 *   stderrLossy?: boolean,
 *   delayMs?: number,
 *   hang?: boolean,
 * }} handler
 * @param {{ resolveError?: Error, resolveDelayMs?: number }} [options]
 */
function createSshSubprocess(handler, options = {}) {
  /** @type {string[]} */
  const resolved = []
  /** @type {string[][]} */
  const calls = []
  let terminateCalls = 0

  return {
    resolved,
    calls,
    get terminateCalls() {
      return terminateCalls
    },
    async resolveExecutable(name, _env, execSignal) {
      resolved.push(name)
      if (options.resolveDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.resolveDelayMs))
      }
      if (execSignal?.aborted) {
        throw new DOMException('aborted', 'AbortError')
      }
      if (options.resolveError) {
        throw options.resolveError
      }
      return `/usr/bin/${name}`
    },
    spawn({ argv, signal: spawnSignal }) {
      const index = calls.length
      calls.push([...argv])
      const outcome = handler({ argv, index, signal: spawnSignal })
      if (outcome.hang) {
        let finish = () => {}
        const done = new Promise((resolve) => {
          finish = () => resolve({ exitCode: null, signal: 'SIGTERM' })
        })
        spawnSignal?.addEventListener('abort', finish, { once: true })
        return {
          done,
          terminate() {
            terminateCalls += 1
            finish()
          },
          collected: {
            stdout: { readFrom: () => ({ text: outcome.stdout ?? '', nextOffset: 0, lossy: Boolean(outcome.stdoutLossy) }) },
            stderr: { readFrom: () => ({ text: outcome.stderr ?? '', nextOffset: 0, lossy: Boolean(outcome.stderrLossy) }) },
          },
        }
      }

      const done = outcome.delayMs
        ? new Promise((resolve) => setTimeout(() => resolve({ exitCode: outcome.exitCode ?? 0 }), outcome.delayMs))
        : Promise.resolve({ exitCode: outcome.exitCode ?? 0 })

      return {
        done,
        terminate() {
          terminateCalls += 1
        },
        collected: {
          stdout: { readFrom: () => ({ text: outcome.stdout ?? '', nextOffset: (outcome.stdout ?? '').length, lossy: Boolean(outcome.stdoutLossy) }) },
          stderr: { readFrom: () => ({ text: outcome.stderr ?? '', nextOffset: (outcome.stderr ?? '').length, lossy: Boolean(outcome.stderrLossy) }) },
        },
      }
    },
  }
}

/**
 * Helper to create a ServerRegistry with one or more SSH targets.
 */
function createRegistry(servers, subprocess, extraConfig = {}) {
  return new ServerRegistry({
    config: Config({ servers, ...extraConfig }),
    subprocess: () => subprocess,
  })
}

/**
 * Helper to mount the full plugin through `apply()` for DSH tool execute/render tests.
 */
function mountPlugin(servers, subprocess, extraConfig = {}) {
  const registered = new Map()
  const effects = []
  const ctx = {
    registered,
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
      return service === 'subprocess' ? subprocess : undefined
    },
    logger() {
      return { info() {}, warn() {}, error() {} }
    },
    teardown() {
      for (const dispose of effects) if (typeof dispose === 'function') dispose()
    },
  }
  apply(ctx, Config({ servers, ...extraConfig }))
  return ctx
}

function sshServer(overrides = {}) {
  return {
    id: 'edge-1',
    label: 'Edge SSH 1',
    mode: 'ssh',
    cliPath: '/usr/bin/fast-https',
    ssh: {
      host: 'edge-1.example.org',
      port: 22,
      user: 'fhreader',
      connectTimeoutSecs: 10,
      knownHostsFile: '',
      privateKeyPath: '',
      passwordEnv: '',
      passphraseEnv: '',
      extraArgs: [],
      ...(overrides.ssh ?? {}),
    },
    allow: { read: true, writeConfig: false, lifecycle: false, ...(overrides.allow ?? {}) },
    ...Object.fromEntries(Object.entries(overrides).filter(([k]) => k !== 'ssh' && k !== 'allow')),
  }
}

function extractOptionValues(argv) {
  const opts = []
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--') break
    if (argv[i] === '-o' && i + 1 < argv.length) {
      opts.push(argv[i + 1])
      i += 1
    }
  }
  return opts
}

test('SSH-01 legal remote command argv structure, quoting, and host compatibility (domain, IPv4, IPv6, alias)', () => {
  const remoteArgv = ['/usr/bin/fast-https', 'site', 'show', "demo'site; uname -a", '--json']
  const argv = sshArgv({
    host: 'edge-1.example.org',
    port: 2222,
    user: 'fhreader',
    connectTimeoutSecs: 15,
    knownHostsFile: '/etc/fast-https-ops/known_hosts',
    privateKeyPath: '/etc/fast-https-ops/id_ed25519',
    passwordEnv: '',
    passphraseEnv: '',
    extraArgs: [],
  }, remoteArgv)

  const sep = argv.indexOf('--')
  assert.ok(sep > 0, 'must separate ssh options from target and remote command using --')
  assert.equal(argv[sep + 1], 'fhreader@edge-1.example.org')
  assert.deepEqual(argv.slice(sep + 2), remoteArgv.map(shellQuote))
  assert.ok(argv.slice(0, sep).includes('-p'))
  assert.equal(argv[argv.indexOf('-p') + 1], '2222')
  assert.equal(argv[argv.indexOf('-i') + 1], '/etc/fast-https-ops/id_ed25519')

  // Default port 22 omits -p so SSH aliases with custom Port in ssh_config remain compatible.
  for (const host of ['lab.example.org', '192.0.2.10', '2001:db8::1', 'fe80::1%eth0', 'prod-edge-alias']) {
    const compatArgv = sshArgv({
      host,
      port: 22,
      user: 'fhreader',
      connectTimeoutSecs: 10,
      knownHostsFile: '',
      privateKeyPath: '',
      extraArgs: [],
    }, ['fast-https', 'service', 'version', '--json'])
    const mark = compatArgv.indexOf('--')
    assert.equal(compatArgv[mark + 1], `fhreader@${host}`)
    assert.equal(compatArgv.slice(0, mark).includes('-p'), false)
  }
})

test('SSH-02 strict host key checking and hardened non-interactive OpenSSH options', () => {
  const argv = sshArgv({
    host: '192.0.2.10',
    port: 22,
    user: 'fhreader',
    connectTimeoutSecs: 10,
    knownHostsFile: '/var/lib/ops/known_hosts',
    privateKeyPath: '',
    extraArgs: [],
  }, ['fast-https', 'service', 'status', '--json'])

  const opts = extractOptionValues(argv)
  for (const required of [
    'ConnectTimeout=10',
    'StrictHostKeyChecking=yes',
    'BatchMode=yes',
    'PasswordAuthentication=no',
    'KbdInteractiveAuthentication=no',
    'ForwardAgent=no',
    'ClearAllForwardings=yes',
    'RequestTTY=no',
    'ControlMaster=no',
    'ControlPath=none',
    'PermitLocalCommand=no',
    'UserKnownHostsFile=/var/lib/ops/known_hosts',
  ]) {
    assert.ok(opts.includes(required), `expected OpenSSH option ${required}`)
  }

  for (const bypassPath of ['/dev/null', '//dev/null', 'none', 'NONE', '/tmp/kh /dev/null', '/tmp/kh none']) {
    assert.throws(
      () => sshArgv({
        host: '192.0.2.10',
        port: 22,
        user: 'fhreader',
        connectTimeoutSecs: 10,
        knownHostsFile: bypassPath,
        privateKeyPath: '',
        extraArgs: [],
      }, ['fast-https', 'service', 'version', '--json']),
      /knownHostsFile|host key/i,
      `must reject knownHostsFile bypass: ${bypassPath}`,
    )
  }

  assert.throws(
    () => sshArgv({
      host: '192.0.2.10',
      port: 22,
      user: 'fhreader',
      connectTimeoutSecs: 10,
      knownHostsFile: '',
      privateKeyPath: '',
      extraArgs: ['-o', 'StrictHostKeyChecking=accept-new'],
    }, ['fast-https', 'service', 'version', '--json']),
    /host key checking/i,
  )
})

test('SSH-03 unknown host key fails with CONNECTION_FAILED and stops subsequent info/discover commands', async () => {
  const subprocess = createSshSubprocess(() => ({
    exitCode: 255,
    stdout: '',
    stderr: "The authenticity of host '192.0.2.10 (192.0.2.10)' can't be established.\nED25519 key fingerprint is SHA256:abcdef.\nHost key verification failed.\n",
  }))
  const registry = createRegistry([sshServer()], subprocess)
  const res = await registry.info('edge-1', signal)

  assert.equal(res.success, false)
  assert.equal(res.server_id, 'edge-1')
  assert.equal(res.error.code, ErrorCodes.CONNECTION_FAILED)
  assert.match(res.error.message, /host key/i)
  assert.equal(res.error.message.includes('192.0.2.10'), false)
  assert.equal(subprocess.calls.length, 1, 'must stop immediately without issuing config path')
})

test('SSH-04 changed host key fails with CONNECTION_FAILED, identifies key change, redacts known_hosts path, and stops', async () => {
  const subprocess = createSshSubprocess(() => ({
    exitCode: 255,
    stdout: '',
    stderr: [
      '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@',
      '@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @',
      '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@',
      'Offending ED25519 key in /home/secret-admin/.ssh/known_hosts:42',
      'Host key verification failed.',
    ].join('\n'),
  }))
  const registry = createRegistry([sshServer()], subprocess)
  const res = await registry.info('edge-1', signal)

  assert.equal(res.success, false)
  assert.equal(res.server_id, 'edge-1')
  assert.equal(res.error.code, ErrorCodes.CONNECTION_FAILED)
  assert.match(res.error.message, /changed|mismatch/i)
  assert.equal(res.error.message.includes('/home/secret-admin'), false)
  assert.equal(res.error.message.includes('known_hosts:42'), false)
  assert.equal(subprocess.calls.length, 1)
  assert.equal(isHostKeyFailure('REMOTE HOST IDENTIFICATION HAS CHANGED!'), true)
})

test('SSH-05 DNS resolution failure maps to CONNECTION_FAILED without leaking internal hostname', async () => {
  const subprocess = createSshSubprocess(() => ({
    exitCode: 255,
    stdout: '',
    stderr: 'ssh: Could not resolve hostname internal-secret.corp.local: Name or service not known\n',
  }))
  const registry = createRegistry([sshServer()], subprocess)
  const res = await registry.probe('edge-1', signal)

  assert.equal(res.success, false)
  assert.equal(res.server_id, 'edge-1')
  assert.equal(res.error.code, ErrorCodes.CONNECTION_FAILED)
  assert.match(res.error.message, /DNS|resolve/i)
  assert.equal(res.error.message.includes('internal-secret.corp.local'), false)
})

test('SSH-06 connection refused (external review scenario 1) maps to CONNECTION_FAILED instead of INVALID_ARGUMENT', async () => {
  const subprocess = createSshSubprocess(() => ({
    exitCode: 255,
    stdout: '',
    stderr: 'ssh: connect to host 192.0.2.10 port 22: Connection refused\n',
  }))
  const registry = createRegistry([sshServer()], subprocess)
  const res = await registry.serviceStatus('edge-1', signal)

  assert.equal(res.success, false)
  assert.equal(res.server_id, 'edge-1')
  assert.equal(res.error.code, ErrorCodes.CONNECTION_FAILED)
  assert.match(res.error.message, /refused/i)
  assert.equal(res.error.message.includes('192.0.2.10'), false)
})

test('SSH-07 SSH connect timeout (external review scenario 2) maps to CONNECTION_FAILED instead of INVALID_ARGUMENT', async () => {
  const subprocess = createSshSubprocess(() => ({
    exitCode: 255,
    stdout: '',
    stderr: 'ssh: connect to host 192.0.2.10 port 22: Connection timed out\n',
  }))
  const registry = createRegistry([sshServer()], subprocess)
  const res = await registry.serviceStatus('edge-1', signal)

  assert.equal(res.success, false)
  assert.equal(res.server_id, 'edge-1')
  assert.equal(res.error.code, ErrorCodes.CONNECTION_FAILED)
  assert.match(res.error.message, /timed out/i)
  assert.equal(res.error.message.includes('192.0.2.10'), false)
})

test('SSH-08 network unreachable and unexpected disconnect map to CONNECTION_FAILED', async () => {
  for (const [stderr, expectedPattern] of [
    ['ssh: connect to host 198.51.100.5 port 22: Network is unreachable\n', /unreachable|route/i],
    ['ssh: connect to host 198.51.100.5 port 22: No route to host\n', /unreachable|route/i],
    ['Connection closed by remote host\n', /closed|interrupted|disconnect/i],
    ['kex_exchange_identification: read: Connection reset by peer\n', /closed|interrupted|disconnect/i],
    ['client_loop: send disconnect: Broken pipe\n', /closed|interrupted|disconnect/i],
  ]) {
    const subprocess = createSshSubprocess(() => ({ exitCode: 255, stdout: '', stderr }))
    const registry = createRegistry([sshServer()], subprocess)
    const res = await registry.serviceStatus('edge-1', signal)
    assert.equal(res.success, false)
    assert.equal(res.server_id, 'edge-1')
    assert.equal(res.error.code, ErrorCodes.CONNECTION_FAILED)
    assert.match(res.error.message, expectedPattern)
    assert.equal(res.error.message.includes('198.51.100.5'), false)
  }
})

test('SSH-09 public key authentication failure maps to PERMISSION_DENIED without exposing key paths', async () => {
  for (const stderr of [
    'fhreader@192.0.2.10: Permission denied (publickey).\n',
    'Permission denied (publickey,keyboard-interactive).\n',
    'Received disconnect from 192.0.2.10 port 22:2: Too many authentication failures\n',
    'Load key "/home/secret/.ssh/prod_ed25519": bad permissions\nPermission denied (publickey).\n',
  ]) {
    const subprocess = createSshSubprocess(() => ({ exitCode: 255, stdout: '', stderr }))
    const registry = createRegistry([sshServer()], subprocess)
    const res = await registry.probe('edge-1', signal)
    assert.equal(res.success, false)
    assert.equal(res.server_id, 'edge-1')
    assert.equal(res.error.code, ErrorCodes.PERMISSION_DENIED)
    assert.match(res.error.message, /authentication|public key/i)
    assert.equal(res.error.message.includes('/home/secret/.ssh/prod_ed25519'), false)
    assert.equal(res.error.message.includes('192.0.2.10'), false)
  }
})

test('SSH-10 missing local ssh executable maps to CONNECTION_FAILED with zero spawns and no host leak', async () => {
  const enoent = Object.assign(new Error('spawn ssh ENOENT PATH=/secret/bin token=secret-tok'), { code: 'ENOENT' })
  const subprocess = createSshSubprocess(() => assert.fail('spawn must not run'), { resolveError: enoent })
  const registry = createRegistry([sshServer()], subprocess)
  const res = await registry.probe('edge-1', signal)

  assert.equal(res.success, false)
  assert.equal(res.server_id, 'edge-1')
  assert.equal(res.error.code, ErrorCodes.CONNECTION_FAILED)
  assert.match(res.error.message, /local ssh/i)
  assert.equal(res.error.message.includes('/secret/bin'), false)
  assert.equal(res.error.message.includes('secret-tok'), false)
  assert.equal(subprocess.calls.length, 0)
})

test('SSH-11 missing remote fast-https executable (external review scenario 3) maps to CLI_NOT_FOUND', async () => {
  for (const stderr of [
    'bash: line 1: fast-https: command not found\n',
    'sh: 1: /usr/bin/fast-https: not found\n',
    'zsh:1: no such file or directory: /opt/custom/fast-https\n',
    '',
  ]) {
    const subprocess = createSshSubprocess(() => ({ exitCode: 127, stdout: '', stderr }))
    const registry = createRegistry([sshServer()], subprocess)
    const res = await registry.probe('edge-1', signal)
    assert.equal(res.success, false)
    assert.equal(res.server_id, 'edge-1')
    assert.equal(res.error.code, 'CLI_NOT_FOUND')
    assert.match(res.error.message, /remote fast-https/i)
    assert.equal(res.error.message.includes('/opt/custom/fast-https'), false)
  }
})

test('SSH-12 remote CLI permission denied (126) maps to PERMISSION_DENIED and unsupported CLI maps to CAPABILITY_UNAVAILABLE', async () => {
  const permSubprocess = createSshSubprocess(() => ({
    exitCode: 126,
    stdout: '',
    stderr: 'bash: /usr/local/secret/fast-https: Permission denied\n',
  }))
  const permRegistry = createRegistry([sshServer()], permSubprocess)
  const permRes = await permRegistry.serviceStatus('edge-1', signal)
  assert.equal(permRes.success, false)
  assert.equal(permRes.server_id, 'edge-1')
  assert.equal(permRes.error.code, ErrorCodes.PERMISSION_DENIED)
  assert.match(permRes.error.message, /remote fast-https/i)
  assert.equal(permRes.error.message.includes('/usr/local/secret/fast-https'), false)

  for (const [exitCode, stderr] of [
    [1, 'Error: unknown command "runtime" for "fast-https"\n'],
    [2, 'Error: unknown flag: --json\n'],
    [1, 'flag provided but not defined: -json\n'],
  ]) {
    const unsupSubprocess = createSshSubprocess(() => ({ exitCode, stdout: '', stderr }))
    const unsupRegistry = createRegistry([sshServer()], unsupSubprocess)
    const unsupRes = await unsupRegistry.runtimeStatus('edge-1', signal)
    assert.equal(unsupRes.success, false)
    assert.equal(unsupRes.server_id, 'edge-1')
    assert.equal(unsupRes.error.code, 'CAPABILITY_UNAVAILABLE')
    assert.match(unsupRes.error.message, /does not support|version/i)
  }
})

test('SSH-13 valid Fast-Https business error codes are preserved even when stderr has noisy SSH-like text', async () => {
  for (const [exitCode, code, message, stderr] of [
    [5, 'CONFIG_INVALID', 'missing certificate file', 'lookup upstream: Name or service not known\n'],
    [9, 'NOT_FOUND', 'domain not found', 'Warning: connection refused to secondary peer\n'],
    [11, 'NOT_SUPPORTED', 'runtime endpoint disabled', 'Permission denied reading optional cache\n'],
  ]) {
    const subprocess = createSshSubprocess(() => ({
      exitCode,
      stdout: JSON.stringify({
        ok: false,
        command: 'config.validate',
        request_id: null,
        error: { code, message },
      }),
      stderr,
    }))
    const registry = createRegistry([sshServer()], subprocess)
    const res = await registry.configTest('edge-1', signal)
    assert.equal(res.success, false)
    assert.equal(res.server_id, 'edge-1')
    assert.equal(res.error.code, code)
    assert.equal(res.error.message, message)
  }
})

test('SSH-14 business stdout containing SSH diagnostic phrases is never misclassified as SSH error', async () => {
  const subprocess = createSshSubprocess(() => ({
    exitCode: 0,
    stdout: JSON.stringify({
      ok: true,
      command: 'service.status',
      request_id: null,
      data: {
        status: 'running',
        note: 'Host key verification failed; Connection refused; Connection timed out; Permission denied (publickey); command not found; Name or service not known',
      },
      warnings: [],
    }),
    stderr: 'Warning: Permanently added notice from ssh banner\n',
  }))
  const registry = createRegistry([sshServer()], subprocess)
  const res = await registry.serviceStatus('edge-1', signal)

  assert.equal(res.success, true)
  assert.equal(res.server_id, 'edge-1')
  assert.equal(res.data.status, 'running')
  assert.match(res.data.note, /Host key verification failed/)
})

test('SSH-15 invalid port, connectTimeoutSecs, host, user, paths, extraArgs, and cliPath are rejected', () => {
  const base = {
    host: 'edge.example.org',
    port: 22,
    user: 'fhreader',
    connectTimeoutSecs: 10,
    knownHostsFile: '',
    privateKeyPath: '',
    passwordEnv: '',
    passphraseEnv: '',
    extraArgs: [],
  }

  for (const port of [0, -1, 65536, 22.5, Number.NaN, Number.POSITIVE_INFINITY, '22']) {
    assert.throws(() => validateSshConfig({ ...base, port }, 'edge-1'), /port/i, `port ${String(port)} must be rejected`)
    assert.throws(() => sshArgv({ ...base, port }, ['fast-https', 'service', 'version', '--json']), /port/i)
  }

  for (const connectTimeoutSecs of [0, -5, 301, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '10']) {
    assert.throws(() => validateSshConfig({ ...base, connectTimeoutSecs }, 'edge-1'), /connectTimeoutSecs/i, `timeout ${String(connectTimeoutSecs)} must be rejected`)
    assert.throws(() => sshArgv({ ...base, connectTimeoutSecs }, ['fast-https', 'service', 'version', '--json']), /connectTimeoutSecs/i)
  }

  for (const host of ['', '   ', ' bad.example', 'bad host', 'bad\nhost', 'bad\x00host', '-oProxyCommand=id', 'root@example.org', 'a/b']) {
    assert.throws(() => validateSshConfig({ ...base, host }, 'edge-1'), /host/i, `host ${JSON.stringify(host)} must be rejected`)
  }

  for (const user of ['', '   ', ' ops', 'ops user', 'ops\nroot', 'ops\x00', '-root', 'a@b', 'a:b', 'a/b']) {
    assert.throws(() => validateSshConfig({ ...base, user }, 'edge-1'), /user/i, `user ${JSON.stringify(user)} must be rejected`)
  }

  for (const privateKeyPath of ['   ', '/etc/key\nnext', '/etc/key\x00']) {
    assert.throws(() => validateSshConfig({ ...base, privateKeyPath }, 'edge-1'), /privateKeyPath/i)
  }

  for (const knownHostsFile of ['   ', '/etc/kh\nnext', '/etc/kh\x00', '/dev/null', 'none']) {
    assert.throws(() => validateSshConfig({ ...base, knownHostsFile }, 'edge-1'), /knownHostsFile|host key/i)
  }

  assert.throws(() => validateSshConfig({ ...base, extraArgs: ['-v'] }, 'edge-1'), /Custom SSH arguments/i)

  // Invalid cliPath with control characters must be rejected before spawning
  assert.throws(
    () => createSshTarget({
      config: sshServer({ cliPath: '/usr/bin/fast-https\nrm -rf /' }),
      subprocess: () => createSshSubprocess(() => assert.fail('must not spawn')),
      limits: { maxReadBytes: 4096, commandTimeoutSecs: 10 },
    }),
    /cliPath/i,
  )

  // Validation errors must not echo raw sensitive paths, hosts, or users
  assert.throws(
    () => validateSshConfig({ ...base, privateKeyPath: '/secret/private/key\nline2' }, 'edge-1'),
    (error) => /privateKeyPath/i.test(error.message) && !error.message.includes('/secret/private/key'),
  )
  assert.throws(
    () => validateSshConfig({ ...base, host: 'secret.internal\nHost *' }, 'edge-1'),
    (error) => /host/i.test(error.message) && !error.message.includes('secret.internal'),
  )
})

test('SSH-16 invalid connection config and passwordEnv trigger zero external side effects and tools cannot override ssh params', async () => {
  const subprocess = createSshSubprocess(() => assert.fail('must never spawn'))

  assert.throws(
    () => createRegistry([sshServer({ ssh: { port: 70000 } })], subprocess),
    /port/i,
  )
  assert.throws(
    () => createRegistry([sshServer({ ssh: { connectTimeoutSecs: 0 } })], subprocess),
    /connectTimeoutSecs/i,
  )
  assert.equal(subprocess.resolved.length, 0)
  assert.equal(subprocess.calls.length, 0)

  // Declared passwordEnv refuses before resolveExecutable/spawn
  const pwRegistry = createRegistry([sshServer({ ssh: { passwordEnv: 'SSH_SECRET_PW' } })], subprocess)
  await assert.rejects(() => pwRegistry.probe('edge-1', signal), /password authentication is not supported/i)
  assert.equal(subprocess.resolved.length, 0)
  assert.equal(subprocess.calls.length, 0)

  // Tool layer cannot accept or override host/port/user/cliPath/privateKeyPath/extraArgs
  const okSubprocess = createSshSubprocess(() => ({
    exitCode: 0,
    stdout: JSON.stringify({
      ok: true,
      command: 'service.version',
      request_id: null,
      data: { cli_version: 'V1.7.1', server_version: null },
      warnings: [],
    }),
  }))
  const ctx = mountPlugin([sshServer()], okSubprocess)
  try {
    const serverTool = ctx.registered.get('fast_https_server')
    const propNames = Object.keys(serverTool.parameters.properties ?? {})
    for (const forbidden of ['host', 'port', 'user', 'ssh', 'cliPath', 'privateKeyPath', 'knownHostsFile', 'extraArgs']) {
      assert.equal(propNames.includes(forbidden), false)
    }
    // Even if extra fields are passed at runtime, ssh argv uses only admin-configured values
    const res = await serverTool.execute({
      action: 'probe',
      server: 'edge-1',
      host: 'attacker.example',
      user: 'root',
      cliPath: '/bin/sh',
    }, { signal })
    assert.equal(res.success, true)
    assert.ok(okSubprocess.calls[0].includes('fhreader@edge-1.example.org'))
    assert.equal(okSubprocess.calls[0].some((arg) => arg.includes('attacker.example') || arg.includes('/bin/sh')), false)
  } finally {
    ctx.teardown()
  }
})

test('SSH-17 explicit privateKeyPath enforces IdentitiesOnly=yes while omitted key keeps ssh-agent compatibility', () => {
  const withKey = sshArgv({
    host: 'edge-1.example.org',
    port: 22,
    user: 'fhreader',
    connectTimeoutSecs: 10,
    knownHostsFile: '',
    privateKeyPath: '/etc/ops/edge-1.key',
    extraArgs: [],
  }, ['fast-https', 'service', 'version', '--json'])
  const withKeyOpts = extractOptionValues(withKey)
  assert.ok(withKeyOpts.includes('IdentitiesOnly=yes'))
  assert.equal(withKey[withKey.indexOf('-i') + 1], '/etc/ops/edge-1.key')
  assert.ok(withKeyOpts.includes('ForwardAgent=no'))
  assert.ok(withKeyOpts.includes('ControlMaster=no'))
  assert.ok(withKeyOpts.includes('ControlPath=none'))

  const agentMode = sshArgv({
    host: 'edge-2.example.org',
    port: 22,
    user: 'fhreader',
    connectTimeoutSecs: 10,
    knownHostsFile: '',
    privateKeyPath: '',
    extraArgs: [],
  }, ['fast-https', 'service', 'version', '--json'])
  const agentOpts = extractOptionValues(agentMode)
  assert.equal(agentOpts.includes('IdentitiesOnly=yes'), false, 'must keep ssh-agent compatibility when privateKeyPath is unset')
  assert.equal(agentMode.includes('-i'), false)
  assert.ok(agentOpts.includes('ForwardAgent=no'))
  assert.ok(agentOpts.includes('ControlMaster=no'))
  assert.ok(agentOpts.includes('ControlPath=none'))
})

test('SSH-18 user abort and overall timeout preserve AbortError / OPERATION_TIMEOUT without claiming remote exit', { timeout: 5000 }, async () => {
  // 1. Pre-aborted signal -> AbortError, 0 calls
  const preSubprocess = createSshSubprocess(() => assert.fail('must not spawn'))
  const preRegistry = createRegistry([sshServer()], preSubprocess)
  const preCtrl = new AbortController()
  preCtrl.abort()
  await assert.rejects(
    () => preRegistry.probe('edge-1', preCtrl.signal),
    (error) => error instanceof Error && error.name === 'AbortError',
  )
  assert.equal(preSubprocess.calls.length, 0)

  // 2. In-flight abort -> AbortError, terminates local ssh once, does not falsely claim remote command stopped
  const abortSubprocess = createSshSubprocess(() => ({ hang: true }))
  const abortRegistry = createRegistry([sshServer()], abortSubprocess, { commandTimeoutSecs: 5 })
  const midCtrl = new AbortController()
  setTimeout(() => midCtrl.abort(), 15)
  await assert.rejects(
    () => abortRegistry.serviceStatus('edge-1', midCtrl.signal),
    (error) => error instanceof Error
      && error.name === 'AbortError'
      && /remote.*not confirmed/i.test(error.message),
  )
  assert.equal(abortSubprocess.calls.length, 1)

  // 3. Unresponsive local ssh process on abort -> bounded AbortError with hostResponded=false
  const { spawnCollected } = await import('../lib/cli/spawn.js')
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
      argv: ['/usr/bin/ssh', '--', 'fhreader@edge-1.example.org', "'fast-https'"],
      cwd: process.cwd(),
      signal: stuckCtrl.signal,
      maxReadBytes: 4096,
      timeoutSecs: 5,
      graceMs: 15,
      remoteTransport: true,
    }),
    (error) => error instanceof Error
      && error.name === 'AbortError'
      && error.hostResponded === false
      && /without confirmed local SSH or remote command exit/i.test(error.message),
  )
  assert.equal(stuckTerminate, 1)

  // 4. Overall command timeout -> OPERATION_TIMEOUT, terminates local ssh once, does not claim remote process exited
  const timeoutSubprocess = createSshSubprocess(() => ({ hang: true }))
  const timeoutRegistry = createRegistry([sshServer()], timeoutSubprocess, { commandTimeoutSecs: 0.02 })
  const timedOut = await timeoutRegistry.serviceStatus('edge-1', signal)
  assert.equal(timedOut.success, false)
  assert.equal(timedOut.server_id, 'edge-1')
  assert.equal(timedOut.error.code, ErrorCodes.OPERATION_TIMEOUT)
  assert.match(timedOut.error.message, /not confirm remote/i)
  assert.equal(timeoutSubprocess.calls.length, 1)
  assert.equal(timeoutSubprocess.terminateCalls, 1)
})

test('SSH-19 SSH exception messages and tool render redact secrets, key paths, tokens, and preserve server_id', async () => {
  const secretMarkers = [
    '/etc/private/secret_ed25519',
    '/var/secret/known_hosts',
    'SYNTH_SSH_TOKEN_999',
    'SYNTH_PEM_BODY_888',
    '10.99.88.77',
    'secret-pass-777',
  ]
  const leakyStderr = [
    'Load key "/etc/private/secret_ed25519": bad permissions',
    'Offending key in /var/secret/known_hosts:7',
    'Authorization: Bearer SYNTH_SSH_TOKEN_999',
    '-----BEGIN PRIVATE KEY-----\nSYNTH_PEM_BODY_888\n-----END PRIVATE KEY-----',
    'ssh: connect to host 10.99.88.77 port 22: Permission denied (publickey).',
    'password="secret-pass-777"',
  ].join('\n')

  const subprocess = createSshSubprocess(() => ({
    exitCode: 255,
    stdout: '',
    stderr: leakyStderr,
  }))
  const ctx = mountPlugin([sshServer({
    id: 'prod-ssh-a',
    ssh: {
      host: '10.99.88.77',
      user: 'fhreader',
      knownHostsFile: '/var/secret/known_hosts',
      privateKeyPath: '/etc/private/secret_ed25519',
    },
  })], subprocess)

  try {
    const svcTool = ctx.registered.get('fast_https_service')
    const result = await svcTool.execute({ action: 'status', server: 'prod-ssh-a' }, { signal })
    const rendered = svcTool.output.render({ action: 'status', server: 'prod-ssh-a' }, result)[0].text

    assert.equal(result.success, false)
    assert.equal(result.server_id, 'prod-ssh-a')
    assert.equal(result.error.code, ErrorCodes.CONNECTION_FAILED)
    assert.match(rendered, /\[untrusted data\]/)
    assert.match(rendered, /prod-ssh-a: CONNECTION_FAILED/)

    const combined = JSON.stringify(result) + '\n' + rendered
    for (const marker of secretMarkers) {
      assert.equal(combined.includes(marker), false, `SSH error leaked marker: ${marker}`)
    }
  } finally {
    ctx.teardown()
  }
})

test('SSH-20 interleaved multi-SSH executions keep identity, options, failures, and server_id strictly isolated', async () => {
  const subprocess = createSshSubprocess(({ argv }) => {
    const sep = argv.indexOf('--')
    const dest = argv[sep + 1]
    if (dest === 'ops-a@alpha.example.org') {
      return {
        delayMs: 35,
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          command: 'service.status',
          request_id: null,
          data: { status: 'running', node: 'alpha' },
          warnings: [],
        }),
      }
    }
    if (dest === 'ops-b@beta.example.org') {
      return {
        delayMs: 5,
        exitCode: 255,
        stdout: '',
        stderr: 'ssh: connect to host beta.example.org port 2222: Connection refused\n',
      }
    }
    if (dest === 'ops-c@gamma.example.org') {
      return {
        delayMs: 15,
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          command: 'service.status',
          request_id: null,
          data: { status: 'stopped', node: 'gamma' },
          warnings: [],
        }),
      }
    }
    throw new Error(`unexpected destination: ${dest}`)
  })

  const registry = createRegistry([
    sshServer({
      id: 'ssh-alpha',
      ssh: {
        host: 'alpha.example.org',
        user: 'ops-a',
        port: 22,
        privateKeyPath: '/etc/keys/alpha.key',
        knownHostsFile: '/etc/kh/alpha',
      },
    }),
    sshServer({
      id: 'ssh-beta',
      ssh: {
        host: 'beta.example.org',
        user: 'ops-b',
        port: 2222,
        privateKeyPath: '/etc/keys/beta.key',
        knownHostsFile: '/etc/kh/beta',
      },
    }),
    sshServer({
      id: 'ssh-gamma',
      ssh: {
        host: 'gamma.example.org',
        user: 'ops-c',
        port: 22,
        privateKeyPath: '',
        knownHostsFile: '',
      },
    }),
  ], subprocess)

  const [resA, resB, resC] = await Promise.all([
    registry.serviceStatus('ssh-alpha', signal),
    registry.serviceStatus('ssh-beta', signal),
    registry.serviceStatus('ssh-gamma', signal),
  ])

  assert.equal(resA.success, true)
  assert.equal(resA.server_id, 'ssh-alpha')
  assert.equal(resA.data.node, 'alpha')

  assert.equal(resB.success, false)
  assert.equal(resB.server_id, 'ssh-beta')
  assert.equal(resB.error.code, ErrorCodes.CONNECTION_FAILED)
  assert.equal(resB.error.message.includes('alpha'), false)
  assert.equal(resB.error.message.includes('beta.example.org'), false)

  assert.equal(resC.success, true)
  assert.equal(resC.server_id, 'ssh-gamma')
  assert.equal(resC.data.node, 'gamma')

  // Verify each call carried only its own key and known_hosts
  const alphaCall = subprocess.calls.find((c) => c.includes('ops-a@alpha.example.org'))
  const betaCall = subprocess.calls.find((c) => c.includes('ops-b@beta.example.org'))
  const gammaCall = subprocess.calls.find((c) => c.includes('ops-c@gamma.example.org'))

  assert.ok(alphaCall.includes('/etc/keys/alpha.key'))
  assert.equal(alphaCall.includes('/etc/keys/beta.key'), false)
  assert.ok(alphaCall.includes('IdentitiesOnly=yes'))
  assert.ok(alphaCall.includes('UserKnownHostsFile=/etc/kh/alpha'))

  assert.ok(betaCall.includes('/etc/keys/beta.key'))
  assert.equal(betaCall.includes('/etc/keys/alpha.key'), false)
  assert.ok(betaCall.includes('IdentitiesOnly=yes'))
  assert.ok(betaCall.includes('UserKnownHostsFile=/etc/kh/beta'))

  assert.equal(gammaCall.includes('-i'), false)
  assert.equal(gammaCall.includes('IdentitiesOnly=yes'), false)
  assert.equal(gammaCall.some((arg) => arg.includes('/etc/keys/')), false)
})

test('SSH-21 truncated stdout and truncated stderr never leak split secrets while keeping accurate classification', async () => {
  // 1. Truncated stdout -> INVALID_ARGUMENT, never leaks payload
  const truncOutSub = createSshSubprocess(() => ({
    exitCode: 0,
    stdout: '{"ok":true,"data":{"token":"TRUNCATED_OUT_SECRET_111"',
    stdoutLossy: true,
    stderr: '',
  }))
  const resOut = await createRegistry([sshServer()], truncOutSub).configShow('edge-1', signal)
  assert.equal(resOut.success, false)
  assert.equal(resOut.server_id, 'edge-1')
  assert.equal(resOut.error.code, ErrorCodes.INVALID_ARGUMENT)
  assert.equal(JSON.stringify(resOut).includes('TRUNCATED_OUT_SECRET_111'), false)

  // 2. Truncated stderr with exit 255 -> CONNECTION_FAILED, omits raw stderr tail
  const trunc255Sub = createSshSubprocess(() => ({
    exitCode: 255,
    stdout: '',
    stderr: 'SPLIT_KEY_TAIL_222 ssh: connect to host 10.1.2.3: Connection refused',
    stderrLossy: true,
  }))
  const res255 = await createRegistry([sshServer()], trunc255Sub).probe('edge-1', signal)
  assert.equal(res255.success, false)
  assert.equal(res255.error.code, ErrorCodes.CONNECTION_FAILED)
  assert.equal(JSON.stringify(res255).includes('SPLIT_KEY_TAIL_222'), false)

  // 3. Truncated stderr with exit 127 -> CLI_NOT_FOUND, omits raw stderr tail
  const trunc127Sub = createSshSubprocess(() => ({
    exitCode: 127,
    stdout: '',
    stderr: 'SPLIT_KEY_TAIL_333 fast-https: command not found',
    stderrLossy: true,
  }))
  const res127 = await createRegistry([sshServer()], trunc127Sub).probe('edge-1', signal)
  assert.equal(res127.success, false)
  assert.equal(res127.error.code, 'CLI_NOT_FOUND')
  assert.equal(JSON.stringify(res127).includes('SPLIT_KEY_TAIL_333'), false)

  // 4. Truncated stderr with exit 126 -> PERMISSION_DENIED, omits raw stderr tail
  const trunc126Sub = createSshSubprocess(() => ({
    exitCode: 126,
    stdout: '',
    stderr: 'SPLIT_KEY_TAIL_444 permission denied',
    stderrLossy: true,
  }))
  const res126 = await createRegistry([sshServer()], trunc126Sub).probe('edge-1', signal)
  assert.equal(res126.success, false)
  assert.equal(res126.error.code, ErrorCodes.PERMISSION_DENIED)
  assert.equal(JSON.stringify(res126).includes('SPLIT_KEY_TAIL_444'), false)

  // 5. Truncated stderr alongside valid complete JSON stdout -> succeeds without leaking stderr
  const validWithTruncStderr = createSshSubprocess(() => ({
    exitCode: 0,
    stdout: JSON.stringify({
      ok: true,
      command: 'service.status',
      request_id: null,
      data: { status: 'running' },
      warnings: [],
    }),
    stderr: 'SPLIT_KEY_TAIL_555',
    stderrLossy: true,
  }))
  const resValid = await createRegistry([sshServer()], validWithTruncStderr).serviceStatus('edge-1', signal)
  assert.equal(resValid.success, true)
  assert.equal(JSON.stringify(resValid).includes('SPLIT_KEY_TAIL_555'), false)
})

test('SSH-22 plugin never retries, never switches servers, never falls back to HTTP or shell utilities', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', () => assert.fail('HTTP fallback must never run'))
  const subprocess = createSshSubprocess(() => ({
    exitCode: 255,
    stdout: '',
    stderr: 'ssh: connect to host edge-1.example.org port 22: Connection refused\n',
  }))

  const registry = createRegistry([
    sshServer({ id: 'edge-1', apiBaseUrl: 'https://edge-1.example.org/api' }),
    sshServer({ id: 'edge-2', ssh: { host: 'edge-2.example.org', user: 'fhreader' } }),
  ], subprocess)

  const res = await registry.serviceStatus('edge-1', signal)
  assert.equal(res.success, false)
  assert.equal(res.server_id, 'edge-1')
  assert.equal(res.error.code, ErrorCodes.CONNECTION_FAILED)
  assert.equal(subprocess.calls.length, 1, 'must execute exactly once without retry or failover')
  assert.equal(fetchMock.mock.callCount(), 0)

  const argvText = subprocess.calls[0].join(' ')
  assert.equal(argvText.includes('edge-2.example.org'), false)
  for (const banned of ['cat ', 'tail ', 'grep ', 'ls ', 'find ', 'systemctl ']) {
    assert.equal(argvText.includes(banned), false, `must never invoke shell utility ${banned}`)
  }

  // Direct runCli check on unclassified non-zero exit with non-JSON stdout (e.g. exit 2 crash) stays INVALID_ARGUMENT (not CONNECTION_FAILED)
  const crashTarget = {
    mode: 'ssh',
    async execCli() {
      return { exitCode: 2, stdout: 'unexpected non-json panic', stderr: 'internal panic', timedOut: false }
    },
  }
  const crashRes = await runCli(crashTarget, ['fast-https', 'service', 'status', '--json'], signal)
  assert.equal(crashRes.envelope.ok, false)
  assert.equal(crashRes.envelope.error.code, ErrorCodes.INVALID_ARGUMENT)
  assert.equal(crashRes.envelope.parseFailed, true)
})

test('SSH classifier unit tests and DSH tool execute/render end-to-end coverage', async () => {
  assert.equal(classifySshFailure({ exitCode: 255, stderr: 'Connection refused' })?.code, ErrorCodes.CONNECTION_FAILED)
  assert.equal(classifySshFailure({ exitCode: 255, stderr: 'Connection timed out' })?.code, ErrorCodes.CONNECTION_FAILED)
  assert.equal(classifySshFailure({ exitCode: 255, stderr: 'Permission denied (publickey).' })?.code, ErrorCodes.PERMISSION_DENIED)
  assert.equal(classifySshFailure({ exitCode: 127, stderr: 'sh: 1: fast-https: not found' })?.code, 'CLI_NOT_FOUND')
  assert.equal(classifySshFailure({ exitCode: 126, stderr: 'bash: /usr/bin/fast-https: Permission denied' })?.code, ErrorCodes.PERMISSION_DENIED)
  assert.equal(classifySshFailure({ exitCode: 1, stderr: 'Error: unknown flag: --json' })?.code, 'CAPABILITY_UNAVAILABLE')
  assert.equal(classifySshFailure({ exitCode: 5, stderr: 'ordinary error' }), null)
  assert.equal(classifySshFailure({ exitCode: 0, stderr: 'Host key verification failed.' }), null)

  // End-to-end DSH tool registration, execute, and render for remote CLI missing
  const subprocess = createSshSubprocess(() => ({
    exitCode: 127,
    stdout: '',
    stderr: 'bash: line 1: fast-https: command not found\n',
  }))
  const ctx = mountPlugin([sshServer({ id: 'remote-node' })], subprocess)
  try {
    const serverTool = ctx.registered.get('fast_https_server')
    const listed = await serverTool.execute({ action: 'list' }, { signal })
    assert.equal(listed.success, true)
    assert.deepEqual(listed.data.servers, [
      { id: 'remote-node', label: 'Edge SSH 1', mode: 'ssh', operations: 'read-only' },
    ])

    const probed = await serverTool.execute({ action: 'probe', server: 'remote-node' }, { signal })
    assert.equal(probed.success, false)
    assert.equal(probed.server_id, 'remote-node')
    assert.equal(probed.error.code, 'CLI_NOT_FOUND')
    const rendered = serverTool.output.render({ action: 'probe', server: 'remote-node' }, probed)[0].text
    assert.match(rendered, /\[untrusted data\]/)
    assert.match(rendered, /remote-node: CLI_NOT_FOUND/)
  } finally {
    ctx.teardown()
  }
})
