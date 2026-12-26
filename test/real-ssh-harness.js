/**
 * Isolated real SSH integration test harness configuration, validation, and
 * leak-assertion helpers.
 *
 * Security invariants enforced before any SSH process may start:
 * - Explicitly gated behind `FAST_HTTPS_REAL_SSH=1`.
 * - Loopback target (`127.0.0.1`) only — never connects to arbitrary remote or
 *   production hosts.
 * - Explicit non-root user, explicit integer port, dedicated absolute identity
 *   file (regular file, owner-only permissions 0400/0600, never read into
 *   memory), and dedicated absolute non-empty `known_hosts` file.
 * - Rejects paths under the user's personal `~/.ssh` directory.
 * - Rejects forbidden override variables (custom ssh binary/command, extra
 *   args, host-key bypass flags, plaintext passwords, inline private keys).
 * - Delegates core SSH validation to production `validateSshConfig` and
 *   `sshArgv` so rules stay single-sourced.
 * - Error messages never echo secret values, key paths, or connection details.
 *
 * Test-only helper: never included in the npm distribution payload.
 */

import assert from 'node:assert/strict'
import { constants as fsConstants } from 'node:fs'
import { access, lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { buildCliArgv } from '../lib/cli/argv.js'
import { sshArgv, validateSshConfig } from '../lib/ssh-target.js'

export const REAL_SSH_SKIP_REASON =
  'Set FAST_HTTPS_REAL_SSH=1 with isolated loopback Docker SSH test env vars to run real SSH integration tests'

export const ALLOWED_LOOPBACK_HOST = '127.0.0.1'
export const DEFAULT_SSH_CLI_PATH = '/usr/bin/fast-https'
export const DEFAULT_SSH_CONNECT_TIMEOUT_SECS = 10
export const DEFAULT_SSH_COMMAND_TIMEOUT_SECS = 30
export const DEFAULT_SSH_SERVER_ID = 'ssh-lab'
export const DEFAULT_LOCAL_SERVER_ID = 'local-lab'

export const OFFICIAL_SERVICE_STATUSES = Object.freeze(['running', 'stopped', 'degraded', 'unknown'])
export const ALLOWED_CONFIG_TEST_ERROR_CODES = Object.freeze([
  'CONFIG_INVALID',
  'PERMISSION_DENIED',
  'NOT_FOUND',
])

const FORBIDDEN_OVERRIDE_ENV_VARS = Object.freeze([
  'FAST_HTTPS_SSH_COMMAND',
  'FAST_HTTPS_SSH_BIN',
  'FAST_HTTPS_SSH_BINARY',
  'FAST_HTTPS_SSH_EXTRA_ARGS',
  'FAST_HTTPS_SSH_PASSWORD',
  'FAST_HTTPS_SSH_PASSPHRASE',
  'FAST_HTTPS_SSH_PRIVATE_KEY',
  'FAST_HTTPS_SSH_IDENTITY_CONTENT',
  'FAST_HTTPS_SSH_STRICT_HOST_KEY_CHECKING',
  'FAST_HTTPS_SSH_DISABLE_HOST_KEY_CHECK',
])

const STRICT_POSITIVE_INT = /^[1-9]\d{0,5}$/
const CONTROL_OR_LINE_BREAK = /[\u0000-\u001f\u007f-\u009f\r\n\u2028\u2029]/
const ANY_WHITESPACE = /\s/

export class RealSshConfigError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message)
    this.name = 'RealSshConfigError'
    this.code = code
  }
}

/**
 * Determine whether real SSH integration tests are explicitly enabled.
 * Only exact `"1"` enables execution; all other values remain gated off.
 *
 * @param {NodeJS.ProcessEnv} [env=process.env]
 * @returns {boolean}
 */
export function isRealSshEnabled(env = process.env) {
  return env?.FAST_HTTPS_REAL_SSH === '1'
}

/**
 * Check whether `targetPath` is inside or equal to `restrictedDir`.
 *
 * @param {string} targetPath
 * @param {string} restrictedDir
 * @returns {boolean}
 */
