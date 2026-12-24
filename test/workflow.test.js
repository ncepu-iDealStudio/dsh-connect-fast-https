/**
 * Scripted phase-1 diagnosis. This does not talk to a live fast-https.
 * E2E-04 and later stay skipped until the server contract exists.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { apply, Config } from '../index.js'
import { ServerRegistry } from '../lib/service.js'
import { fakeSubprocess, memoryFs } from './subprocess-stub.js'

test('E2E-01 a 502 diagnosis only calls read tools', async () => {
  const subprocess = fakeSubprocess()
  const fs = memoryFs({
    '/var/log/fast-https/error.log': `${JSON.stringify({ time: '2026-11-09T09:00:00+08:00', status: 502, host: 'example.com', path: '/api' })}\n`,
    '/var/log/fast-https/access.log': '',
  })
  const servers = new ServerRegistry({
    config: Config({
      defaultServer: 'prod',
      servers: [{ id: 'prod', mode: 'local', cliPath: 'fast-https' }],
    }),
    fs: () => fs,
    subprocess: () => subprocess,
    credentials: () => undefined,
  })
  const signal = new AbortController().signal
  await servers.info('prod', signal)
  await servers.serviceStatus('prod', signal)
  const unavailable = await servers.readLogs('prod', 'error', { status: '502', limit: 20 }, signal)
  assert.equal(unavailable.error.code, 'CAPABILITY_UNAVAILABLE')
  await servers.runtimeStatus('prod', signal)
  await servers.siteShow('prod', 'www', signal)
  const joined = subprocess.calls.map((argv) => argv.join(' ')).join('\n')
  assert.match(joined, /service status/)
  assert.match(joined, /runtime status/)
  assert.match(joined, /site show/)
  assert.equal(/apply|rollback|restart|reload/.test(joined), false)
})

test('E2E-02 the diagnose skill separates facts from guesses and stays read-only', () => {
  const skill = readFileSync(new URL('../skills/fast-https-diagnose/SKILL.md', import.meta.url), 'utf8')
  for (const word of ['现象', '证据', '推测', '建议']) assert.match(skill, new RegExp(word))
  assert.match(skill, /fast_https_service/)
  assert.match(skill, /fast_https_logs/)
  assert.match(skill, /fast_https_runtime/)
  assert.match(skill, /fast_https_site/)
  assert.match(skill, /不调用 apply/)
  assert.match(skill, /不调用 restart/)
})

test('E2E-03 config test is the check, and the fake CLI is not asked to reload', async () => {
  const subprocess = fakeSubprocess()
  const servers = new ServerRegistry({
    config: Config({ servers: [{ id: 'prod', mode: 'local', cliPath: 'fast-https', paths: { configDir: '/etc/fast-https', logDir: '/var/log/fast-https' } }] }),
    fs: () => memoryFs({}),
    subprocess: () => subprocess,
    credentials: () => undefined,
  })
  const result = await servers.configTest('prod', new AbortController().signal)
  assert.equal(result.success, true)
  assert.equal(result.data.valid, true)
  const joined = subprocess.calls.map((argv) => argv.join(' ')).join('\n')
  assert.match(joined, /config validate/)
  assert.equal(joined.includes('reload'), false)
})

test('E2E-09 disposing the plugin does not stop fast-https', () => {
  const subprocess = fakeSubprocess()
  let disposed = false
  const registered = new Map()
  /** @type {{ dispose?: () => void }} */
  const ctx = {
    tools: {
      register(definition) {
        registered.set(definition.name, definition)
        return () => registered.delete(definition.name)
      },
    },
    effect(factory) {
      const dispose = factory()
      ctx.dispose = () => {
        dispose()
        disposed = true
      }
    },
    get(name) {
      if (name === 'subprocess') return subprocess
      if (name === 'fs') return memoryFs({})
      return undefined
    },
    logger() {
      return { info() {}, warn() {}, error() {} }
    },
  }
  apply(ctx, Config({ servers: [{ id: 'prod', mode: 'local' }] }))
  ctx.dispose()
  assert.equal(disposed, true)
  assert.equal(subprocess.calls.length, 0)
})

test('E2E-04 and later wait for the server contract', { skip: '等待服务端契约' }, () => {
  assert.fail('phase 2 is not open')
})
