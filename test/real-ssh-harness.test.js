/**
 * Offline regression tests for the real SSH integration test harness and shared
 * real subprocess helper.
 *
 * Runs unconditionally in ordinary CI using temporary directories, placeholder
 * files, and synthetic data. Never connects to the network, never launches ssh,
 * and never touches ~/.ssh or real private keys.
 */

import assert from 'node:assert/strict'
import { chmod, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { inspect } from 'node:util'
import {
  assertNoSshSensitiveLeak,
  buildRealSshServerEntry,
  extractRemoteArgv,
  isRealSshEnabled,
  loadRealSshConfig,
  RealSshConfigError,
  runRssh04ServiceStatus,
  runRssh05ConfigTest,
  runRssh07NoLeakAudit,
} from './real-ssh-harness.js'
import { sshArgv } from '../lib/ssh-target.js'
import {
  createRealSubprocess,
  mountPluginForTest,
  resolveRealExecutable,
  summarizeSubprocessExecution,
} from './real-subprocess-helper.js'

/**
 * Create a temporary isolated fixture directory with synthetic placeholder key
 * and known_hosts files (not real credentials).
 */
async function createFixtureEnv() {
  const dir = await mkdtemp(join(tmpdir(), 'fh-ssh-harness-test-'))
  const fakeHome = join(dir, 'home')
  const fakePersonalSsh = join(fakeHome, '.ssh')
  await mkdir(fakePersonalSsh, { recursive: true })

  const keyFile = join(dir, 'isolated_test_key_placeholder')
  const knownHostsFile = join(dir, 'isolated_known_hosts')
  await writeFile(keyFile, 'PLACEHOLDER-NOT-A-REAL-KEY\n', { mode: 0o600 })
  await chmod(keyFile, 0o600)
  await writeFile(knownHostsFile, '[127.0.0.1]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPlaceholder\n', { mode: 0o644 })

  const env = {
    FAST_HTTPS_REAL_SSH: '1',
    FAST_HTTPS_SSH_HOST: '127.0.0.1',
    FAST_HTTPS_SSH_PORT: '2222',
    FAST_HTTPS_SSH_USER: 'fhreader',
    FAST_HTTPS_SSH_IDENTITY_FILE: keyFile,
    FAST_HTTPS_SSH_KNOWN_HOSTS_FILE: knownHostsFile,
    FAST_HTTPS_SSH_CLI_PATH: '/usr/bin/fast-https',
  }

  return {
    dir,
    fakeHome,
    fakePersonalSsh,
    keyFile,
    knownHostsFile,
    env,
    async cleanup() {
      await rm(dir, { recursive: true, force: true })
    },
  }
}

test('HARNESS-01 gate stays closed unless FAST_HTTPS_REAL_SSH is strictly "1"', async () => {
  for (const value of [undefined, '', '0', 'true', 'yes', '1 ', ' 1']) {
    assert.equal(isRealSshEnabled({ FAST_HTTPS_REAL_SSH: value }), false)
    await assert.rejects(
      () => loadRealSshConfig({ FAST_HTTPS_REAL_SSH: value }),
      (error) => error instanceof RealSshConfigError && error.code === 'NOT_ENABLED',
    )
  }
  assert.equal(isRealSshEnabled({ FAST_HTTPS_REAL_SSH: '1' }), true)
})

test('HARNESS-02 missing required env vars fail safely without leaking values', async () => {
  const fx = await createFixtureEnv()
  try {
    const required = [
      'FAST_HTTPS_SSH_HOST',
      'FAST_HTTPS_SSH_PORT',
      'FAST_HTTPS_SSH_USER',
      'FAST_HTTPS_SSH_IDENTITY_FILE',
      'FAST_HTTPS_SSH_KNOWN_HOSTS_FILE',
    ]
    for (const key of required) {
      const env = { ...fx.env }
      delete env[key]
      await assert.rejects(
        () => loadRealSshConfig(env, { homeDir: fx.fakeHome }),
        (error) => {
          assert.ok(error instanceof RealSshConfigError)
          assert.equal(error.code, 'MISSING_REQUIRED')
          assert.ok(error.message.includes(key))
          assert.equal(error.message.includes(fx.keyFile), false)
          assert.equal(error.message.includes(fx.knownHostsFile), false)
          return true
        },
      )
    }
  } finally {
    await fx.cleanup()
  }
})

test('HARNESS-03 non-loopback hosts and aliases are strictly rejected', async () => {
  const fx = await createFixtureEnv()
  try {
    const forbiddenHosts = [
      '192.168.1.10',
      '10.0.0.5',
      '127.0.0.2',
      '0.0.0.0',
      'localhost',
      '::1',
      'prod.example.org',
      'ssh-alias',
      '-oProxyCommand=id',
      '127.0.0.1 ',
    ]
    for (const host of forbiddenHosts) {
      await assert.rejects(
        () => loadRealSshConfig({ ...fx.env, FAST_HTTPS_SSH_HOST: host }, { homeDir: fx.fakeHome }),
        (error) => {
          assert.ok(error instanceof RealSshConfigError)
          assert.equal(error.code, 'NON_LOOPBACK_HOST')
          assert.equal(error.message.includes(host), false, 'error must not echo rejected host value')
          return true
        },
      )
    }
  } finally {
    await fx.cleanup()
  }
})

test('HARNESS-04 root user and invalid usernames are rejected', async () => {
  const fx = await createFixtureEnv()
  try {
    for (const user of ['root', 'ROOT', 'Root', 'ｒｏｏｔ']) {
      await assert.rejects(
        () => loadRealSshConfig({ ...fx.env, FAST_HTTPS_SSH_USER: user }, { homeDir: fx.fakeHome }),
        (error) => error instanceof RealSshConfigError && error.code === 'ROOT_USER_FORBIDDEN',
      )
    }
    for (const badUser of ['user name', '-bad', 'user@host', 'user:pass', 'user\nroot']) {
      await assert.rejects(
        () => loadRealSshConfig({ ...fx.env, FAST_HTTPS_SSH_USER: badUser }, { homeDir: fx.fakeHome }),
        (error) => {
          assert.ok(error instanceof RealSshConfigError)
          assert.equal(error.code, 'INVALID_SSH_CONFIG')
          assert.equal(error.message.includes(badUser), false)
          return true
        },
      )
    }
  } finally {
    await fx.cleanup()
  }
})

test('HARNESS-05 invalid ports are strictly rejected', async () => {
  const fx = await createFixtureEnv()
  try {
    for (const badPort of ['0', '-1', '65536', '99999', 'abc-port-sentinel', '22.5', '2222 ', ' 2222', '+2222', '0x16']) {
      await assert.rejects(
        () => loadRealSshConfig({ ...fx.env, FAST_HTTPS_SSH_PORT: badPort }, { homeDir: fx.fakeHome }),
        (error) => {
          assert.ok(error instanceof RealSshConfigError)
          assert.ok(['INVALID_INTEGER', 'OUT_OF_RANGE'].includes(error.code))
          if (badPort.length >= 4) {
            assert.equal(error.message.includes(badPort.trim()), false, 'error must not echo rejected port value')
          }
          return true
        },
      )
    }
  } finally {
    await fx.cleanup()
  }
})

test('HARNESS-06 identity file validates path, regular file, permissions, and ~/.ssh isolation without leaking path', async () => {
  const fx = await createFixtureEnv()
  try {
    // Valid 0600 and 0400 pass.
    const cfg600 = await loadRealSshConfig(fx.env, { homeDir: fx.fakeHome })
    assert.equal(cfg600.ssh.host, '127.0.0.1')
    assert.equal(cfg600.ssh.port, 2222)

    await chmod(fx.keyFile, 0o400)
    const cfg400 = await loadRealSshConfig(fx.env, { homeDir: fx.fakeHome })
    assert.equal(cfg400.ssh.user, 'fhreader')

    // Overly permissive or unreadable modes fail safely.
    for (const badMode of [0o644, 0o640, 0o604, 0o660, 0o700, 0o000]) {
      await chmod(fx.keyFile, badMode)
      await assert.rejects(
        () => loadRealSshConfig(fx.env, { homeDir: fx.fakeHome }),
        (error) => {
          assert.ok(error instanceof RealSshConfigError)
          assert.ok(['INVALID_KEY_PERMISSIONS', 'FILE_NOT_READABLE'].includes(error.code))
          assert.equal(error.message.includes(fx.keyFile), false)
          return true
        },
      )
    }
    await chmod(fx.keyFile, 0o600)

    // Relative path rejected.
    await assert.rejects(
      () => loadRealSshConfig({ ...fx.env, FAST_HTTPS_SSH_IDENTITY_FILE: './relative_key' }, { homeDir: fx.fakeHome }),
      (error) => error instanceof RealSshConfigError && error.code === 'PATH_NOT_ABSOLUTE',
    )

    // Missing file rejected.
    const missingKey = join(fx.dir, 'does_not_exist_key')
    await assert.rejects(
      () => loadRealSshConfig({ ...fx.env, FAST_HTTPS_SSH_IDENTITY_FILE: missingKey }, { homeDir: fx.fakeHome }),
      (error) => {
        assert.ok(error instanceof RealSshConfigError)
        assert.equal(error.code, 'FILE_NOT_FOUND')
        assert.equal(error.message.includes(missingKey), false)
        return true
      },
    )

    // Directory rejected.
    const dirAsKey = join(fx.dir, 'key_dir')
    await mkdir(dirAsKey, { mode: 0o700 })
    await assert.rejects(
      () => loadRealSshConfig({ ...fx.env, FAST_HTTPS_SSH_IDENTITY_FILE: dirAsKey }, { homeDir: fx.fakeHome }),
      (error) => error instanceof RealSshConfigError && error.code === 'NOT_REGULAR_FILE',
    )

    // Symlink rejected.
    const symlinkKey = join(fx.dir, 'symlink_key')
    await symlink(fx.keyFile, symlinkKey)
    await assert.rejects(
      () => loadRealSshConfig({ ...fx.env, FAST_HTTPS_SSH_IDENTITY_FILE: symlinkKey }, { homeDir: fx.fakeHome }),
      (error) => error instanceof RealSshConfigError && error.code === 'SYMLINK_FORBIDDEN',
    )

    // File under simulated ~/.ssh rejected.
    const personalKey = join(fx.fakePersonalSsh, 'id_ed25519')
    await writeFile(personalKey, 'PLACEHOLDER\n', { mode: 0o600 })
    await chmod(personalKey, 0o600)
    await assert.rejects(
      () => loadRealSshConfig({ ...fx.env, FAST_HTTPS_SSH_IDENTITY_FILE: personalKey }, { homeDir: fx.fakeHome }),
      (error) => {
        assert.ok(error instanceof RealSshConfigError)
        assert.equal(error.code, 'PERSONAL_SSH_FORBIDDEN')
        assert.equal(error.message.includes(personalKey), false)
        return true
      },
    )
  } finally {
    await fx.cleanup()
  }
})

test('HARNESS-07 known_hosts validates existence, non-empty regular file, bypass rejection, and ~/.ssh isolation', async () => {
  const fx = await createFixtureEnv()
  try {
    // Missing known_hosts rejected.
    const missingKh = join(fx.dir, 'missing_known_hosts')
    await assert.rejects(
      () => loadRealSshConfig({ ...fx.env, FAST_HTTPS_SSH_KNOWN_HOSTS_FILE: missingKh }, { homeDir: fx.fakeHome }),
      (error) => {
        assert.ok(error instanceof RealSshConfigError)
        assert.equal(error.code, 'FILE_NOT_FOUND')
        assert.equal(error.message.includes(missingKh), false)
        return true
      },
    )

    // Bypass values (/dev/null, none) rejected by production validateSshConfig.
    for (const bypass of ['/dev/null', 'none', 'NONE']) {
      await assert.rejects(
        () => loadRealSshConfig({ ...fx.env, FAST_HTTPS_SSH_KNOWN_HOSTS_FILE: bypass }, { homeDir: fx.fakeHome }),
        (error) => error instanceof RealSshConfigError && error.code === 'INVALID_SSH_CONFIG',
      )
    }

    // Empty known_hosts rejected.
    const emptyKh = join(fx.dir, 'empty_known_hosts')
    await writeFile(emptyKh, '')
    await assert.rejects(
      () => loadRealSshConfig({ ...fx.env, FAST_HTTPS_SSH_KNOWN_HOSTS_FILE: emptyKh }, { homeDir: fx.fakeHome }),
      (error) => error instanceof RealSshConfigError && error.code === 'EMPTY_KNOWN_HOSTS',
    )

    // Symlink known_hosts rejected.
    const symlinkKh = join(fx.dir, 'symlink_known_hosts')
    await symlink(fx.knownHostsFile, symlinkKh)
    await assert.rejects(
      () => loadRealSshConfig({ ...fx.env, FAST_HTTPS_SSH_KNOWN_HOSTS_FILE: symlinkKh }, { homeDir: fx.fakeHome }),
      (error) => error instanceof RealSshConfigError && error.code === 'SYMLINK_FORBIDDEN',
    )

    // Personal ~/.ssh/known_hosts rejected.
    const personalKh = join(fx.fakePersonalSsh, 'known_hosts')
    await writeFile(personalKh, '[127.0.0.1]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPlaceholder\n')
    await assert.rejects(
      () => loadRealSshConfig({ ...fx.env, FAST_HTTPS_SSH_KNOWN_HOSTS_FILE: personalKh }, { homeDir: fx.fakeHome }),
      (error) => {
        assert.ok(error instanceof RealSshConfigError)
        assert.equal(error.code, 'PERSONAL_SSH_FORBIDDEN')
        assert.equal(error.message.includes(personalKh), false)
        return true
      },
    )
  } finally {
    await fx.cleanup()
  }
})

test('HARNESS-08 forbidden override env vars and permissive expectation settings are rejected', async () => {
  const fx = await createFixtureEnv()
  try {
    const forbiddenOverrides = [
      ['FAST_HTTPS_SSH_COMMAND', '/tmp/fake-ssh-sentinel'],
      ['FAST_HTTPS_SSH_BIN', '/usr/bin/ssh-sentinel'],
      ['FAST_HTTPS_SSH_EXTRA_ARGS', '-o StrictHostKeyChecking=no'],
      ['FAST_HTTPS_SSH_PASSWORD', 'secret-pw-marker'],
      ['FAST_HTTPS_SSH_PRIVATE_KEY', '-----BEGIN OPENSSH PRIVATE KEY-----'],
      ['FAST_HTTPS_SSH_STRICT_HOST_KEY_CHECKING', 'accept-new-sentinel'],
    ]
    for (const [envName, envVal] of forbiddenOverrides) {
      await assert.rejects(
        () => loadRealSshConfig({ ...fx.env, [envName]: envVal }, { homeDir: fx.fakeHome }),
        (error) => {
          assert.ok(error instanceof RealSshConfigError)
          assert.equal(error.code, 'FORBIDDEN_ENV_OVERRIDE')
          assert.equal(error.message.includes(envVal), false, 'error must never echo secret/override value')
          return true
        },
      )
    }
    await assert.rejects(
      () => loadRealSshConfig({ ...fx.env, FAST_HTTPS_SSH_STRICT_HOST_KEY_CHECKING: 'no' }, { homeDir: fx.fakeHome }),
      (error) => error instanceof RealSshConfigError && error.code === 'FORBIDDEN_ENV_OVERRIDE',
    )

    // Config test expectation must not accept arbitrary errors or wildcards.
    for (const badExpect of ['any', '*', 'error', 'error:', 'error:*', 'error:CONNECTION_FAILED', 'error:UNKNOWN']) {
      await assert.rejects(
        () => loadRealSshConfig({ ...fx.env, FAST_HTTPS_SSH_EXPECT_CONFIG_TEST: badExpect }, { homeDir: fx.fakeHome }),
        (error) => error instanceof RealSshConfigError && error.code === 'INVALID_EXPECTATION',
      )
    }

    // Valid explicit config test error expectation passes.
    const cfgErr = await loadRealSshConfig(
      { ...fx.env, FAST_HTTPS_SSH_EXPECT_CONFIG_TEST: 'error:CONFIG_INVALID' },
      { homeDir: fx.fakeHome },
    )
    assert.deepEqual(cfgErr.expectations.configTest, { kind: 'error', code: 'CONFIG_INVALID' })

    // Invalid service status expectation rejected.
    await assert.rejects(
      () => loadRealSshConfig({ ...fx.env, FAST_HTTPS_SSH_EXPECT_SERVICE_STATUS: 'healthy' }, { homeDir: fx.fakeHome }),
      (error) => error instanceof RealSshConfigError && error.code === 'INVALID_EXPECTATION',
    )

    // Relative cliPath rejected.
    await assert.rejects(
      () => loadRealSshConfig({ ...fx.env, FAST_HTTPS_SSH_CLI_PATH: 'fast-https' }, { homeDir: fx.fakeHome }),
      (error) => error instanceof RealSshConfigError && error.code === 'INVALID_CLI_PATH',
    )
  } finally {
    await fx.cleanup()
  }
})

test('HARNESS-09 invalid configuration triggers zero external calls and leak detector catches sensitive fields', async () => {
  const fx = await createFixtureEnv()
  try {
    const subprocess = createRealSubprocess({ allowedBareCommands: ['ssh'] })
    let loaded = null
    await assert.rejects(
      async () => {
        loaded = await loadRealSshConfig({ ...fx.env, FAST_HTTPS_SSH_HOST: '10.1.2.3' }, { homeDir: fx.fakeHome })
      },
      (error) => error instanceof RealSshConfigError,
    )
    assert.equal(loaded, null)
    assert.equal(subprocess.resolveCalls.length, 0)
    assert.equal(subprocess.spawnCalls.length, 0)

    // Valid config mounted in plugin: list produces zero external calls and passes leak checks.
    const cfg = await loadRealSshConfig(fx.env, { homeDir: fx.fakeHome })
    const serverEntry = buildRealSshServerEntry(cfg)
    const argv = sshArgv(serverEntry.ssh, [serverEntry.cliPath, 'service', 'version', '--json'], serverEntry.id)
    assert.ok(argv.includes('-F') && argv[argv.indexOf('-F') + 1] === 'none')
    assert.ok(argv.includes('StrictHostKeyChecking=yes'))
    assert.ok(argv.includes('IdentitiesOnly=yes'))
    assert.ok(argv.includes('IdentityAgent=none'))
    assert.ok(argv.includes(`UserKnownHostsFile=${cfg.ssh.knownHostsFile}`))
    assert.ok(argv.includes(`IdentityFile=${cfg.ssh.privateKeyPath}`))
    assert.equal(argv[argv.indexOf('--') + 1], 'fhreader@127.0.0.1')

    const ctx = mountPluginForTest({
      subprocess,
      config: {
        servers: [serverEntry],
      },
    })
    try {
      const serverTool = ctx.registered.get('fast_https_server')
      const listed = await serverTool.execute({ action: 'list' }, { signal: new AbortController().signal })
      assert.equal(subprocess.resolveCalls.length, 0)
      assert.equal(subprocess.spawnCalls.length, 0)
      assertNoSshSensitiveLeak(listed, cfg)

      // Leak detector must catch leaked identity path, known_hosts, user@host, SSH flags, and raw errors.
      for (const leakySample of [
        { message: `failed reading ${cfg.ssh.privateKeyPath}` },
        { message: `offending key in ${cfg.ssh.knownHostsFile}` },
        { message: `connecting to ${cfg.ssh.user}@${cfg.ssh.host}` },
        { message: 'arg: IdentityFile=/tmp/x' },
        { message: 'Permission denied (publickey).' },
        { message: '-----BEGIN OPENSSH PRIVATE KEY-----' },
      ]) {
        assert.throws(
          () => assertNoSshSensitiveLeak(leakySample, cfg),
          /leaked sensitive SSH detail/,
        )
      }
    } finally {
      ctx.teardown()
      await subprocess.cleanup()
    }
  } finally {
    await fx.cleanup()
  }
})

test('HARNESS-10 shared real subprocess helper enforces shell:false, byte caps, AbortSignal, and cleanup', async () => {
  const subprocess = createRealSubprocess()
  try {
    // 1. Bare commands rejected by default; allowed bare ssh resolved strictly via PATH; absolute path resolved.
    await assert.rejects(
      () => resolveRealExecutable('ssh'),
      /expected an absolute executable path/,
    )
    const binDir = await mkdtemp(join(tmpdir(), 'fh-bin-resolve-'))
    try {
      const dummySsh = join(binDir, 'ssh')
      await writeFile(dummySsh, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      await chmod(dummySsh, 0o755)
      const resolvedSsh = await resolveRealExecutable('ssh', {
        allowedBareCommands: ['ssh'],
        pathEnv: binDir,
      })
      assert.equal(resolvedSsh, dummySsh)

      // Missing bare command in empty search dir throws ENOENT.
      const emptyDir = join(binDir, 'empty')
      await mkdir(emptyDir)
      await assert.rejects(
        () => resolveRealExecutable('ssh', { allowedBareCommands: ['ssh'], pathEnv: emptyDir }),
        (error) => error?.code === 'ENOENT',
      )
    } finally {
      await rm(binDir, { recursive: true, force: true })
    }
    const nodeBin = await subprocess.resolveExecutable(process.execPath)
    assert.equal(nodeBin, process.execPath)

    // Missing executable throws ENOENT.
    await assert.rejects(
      () => subprocess.resolveExecutable('/nonexistent/fast-https-missing-bin'),
      (error) => error?.code === 'ENOENT',
    )

    // 2. shell: false — shell metacharacters stay literal argv tokens.
    const literalToken = 'safe; echo INJECTED_SHELL'
    const echoHandle = subprocess.spawn({
      argv: [nodeBin, '-e', 'process.stdout.write(process.argv[1])', literalToken],
      cwd: process.cwd(),
      stdio: { stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } },
      signal: new AbortController().signal,
    })
    const echoDone = await echoHandle.done
    assert.equal(echoDone.exitCode, 0)
    const echoOut = echoHandle.collected.stdout.readFrom(0)
    assert.equal(echoOut.text, literalToken)
    assert.equal(echoOut.lossy, false)

    // 3. stdout / stderr maxBytes truncation sets lossy: true.
    const truncHandle = subprocess.spawn({
      argv: [nodeBin, '-e', 'process.stdout.write("A".repeat(200)); process.stderr.write("B".repeat(200));'],
      cwd: process.cwd(),
      stdio: { stdout: { maxBytes: 32 }, stderr: { maxBytes: 16 } },
      signal: new AbortController().signal,
    })
    const truncDone = await truncHandle.done
    assert.equal(truncDone.exitCode, 0)
    const truncStdout = truncHandle.collected.stdout.readFrom(0)
    const truncStderr = truncHandle.collected.stderr.readFrom(0)
    assert.equal(truncStdout.text.length, 32)
    assert.equal(truncStdout.lossy, true)
    assert.equal(truncStderr.text.length, 16)
    assert.equal(truncStderr.lossy, true)

    // 4. Pre-aborted signal rejects before spawning.
    const preAborted = new AbortController()
    preAborted.abort()
    const countBefore = subprocess.spawnCalls.length
    assert.throws(
      () => subprocess.spawn({
        argv: [nodeBin, '-e', 'process.exit(0)'],
        cwd: process.cwd(),
        stdio: { stdout: { maxBytes: 64 }, stderr: { maxBytes: 64 } },
        signal: preAborted.signal,
      }),
      (error) => error?.name === 'AbortError',
    )
    assert.equal(subprocess.spawnCalls.length, countBefore)

    // 5. In-flight AbortSignal terminates child cleanly and leaves zero active processes.
    const inflight = new AbortController()
    const sleepHandle = subprocess.spawn({
      argv: [nodeBin, '-e', 'setTimeout(() => {}, 30000)'],
      cwd: process.cwd(),
      stdio: { stdout: { maxBytes: 64 }, stderr: { maxBytes: 64 } },
      graceMs: 200,
      signal: inflight.signal,
    })
    assert.equal(subprocess.activeCount, 1)
    setTimeout(() => inflight.abort(), 30)
    const sleepDone = await sleepHandle.done
    assert.ok(sleepDone.signal === 'SIGTERM' || sleepDone.signal === 'SIGKILL' || sleepDone.exitCode !== 0)
    assert.equal(subprocess.activeCount, 0)
  } finally {
    await subprocess.cleanup()
    assert.equal(subprocess.activeCount, 0)
  }
})

test('HARNESS-11 test helpers and integration test files are excluded from npm package payload', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.ok(Array.isArray(pkg.files))
  for (const entry of pkg.files) {
    assert.equal(entry.startsWith('test'), false, `package.json files must not include test entry: ${entry}`)
    assert.equal(entry.includes('real-ssh'), false)
    assert.equal(entry.includes('real-subprocess'), false)
  }
})