function isPathInsideDir(targetPath, restrictedDir) {
  const rel = relative(resolve(restrictedDir), resolve(targetPath))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * Parse a strict positive integer environment variable without silent coercion.
 *
 * @param {string | undefined} raw
 * @param {string} name
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function parseStrictIntEnv(raw, name, min, max) {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new RealSshConfigError('MISSING_REQUIRED', `${name} is required when FAST_HTTPS_REAL_SSH=1`)
  }
  if (!STRICT_POSITIVE_INT.test(raw)) {
    throw new RealSshConfigError('INVALID_INTEGER', `${name} must be a positive base-10 integer between ${min} and ${max}`)
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RealSshConfigError('OUT_OF_RANGE', `${name} must be an integer between ${min} and ${max}`)
  }
  return value
}

/**
 * Validate a required absolute path env var and verify it does not target the
 * user's personal `~/.ssh` directory. Never echoes the path in errors.
 *
 * @param {string | undefined} raw
 * @param {string} name
 * @param {string} personalSshDir
 * @returns {Promise<{ path: string, stats: import('node:fs').Stats }>}
 */
async function validateDedicatedRegularFile(raw, name, personalSshDir) {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new RealSshConfigError('MISSING_REQUIRED', `${name} is required when FAST_HTTPS_REAL_SSH=1`)
  }
  if (raw.trim().length === 0 || CONTROL_OR_LINE_BREAK.test(raw) || raw.includes('"')) {
    throw new RealSshConfigError('INVALID_PATH', `${name} must be a valid path without control characters or double quotes`)
  }
  if (!isAbsolute(raw)) {
    throw new RealSshConfigError('PATH_NOT_ABSOLUTE', `${name} must be an explicit absolute file path`)
  }
  if (isPathInsideDir(raw, personalSshDir)) {
    throw new RealSshConfigError('PERSONAL_SSH_FORBIDDEN', `${name} must not point to files under personal ~/.ssh`)
  }

  let lstats
  try {
    lstats = await lstat(raw)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new RealSshConfigError('FILE_NOT_FOUND', `${name} does not exist`)
    }
    throw new RealSshConfigError('FILE_UNREADABLE', `${name} could not be inspected`)
  }

  if (lstats.isSymbolicLink()) {
    throw new RealSshConfigError('SYMLINK_FORBIDDEN', `${name} must be a regular file, not a symbolic link`)
  }
  if (!lstats.isFile()) {
    throw new RealSshConfigError('NOT_REGULAR_FILE', `${name} must point to a regular file`)
  }

  let resolvedReal
  try {
    resolvedReal = await realpath(raw)
  } catch {
    throw new RealSshConfigError('FILE_UNREADABLE', `${name} could not be resolved`)
  }
  if (isPathInsideDir(resolvedReal, personalSshDir)) {
    throw new RealSshConfigError('PERSONAL_SSH_FORBIDDEN', `${name} must not resolve to personal ~/.ssh`)
  }

  try {
    await access(raw, fsConstants.R_OK)
  } catch {
    throw new RealSshConfigError('FILE_NOT_READABLE', `${name} is not readable by the current test user`)
  }

  return { path: raw, stats: lstats }
}

/**
 * Parse `FAST_HTTPS_SSH_EXPECT_SERVICE_STATUS` into an allowed status set.
 * Empty defaults to the full official Fast-Https status contract set.
 *
 * @param {string | undefined} raw
 * @returns {readonly string[]}
 */
function parseExpectedServiceStatuses(raw) {
  if (raw === undefined || raw === '') return OFFICIAL_SERVICE_STATUSES
  if (CONTROL_OR_LINE_BREAK.test(raw)) {
    throw new RealSshConfigError('INVALID_EXPECTATION', 'FAST_HTTPS_SSH_EXPECT_SERVICE_STATUS contains invalid characters')
  }
  const items = raw.split(',').map((item) => item.trim()).filter(Boolean)
  if (items.length === 0) {
    throw new RealSshConfigError('INVALID_EXPECTATION', 'FAST_HTTPS_SSH_EXPECT_SERVICE_STATUS must list valid official status values')
  }
  for (const status of items) {
    if (!OFFICIAL_SERVICE_STATUSES.includes(status)) {
      throw new RealSshConfigError(
        'INVALID_EXPECTATION',
        `FAST_HTTPS_SSH_EXPECT_SERVICE_STATUS only allows official statuses: ${OFFICIAL_SERVICE_STATUSES.join(', ')}`,
      )
    }
  }
  return Object.freeze([...new Set(items)])
}

