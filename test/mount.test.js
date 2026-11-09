/**
 * Smoke test: mount the real plugin entry against a stub context.
 *
 * This exercises the actual `defineTool` pipeline (schema compilation, argument
 * validation, output rendering) without booting a DSH profile, so a broken tool
 * declaration fails here instead of failing the profile install.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply, inject, name, Config } from '../index.js'

/** A context stub that records tool registrations and effects. */
function createContext() {
  const registered = new Map()
  const effects = []
  let disposed = false
  return {
    registered,
    effects,
    get disposed() {
      return disposed
    },
    tools: {
      register(definition) {
        if (registered.has(definition.name)) throw new Error(`duplicate tool ${definition.name}`)
        registered.set(definition.name, definition)
        return () => registered.delete(definition.name)
      },
    },
    effect(factory) {
      effects.push(factory())
    },
    get(service) {
      return undefined
      // eslint-disable-next-line no-unreachable
      void service
    },
    logger() {
      return { info() {}, warn() {}, error() {} }
    },
    teardown() {
      for (const dispose of effects) if (typeof dispose === 'function') dispose()
      disposed = true
    },
  }
}

const config = Config({ servers: [] })

test('the plugin exports a Loader identity and a required tools injection', () => {
  assert.equal(name, 'dsh-connect-fast-https')
  assert.deepEqual(inject, ['tools'])
})

test('mounting registers the read-only fast_https tools and disposes them', () => {
  const ctx = createContext()
  apply(ctx, config)
  assert.deepEqual([...ctx.registered.keys()].sort(), [
    'fast_https_cert',
    'fast_https_config',
    'fast_https_files',
    'fast_https_logs',
    'fast_https_runtime',
    'fast_https_server',
    'fast_https_service',
    'fast_https_site',
  ])
  assert.equal(ctx.registered.has('fast_https_lifecycle'), false)
  ctx.teardown()
  assert.equal(ctx.registered.size, 0)
})

test('every registered tool declares a model-facing description and output renderer', () => {
  const ctx = createContext()
  apply(ctx, config)
  for (const definition of ctx.registered.values()) {
    assert.equal(typeof definition.description, 'string')
    assert.ok(definition.description.length > 20, `${definition.name} needs a real description`)
    assert.equal(typeof definition.output.render, 'function')
    assert.equal(definition.parameters.type, 'object')
  }
})

test('fast_https_server list works with no configured servers', async () => {
  const ctx = createContext()
  apply(ctx, config)
  const tool = ctx.registered.get('fast_https_server')
  const value = await tool.execute({ action: 'list' }, { signal: new AbortController().signal })
  assert.deepEqual(value.data.servers, [])
  assert.equal(value.success, true)
})

test('a missing server id is refused with an actionable message', async () => {
  const ctx = createContext()
  apply(ctx, config)
  const tool = ctx.registered.get('fast_https_files')
  await assert.rejects(
    () => tool.execute({ action: 'list', path: '' }, { signal: new AbortController().signal }),
    /no fast-https server is configured yet/,
  )
})

test('config apply is not a registered action', async () => {
  const ctx = createContext()
  apply(ctx, config)
  const tool = ctx.registered.get('fast_https_config')
  assert.deepEqual(tool.parameters.properties.action.enum, ['show', 'test'])
  await assert.rejects(
    () => tool.execute({ action: 'apply' }, { signal: new AbortController().signal }),
    /action|enum|invalid|show/i,
  )
})

test('fast_https_server probe on an unknown id names the known ids', async () => {
  const ctx = createContext()
  apply(ctx, config)
  const tool = ctx.registered.get('fast_https_server')
  await assert.rejects(
    () => tool.execute({ action: 'probe', server: 'nope' }, { signal: new AbortController().signal }),
    /unknown server "nope"; known ids: \(none\)/,
  )
})
