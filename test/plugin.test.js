/**
 * Unit tests for path containment, SSH quoting, and configuration defaults.
 * CLI envelopes and transport security live in cli.test.js and security.test.js.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Config } from '../lib/config.js'
import { assertContainedPath } from '../lib/transport.js'
import { passwordAuthError, shellQuote } from '../lib/ssh-target.js'

test('UT-10 assertContainedPath accepts nested relative paths', () => {
  assert.equal(assertContainedPath('conf/app.yml'), 'conf/app.yml')
  assert.equal(assertContainedPath('./conf//app.yml'), 'conf/app.yml')
})

test('UT-10 assertContainedPath refuses traversal and absolute paths', () => {
  assert.throws(() => assertContainedPath('../../etc/passwd'), /\.\./)
  assert.throws(() => assertContainedPath('/etc/passwd'), /absolute/)
  assert.throws(() => assertContainedPath(''), /empty/)
})

test('shellQuote survives embedded single quotes', () => {
  assert.equal(shellQuote("it's"), `'it'\\''s'`)
})

test('Config applies documented defaults and accepts a full server entry', () => {
  const parsed = Config({ servers: [{ id: 'prod', mode: 'ssh', ssh: { host: 'example.com', user: 'fasthttps-ops' } }] })
  assert.equal(parsed.defaultServer, '')
  assert.equal(parsed.defaultTailLines, 200)
  assert.equal(parsed.minCliVersion, '')
  assert.equal(parsed.servers[0].cliPath, 'fast-https')
  assert.equal(parsed.servers[0].allow.read, true)
  assert.equal(parsed.servers[0].allow.writeConfig, false)
  assert.equal(parsed.servers[0].allow.lifecycle, false)
  assert.equal(parsed.servers[0].ssh.port, 22)
  assert.equal(parsed.servers[0].ssh.user, 'fasthttps-ops')
})

test('Config rejects a server entry without an id', () => {
  assert.throws(() => Config({ servers: [{ mode: 'local' }] }), /id/i)
})

test('a declared SSH password is refused with a key-based alternative', () => {
  const error = passwordAuthError({ id: 'prod' })
  assert.match(error.message, /prod/)
  assert.match(error.message, /privateKeyPath/)
  assert.match(error.message, /visible/)
})
