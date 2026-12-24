// Validate the actual npm payload without publishing or running lifecycle hooks.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const root = fileURLToPath(new URL('../', import.meta.url))
process.chdir(root)
const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
assert.equal(pkg.private, true, 'Registry publication has not been enabled')
mkdirSync('dist', { recursive: true })
assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
const [pack] = JSON.parse(execFileSync('npm',
  ['pack', '--ignore-scripts', '--json', '--pack-destination', 'dist'], { encoding: 'utf8' }))
assert.equal(pack.filename, pkg.name + '-' + pkg.version + '.tgz')
const expected = new Set(['index.js', 'client.js', 'icon.svg', 'cordis.patch.yml',
  'package.json', 'README.md', 'README.en.md', 'LICENSE', 'locale/en.json', 'locale/zh.json'])
for (const file of readdirSync('lib', { recursive: true })) {
  if (file.endsWith('.js')) expected.add('lib/' + file.replaceAll('\\', '/'))
}
for (const skill of readdirSync('skills')) expected.add('skills/' + skill + '/SKILL.md')
assert.deepEqual(new Set(pack.files.map(file => file.path)), expected)
const hash = createHash('sha256').update(readFileSync(join('dist', pack.filename))).digest('hex')
writeFileSync('dist/SHA256SUMS', hash + '  ' + pack.filename + '\n')
console.log('Verified', pack.filename, expected.size, 'files')