/**
 * Parse `FAST_HTTPS_SSH_EXPECT_CONFIG_TEST` into a strict expectation object.
 * Defaults to `{ kind: 'valid' }`. Rejects wildcards or arbitrary errors.
 *
 * @param {string | undefined} raw
 * @returns {{ kind: 'valid' } | { kind: 'error', code: string }}
 */
function parseExpectedConfigTest(raw) {
  if (raw === undefined || raw === '' || raw === 'valid') {
    return Object.freeze({ kind: 'valid' })
  }
  if (CONTROL_OR_LINE_BREAK.test(raw) || ANY_WHITESPACE.test(raw)) {
    throw new RealSshConfigError('INVALID_EXPECTATION', 'FAST_HTTPS_SSH_EXPECT_CONFIG_TEST contains invalid characters')
  }
  if (raw.startsWith('error:')) {
    const code = raw.slice('error:'.length)
    if (!ALLOWED_CONFIG_TEST_ERROR_CODES.includes(code)) {
      throw new RealSshConfigError(
        'INVALID_EXPECTATION',
        `FAST_HTTPS_SSH_EXPECT_CONFIG_TEST error code must be one of: ${ALLOWED_CONFIG_TEST_ERROR_CODES.join(', ')}`,
      )
    }
    return Object.freeze({ kind: 'error', code })
  }
  throw new RealSshConfigError(
    'INVALID_EXPECTATION',
    `FAST_HTTPS_SSH_EXPECT_CONFIG_TEST must be "valid" or "error:<CODE>" (${ALLOWED_CONFIG_TEST_ERROR_CODES.join(', ')})`,
  )
}

/**
 * Parse `FAST_HTTPS_SSH_EXPECT_SERVER_VERSION`.
 *
 * @param {string | undefined} raw
 * @returns {{ kind: 'any' } | { kind: 'null' } | { kind: 'present' } | { kind: 'exact', value: string }}
 */
function parseExpectedServerVersion(raw) {
  if (raw === undefined || raw === '' || raw === 'any') {
    return Object.freeze({ kind: 'any' })
  }
  if (CONTROL_OR_LINE_BREAK.test(raw) || ANY_WHITESPACE.test(raw)) {
    throw new RealSshConfigError('INVALID_EXPECTATION', 'FAST_HTTPS_SSH_EXPECT_SERVER_VERSION contains invalid characters')
  }
  if (raw === 'null') return Object.freeze({ kind: 'null' })
  if (raw === 'present') return Object.freeze({ kind: 'present' })
  return Object.freeze({ kind: 'exact', value: raw })
}

/**
 * Load and strictly validate the isolated real SSH test configuration.
 *
 * Never reads private key or `known_hosts` file contents into application
 * memory and never echoes secret values or file paths in thrown errors.
 *
 * @param {NodeJS.ProcessEnv} [env=process.env]
 * @param {{ homeDir?: string }} [options]
 */
