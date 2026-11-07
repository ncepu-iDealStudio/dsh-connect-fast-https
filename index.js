/**
 * Host half of the dsh-connect-fast-https bundle.
 *
 * The plugin owns a `ServerRegistry` built from its Config and registers the
 * `fast_https_*` tools on `ctx.tools`. Optional services (`fs`, `subprocess`,
 * `credentials`) are declared in `inject` so a profile that lacks one leaves
 * the plugin inactive instead of failing its mount.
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
 * Services the plugin uses. Only `tools` is required: `fs`, `subprocess` and
 * `credentials` are resolved lazily, so a profile that lacks one still mounts
 * the plugin and reports the missing service when a target needs it.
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
    fs: () => ctx.get('fs'),
    subprocess: () => ctx.get('subprocess'),
    credentials: () => ctx.get('credentials'),
  })

  ctx.effect(() => registerTools(ctx.tools, registry), 'dsh-connect-fast-https.tools')
}
