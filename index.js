/**
 * Host half of the dsh-connect-fast-https bundle.
 *
 * The plugin owns a `ServerRegistry` built from its Config and registers the
 * `fast_https_*` tools on `ctx.tools`. Only subprocess is needed for CLI access.
 *
 * @module dsh-connect-fast-https
 */

import { Config } from './lib/config.js'
import { ServerRegistry } from './lib/service.js'
import { registerTools } from './lib/tools.js'

export { Config }

/** Stable Loader identity. */
export const name = 'dsh-connect-fast-https'

/**
 * The tool registry is required. Targets use the host subprocess service.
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

  const defaultState = registry.inspectDefaultServer()
  if (defaultState.status === 'invalid' || defaultState.status === 'unknown' || defaultState.status === 'not-allowed') {
    log.warn('configured defaultServer is not usable for read operations and will be refused unless an explicit authorized server id is provided')
  }

  ctx.effect(() => registerTools(ctx.tools, registry), 'dsh-connect-fast-https.tools')
}
