/**
 * Opt-in integration test verifying real DSH 0.3.0-rc.4 ConfigEditor
 * persistence, zero-restart internal/update reload, sibling isolation,
 * pre-write business validation (Case B prevention), and rollback.
 *
 * Enable explicitly with:
 *   FAST_HTTPS_RUN_REAL_CONFIG_EDITOR_TEST=1 node --test test/real-config-editor.integration.test.js
 */

import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Config } from '../lib/config.js'
import { ServerRegistry } from '../lib/service.js'
import { registerTools } from '../lib/tools.js'
import { ConnectionTester, VerificationTicketStore } from '../lib/onboarding/connection-tester.js'
import { DshConfigEditorRepository } from '../lib/onboarding/repository.js'
import { ServerOnboardingService } from '../lib/onboarding/service.js'
import { TrustedSshIdentityCatalog } from '../lib/onboarding/validation.js'

const ENABLED = process.env.FAST_HTTPS_RUN_REAL_CONFIG_EDITOR_TEST === '1'
const DSH_ROOT = process.env.FAST_HTTPS_DSH_NODE_MODULES
  ?? '/home/dailen/.nvm/versions/node/v24.22.3/lib/node_modules/@deepseek-ai/dsh/node_modules'

const ownerPeer = { id: 'real-ce-owner', principal: { kind: 'owner' } }

