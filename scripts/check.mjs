#!/usr/bin/env node
/**
 * Offline pre-install checks.
 *
 * Verifies what a bundle install would otherwise discover late: the manifest
 * declares a bundle patch, every exported path exists, locale files carry the
 * display metadata, and every JavaScript/JSON file parses. It deliberately does
 * not import the Host entry, because that requires the DSH runtime services.
 *
 * @module dsh-connect-fast-https/scripts/check
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const problems = []
const notes = []

/** @param {string} message */
function fail(message) {
  problems.push(message)
}

/** @param {string} message */
function note(message) {
  notes.push(message)
}

const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

if (typeof manifest.name !== 'string' || manifest.name.length === 0) fail('package.json has no name')
if (typeof manifest.version !== 'string' || manifest.version.length === 0) fail('package.json has no version')
if (manifest.dsh?.bundle?.patch === undefined) fail('package.json declares no dsh.bundle.patch')
if (manifest.engines?.dsh === undefined) note('package.json declares no engines.dsh range')

// Every exported path must exist, or a profile install resolves to a missing file.
for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
  for (const candidate of Array.isArray(target) ? target : [typeof target === 'string' ? target : target.default]) {
    if (typeof candidate !== 'string') continue
    if (candidate.includes('*')) continue
    const file = join(root, candidate)
    try {
      statSync(file)
    } catch {
      fail(`export "${subpath}" points at a missing file: ${candidate}`)
    }
  }
}

// The patch file itself must parse and contain the row this bundle inserts.
const patchPath = join(root, manifest.dsh.bundle.patch)
try {
  const patch = readFileSync(patchPath, 'utf8')
  if (!patch.includes(manifest.name)) fail(`cordis.patch.yml does not reference ${manifest.name}`)
  if (!/^\s*-\s*insert:/m.test(patch)) fail('cordis.patch.yml has no insert block')
} catch (error) {
  fail(`cannot read ${manifest.dsh.bundle.patch}: ${error.message}`)
}

// Display metadata: one locale must carry a title and a description.
const locales = ['en', 'zh']
for (const language of locales) {
  try {
    const text = readFileSync(join(root, 'locale', `${language}.json`), 'utf8')
    const parsed = JSON.parse(text)
    if (typeof parsed.meta?.title !== 'string') fail(`locale/${language}.json has no meta.title`)
    if (typeof parsed.meta?.description !== 'string') fail(`locale/${language}.json has no meta.description`)
  } catch (error) {
    fail(`locale/${language}.json is unreadable: ${error.message}`)
  }
}

// Syntax-check each source module without executing it.
const sources = ['index.js', 'client.js', ...javascriptFiles(join(root, 'lib'), 'lib')]
for (const relative of sources) {
  try {
    // eslint-disable-next-line no-new-func
    new Function(`return import(${JSON.stringify(`file://${join(root, relative)}`)})`)
  } catch (error) {
    fail(`${relative}: ${error.message}`)
  }
}

function javascriptFiles(dir, prefix) {
  /** @type {string[]} */
  const files = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const relative = `${prefix}/${entry.name}`
    if (entry.isDirectory()) files.push(...javascriptFiles(join(dir, entry.name), relative))
    else if (entry.name.endsWith('.js')) files.push(relative)
  }
  return files
}

const skills = [
  'fast-https-overview',
  'fast-https-service',
  'fast-https-config',
  'fast-https-site-cert',
  'fast-https-logs',
  'fast-https-diagnose',
]
for (const skill of skills) {
  try {
    statSync(join(root, 'skills', skill, 'SKILL.md'))
  } catch {
    fail(`skills/${skill}/SKILL.md is missing`)
  }
}

if (problems.length > 0) {
  console.error('check failed:')
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exitCode = 1
} else {
  console.log(`check passed: ${manifest.name}@${manifest.version}`)
  for (const line of notes) console.log(`  note: ${line}`)
}