export async function loadRealSshConfig(env = process.env, options = {}) {
  if (!isRealSshEnabled(env)) {
    throw new RealSshConfigError('NOT_ENABLED', 'Real SSH integration tests are disabled; set FAST_HTTPS_REAL_SSH=1 to enable')
  }

  // Reject any attempt to inject custom SSH commands, extra args, passwords,
  // inline private keys, or host-key verification bypasses via environment.
  for (const forbidden of FORBIDDEN_OVERRIDE_ENV_VARS) {
    if (typeof env[forbidden] === 'string' && env[forbidden].length > 0) {
      throw new RealSshConfigError(
        'FORBIDDEN_ENV_OVERRIDE',
        `${forbidden} is not permitted; custom SSH commands, passwords, inline keys, and host-key bypasses are disabled`,
      )
    }
  }

  const personalSshDir = join(options.homeDir ?? homedir(), '.ssh')

  const host = env.FAST_HTTPS_SSH_HOST
  if (typeof host !== 'string' || host.length === 0) {
    throw new RealSshConfigError('MISSING_REQUIRED', 'FAST_HTTPS_SSH_HOST is required when FAST_HTTPS_REAL_SSH=1')
  }
  if (host !== ALLOWED_LOOPBACK_HOST) {
    throw new RealSshConfigError(
      'NON_LOOPBACK_HOST',
      `FAST_HTTPS_SSH_HOST must be "${ALLOWED_LOOPBACK_HOST}" (isolated loopback Docker SSH target only)`,
    )
  }

  const port = parseStrictIntEnv(env.FAST_HTTPS_SSH_PORT, 'FAST_HTTPS_SSH_PORT', 1, 65535)

  const user = env.FAST_HTTPS_SSH_USER
  if (typeof user !== 'string' || user.length === 0) {
    throw new RealSshConfigError('MISSING_REQUIRED', 'FAST_HTTPS_SSH_USER is required when FAST_HTTPS_REAL_SSH=1')
  }
  if (user.normalize('NFKC').toLowerCase() === 'root') {
    throw new RealSshConfigError('ROOT_USER_FORBIDDEN', 'FAST_HTTPS_SSH_USER must be a dedicated non-root test account')
  }

  const connectTimeoutSecs = env.FAST_HTTPS_SSH_CONNECT_TIMEOUT_SECS !== undefined && env.FAST_HTTPS_SSH_CONNECT_TIMEOUT_SECS !== ''
    ? parseStrictIntEnv(env.FAST_HTTPS_SSH_CONNECT_TIMEOUT_SECS, 'FAST_HTTPS_SSH_CONNECT_TIMEOUT_SECS', 1, 300)
    : DEFAULT_SSH_CONNECT_TIMEOUT_SECS

  const commandTimeoutSecs = env.FAST_HTTPS_SSH_COMMAND_TIMEOUT_SECS !== undefined && env.FAST_HTTPS_SSH_COMMAND_TIMEOUT_SECS !== ''
    ? parseStrictIntEnv(env.FAST_HTTPS_SSH_COMMAND_TIMEOUT_SECS, 'FAST_HTTPS_SSH_COMMAND_TIMEOUT_SECS', 1, 300)
    : DEFAULT_SSH_COMMAND_TIMEOUT_SECS

  const cliPath = env.FAST_HTTPS_SSH_CLI_PATH !== undefined && env.FAST_HTTPS_SSH_CLI_PATH !== ''
    ? env.FAST_HTTPS_SSH_CLI_PATH
    : DEFAULT_SSH_CLI_PATH
  if (
    typeof cliPath !== 'string'
    || !isAbsolute(cliPath)
    || CONTROL_OR_LINE_BREAK.test(cliPath)
    || ANY_WHITESPACE.test(cliPath)
  ) {
    throw new RealSshConfigError('INVALID_CLI_PATH', 'FAST_HTTPS_SSH_CLI_PATH must be an explicit absolute path without whitespace or control characters')
  }

  const localCliPath = env.FAST_HTTPS_SSH_LOCAL_CLI_PATH !== undefined && env.FAST_HTTPS_SSH_LOCAL_CLI_PATH !== ''
    ? env.FAST_HTTPS_SSH_LOCAL_CLI_PATH
    : (env.FAST_HTTPS_CLI_PATH && isAbsolute(env.FAST_HTTPS_CLI_PATH) ? env.FAST_HTTPS_CLI_PATH : DEFAULT_SSH_CLI_PATH)
  if (
    typeof localCliPath !== 'string'
    || !isAbsolute(localCliPath)
    || CONTROL_OR_LINE_BREAK.test(localCliPath)
    || ANY_WHITESPACE.test(localCliPath)
  ) {
    throw new RealSshConfigError('INVALID_CLI_PATH', 'FAST_HTTPS_SSH_LOCAL_CLI_PATH must be an explicit absolute path without whitespace or control characters')
  }

  const identityRaw = env.FAST_HTTPS_SSH_IDENTITY_FILE
  if (typeof identityRaw !== 'string' || identityRaw.length === 0) {
    throw new RealSshConfigError('MISSING_REQUIRED', 'FAST_HTTPS_SSH_IDENTITY_FILE is required when FAST_HTTPS_REAL_SSH=1')
  }
  const knownHostsRaw = env.FAST_HTTPS_SSH_KNOWN_HOSTS_FILE
  if (typeof knownHostsRaw !== 'string' || knownHostsRaw.length === 0) {
    throw new RealSshConfigError('MISSING_REQUIRED', 'FAST_HTTPS_SSH_KNOWN_HOSTS_FILE is required when FAST_HTTPS_REAL_SSH=1')
  }

  const ssh = {
    host,
    port,
    user,
    connectTimeoutSecs,
    knownHostsFile: knownHostsRaw,
    privateKeyPath: identityRaw,
    passwordEnv: '',
    passphraseEnv: '',
    extraArgs: [],
  }

  // Reuse production SSH config and argv validators before touching the filesystem.
  let validatedSsh
  try {
    validatedSsh = validateSshConfig(ssh, DEFAULT_SSH_SERVER_ID)
    const probeArgv = buildCliArgv(cliPath, 'version', [])
    sshArgv(ssh, probeArgv, DEFAULT_SSH_SERVER_ID)
  } catch (error) {
    throw new RealSshConfigError(
      'INVALID_SSH_CONFIG',
      error instanceof Error ? error.message : 'Invalid SSH configuration',
    )
  }

  // Validate dedicated identity file metadata (never read file contents).
  const identity = await validateDedicatedRegularFile(
    validatedSsh.privateKeyPath,
    'FAST_HTTPS_SSH_IDENTITY_FILE',
    personalSshDir,
  )
  const modeBits = identity.stats.mode & 0o777
  const ownerReadable = (modeBits & 0o400) !== 0
  const hasGroupOrOtherOrExec = (modeBits & 0o177) !== 0
  if (!ownerReadable || hasGroupOrOtherOrExec) {
    throw new RealSshConfigError(
      'INVALID_KEY_PERMISSIONS',
      'FAST_HTTPS_SSH_IDENTITY_FILE permissions must be restricted to owner read/write or read-only (0600 or 0400)',
    )
  }

  // Validate dedicated known_hosts file metadata (must exist, non-empty, regular file).
  const knownHosts = await validateDedicatedRegularFile(
    validatedSsh.knownHostsFile,
    'FAST_HTTPS_SSH_KNOWN_HOSTS_FILE',
    personalSshDir,
  )
  if (knownHosts.stats.size === 0) {
    throw new RealSshConfigError(
      'EMPTY_KNOWN_HOSTS',
      'FAST_HTTPS_SSH_KNOWN_HOSTS_FILE must contain at least one pre-verified host key entry',
    )
  }

  const expectCliVersion = env.FAST_HTTPS_SSH_EXPECT_CLI_VERSION ?? ''
  if (expectCliVersion && (CONTROL_OR_LINE_BREAK.test(expectCliVersion) || ANY_WHITESPACE.test(expectCliVersion))) {
    throw new RealSshConfigError('INVALID_EXPECTATION', 'FAST_HTTPS_SSH_EXPECT_CLI_VERSION contains invalid characters')
  }

  const expectServiceStatuses = parseExpectedServiceStatuses(env.FAST_HTTPS_SSH_EXPECT_SERVICE_STATUS)
  const expectConfigTest = parseExpectedConfigTest(env.FAST_HTTPS_SSH_EXPECT_CONFIG_TEST)
  const expectServerVersion = parseExpectedServerVersion(env.FAST_HTTPS_SSH_EXPECT_SERVER_VERSION)

  return Object.freeze({
    serverId: DEFAULT_SSH_SERVER_ID,
    localServerId: DEFAULT_LOCAL_SERVER_ID,
    cliPath,
    localCliPath,
    commandTimeoutSecs,
    ssh: Object.freeze({
      ...validatedSsh,
      passwordEnv: '',
      passphraseEnv: '',
      extraArgs: Object.freeze([]),
    }),
    expectations: Object.freeze({
      cliVersion: expectCliVersion || null,
      serverVersion: expectServerVersion,
      serviceStatuses: expectServiceStatuses,
      configTest: expectConfigTest,
    }),
  })
}

