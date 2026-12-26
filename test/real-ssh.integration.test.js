/**
 * Gated real SSH read-only integration tests (RSSH-01..RSSH-07).
 *
 * Explicitly gated behind `FAST_HTTPS_REAL_SSH=1`.
 * When disabled (default in ordinary CI):
 * - Zero network connections
 * - Zero SSH subprocesses
 * - Zero reads of personal ~/.ssh config, keys, or known_hosts
 * - Zero Docker commands
 * - Every test is explicitly reported as skipped (never counted as passing)
 *
 * When enabled (`FAST_HTTPS_REAL_SSH=1`):
 * - Strictly validates isolated loopback (`127.0.0.1`) configuration before
 *   spawning any subprocess; missing or unsafe config fails explicitly.
 * - Executes the real plugin chain:
 *   Config -> apply / ServerRegistry -> tool.execute -> SSH target -> runCli
 *   -> real OpenSSH subprocess -> remote Fast-Https CLI -> structured result
 *   -> output.render.
 */

import { test } from 'node:test'
import {
  buildPairedLocalServerEntry,
  buildRealSshServerEntry,
  isRealSshEnabled,
  loadRealSshConfig,
  REAL_SSH_SKIP_REASON,
  runRssh01ServerList,
  runRssh02Probe,
  runRssh03Info,
  runRssh04ServiceStatus,
  runRssh05ConfigTest,
  runRssh06DualRouting,
  runRssh07NoLeakAudit,
  safeAssert,
} from './real-ssh-harness.js'
import { createRealSubprocess, mountPluginForTest } from './real-subprocess-helper.js'

const ENABLED = isRealSshEnabled(process.env)
const SKIP_REASON = ENABLED ? false : REAL_SSH_SKIP_REASON

/**
 * Create an isolated real-subprocess test harness and mounted plugin for one test.
 *
 * @param {{
 *   includeDeniedSsh?: boolean,
 *   includeLocalTarget?: boolean,
 *   defaultServer?: string,
 * }} [options]
 */
async function setupRealSshEnv(options = {}) {
  const cfg = await loadRealSshConfig(process.env)
  const subprocess = createRealSubprocess({ allowedBareCommands: ['ssh'] })
  const servers = [buildRealSshServerEntry(cfg)]
  if (options.includeDeniedSsh) {
    servers.push(buildRealSshServerEntry(cfg, {
      id: 'ssh-denied',
      label: 'Read-Denied SSH Target',
      allowRead: false,
    }))
  }
  if (options.includeLocalTarget) {
    servers.unshift(buildPairedLocalServerEntry(cfg))
  }
  const ctx = mountPluginForTest({
    subprocess,
    config: {
      defaultServer: options.defaultServer ?? '',
      commandTimeoutSecs: cfg.commandTimeoutSecs,
      servers,
    },
  })

  return {
    cfg,
    ctx,
    subprocess,
    signal: AbortSignal.timeout(Math.max(15000, cfg.commandTimeoutSecs * 1000 + 5000)),
    async close() {
      ctx.teardown()
      await subprocess.cleanup()
      safeAssert(subprocess.activeCount === 0, 'no active child processes may remain after test')
    },
  }
}

test('RSSH-01 server list exposes only public fields of authorized SSH targets without connecting', { skip: SKIP_REASON }, async () => {
  const env = await setupRealSshEnv({ includeDeniedSsh: true })
  try {
    await runRssh01ServerList(env)
  } finally {
    await env.close()
  }
})

test('RSSH-02 server probe over real SSH separates cli_version and server_version', { skip: SKIP_REASON }, async () => {
  const env = await setupRealSshEnv()
  try {
    await runRssh02Probe(env)
  } finally {
    await env.close()
  }
})

test('RSSH-03 server info over real SSH verifies official config path contract without bypassing CLI', { skip: SKIP_REASON }, async () => {
  const env = await setupRealSshEnv()
  try {
    await runRssh03Info(env)
  } finally {
    await env.close()
  }
})

test('RSSH-04 service status over real SSH distinguishes query success from runtime service state', { skip: SKIP_REASON }, async () => {
  const env = await setupRealSshEnv()
  try {
    await runRssh04ServiceStatus(env)
  } finally {
    await env.close()
  }
})

test('RSSH-05 config test over real SSH strictly matches expected valid result or expected business error', { skip: SKIP_REASON }, async () => {
  const env = await setupRealSshEnv()
  try {
    await runRssh05ConfigTest(env)
  } finally {
    await env.close()
  }
})

test('RSSH-06 dual local + SSH configuration preserves strict server_id routing with no silent fallback', { skip: SKIP_REASON }, async () => {
  const env = await setupRealSshEnv({
    includeLocalTarget: true,
    defaultServer: 'local-lab',
  })
  try {
    await runRssh06DualRouting(env)
  } finally {
    await env.close()
  }
})

test('RSSH-07 full real SSH tool chain never leaks SSH paths, options, or raw diagnostics to model output', { skip: SKIP_REASON }, async () => {
  const env = await setupRealSshEnv()
  try {
    await runRssh07NoLeakAudit(env)
  } finally {
    await env.close()
  }
})