/**
 * Create an offline synthetic subprocess that records execution evidence in the
 * same shape as `createRealSubprocess`, for TDD verification of RSSH runners.
 *
 * @param {Awaited<ReturnType<typeof loadRealSshConfig>>} cfg
 * @param {(ctx: { remoteArgv: string[], index: number }) => {
 *   exitCode?: number | null,
 *   signal?: string | null,
 *   stdout?: string,
 *   stderr?: string,
 *   stdoutLossy?: boolean,
 *   stderrLossy?: boolean,
 * }} handler
 */
function createSyntheticSshEnv(cfg, handler) {
  const resolveCalls = []
  const spawnCalls = []
  const executionRecords = []

  const subprocess = {
    resolveCalls,
    spawnCalls,
    executionRecords,
    activeCount: 0,
    async resolveExecutable(command) {
      resolveCalls.push(command)
      return `/usr/bin/${command}`
    },
    spawn({ argv }) {
      const index = spawnCalls.length
      spawnCalls.push([...argv])
      const remoteArgv = extractRemoteArgv(argv)
      const outcome = handler({ remoteArgv, index })
      const exitCode = outcome.exitCode === undefined ? 0 : outcome.exitCode
      const termSignal = outcome.signal ?? null
      const stdout = outcome.stdout ?? ''
      const stderr = outcome.stderr ?? ''
      const stdoutLossy = Boolean(outcome.stdoutLossy)
      const stderrLossy = Boolean(outcome.stderrLossy)

      executionRecords.push(summarizeSubprocessExecution({
        index,
        transport: 'ssh',
        remoteArgv,
        exitCode,
        signal: termSignal,
        spawnError: false,
        stdout,
        stdoutTruncated: stdoutLossy,
        stderrTruncated: stderrLossy,
      }))

      return {
        done: Promise.resolve({ exitCode, signal: termSignal }),
        terminate() {},
        collected: {
          stdout: { readFrom: () => ({ text: stdout, nextOffset: stdout.length, lossy: stdoutLossy }) },
          stderr: { readFrom: () => ({ text: stderr, nextOffset: stderr.length, lossy: stderrLossy }) },
        },
      }
    },
    async cleanup() {},
  }

  const ctx = mountPluginForTest({
    subprocess,
    config: {
      defaultServer: '',
      commandTimeoutSecs: cfg.commandTimeoutSecs,
      servers: [buildRealSshServerEntry(cfg)],
    },
  })

  return {
    cfg,
    ctx,
    subprocess,
    signal: new AbortController().signal,
    async close() {
      ctx.teardown()
    },
  }
}