/**
 * Build a plugin `servers[]` entry for the configured isolated SSH target.
 *
 * @param {Awaited<ReturnType<typeof loadRealSshConfig>>} cfg
 * @param {{ id?: string, label?: string, allowRead?: boolean }} [overrides]
 */
export function buildRealSshServerEntry(cfg, overrides = {}) {
  return {
    id: overrides.id ?? cfg.serverId,
    label: overrides.label ?? 'Isolated SSH Test Target',
    mode: 'ssh',
    cliPath: cfg.cliPath,
    ssh: {
      host: cfg.ssh.host,
      port: cfg.ssh.port,
      user: cfg.ssh.user,
      connectTimeoutSecs: cfg.ssh.connectTimeoutSecs,
      knownHostsFile: cfg.ssh.knownHostsFile,
      privateKeyPath: cfg.ssh.privateKeyPath,
      passwordEnv: '',
      passphraseEnv: '',
      extraArgs: [],
    },
    allow: {
      read: overrides.allowRead ?? true,
      writeConfig: false,
      lifecycle: false,
    },
  }
}

/**
 * Build a plugin `servers[]` entry for the paired local target used in RSSH-06.
 *
 * @param {Awaited<ReturnType<typeof loadRealSshConfig>>} cfg
 * @param {{ id?: string, label?: string }} [overrides]
 */