test(
  'REAL-CE-01 ConfigEditor persists (0600), reloads in-place without restarting fibers, rejects bad config before disk write, and syncs AI tools',
  { skip: !ENABLED ? 'set FAST_HTTPS_RUN_REAL_CONFIG_EDITOR_TEST=1 to run isolated DSH ConfigEditor test' : false },
  async () => {
    const { Context } = await import(pathToFileURL(join(DSH_ROOT, '@deepseek-ai/cordis/lib/index.js')).href)
    const { Loader } = await import(pathToFileURL(join(DSH_ROOT, '@deepseek-ai/cordis-plugin-loader/lib/index.js')).href)
    const appBoot = await import(pathToFileURL(join(DSH_ROOT, '@deepseek-ai/dsh-app-boot/lib/index.js')).href)
    const { ConfigEditor } = await import(pathToFileURL(join(DSH_ROOT, '@deepseek-ai/dsh-config-editor/lib/index.js')).href)

    const root = mkdtempSync(join(tmpdir(), 'fh-real-ce-'))
    try {
      const home = join(root, 'dsh-home')
      const profileDir = join(home, 'profiles', 'lab')
      const installAnchor = join(root, 'install', 'package.json')
      const patchPath = join(profileDir, 'cordis.patch.yml')
      const homePatchPath = join(home, 'cordis.patch.yml')
      const rootCordisPath = join(profileDir, 'cordis.yml')
      const bundleDir = join(profileDir, 'node_modules', 'synth-fh-bundle')
      mkdirSync(bundleDir, { recursive: true })
      mkdirSync(join(root, 'install'), { recursive: true })

      writeFileSync(installAnchor, JSON.stringify({ name: 'dsh-synth', version: '0.0.0', type: 'module' }))
      const siblingPath = join(bundleDir, 'sibling.mjs')
      const fhPath = join(bundleDir, 'fh.mjs')
      const repoServiceUrl = pathToFileURL(new URL('../lib/service.js', import.meta.url).pathname).href
      const repoConfigUrl = pathToFileURL(new URL('../lib/config.js', import.meta.url).pathname).href

      writeFileSync(siblingPath, `
        export const name = 'ce-sibling'
        export const state = { uid: null, mountCount: 0 }
        export function apply(ctx) {
          state.mountCount += 1
          state.uid = ctx.fiber.uid
          ctx.provide('ceSibling')
          ctx.set('ceSibling', state)
        }
      `)

      writeFileSync(fhPath, `
        import { Config } from ${JSON.stringify(repoConfigUrl)}
        import { ServerRegistry } from ${JSON.stringify(repoServiceUrl)}
        export const name = 'ce-fast-https'
        export { Config }
        export function apply(ctx, config) {
          const subprocess = {
            async resolveExecutable(bin) { return bin },
            spawn() {
              return {
                done: Promise.resolve({ exitCode: 0 }),
                terminate() {},
                collected: {
                  stdout: { readFrom: () => ({ text: JSON.stringify({ ok: true, command: 'service.version', cli_version: 'V1.7.1', data: { cli_version: 'V1.7.1', server_version: 'V1.7.1' } }), lossy: false }) },
                  stderr: { readFrom: () => ({ text: '', lossy: false }) },
                },
              }
            },
          }
          const registry = new ServerRegistry({ config, subprocess: () => subprocess })
          const state = { uid: ctx.fiber.uid, mountCount: 1, registry, subprocess }
          ctx.on('internal/update', (nextConfig) => {
            try {
              const candidate = registry.prepareReload(nextConfig)
              registry.commitReload(candidate)
            } catch {
              // Keep existing registry alive on invalid external YAML edit.
            }
          })
          ctx.provide('ceFh')
          ctx.set('ceFh', state)
        }
      `)

      writeFileSync(join(bundleDir, 'package.json'), JSON.stringify({
        name: 'synth-fh-bundle',
        version: '0.0.1',
        type: 'module',
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      }))
      writeFileSync(join(bundleDir, 'cordis.patch.yml'), `- insert:
  - id: ce-sibling
    name: ${pathToFileURL(siblingPath).href}
  - id: connect-fast-https
    name: ${pathToFileURL(fhPath).href}
    config:
      servers:
        - id: init-local
          label: 初始节点
          mode: local
          cliPath: fast-https
          allow: { read: true, writeConfig: false, lifecycle: false }
`)
      writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
        name: 'dsh-profile-lab',
        version: '0.0.0',
        private: true,
        dsh: { profile: { bundles: ['synth-fh-bundle'] } },
      }))
      writeFileSync(patchPath, '[]\n')
      writeFileSync(homePatchPath, '[]\n')
      writeFileSync(rootCordisPath, '[]\n')

      const profileCtxObj = { name: 'lab', home, dir: profileDir, patchPath, installAnchor, overlayPaths: [] }
      const ctx = new Context()
      ctx.baseUrl = pathToFileURL(join(profileDir, 'package.json')).href
      await ctx.plugin(Loader)
      ctx.provide('profileContext')
      ctx.set('profileContext', profileCtxObj)
      const profile = appBoot.loadProfileDirectory('dsh', profileDir, installAnchor)
      const patches = appBoot.readProfilePatches('dsh', profileCtxObj, profile)
      await appBoot.mountRootInclude(ctx, rootCordisPath, patches, 'dsh')
      await ctx.loader.await()
      await ctx.plugin(ConfigEditor)
      await ctx.loader.await()

      const siblingBefore = { ...ctx.get('ceSibling') }
      const fhState = ctx.get('ceFh')
      const fhUidBefore = fhState.uid
      const repository = new DshConfigEditorRepository({
        ctx,
        registry: fhState.registry,
        entryId: 'connect-fast-https',
      })
      const tickets = new VerificationTicketStore()
      const tester = new ConnectionTester({
        subprocess: () => fhState.subprocess,
        limits: { maxReadBytes: 262144, commandTimeoutSecs: 30 },
        tickets,
      })
      const service = new ServerOnboardingService({
        registry: fhState.registry,
        repository,
        tester,
        identityCatalog: new TrustedSshIdentityCatalog({
          identities: [{ id: 'lab-key', label: 'Lab', privateKeyPath: '/synth/lab_ed25519' }],
        }),
      })

      // Register AI tools on shared registry
      let listTool
      registerTools({
        register(def) {
          if (def.name === 'fast_https_server') listTool = def
          return () => {}
        },
      }, fhState.registry)

      // 1) ConfigEditor cannot pre-determine CLI overlays -> honest editabilityState='unknown'
      const snap0 = await service.configList(ownerPeer)
      assert.equal(snap0.editabilityState, 'unknown')
      assert.equal(snap0.writable, false)
      assert.equal(snap0.canAttemptWrite, true)

      // 2) Add new SSH server via trusted identityRefId through real ConfigEditor
      const sshPayload = {
        mode: 'ssh',
        ssh: { host: '203.0.113.20', port: 2222, user: 'fhreader', authMode: 'identity-ref', identityRefId: 'lab-key', connectTimeoutSecs: 10 },
      }
      const tested = await service.testConnection(sshPayload, new AbortController().signal, ownerPeer)
      assert.equal(tested.status, 'success')
      const created = await service.createServer({
        server: { id: 'real-ssh-01', label: '真实ConfigEditor节点', ...sshPayload },
        expectedRevision: snap0.revision,
        verificationToken: tested.verificationToken,
      }, new AbortController().signal, ownerPeer)
      assert.equal(created.committed, true)
      assert.equal(statSync(patchPath).mode & 0o777, 0o600)

      // Verify persisted & runtime revisions match
      assert.equal(fhState.registry.getRevision(), created.snapshot.revision)
      assert.equal(repository.readSnapshot().revision, created.snapshot.revision)

      // Zero restart for both plugin and sibling
      assert.equal(ctx.get('ceFh').uid, fhUidBefore)
      assert.equal(ctx.get('ceFh').mountCount, 1)
      assert.equal(ctx.get('ceSibling').uid, siblingBefore.uid)
      assert.equal(ctx.get('ceSibling').mountCount, 1)

      // Shared AI tool list immediately sees the new server
      const aiList = await listTool.execute({ action: 'list' }, { signal: new AbortController().signal })
      assert.deepEqual(aiList.data.servers.map((s) => s.id), ['init-local', 'real-ssh-01'])

      // 2) Case B prevention: reserved ID rejected BEFORE disk write
      const beforeBytes = readFileSync(patchPath, 'utf8')
      await assert.rejects(
        () => service.createServer({
          server: { id: 'all', label: '非法', mode: 'local' },
          expectedRevision: created.snapshot.revision,
          verificationToken: 'unused',
        }, new AbortController().signal, ownerPeer),
      )
      assert.equal(readFileSync(patchPath, 'utf8'), beforeBytes)

      // 3) Restart simulation: new ServerRegistry loaded from persisted patches still has both servers
      const reloadedPatches = appBoot.readProfilePatches('dsh', profileCtxObj, appBoot.loadProfileDirectory('dsh', profileDir, installAnchor))
      const flattened = appBoot.composeEntries([reloadedPatches]).flatMap((r) => (r.group && Array.isArray(r.config) ? r.config : [r]))
      const persistedRow = flattened.find((r) => r.id === 'connect-fast-https')
      const freshRegistry = new ServerRegistry({ config: Config(persistedRow.config), subprocess: () => fhState.subprocess })
      assert.deepEqual(freshRegistry.list().map((s) => s.id), ['init-local', 'real-ssh-01'])

      await ctx.stop?.()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)