test('HARNESS-12 R02 rejects dot-dot prefixed names in ~/.ssh, same file / hardlink for key and known_hosts, and empty identity file', async () => {
  const fx = await createFixtureEnv()
  try {
    // 1. Regular files inside ~/.ssh starting with ".." must still be rejected.
    const dotDotKey = join(fx.fakePersonalSsh, '..id_ed25519')
    await writeFile(dotDotKey, 'PLACEHOLDER-KEY\n', { mode: 0o600 })
    await chmod(dotDotKey, 0o600)
    await assert.rejects(
      () => loadRealSshConfig({ ...fx.env, FAST_HTTPS_SSH_IDENTITY_FILE: dotDotKey }, { homeDir: fx.fakeHome }),
      (error) => {
        assert.ok(error instanceof RealSshConfigError)
        assert.equal(error.code, 'PERSONAL_SSH_FORBIDDEN')
        assert.equal(error.message.includes(dotDotKey), false)
        return true
      },
    )

    const dotDotKh = join(fx.fakePersonalSsh, '..known_hosts')
    await writeFile(dotDotKh, '[127.0.0.1]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPlaceholder\n')
    await assert.rejects(
      () => loadRealSshConfig({ ...fx.env, FAST_HTTPS_SSH_KNOWN_HOSTS_FILE: dotDotKh }, { homeDir: fx.fakeHome }),
      (error) => {
        assert.ok(error instanceof RealSshConfigError)
        assert.equal(error.code, 'PERSONAL_SSH_FORBIDDEN')
        assert.equal(error.message.includes(dotDotKh), false)
        return true
      },
    )

    // Sibling directory like ~/.ssh-isolated remains allowed.
    const siblingDir = join(fx.fakeHome, '.ssh-isolated')
    await mkdir(siblingDir, { recursive: true })
    const siblingKey = join(siblingDir, 'id_ed25519')
    await writeFile(siblingKey, 'PLACEHOLDER-SIBLING\n', { mode: 0o600 })
    await chmod(siblingKey, 0o600)
    const siblingCfg = await loadRealSshConfig(
      { ...fx.env, FAST_HTTPS_SSH_IDENTITY_FILE: siblingKey },
      { homeDir: fx.fakeHome },
    )
    assert.equal(siblingCfg.ssh.privateKeyPath, siblingKey)

    // 2. Identity file and known_hosts pointing to the same path must be rejected.
    await assert.rejects(
      () => loadRealSshConfig(
        { ...fx.env, FAST_HTTPS_SSH_KNOWN_HOSTS_FILE: fx.keyFile },
        { homeDir: fx.fakeHome },
      ),
      (error) => {
        assert.ok(error instanceof RealSshConfigError)
        assert.equal(error.code, 'SAME_IDENTITY_AND_KNOWN_HOSTS')
        assert.equal(error.message.includes(fx.keyFile), false)
        return true
      },
    )

    // Hardlink to the same underlying file must also be rejected.
    const hardlinkPath = join(fx.dir, 'hardlinked_known_hosts')
    await link(fx.keyFile, hardlinkPath)
    await assert.rejects(
      () => loadRealSshConfig(
        { ...fx.env, FAST_HTTPS_SSH_KNOWN_HOSTS_FILE: hardlinkPath },
        { homeDir: fx.fakeHome },
      ),
      (error) => {
        assert.ok(error instanceof RealSshConfigError)
        assert.equal(error.code, 'SAME_IDENTITY_AND_KNOWN_HOSTS')
        assert.equal(error.message.includes(hardlinkPath), false)
        return true
      },
    )

    // 3. Empty identity file (0 bytes) must be rejected.
    const emptyKey = join(fx.dir, 'empty_key')
    await writeFile(emptyKey, '', { mode: 0o600 })
    await chmod(emptyKey, 0o600)
    await assert.rejects(
      () => loadRealSshConfig({ ...fx.env, FAST_HTTPS_SSH_IDENTITY_FILE: emptyKey }, { homeDir: fx.fakeHome }),
      (error) => {
        assert.ok(error instanceof RealSshConfigError)
        assert.equal(error.code, 'EMPTY_IDENTITY_FILE')
        assert.equal(error.message.includes(emptyKey), false)
        return true
      },
    )
  } finally {
    await fx.cleanup()
  }
})