export function buildPairedLocalServerEntry(cfg, overrides = {}) {
  return {
    id: overrides.id ?? cfg.localServerId,
    label: overrides.label ?? 'Paired Local Target',
    mode: 'local',
    cliPath: cfg.localCliPath,
    allow: {
      read: true,
      writeConfig: false,
      lifecycle: false,
    },
  }
}

/**
 * Assert that model-visible output (structured JSON or rendered text) does not
 * leak SSH identity files, known_hosts paths, connection strings, OpenSSH
 * flags, private key headers, or raw SSH stderr diagnostics.
 *
 * Assertion messages avoid echoing the secret values themselves.
 *
 * @param {unknown} payload
 * @param {{
 *   ssh: { host: string, port: number, user: string, privateKeyPath: string, knownHostsFile: string },
 * }} cfg
 * @param {string} [contextLabel='model-visible output']
 */
export function assertNoSshSensitiveLeak(payload, cfg, contextLabel = 'model-visible output') {
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload)

  const forbiddenExact = [
    ['privateKeyPath', cfg.ssh.privateKeyPath],
    ['knownHostsFile', cfg.ssh.knownHostsFile],
    ['user@host', `${cfg.ssh.user}@${cfg.ssh.host}`],
    ['host:port', `${cfg.ssh.host}:${cfg.ssh.port}`],
    ['ssh port flag', `-p ${cfg.ssh.port}`],
    ['IdentityFile option', 'IdentityFile='],
    ['UserKnownHostsFile option', 'UserKnownHostsFile='],
    ['IdentitiesOnly option', 'IdentitiesOnly='],
    ['StrictHostKeyChecking option', 'StrictHostKeyChecking='],
    ['IdentityAgent option', 'IdentityAgent='],
    ['isolated config flag', '-F none'],
    ['passwordEnv field', 'passwordEnv'],
    ['passphraseEnv field', 'passphraseEnv'],
  ]

  const keyBase = basename(cfg.ssh.privateKeyPath)
  if (keyBase.length >= 6) {
    forbiddenExact.push(['privateKey basename', keyBase])
  }

  for (const [label, needle] of forbiddenExact) {
    if (needle && serialized.includes(needle)) {
      assert.fail(`${contextLabel} leaked sensitive SSH detail (${label})`)
    }
  }

  const forbiddenPatterns = [
    ['PEM private key block', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/],
    ['raw OpenSSH auth failure', /Permission denied \([^)]*publickey[^)]*\)/i],
    ['raw OpenSSH host key error', /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i],
    ['raw OpenSSH transport error', /kex_exchange_identification|ssh: connect to host/i],
  ]

  for (const [label, pattern] of forbiddenPatterns) {
    if (pattern.test(serialized)) {
      assert.fail(`${contextLabel} leaked sensitive SSH detail (${label})`)
    }
  }
}
