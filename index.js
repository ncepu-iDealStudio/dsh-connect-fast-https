/**
 * Host half of the dsh-connect-fast-https bundle.
 *
 * The plugin owns a `ServerRegistry` built from its Config, registers the
 * `fast_https_*` tools on `ctx.tools`, and optionally registers the six bundled
 * Fast-Https skills when the host provides `ctx.skills`. Only subprocess is
 * needed for CLI access.
 *
 * @module dsh-connect-fast-https
 */

import { Config } from './lib/config.js'
import { ConnectionTester, VerificationTicketStore } from './lib/onboarding/connection-tester.js'
import { DshConfigEditorRepository } from './lib/onboarding/repository.js'
import { ServerOnboardingService } from './lib/onboarding/service.js'
import { ServerRegistry } from './lib/service.js'
import { attachSkills } from './lib/skills.js'
import { registerTools } from './lib/tools.js'
import { attachWorkbenchRpc } from './lib/workbench-rpc.js'

export { Config }

/** Stable Loader identity. */
export const name = 'dsh-connect-fast-https'

/**
 * The tool registry is required. `skills` and `connection`/`webServer` are
 * injected optionally so tools still mount on stripped or headless profiles.
 */
export const inject = ['tools']

/**
 * Mount the plugin.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} config Parsed and validated plugin configuration.
 */
export function apply(ctx, config) {
  const log = ctx.logger('dsh-connect-fast-https')

  if (config.servers.length === 0) {
    log.info('no fast-https servers configured yet; add entries under servers[] in the plugin configuration')
  }

  const registry = new ServerRegistry({
    config,
    subprocess: () => ctx.get('subprocess'),
  })

  // Refresh the shared ServerRegistry in-place on config updates without
  // restarting the plugin fiber or disrupting sibling plugins/sessions.
  if (typeof ctx.on === 'function') {
    ctx.on('internal/update', (nextConfig) => {
      try {
        const candidate = registry.prepareReload(nextConfig)
        registry.commitReload(candidate)
      } catch {
        log.warn('ignored invalid configuration update and kept previous active ServerRegistry')
      }
    })
  }

  // Disable DSH generic auto-generated settings form when supported to avoid dual-entry conflicts.
  const settingsSvc = typeof ctx.get === 'function' ? ctx.get('settings') : undefined
  if (settingsSvc && typeof settingsSvc.configure === 'function') {
    ctx.effect(() => settingsSvc.configure({ auto: false }), 'dsh-connect-fast-https.settings-policy')
  }

  const repository = new DshConfigEditorRepository({
    ctx,
    registry,
    entryId: ctx.fiber?.entry?.options?.id ?? 'connect-fast-https',
  })
  const tickets = new VerificationTicketStore()
  const tester = new ConnectionTester({
    subprocess: () => ctx.get('subprocess'),
    limits: registry.limits,
    minCliVersion: config.minCliVersion,
    tickets,
  })
  const onboarding = new ServerOnboardingService({
    registry,
    repository,
    tester,
  })

  const defaultState = registry.inspectDefaultServer()
  if (defaultState.status === 'invalid' || defaultState.status === 'unknown' || defaultState.status === 'not-allowed') {
    log.warn('configured defaultServer is not usable for read operations and will be refused unless an explicit authorized server id is provided')
  }

  ctx.effect(() => registerTools(ctx.tools, registry), 'dsh-connect-fast-https.tools')
  attachSkills(ctx, { logger: log })
  attachWorkbenchRpc(ctx, registry, { logger: log, onboarding })
}
