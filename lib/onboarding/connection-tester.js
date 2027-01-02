/**
 * Controlled read-only connection tester and server-issued single-use
 * verification tickets.
 *
 * Security invariants:
 * - Uses an ephemeral Target instance and NEVER mutates the live ServerRegistry
 *   or its version cache.
 * - Never trusts client-supplied tested/version/capabilities flags.
 * - Records strictly verified evidence; unprobed capabilities stay 'not_tested'.
 * - Separates user abort (ABORTED) from timeout (OPERATION_TIMEOUT).
 * - Host key mismatches (HOST_KEY_CHANGED / HOST_KEY_UNVERIFIED) block ticket
 *   issuance.
 *
 * @module dsh-connect-fast-https/lib/onboarding/connection-tester
 */

import { randomBytes } from 'node:crypto'
import { buildCliArgv } from '../cli/argv.js'
import { redactText } from '../cli/redact.js'
import { classifySshFailure, runCli } from '../cli/run.js'
import { isSanitizedAbortError } from '../cli/spawn.js'
import { versionWarning } from '../cli/version.js'
import { createLocalTarget } from '../local-target.js'
import { createSshTarget } from '../ssh-target.js'
import { OnboardingError } from './validation.js'

const DEFAULT_TICKET_TTL_MS = 300_000
const DEFAULT_MAX_TICKETS = 64

/**
 * In-memory short-lived, single-use ticket store binding a successful
 * connection test to `{ ownerKey, fingerprint, configRevision }`.
 * Tickets are opaque random tokens and never encode credentials or paths.
 */
export class VerificationTicketStore {
  /**
   * @param {{ ttlMs?: number, maxEntries?: number, now?: () => number }} [options={}]
   */
  constructor({ ttlMs = DEFAULT_TICKET_TTL_MS, maxEntries = DEFAULT_MAX_TICKETS, now = () => Date.now() } = {}) {
    this.ttlMs = ttlMs
    this.maxEntries = maxEntries
    this.now = now
    /** @type {Map<string, { ownerKey: string, fingerprint: string, configRevision: string, expiresAt: number, consumed: boolean }>} */
    this.entries = new Map()
  }

  /**
   * Issue a new opaque single-use token.
   * When `sessionSignal` is provided (from real DSH PeerScope.signal),
   * disconnecting/revoking the session automatically invalidates the token.
   *
   * @param {{ ownerKey: string, fingerprint: string, configRevision: string, sessionSignal?: AbortSignal }} binding
   */
  issue({ ownerKey, fingerprint, configRevision, sessionSignal }) {
    if (sessionSignal?.aborted) {
      throw new OnboardingError('SESSION_IDENTITY_REQUIRED', 'authenticated session has disconnected')
    }
    this.#pruneExpired()
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      this.entries.delete(oldestKey)
    }
    const token = randomBytes(32).toString('base64url')
    const expiresAt = this.now() + this.ttlMs
    this.entries.set(token, {
      ownerKey,
      fingerprint,
      configRevision,
      expiresAt,
      consumed: false,
    })
    if (sessionSignal && typeof sessionSignal.addEventListener === 'function') {
      sessionSignal.addEventListener('abort', () => {
        this.entries.delete(token)
      }, { once: true })
    }
    return { token, expiresAt }
  }

  /**
   * Validate and atomically consume a verification token.
   * @param {{ token: string | undefined, ownerKey: string, fingerprint: string, configRevision: string }} input
   */
  consume({ token, ownerKey, fingerprint, configRevision }) {
    if (typeof token !== 'string' || token.trim().length === 0) {
      throw new OnboardingError('TEST_TOKEN_MISSING', 'connection verification token is required')
    }
    const rec = this.entries.get(token.trim())
    if (rec === undefined) {
      throw new OnboardingError('TEST_TOKEN_INVALID', 'connection verification token is invalid or unknown')
    }
    if (rec.consumed) {
      throw new OnboardingError('TEST_TOKEN_REUSED', 'connection verification token has already been used')
    }
    if (this.now() > rec.expiresAt) {
      this.entries.delete(token.trim())
      throw new OnboardingError('TEST_TOKEN_EXPIRED', 'connection verification token has expired; please test again')
    }
    if (rec.ownerKey !== ownerKey) {
      throw new OnboardingError('TEST_TOKEN_OWNER_MISMATCH', 'connection verification token belongs to another session')
    }
    if (rec.fingerprint !== fingerprint) {
      throw new OnboardingError('TEST_TOKEN_STALE', 'connection parameters changed after testing; please test again')
    }
    if (rec.configRevision !== configRevision) {
      throw new OnboardingError('TEST_TOKEN_STALE', 'configuration changed after testing; please test again')
    }
    rec.consumed = true
    return true
  }

  #pruneExpired() {
    const now = this.now()
    for (const [key, rec] of this.entries) {
      if (now > rec.expiresAt) this.entries.delete(key)
    }
  }
}