test('HARNESS-13 R01 RSSH-05 requires real config.validate JSON evidence and official exit code, rejecting SSH/126/127/signal/truncated false positives', async () => {
  const fx = await createFixtureEnv()
  try {
    const cfgPermDenied = await loadRealSshConfig(
      { ...fx.env, FAST_HTTPS_SSH_EXPECT_CONFIG_TEST: 'error:PERMISSION_DENIED' },
      { homeDir: fx.fakeHome },
    )

    // Scenario A: official config.validate JSON PERMISSION_DENIED with exit code 3 -> PASS (single invocation).
    const envA = createSyntheticSshEnv(cfgPermDenied, () => ({
      exitCode: 3,
      stdout: JSON.stringify({
        ok: false,
        command: 'config.validate',
        request_id: null,
        error: { code: 'PERMISSION_DENIED', message: 'cannot read config file', details: [] },
      }),
    }))
    try {
      await runRssh05ConfigTest(envA)
      assert.equal(envA.subprocess.spawnCalls.length, 1, 'must reuse single invocation evidence')
    } finally {
      await envA.close()
    }

    // Scenario B: SSH public key auth failure (exit 255, no valid CLI JSON) -> MUST FAIL.
    const envB = createSyntheticSshEnv(cfgPermDenied, () => ({
      exitCode: 255,
      stdout: '',
      stderr: 'Permission denied (publickey).\n',
    }))
    try {
      await assert.rejects(() => runRssh05ConfigTest(envB))
    } finally {
      await envB.close()
    }

    // Scenario C: Remote CLI not executable (exit 126, no valid CLI JSON) -> MUST FAIL.
    const envC = createSyntheticSshEnv(cfgPermDenied, () => ({
      exitCode: 126,
      stdout: '',
      stderr: 'bash: /usr/bin/fast-https: Permission denied\n',
    }))
    try {
      await assert.rejects(() => runRssh05ConfigTest(envC))
    } finally {
      await envC.close()
    }

    // Additional negative cases: 127, signal termination, truncated stdout, bad JSON, wrong command, mismatched exit code.
    const negativeCases = [
      {
        name: 'remote CLI not found (127)',
        outcome: { exitCode: 127, stdout: '', stderr: 'fast-https: command not found\n' },
      },
      {
        name: 'terminated by signal',
        outcome: {
          exitCode: null,
          signal: 'SIGTERM',
          stdout: JSON.stringify({
            ok: false,
            command: 'config.validate',
            error: { code: 'PERMISSION_DENIED', message: 'denied' },
          }),
        },
      },
      {
        name: 'truncated stdout',
        outcome: {
          exitCode: 3,
          stdoutLossy: true,
          stdout: JSON.stringify({
            ok: false,
            command: 'config.validate',
            error: { code: 'PERMISSION_DENIED', message: 'denied' },
          }),
        },
      },
      {
        name: 'wrong command id',
        outcome: {
          exitCode: 3,
          stdout: JSON.stringify({
            ok: false,
            command: 'service.status',
            error: { code: 'PERMISSION_DENIED', message: 'denied' },
          }),
        },
      },
      {
        name: 'missing command id',
        outcome: {
          exitCode: 3,
          stdout: JSON.stringify({
            ok: false,
            error: { code: 'PERMISSION_DENIED', message: 'denied' },
          }),
        },
      },
      {
        name: 'exit code contradicts PERMISSION_DENIED (5 instead of 3)',
        outcome: {
          exitCode: 5,
          stdout: JSON.stringify({
            ok: false,
            command: 'config.validate',
            error: { code: 'PERMISSION_DENIED', message: 'denied' },
          }),
        },
      },
    ]

    for (const item of negativeCases) {
      const negEnv = createSyntheticSshEnv(cfgPermDenied, () => item.outcome)
      try {
        await assert.rejects(
          () => runRssh05ConfigTest(negEnv),
          `RSSH-05 must reject ${item.name}`,
        )
      } finally {
        await negEnv.close()
      }
    }

    // Official exit codes for CONFIG_INVALID (5) and NOT_FOUND (9) pass when matched and fail when contradicted.
    for (const [code, goodExit, badExit] of [
      ['CONFIG_INVALID', 5, 3],
      ['NOT_FOUND', 9, 5],
    ]) {
      const cfgCode = await loadRealSshConfig(
        { ...fx.env, FAST_HTTPS_SSH_EXPECT_CONFIG_TEST: `error:${code}` },
        { homeDir: fx.fakeHome },
      )
      const okEnv = createSyntheticSshEnv(cfgCode, () => ({
        exitCode: goodExit,
        stdout: JSON.stringify({
          ok: false,
          command: 'config.validate',
          request_id: null,
          error: { code, message: 'expected business error', details: [] },
        }),
      }))
      try {
        await runRssh05ConfigTest(okEnv)
      } finally {
        await okEnv.close()
      }

      const badEnv = createSyntheticSshEnv(cfgCode, () => ({
        exitCode: badExit,
        stdout: JSON.stringify({
          ok: false,
          command: 'config.validate',
          request_id: null,
          error: { code, message: 'contradicted exit code', details: [] },
        }),
      }))
      try {
        await assert.rejects(() => runRssh05ConfigTest(badEnv))
      } finally {
        await badEnv.close()
      }
    }

    // Valid config expectation: exit 0 + valid=true passes; missing command fails.
    const cfgValid = await loadRealSshConfig(fx.env, { homeDir: fx.fakeHome })
    const validEnv = createSyntheticSshEnv(cfgValid, () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        command: 'config.validate',
        request_id: null,
        data: { valid: true, file: '/etc/fast-https/fast-https.json', candidate: false },
        warnings: [],
      }),
    }))
    try {
      await runRssh05ConfigTest(validEnv)
    } finally {
      await validEnv.close()
    }

    const validWrongCmdEnv = createSyntheticSshEnv(cfgValid, () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        data: { valid: true, file: '/etc/fast-https/fast-https.json', candidate: false },
      }),
    }))
    try {
      await assert.rejects(() => runRssh05ConfigTest(validWrongCmdEnv))
    } finally {
      await validWrongCmdEnv.close()
    }
  } finally {
    await fx.cleanup()
  }
})

