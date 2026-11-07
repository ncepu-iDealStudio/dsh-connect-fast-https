/**
 * Local-transport integration test against a real temporary directory.
 *
 * The transport is exercised through a `node:fs/promises` adapter that mimics
 * the `ctx.fs` surface, so file listing, bounded reads, backups, and path
 * containment are verified against real files instead of a mock.
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile, mkdir, stat, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { createLocalTarget } from '../lib/local-target.js'
import { Config } from '../lib/config.js'

/** A `ctx.fs`-shaped adapter over `node:fs/promises`. */
const fsAdapter = {
  async resolve(path) {
    return { path }
  },
  async stat(target) {
    try {
      const info = await stat(target.path)
      return { type: info.isDirectory() ? 'directory' : 'file', size: info.size, version: String(info.mtimeMs) }
    } catch {
      return undefined
    }
  },
  async listDir(target) {
    const entries = await readdir(target.path, { withFileTypes: true })
    return entries.map((entry) => ({
      name: entry.name,
      type: entry.isDirectory() ? 'directory' : 'file',
      target: { path: join(target.path, entry.name) },
    }))
  },
  async readBytes(target, _signal, maxBytes) {
    const buffer = await readFile(target.path)
    return new Uint8Array(buffer.subarray(0, maxBytes))
  },
  async writeText(target, content) {
    await writeFile(target.path, content, 'utf8')
    return { version: '1' }
  },
}

let root
let target

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'fast-https-test-'))
  await mkdir(join(root, 'conf'), { recursive: true })
  await mkdir(join(root, 'logs'), { recursive: true })
  await writeFile(join(root, 'conf', 'app.yml'), 'listen: 443\n', 'utf8')
  await writeFile(join(root, 'logs', 'access.log'), 'GET / 200\n', 'utf8')
  target = createLocalTarget({
    config: Config({
      servers: [{
        id: 'local1',
        mode: 'local',
        paths: { configDir: join(root, 'conf'), logDir: join(root, 'logs') },
      }],
    }).servers[0],
    fs: fsAdapter,
    subprocess: undefined,
    limits: { maxReadBytes: 1024, commandTimeoutSecs: 5, backupBeforeWrite: true },
  })
})

after(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true })
})

test('probe reports readable directories', async () => {
  const result = await target.probe(new AbortController().signal)
  assert.equal(result.ok, true)
})

test('list returns names relative to the requested root', async () => {
  const entries = await target.list('config', '', new AbortController().signal)
  assert.deepEqual(entries.map((entry) => entry.path).sort(), ['app.yml'])
})

test('readFile returns the file content', async () => {
  const file = await target.readFile('config', 'app.yml', new AbortController().signal)
  assert.equal(file.text, 'listen: 443\n')
  assert.equal(file.truncated, false)
})

test('readFile truncates a file above the byte cap', async () => {
  await writeFile(join(root, 'logs', 'big.log'), 'x'.repeat(4096), 'utf8')
  const file = await target.readFile('log', 'big.log', new AbortController().signal)
  assert.equal(file.text.length, 1024)
  assert.equal(file.truncated, true)
})

test('writeFile keeps a .dsh-backup copy of the previous content', async () => {
  await target.writeFile('config', 'app.yml', 'listen: 8443\n', new AbortController().signal)
  assert.equal(await readFile(join(root, 'conf', 'app.yml'), 'utf8'), 'listen: 8443\n')
  assert.equal(await readFile(join(root, 'conf', 'app.yml.dsh-backup'), 'utf8'), 'listen: 443\n')
})

test('a traversal path is refused before touching the filesystem', async () => {
  await assert.rejects(
    () => target.readFile('config', '../../etc/passwd', new AbortController().signal),
    /\.\./,
  )
})

test('a missing root directory is reported by probe rather than thrown', async () => {
  const other = createLocalTarget({
    config: Config({
      servers: [{ id: 'broken', mode: 'local', paths: { configDir: join(root, 'nope'), logDir: join(root, 'logs') } }],
    }).servers[0],
    fs: fsAdapter,
    subprocess: undefined,
    limits: { maxReadBytes: 1024, commandTimeoutSecs: 5, backupBeforeWrite: true },
  })
  const result = await other.probe(new AbortController().signal)
  assert.equal(result.ok, false)
  assert.match(result.detail, /does not exist/)
})