/**
 * Normalize CLI/SSH failure envelope into onboarding error codes and evidence.
 * @param {object} run
 * @param {'local' | 'ssh'} mode
 */
function classifyProbeFailure(run, mode) {
  const raw = run?.raw ?? {}
  const env = run?.envelope ?? {}
  const envErrCode = typeof env?.error?.code === 'string' ? env.error.code : ''
  const envErrMsg = typeof env?.error?.message === 'string' ? env.error.message : ''

  // Check raw SSH stderr categories first for crisp host-key / auth / timeout mapping.
  if (mode === 'ssh' && typeof raw.exitCode === 'number' && raw.exitCode !== 0) {
    const cls = classifySshFailure(raw)
    if (cls?.category === 'host_key_changed') {
      return { code: 'HOST_KEY_CHANGED', message: 'SSH host fingerprint has changed; connection blocked', hostKey: 'changed' }
    }
    if (cls?.category === 'host_key_verification_failed') {
      return { code: 'HOST_KEY_UNVERIFIED', message: 'SSH host key is unknown or not trusted; verify out-of-band first', hostKey: 'unverified' }
    }
    if (cls?.category === 'auth_failed') {
      return { code: 'SSH_AUTH_FAILED', message: 'SSH authentication failed; check username and identity key permissions', hostKey: 'verified' }
    }
    if (cls?.category === 'connect_timeout') {
      return { code: 'OPERATION_TIMEOUT', message: 'SSH connection timed out', hostKey: 'not_tested' }
    }
    if (cls?.category === 'remote_cli_not_found') {
      return { code: 'CLI_NOT_FOUND', message: 'Fast-Https CLI executable was not found on the remote host', hostKey: 'verified' }
    }
    if (cls?.category === 'remote_cli_permission_denied') {
      return { code: 'PERMISSION_DENIED', message: 'Remote Fast-Https CLI is not executable or permission was denied', hostKey: 'verified' }
    }
    if (cls?.category === 'remote_policy_denied') {
      return { code: 'COMMAND_NOT_ALLOWED', message: 'Remote execution policy denied the probe command', hostKey: 'verified' }
    }
  }

  // Fallback on envelope error code from runCli().
  if (envErrCode === 'OPERATION_TIMEOUT') {
    return { code: 'OPERATION_TIMEOUT', message: 'connection probe timed out', hostKey: mode === 'ssh' ? 'not_tested' : 'not_applicable' }
  }
  if (envErrCode === 'CLI_NOT_FOUND') {
    return { code: 'CLI_NOT_FOUND', message: 'Fast-Https CLI executable was not found', hostKey: mode === 'ssh' ? 'verified' : 'not_applicable' }
  }
  if (envErrCode === 'COMMAND_NOT_ALLOWED') {
    return { code: 'COMMAND_NOT_ALLOWED', message: 'execution policy denied the probe command', hostKey: mode === 'ssh' ? 'verified' : 'not_applicable' }
  }
  if (envErrCode === 'PERMISSION_DENIED') {
    if (/host key mismatch/i.test(envErrMsg)) {
      return { code: 'HOST_KEY_CHANGED', message: 'SSH host fingerprint has changed; connection blocked', hostKey: 'changed' }
    }
    if (mode === 'ssh' && /authentication failed/i.test(envErrMsg)) {
      return { code: 'SSH_AUTH_FAILED', message: 'SSH authentication failed; check username and identity key permissions', hostKey: 'verified' }
    }
    return { code: 'PERMISSION_DENIED', message: 'target account lacks permission to run Fast-Https probe', hostKey: mode === 'ssh' ? 'verified' : 'not_applicable' }
  }
  if (envErrCode === 'CONNECTION_FAILED') {
    if (/host key mismatch|identification has changed/i.test(envErrMsg)) {
      return { code: 'HOST_KEY_CHANGED', message: 'SSH host fingerprint has changed; connection blocked', hostKey: 'changed' }
    }
    if (/host key verification failed|unknown or not trusted/i.test(envErrMsg)) {
      return { code: 'HOST_KEY_UNVERIFIED', message: 'SSH host key is unknown or not trusted; verify out-of-band first', hostKey: 'unverified' }
    }
    if (/timed out/i.test(envErrMsg)) {
      return { code: 'OPERATION_TIMEOUT', message: 'SSH connection timed out', hostKey: 'not_tested' }
    }
    return { code: 'CONNECTION_FAILED', message: redactText(envErrMsg || 'connection failed').text, hostKey: mode === 'ssh' ? 'not_tested' : 'not_applicable' }
  }
  if (envErrCode === 'CAPABILITY_UNAVAILABLE') {
    return { code: 'CAPABILITY_UNAVAILABLE', message: 'target CLI does not support the required read-only JSON contract', hostKey: mode === 'ssh' ? 'verified' : 'not_applicable' }
  }
  return {
    code: envErrCode || 'CONNECTION_FAILED',
    message: redactText(envErrMsg || 'connection probe failed').text,
    hostKey: mode === 'ssh' ? 'not_tested' : 'not_applicable',
  }
}