test('HARNESS-14 R03 failure assertions never leak sensitive markers and RSSH-07 fails when SSH queries fail', async () => {
  const fx = await createFixtureEnv()
  try {
    const cfg = await loadRealSshConfig(fx.env, { homeDir: fx.fakeHome })
    const customMarker = 'SYNTH-SENSITIVE-MARKER-98421'

    // 1. RSSH-04 with remote status containing identity path must fail without echoing the path in error or actual/expected.
    const leakyPathEnv = createSyntheticSshEnv(cfg, () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        command: 'service.status',
        request_id: null,
        data: {
          status: `leaked:${cfg.ssh.privateKeyPath}`,
          observed_at: '2026-12-26T00:00:00Z',
          source: 'pid_file+port_probe',
          ports: [],
        },
        warnings: [],
      }),
    }))
    try {
      let caught
      try {
        await runRssh04ServiceStatus(leakyPathEnv)
      } catch (error) {
        caught = error
      }
      assert.ok(caught instanceof Error, 'RSSH-04 must fail when status contains sensitive path')
      const reportText = `${caught.message}\n${inspect(caught)}`
      assert.equal(reportText.includes(cfg.ssh.privateKeyPath), false, 'error report must not contain privateKeyPath')
      assert.equal(reportText.includes('isolated_test_key_placeholder'), false, 'error report must not contain key basename')
    } finally {
      await leakyPathEnv.close()
    }

    // 2. RSSH-04 with unknown unexpected status containing custom marker must also not echo the raw status value.
    const leakyCustomEnv = createSyntheticSshEnv(cfg, () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        command: 'service.status',
        request_id: null,
        data: {
          status: customMarker,
          observed_at: '2026-12-26T00:00:00Z',
          source: 'pid_file+port_probe',
          ports: [],
        },
        warnings: [],
      }),
    }))
    try {
      let caught
      try {
        await runRssh04ServiceStatus(leakyCustomEnv)
      } catch (error) {
        caught = error
      }
      assert.ok(caught instanceof Error, 'RSSH-04 must fail on invalid status')
      const reportText = `${caught.message}\n${inspect(caught)}`
      assert.equal(reportText.includes(customMarker), false, 'failure assertion must never echo raw remote status')
    } finally {
      await leakyCustomEnv.close()
    }

    // 3. RSSH-07 must FAIL when all SSH queries fail with CONNECTION_FAILED.
    const allFailedEnv = createSyntheticSshEnv(cfg, () => ({
      exitCode: 255,
      stdout: '',
      stderr: 'ssh: connect to host 127.0.0.1 port 2222: Connection refused\n',
    }))
    try {
      await assert.rejects(
        () => runRssh07NoLeakAudit(allFailedEnv),
        'RSSH-07 must fail when SSH queries fail',
      )
    } finally {
      await allFailedEnv.close()
    }

    // 4. RSSH-07 passes when all 5 tool actions succeed and meet contract + non-leak assertions.
    const fullSuccessEnv = createSyntheticSshEnv(cfg, ({ remoteArgv }) => {
      const cmd = remoteArgv.slice(1, 3).join(' ')
      if (cmd === 'service version') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            command: 'service.version',
            request_id: null,
            data: { cli_version: 'V1.7.1', server_version: null },
            warnings: ['server_version unavailable: runtime snapshot unreachable'],
          }),
        }
      }
      if (cmd === 'config path') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            config: '/etc/fast-https/fast-https.json',
            cert: '/etc/fast-https/cert',
            log: '/var/log/fast-https',
            pid: '/run/fast-https/fast-https.pid',
            root_crt: '/usr/share/fast-https/httpdoc/root/root.crt',
            state: '/var/lib/fast-https',
          }),
        }
      }
      if (cmd === 'service status') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            command: 'service.status',
            request_id: null,
            data: {
              status: 'stopped',
              observed_at: '2026-12-26T00:00:00Z',
              source: 'pid_file+port_probe',
              ports: [{ port: 80, reachable: false }],
            },
            warnings: [],
          }),
        }
      }
      if (cmd === 'config validate') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            command: 'config.validate',
            request_id: null,
            data: { valid: true, file: '/etc/fast-https/fast-https.json', candidate: false },
            warnings: [],
          }),
        }
      }
      return { exitCode: 1, stdout: '' }
    })
    try {
      await runRssh07NoLeakAudit(fullSuccessEnv)
      assert.equal(fullSuccessEnv.subprocess.spawnCalls.length, 5)
      assert.equal(fullSuccessEnv.subprocess.executionRecords.length, 5)
    } finally {
      await fullSuccessEnv.close()
    }

    // 5. Execution evidence records from createRealSubprocess never retain raw stdout/stderr or SSH secrets.
    const realSub = createRealSubprocess()
    try {
      const secretStdout = ['RAW', 'STDOUT', 'SECRET', 'TOKEN', '77123'].join('-')
      const secretStderr = ['RAW', 'STDERR', 'SECRET', 'TOKEN', '88456'].join('-')
      const handle = realSub.spawn({
        argv: [
          process.execPath,
          '-e',
          'process.stdout.write(["RAW","STDOUT","SECRET","TOKEN","77123"].join("-"));'
            + 'process.stderr.write(["RAW","STDERR","SECRET","TOKEN","88456"].join("-"));',
        ],
        cwd: process.cwd(),
        stdio: { stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } },
        signal: new AbortController().signal,
      })
      await handle.done
      assert.equal(realSub.executionRecords.length, 1)
      const recordText = JSON.stringify(realSub.executionRecords[0])
      assert.equal(recordText.includes(secretStdout), false, 'execution record must not store raw stdout')
      assert.equal(recordText.includes(secretStderr), false, 'execution record must not store raw stderr')

      // Summarized SSH record must not retain SSH identity path, known_hosts, or login destination.
      const sshRecText = JSON.stringify(fullSuccessEnv.subprocess.executionRecords)
      assert.equal(sshRecText.includes(cfg.ssh.privateKeyPath), false, 'SSH execution record must not contain privateKeyPath')
      assert.equal(sshRecText.includes(cfg.ssh.knownHostsFile), false, 'SSH execution record must not contain knownHostsFile')
      assert.equal(sshRecText.includes(`${cfg.ssh.user}@${cfg.ssh.host}`), false, 'SSH execution record must not contain user@host')
    } finally {
      await realSub.cleanup()
    }
  } finally {
    await fx.cleanup()
  }
})
