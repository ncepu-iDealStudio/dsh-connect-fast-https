/**
 * Unit tests for the parts that run without a DSH runtime: path containment,
 * lifecycle command composition, SSH argv construction, and configuration
 * defaults. Tools and transports are exercised through their pure helpers so
 * the suite needs no live server.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Config } from '../lib/config.js'
import { assertContainedPath, lifecycleCommand } from '../lib/transport.js'
import { passwordAuthError, shellQuote, sshArgv } from '../lib/ssh-target.js'

test('assertContainedPath accepts nested relative paths', () => {
  assert.equal(assertContainedPath('conf/app.yml'), 'conf/app.yml')
  assert.equal(assertContainedPath('./conf//app.yml'), 'conf/app.yml')
})

test('assertContainedPath refuses traversal and absolute paths', () => {
  assert.throws(() => assertContainedPath('../../etc/passwd'), /\.\./)
  assert.throws(() => assertContainedPath('/etc/passwd'), /absolute/)
  assert.throws(() => assertContainedPath(''), /empty/)
})

test('lifecycleCommand composes systemd commands from the unit name', () => {
  const process = { manager: 'systemd', unit: 'fast-https.service' }
  assert.equal(lifecycleCommand(process, 'restart'), 'systemctl restart fast-https.service')
  assert.equal(lifecycleCommand(process, 'status'), 'systemctl status fast-https.service')
})

test('lifecycleCommand refuses to guess without a unit', () => {
  assert.equal(lifecycleCommand({ manager: 'systemd', unit: '' }, 'start'), undefined)
  assert.equal(lifecycleCommand({ manager: 'unknown', unit: 'x' }, 'start'), undefined)
})

test('lifecycleCommand uses explicit direct commands only', () => {
  const process = { manager: 'direct', startCommand: '/opt/fast-https/bin/start', stopCommand: ' ' }
  assert.equal(lifecycleCommand(process, 'start'), '/opt/fast-https/bin/start')
  assert.equal(lifecycleCommand(process, 'stop'), undefined)
})

test('docker status uses inspect rather than the lifecycle verb', () => {
  const process = { manager: 'docker', unit: 'fast-https' }
  assert.equal(lifecycleCommand(process, 'status'), "docker inspect --format '{{.State.Status}}' fast-https")
  assert.equal(lifecycleCommand(process, 'restart'), 'docker restart fast-https')
})

test('shellQuote survives embedded single quotes', () => {
  assert.equal(shellQuote("it's"), `'it'\\''s'`)
})

test('sshArgv pins non-interactive defaults and omits the default port', () => {
  const argv = sshArgv({ host: 'h', user: 'root', port: 22, connectTimeoutSecs: 10, extraArgs: [] }, ['--', 'true'], false)
  assert.deepEqual(argv.slice(0, 4), ['-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=accept-new'])
  assert.ok(argv.includes('BatchMode=yes'))
  assert.ok(!argv.includes('-p'))
  assert.equal(argv.at(-3), 'root@h')
})

test('sshArgv allows interaction when a secret is supplied', () => {
  const argv = sshArgv({ host: 'h', user: 'root', port: 2222, connectTimeoutSecs: 5, extraArgs: ['-J', 'jump'] }, ['true'], true)
  assert.ok(!argv.includes('BatchMode=yes'))
  assert.ok(argv.includes('-p'))
  assert.ok(argv.includes('-J'))
})

test('Config applies documented defaults and accepts a full server entry', () => {
  const parsed = Config({ servers: [{ id: 'prod', mode: 'ssh', ssh: { host: 'example.com' } }] })
  assert.equal(parsed.defaultServer, '')
  assert.equal(parsed.defaultTailLines, 200)
  assert.equal(parsed.servers[0].allow.read, true)
  assert.equal(parsed.servers[0].allow.writeConfig, false)
  assert.equal(parsed.servers[0].allow.lifecycle, false)
  assert.equal(parsed.servers[0].ssh.port, 22)
})

test('Config rejects a server entry without an id', () => {
  assert.throws(() => Config({ servers: [{ mode: 'local' }] }), /id/i)
})

test('sshArgv places the option terminator before the destination', () => {
  const argv = sshArgv({ host: 'h', user: 'root', port: 22, connectTimeoutSecs: 10, extraArgs: [] }, ['echo hi'], false)
  const dashDash = argv.indexOf('--')
  assert.ok(dashDash >= 0)
  assert.equal(argv[dashDash + 1], 'root@h')
  assert.equal(argv[dashDash + 2], 'echo hi')
})

test('a declared SSH password is refused with a key-based alternative', () => {
  const error = passwordAuthError({ id: 'prod' })
  assert.match(error.message, /prod/)
  assert.match(error.message, /privateKeyPath/)
  assert.match(error.message, /visible/)
})