function emptyEvidence(mode) {
  return {
    connection: 'failed',
    hostKey: mode === 'ssh' ? 'not_tested' : 'not_applicable',
    cliVersion: null,
    serverVersion: null,
    versionCompatible: 'unknown',
    serviceStatus: 'not_tested',
    configRead: 'not_tested',
    siteRead: 'not_tested',
    certRead: 'not_tested',
    logsRead: 'not_tested',
  }
}

/**
 * Controlled read-only connection tester using ephemeral Target objects.
 */
export class ConnectionTester {
  /**
   * @param {{
   *   subprocess: () => object | undefined,
   *   limits: { maxReadBytes: number, commandTimeoutSecs: number },
   *   minCliVersion?: string,
   *   tickets?: VerificationTicketStore,
   * }} options
   */
  constructor({ subprocess, limits, minCliVersion = '', tickets = new VerificationTicketStore() }) {
    this.getSubprocess = subprocess
    this.limits = limits
    this.minCliVersion = minCliVersion
    this.tickets = tickets
  }

  /**
   * Run a controlled read-only probe against an ephemeral target and issue a
   * single-use verification token on success.
   *
   * @param {{ entry: Record<string, any>, probeLevel: 'version' | 'standard', fingerprint: string }} candidate
   * @param {{ ownerKey: string, sessionSignal?: AbortSignal, configRevision: string, signal?: AbortSignal }} context
   */
  async test(candidate, { ownerKey, sessionSignal, configRevision, signal }) {
    if (signal?.aborted) {
      throw new OnboardingError('ABORTED', 'connection test was cancelled')
    }
    const { entry, probeLevel, fingerprint } = candidate
    const mode = entry.mode === 'ssh' ? 'ssh' : 'local'
    const evidence = emptyEvidence(mode)

    const target = mode === 'ssh'
      ? createSshTarget({ config: entry, subprocess: this.getSubprocess, limits: this.limits })
      : createLocalTarget({ config: entry, subprocess: this.getSubprocess, limits: this.limits })

    const versionArgv = buildCliArgv(target.cliPath, 'version', [])
    let versionRun
    try {
      versionRun = await runCli(target, versionArgv, signal)
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && (error.name === 'AbortError' || isSanitizedAbortError(error)))) {
        throw new OnboardingError('ABORTED', 'connection test was cancelled')
      }
      return {
        status: 'failed',
        evidence,
        error: { code: 'CONNECTION_FAILED', message: redactText(error instanceof Error ? error.message : 'connection failed').text },
      }
    }

    if (signal?.aborted) {
      throw new OnboardingError('ABORTED', 'connection test was cancelled')
    }

    if (!versionRun.envelope.ok || versionRun.envelope.parseFailed === true) {
      const classified = classifyProbeFailure(versionRun, mode)
      evidence.connection = classified.code === 'OPERATION_TIMEOUT' ? 'timeout' : 'failed'
      evidence.hostKey = classified.hostKey
      return {
        status: 'failed',
        evidence,
        error: { code: classified.code, message: classified.message },
      }
    }

    evidence.connection = 'verified'
    evidence.hostKey = mode === 'ssh' ? 'verified' : 'not_applicable'
    const cliVersion = versionRun.envelope.cliVersion ?? (
      typeof versionRun.envelope.data?.cli_version === 'string' ? versionRun.envelope.data.cli_version : null
    )
    const serverVersion = versionRun.envelope.serverVersion ?? (
      typeof versionRun.envelope.data?.server_version === 'string' ? versionRun.envelope.data.server_version : null
    )
    evidence.cliVersion = cliVersion
    evidence.serverVersion = serverVersion

    const warn = versionWarning(cliVersion, this.minCliVersion)
    if (warn !== null) {
      evidence.versionCompatible = 'incompatible'
      return {
        status: 'failed',
        evidence,
        error: {
          code: 'CLI_VERSION_INCOMPATIBLE',
          message: `detected Fast-Https CLI version is older than the required minimum ${this.minCliVersion}`,
        },
      }
    }
    evidence.versionCompatible = cliVersion ? 'compatible' : 'unknown'

    // Optional standard probe adds service status & config validate only when explicitly requested.
    if (probeLevel === 'standard') {
      const statusArgv = buildCliArgv(target.cliPath, 'service status', [])
      const statusRun = await runCli(target, statusArgv, signal)
      if (signal?.aborted) throw new OnboardingError('ABORTED', 'connection test was cancelled')
      if (statusRun.envelope.ok && statusRun.envelope.parseFailed !== true) {
        evidence.serviceStatus = 'verified'
      } else {
        const cls = classifyProbeFailure(statusRun, mode)
        evidence.serviceStatus = cls.code === 'COMMAND_NOT_ALLOWED' || cls.code === 'PERMISSION_DENIED' ? 'restricted' : 'failed'
      }

      const cfgArgv = buildCliArgv(target.cliPath, 'config test', [])
      const cfgRun = await runCli(target, cfgArgv, signal)
      if (signal?.aborted) throw new OnboardingError('ABORTED', 'connection test was cancelled')
      if (cfgRun.envelope.ok && cfgRun.envelope.parseFailed !== true) {
        evidence.configRead = 'verified'
      } else {
        const cls = classifyProbeFailure(cfgRun, mode)
        evidence.configRead = cls.code === 'COMMAND_NOT_ALLOWED' || cls.code === 'PERMISSION_DENIED' ? 'restricted' : 'failed'
      }
    }

    const { token, expiresAt } = this.tickets.issue({ ownerKey, sessionSignal, fingerprint, configRevision })
    return {
      status: 'success',
      evidence,
      verificationToken: token,
      expiresAt,
    }
  }
}
