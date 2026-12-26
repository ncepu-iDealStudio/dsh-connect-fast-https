/**
 * Isolated real SSH integration test harness configuration, validation,
 * sanitized assertion helpers, and reusable RSSH-01..07 verification runners.
 *
 * Security invariants enforced before any SSH process may start:
 * - Explicitly gated behind `FAST_HTTPS_REAL_SSH=1`.
 * - Loopback target (`127.0.0.1`) only — never connects to arbitrary remote or
 *   production hosts.
 * - Explicit non-root user, explicit integer port, distinct non-empty regular
 *   absolute identity file (owner-only permissions 0400/0600, never read into
 *   memory) and distinct non-empty regular absolute `known_hosts` file.
 * - Rejects paths under the user's personal `~/.ssh` directory using full path
 *   segment matching on both normalized and realpath-resolved paths.
 * - Rejects forbidden override variables (custom ssh binary/command, extra
 *   args, host-key bypass flags, plaintext passwords, inline private keys).
 * - Delegates core SSH validation to production `validateSshConfig` and
 *   `sshArgv` so rules stay single-sourced.
 * - Failure assertions never expose raw remote fields, error messages, SSH
 *   argv, private key / known_hosts paths, usernames, or raw stdout/stderr.
 *
 * Test-only helper: never included in the npm distribution payload.
 */

import assert from 'node:assert/strict'
import { constants as fsConstants } from 'node:fs'
import { access, lstat, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { buildCliArgv } from '../lib/cli/argv.js'
import { sshArgv, validateSshConfig } from '../lib/ssh-target.js'
import { extractRemoteArgv } from './real-subprocess-helper.js'

export { extractRemoteArgv }

export const REAL_SSH_SKIP_REASON =
  'Set FAST_HTTPS_REAL_SSH=1 with isolated loopback Docker SSH test env vars to run real SSH integration tests'

export const ALLOWED_LOOPBACK_HOST = '127.0.0.1'
export const DEFAULT_SSH_CLI_PATH = '/usr/bin/fast-https'
export const DEFAULT_SSH_CONNECT_TIMEOUT_SECS = 10
export const DEFAULT_SSH_COMMAND_TIMEOUT_SECS = 30
export const DEFAULT_SSH_SERVER_ID = 'ssh-lab'
export const DEFAULT_LOCAL_SERVER_ID = 'local-lab'

export const OFFICIAL_SERVICE_STATUSES = Object.freeze(['running', 'stopped', 'degraded', 'unknown'])

/**
 * Official Fast-Https v1.7.1 exit codes from `cmd/internal/cli/errors.go`.
 */
export const OFFICIAL_CONFIG_TEST_EXIT_CODES = Object.freeze({
  PERMISSION_DENIED: 3,
  CONFIG_INVALID: 5,
  NOT_FOUND: 9,
})

export const ALLOWED_CONFIG_TEST_ERROR_CODES = Object.freeze(Object.keys(OFFICIAL_CONFIG_TEST_EXIT_CODES))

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
 * Boolean assertion that throws a fixed safe message with boolean
 * `actual: false, expected: true` so Node's `AssertionError` formatting never
 * leaks raw remote values, objects, error messages, paths, or SSH argv.
 *
 * @param {unknown} condition
 * @param {string} message
 */
export function safeAssert(condition, message) {
  if (!condition) {
    throw new assert.AssertionError({
      message,
      actual: false,
      expected: true,
      operator: '===',
      stackStartFn: safeAssert,
    })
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
 * Check whether `targetPath` is inside or equal to `restrictedDir` using full
 * path-segment comparison (never fooled by filenames starting with `..` such
 * as `~/.ssh/..id_ed25519`).
 *
 * @param {string} targetPath
 * @param {string} restrictedDir
 * @returns {boolean}
 */
function isPathInsideDir(targetPath, restrictedDir) {
  const rel = relative(resolve(restrictedDir), resolve(targetPath))
  if (rel === '') return true
  if (isAbsolute(rel)) return false
  const firstSegment = rel.split(/[\\/]/)[0]
  return firstSegment !== '..'
}

/**
 * Check `targetPath` against every candidate representation of `~/.ssh`.
 *
 * @param {string} targetPath
 * @param {readonly string[]} restrictedDirs
 * @returns {boolean}
 */
function isInRestrictedDirs(targetPath, restrictedDirs) {
  return restrictedDirs.some((dir) => isPathInsideDir(targetPath, dir))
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
 * Validate a required absolute regular file path and verify neither its
 * normalized path nor its realpath targets `~/.ssh`. Never reads file contents
 * and never echoes paths in error messages.
 *
 * @param {string | undefined} raw
 * @param {string} name
 * @param {readonly string[]} restrictedDirs
 * @returns {Promise<{ path: string, resolvedPath: string, realPath: string, stats: import('node:fs').Stats }>}
 */
async function validateDedicatedRegularFile(raw, name, restrictedDirs) {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new RealSshConfigError('MISSING_REQUIRED', `${name} is required when FAST_HTTPS_REAL_SSH=1`)
  }
  if (raw.trim().length === 0 || CONTROL_OR_LINE_BREAK.test(raw) || raw.includes('"')) {
    throw new RealSshConfigError('INVALID_PATH', `${name} must be a valid path without control characters or double quotes`)
  }
  if (!isAbsolute(raw)) {
    throw new RealSshConfigError('PATH_NOT_ABSOLUTE', `${name} must be an explicit absolute file path`)
  }

  const normalized = resolve(raw)
  if (isInRestrictedDirs(normalized, restrictedDirs)) {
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
  if (isInRestrictedDirs(resolvedReal, restrictedDirs)) {
    throw new RealSshConfigError('PERSONAL_SSH_FORBIDDEN', `${name} must not resolve to personal ~/.ssh`)
  }

  try {
    await access(raw, fsConstants.R_OK)
  } catch {
    throw new RealSshConfigError('FILE_NOT_READABLE', `${name} is not readable by the current test user`)
  }

  return { path: raw, resolvedPath: normalized, realPath: resolvedReal, stats: lstats }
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

  for (const forbidden of FORBIDDEN_OVERRIDE_ENV_VARS) {
    if (typeof env[forbidden] === 'string' && env[forbidden].length > 0) {
      throw new RealSshConfigError(
        'FORBIDDEN_ENV_OVERRIDE',
        `${forbidden} is not permitted; custom SSH commands, passwords, inline keys, and host-key bypasses are disabled`,
      )
    }
  }

  const personalSshDir = resolve(join(options.homeDir ?? homedir(), '.ssh'))
  const restrictedDirs = [personalSshDir]
  try {
    const resolvedPersonalSshDir = await realpath(personalSshDir)
    if (resolvedPersonalSshDir !== personalSshDir) {
      restrictedDirs.push(resolvedPersonalSshDir)
    }
  } catch {
    // Personal ~/.ssh does not exist or is unreadable; normalized path still enforced.
  }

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

  // Validate dedicated identity file metadata (non-empty regular file, 0400/0600, never read contents).
  const identity = await validateDedicatedRegularFile(
    validatedSsh.privateKeyPath,
    'FAST_HTTPS_SSH_IDENTITY_FILE',
    restrictedDirs,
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
  if (identity.stats.size === 0) {
    throw new RealSshConfigError(
      'EMPTY_IDENTITY_FILE',
      'FAST_HTTPS_SSH_IDENTITY_FILE must be a non-empty regular file',
    )
  }

  // Validate dedicated known_hosts file metadata (must exist, non-empty, regular file).
  const knownHosts = await validateDedicatedRegularFile(
    validatedSsh.knownHostsFile,
    'FAST_HTTPS_SSH_KNOWN_HOSTS_FILE',
    restrictedDirs,
  )
  if (knownHosts.stats.size === 0) {
    throw new RealSshConfigError(
      'EMPTY_KNOWN_HOSTS',
      'FAST_HTTPS_SSH_KNOWN_HOSTS_FILE must contain at least one pre-verified host key entry',
    )
  }

  // Identity file and known_hosts must never point to the same path or underlying file.
  const sameUnderlyingFile = identity.resolvedPath === knownHosts.resolvedPath
    || identity.realPath === knownHosts.realPath
    || (identity.stats.dev === knownHosts.stats.dev && identity.stats.ino === knownHosts.stats.ino)
  if (sameUnderlyingFile) {
    throw new RealSshConfigError(
      'SAME_IDENTITY_AND_KNOWN_HOSTS',
      'FAST_HTTPS_SSH_IDENTITY_FILE and FAST_HTTPS_SSH_KNOWN_HOSTS_FILE must refer to distinct files',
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
 * Uses `safeAssert` so failure reports never include raw payloads or secrets.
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
      safeAssert(false, `${contextLabel} leaked sensitive SSH detail (${label})`)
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
      safeAssert(false, `${contextLabel} leaked sensitive SSH detail (${label})`)
    }
  }
}

/**
 * Compare two string arrays for exact equality without exposing contents on failure.
 *
 * @param {readonly string[] | undefined} actual
 * @param {readonly string[]} expected
 * @returns {boolean}
 */
function stringListEquals(actual, expected) {
  return Array.isArray(actual)
    && actual.length === expected.length
    && actual.every((item, index) => item === expected[index])
}

/**
 * Safely extract and security-check `output.render` text before any business assertions.
 *
 * @param {object} tool
 * @param {Record<string, unknown>} args
 * @param {Record<string, unknown>} result
 * @param {Awaited<ReturnType<typeof loadRealSshConfig>>} cfg
 * @param {string} label
 * @returns {string}
 */
function renderAndCheckNoLeak(tool, args, result, cfg, label) {
  assertNoSshSensitiveLeak(result, cfg, `${label} result`)
  const rendered = tool.output.render(args, result)
  safeAssert(
    Array.isArray(rendered) && rendered.length > 0 && typeof rendered[0]?.text === 'string',
    `${label} output.render must return a non-empty text block`,
  )
  const renderedText = rendered[0].text
  assertNoSshSensitiveLeak(renderedText, cfg, `${label} render`)
  return renderedText
}

/**
 * Assert `server_version` semantics using sanitized boolean assertions only.
 *
 * @param {unknown} serverVersion
 * @param {Awaited<ReturnType<typeof loadRealSshConfig>>['expectations']['serverVersion']} expectation
 * @param {string} label
 */
function assertServerVersionExpectationSafe(serverVersion, expectation, label) {
  safeAssert(
    serverVersion === null || (typeof serverVersion === 'string' && serverVersion.length > 0),
    `${label} server_version must be either null or a non-empty string`,
  )
  if (expectation.kind === 'null') {
    safeAssert(serverVersion === null, `${label} expected server_version to be null`)
  } else if (expectation.kind === 'present') {
    safeAssert(typeof serverVersion === 'string' && serverVersion.length > 0, `${label} expected server_version to be present`)
  } else if (expectation.kind === 'exact') {
    safeAssert(serverVersion === expectation.value, `${label} server_version did not match configured expectation`)
  }
}

/**
 * Verify a normal SSH CLI subprocess record (clean exit 0, no signal, no
 * truncation, valid non-failed envelope, matching remote command argv).
 *
 * @param {ReturnType<import('./real-subprocess-helper.js').summarizeSubprocessExecution> | undefined} record
 * @param {readonly string[]} expectedRemoteArgv
 * @param {string | null} expectedCommandId
 * @param {string} label
 */
function assertNormalSshSuccessRecord(record, expectedRemoteArgv, expectedCommandId, label) {
  safeAssert(record !== undefined, `${label} is missing subprocess execution evidence`)
  safeAssert(record.transport === 'ssh', `${label} execution evidence was not recorded over SSH transport`)
  safeAssert(
    stringListEquals(record.remoteArgv, expectedRemoteArgv),
    `${label} executed an unexpected remote CLI command`,
  )
  safeAssert(
    record.spawnError === false && record.signal === null && record.exitCode === 0,
    `${label} SSH subprocess did not exit cleanly with code 0`,
  )
  safeAssert(record.stdoutTruncated === false, `${label} stdout was truncated`)
  safeAssert(
    record.envelope.parsedJson === true && record.envelope.parseFailed === false && record.envelope.ok === true,
    `${label} stdout did not contain a valid successful Fast-Https JSON response`,
  )
  if (expectedCommandId !== null) {
    safeAssert(
      record.envelope.command === expectedCommandId,
      `${label} JSON response command identifier did not match ${expectedCommandId}`,
    )
  }
}

/**
 * RSSH-01 verification runner: authorized server list exposes only public
 * fields and triggers zero SSH/subprocess/filesystem/credential activity.
 */
export async function runRssh01ServerList(env) {
  const registeredKeys = [...env.ctx.registered.keys()].sort()
  const expectedTools = [
    'fast_https_cert',
    'fast_https_config',
    'fast_https_runtime',
    'fast_https_server',
    'fast_https_service',
    'fast_https_site',
  ]
  safeAssert(stringListEquals(registeredKeys, expectedTools), 'RSSH-01 registered tool set must match Phase 1 read-only whitelist')
  for (const forbidden of ['fast_https_files', 'fast_https_logs', 'fast_https_lifecycle']) {
    safeAssert(!env.ctx.registered.has(forbidden), `RSSH-01 forbidden tool ${forbidden} must not be registered`)
  }

  const serverTool = env.ctx.registered.get('fast_https_server')
  const beforeResolve = env.subprocess.resolveCalls.length
  const beforeSpawn = env.subprocess.spawnCalls.length
  const beforeRecords = env.subprocess.executionRecords.length

  const listed = await serverTool.execute({ action: 'list' }, { signal: env.signal })
  renderAndCheckNoLeak(serverTool, { action: 'list' }, listed, env.cfg, 'RSSH-01 server.list')

  safeAssert(listed.success === true, 'RSSH-01 server list must succeed')
  safeAssert(listed.server_id === '', 'RSSH-01 server list must have empty server_id')
  safeAssert(Array.isArray(listed.data?.servers) && listed.data.servers.length === 1, 'RSSH-01 server list must return only authorized target')

  const entry = listed.data.servers[0]
  safeAssert(
    stringListEquals(Object.keys(entry).sort(), ['id', 'label', 'mode', 'operations']),
    'RSSH-01 server list entry must expose only public fields',
  )
  safeAssert(entry.id === env.cfg.serverId, 'RSSH-01 server list entry id mismatch')
  safeAssert(entry.mode === 'ssh', 'RSSH-01 server list entry mode must be ssh')
  safeAssert(entry.operations === 'read-only', 'RSSH-01 server list entry operations must be read-only')

  safeAssert(env.subprocess.resolveCalls.length === beforeResolve, 'RSSH-01 server list must not resolve executables')
  safeAssert(env.subprocess.spawnCalls.length === beforeSpawn, 'RSSH-01 server list must not spawn subprocesses')
  safeAssert(env.subprocess.executionRecords.length === beforeRecords, 'RSSH-01 server list must record zero executions')
  safeAssert(env.ctx.fsRequests === 0 && env.ctx.credentialRequests === 0, 'RSSH-01 server list must not access fs or credentials')
}

/**
 * RSSH-02 verification runner: server probe separates cli_version and server_version.
 */
export async function runRssh02Probe(env, label = 'RSSH-02 server.probe') {
  const serverTool = env.ctx.registered.get('fast_https_server')
  const startIndex = env.subprocess.executionRecords.length
  const args = { action: 'probe', server: env.cfg.serverId }

  const probed = await serverTool.execute(args, { signal: env.signal })
  const renderedText = renderAndCheckNoLeak(serverTool, args, probed, env.cfg, label)

  const records = env.subprocess.executionRecords.slice(startIndex)
  safeAssert(records.length === 1, `${label} must produce exactly one SSH execution record`)
  assertNormalSshSuccessRecord(
    records[0],
    [env.cfg.cliPath, 'service', 'version', '--json'],
    'service.version',
    label,
  )

  safeAssert(probed.success === true, `${label} must succeed`)
  safeAssert(probed.server_id === env.cfg.serverId, `${label} returned unexpected server_id`)
  safeAssert(probed.untrusted === true, `${label} must carry untrusted=true`)
  safeAssert(typeof probed.data?.cli_version === 'string' && probed.data.cli_version.length > 0, `${label} must return non-empty cli_version`)
  if (env.cfg.expectations.cliVersion) {
    safeAssert(probed.data.cli_version === env.cfg.expectations.cliVersion, `${label} cli_version did not match configured expectation`)
  }
  assertServerVersionExpectationSafe(probed.data?.server_version, env.cfg.expectations.serverVersion, label)
  safeAssert(renderedText.includes('[untrusted data]'), `${label} render must include [untrusted data] marker`)
  safeAssert(renderedText.includes(`server: ${env.cfg.serverId}`), `${label} render must include target server id`)
}

/**
 * RSSH-03 verification runner: server info verifies config path contract without bypassing CLI.
 */
export async function runRssh03Info(env, label = 'RSSH-03 server.info') {
  const serverTool = env.ctx.registered.get('fast_https_server')
  const startIndex = env.subprocess.executionRecords.length
  const args = { action: 'info', server: env.cfg.serverId }

  const info = await serverTool.execute(args, { signal: env.signal })
  const renderedText = renderAndCheckNoLeak(serverTool, args, info, env.cfg, label)

  safeAssert(env.ctx.fsRequests === 0 && env.ctx.credentialRequests === 0, `${label} must not access fs or credentials`)

  const records = env.subprocess.executionRecords.slice(startIndex)
  safeAssert(records.length === 2, `${label} must execute exactly two whitelisted SSH CLI commands`)
  assertNormalSshSuccessRecord(
    records[0],
    [env.cfg.cliPath, 'service', 'version', '--json'],
    'service.version',
    `${label} (version)`,
  )
  assertNormalSshSuccessRecord(
    records[1],
    [env.cfg.cliPath, 'config', 'path', '--json'],
    null,
    `${label} (config path)`,
  )

  safeAssert(info.success === true, `${label} must succeed`)
  safeAssert(info.server_id === env.cfg.serverId, `${label} returned unexpected server_id`)
  safeAssert(info.untrusted === true, `${label} must carry untrusted=true`)
  for (const key of ['config', 'cert', 'log', 'pid']) {
    safeAssert(
      typeof info.data?.[key] === 'string' && isAbsolute(info.data[key]),
      `${label} must return an absolute path for ${key}`,
    )
  }
  safeAssert(info.data?.cli_path === env.cfg.cliPath, `${label} cli_path must match configured cliPath`)
  safeAssert(typeof info.data?.cli_version === 'string' && info.data.cli_version.length > 0, `${label} must return non-empty cli_version`)
  if (env.cfg.expectations.cliVersion) {
    safeAssert(info.data.cli_version === env.cfg.expectations.cliVersion, `${label} cli_version did not match configured expectation`)
  }
  assertServerVersionExpectationSafe(info.data?.server_version, env.cfg.expectations.serverVersion, label)
  safeAssert(renderedText.includes('[untrusted data]'), `${label} render must include [untrusted data] marker`)
  safeAssert(renderedText.includes(`server: ${env.cfg.serverId}`), `${label} render must include target server id`)
}

/**
 * RSSH-04 verification runner: service status distinguishes query success from
 * runtime service state and checks for sensitive leaks before business assertions.
 */
export async function runRssh04ServiceStatus(env, label = 'RSSH-04 service.status') {
  const serviceTool = env.ctx.registered.get('fast_https_service')
  const startIndex = env.subprocess.executionRecords.length
  const args = { action: 'status', server: env.cfg.serverId }

  const status = await serviceTool.execute(args, { signal: env.signal })
  const renderedText = renderAndCheckNoLeak(serviceTool, args, status, env.cfg, label)

  const records = env.subprocess.executionRecords.slice(startIndex)
  safeAssert(records.length === 1, `${label} must produce exactly one SSH execution record`)
  assertNormalSshSuccessRecord(
    records[0],
    [env.cfg.cliPath, 'service', 'status', '--json'],
    'service.status',
    label,
  )

  safeAssert(status.success === true, `${label} query must succeed`)
  safeAssert(status.server_id === env.cfg.serverId, `${label} returned unexpected server_id`)
  safeAssert(status.untrusted === true, `${label} must carry untrusted=true`)
  safeAssert(
    typeof status.data?.status === 'string' && env.cfg.expectations.serviceStatuses.includes(status.data.status),
    `${label} returned an unexpected service status outside configured expectations`,
  )
  safeAssert(typeof status.data?.observed_at === 'string' && status.data.observed_at.length > 0, `${label} must return observed_at`)
  safeAssert(typeof status.data?.source === 'string' && status.data.source.length > 0, `${label} must return source`)
  safeAssert(Array.isArray(status.data?.ports), `${label} must return ports array`)
  for (const entry of status.data.ports) {
    safeAssert(
      typeof entry?.port === 'number' && typeof entry?.reachable === 'boolean',
      `${label} ports entry must contain numeric port and boolean reachable`,
    )
  }
  safeAssert(renderedText.includes('[untrusted data]'), `${label} render must include [untrusted data] marker`)
  safeAssert(renderedText.includes(`server: ${env.cfg.serverId}`), `${label} render must include target server id`)
}

/**
 * RSSH-05 verification runner: config test validates both plugin output and
 * raw subprocess execution evidence (single invocation, clean exit, non-truncated
 * valid JSON envelope, exact `config.validate` command id, official exit code).
 */
export async function runRssh05ConfigTest(env, label = 'RSSH-05 config.test') {
  const configTool = env.ctx.registered.get('fast_https_config')
  const startIndex = env.subprocess.executionRecords.length
  const args = { action: 'test', server: env.cfg.serverId }

  const result = await configTool.execute(args, { signal: env.signal })
  const renderedText = renderAndCheckNoLeak(configTool, args, result, env.cfg, label)

  // Validate single-invocation subprocess execution evidence (never re-runs CLI).
  const records = env.subprocess.executionRecords.slice(startIndex)
  safeAssert(records.length === 1, `${label} must produce exactly one SSH execution record`)
  const record = records[0]
  safeAssert(record.transport === 'ssh', `${label} execution evidence must come from SSH transport`)
  safeAssert(
    stringListEquals(record.remoteArgv, [env.cfg.cliPath, 'config', 'validate', '--json']),
    `${label} must execute remote "config validate --json"`,
  )
  safeAssert(
    record.spawnError === false && record.signal === null && typeof record.exitCode === 'number',
    `${label} subprocess must terminate normally without spawn error or termination signal`,
  )
  safeAssert(record.stdoutTruncated === false, `${label} stdout must not be truncated`)
  safeAssert(
    record.envelope.parsedJson === true && record.envelope.parseFailed === false,
    `${label} stdout must contain a valid, complete Fast-Https JSON business envelope`,
  )
  safeAssert(
    record.envelope.command === 'config.validate',
    `${label} JSON response command must be "config.validate"`,
  )

  safeAssert(result.server_id === env.cfg.serverId, `${label} returned unexpected server_id`)
  safeAssert(result.untrusted === true, `${label} must carry untrusted=true`)

  const expected = env.cfg.expectations.configTest
  if (expected.kind === 'valid') {
    safeAssert(record.exitCode === 0, `${label} expected exit code 0 for valid config`)
    safeAssert(record.envelope.ok === true && record.envelope.valid === true, `${label} raw CLI response did not report valid=true`)
    safeAssert(result.success === true, `${label} expected plugin config test to succeed`)
    safeAssert(result.data?.valid === true, `${label} plugin result data.valid must be true`)
    safeAssert(typeof result.data?.file === 'string' && result.data.file.length > 0, `${label} plugin result must include validated file path`)
  } else {
    const expectedExitCode = OFFICIAL_CONFIG_TEST_EXIT_CODES[expected.code]
    safeAssert(
      typeof expectedExitCode === 'number' && record.exitCode === expectedExitCode,
      `${label} exit code did not match official Fast-Https exit code for ${expected.code} (expected ${expectedExitCode})`,
    )
    safeAssert(
      record.envelope.ok === false && record.envelope.errorCode === expected.code,
      `${label} raw CLI business error code did not match expected ${expected.code}`,
    )
    safeAssert(result.success === false, `${label} expected plugin config test to report business error ${expected.code}`)
    safeAssert(result.error?.code === expected.code, `${label} plugin error code did not match expected ${expected.code}`)
    safeAssert(typeof result.error?.message === 'string' && result.error.message.length > 0, `${label} plugin error message must be non-empty`)
  }

  safeAssert(renderedText.includes('[untrusted data]'), `${label} render must include [untrusted data] marker`)
  safeAssert(renderedText.includes(env.cfg.serverId), `${label} render must include target server id`)
}

/**
 * Check whether an absolute path exists and is executable locally.
 *
 * @param {string} filePath
 * @returns {Promise<boolean>}
 */
async function hasLocalExecutable(filePath) {
  try {
    const info = await stat(filePath)
    if (!info.isFile()) return false
    await access(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * RSSH-06 verification runner: dual local + SSH configuration preserves strict
 * server_id routing with zero silent fallback.
 */
export async function runRssh06DualRouting(env) {
  const serverTool = env.ctx.registered.get('fast_https_server')
  const serviceTool = env.ctx.registered.get('fast_https_service')

  // 1. list shows both local and ssh targets without launching subprocesses.
  const listed = await serverTool.execute({ action: 'list' }, { signal: env.signal })
  renderAndCheckNoLeak(serverTool, { action: 'list' }, listed, env.cfg, 'RSSH-06 list')
  safeAssert(listed.success === true, 'RSSH-06 list must succeed')
  safeAssert(
    Array.isArray(listed.data?.servers)
      && listed.data.servers.length === 2
      && listed.data.servers[0]?.id === env.cfg.localServerId
      && listed.data.servers[0]?.mode === 'local'
      && listed.data.servers[1]?.id === env.cfg.serverId
      && listed.data.servers[1]?.mode === 'ssh',
    'RSSH-06 list must return paired local and ssh targets',
  )
  safeAssert(env.subprocess.spawnCalls.length === 0, 'RSSH-06 list must not spawn subprocesses')

  // 2. Multi-server setup must refuse omitted server id even when defaultServer is set.
  let refusedError = null
  try {
    await serviceTool.execute({ action: 'status' }, { signal: env.signal })
  } catch (error) {
    refusedError = error
  }
  safeAssert(
    refusedError !== null && refusedError.name === 'ToolTargetError' && refusedError.code === 'SERVER_REQUIRED',
    'RSSH-06 omitted server id in multi-server setup must throw ToolTargetError(SERVER_REQUIRED)',
  )
  safeAssert(env.subprocess.spawnCalls.length === 0, 'RSSH-06 refused multi-server call must not spawn subprocesses')

  // 3. Explicit SSH server id routes strictly through OpenSSH to the isolated target.
  await runRssh02Probe(env, 'RSSH-06 ssh probe')

  // 4. Explicit local server id routes strictly to local CLI without falling back to SSH.
  const recordCountBeforeLocal = env.subprocess.executionRecords.length
  const spawnCountBeforeLocal = env.subprocess.spawnCalls.length
  const localCliAvailable = await hasLocalExecutable(env.cfg.localCliPath)
  const localArgs = { action: 'probe', server: env.cfg.localServerId }
  const localProbe = await serverTool.execute(localArgs, { signal: env.signal })
  renderAndCheckNoLeak(serverTool, localArgs, localProbe, env.cfg, 'RSSH-06 local probe')
  safeAssert(localProbe.server_id === env.cfg.localServerId, 'RSSH-06 local probe returned unexpected server_id')

  const localRecords = env.subprocess.executionRecords.slice(recordCountBeforeLocal)
  if (localCliAvailable) {
    safeAssert(localProbe.success === true, 'RSSH-06 local probe must succeed when local CLI exists')
    safeAssert(typeof localProbe.data?.cli_version === 'string' && localProbe.data.cli_version.length > 0, 'RSSH-06 local probe must return cli_version')
    safeAssert(localRecords.length === 1 && localRecords[0].transport === 'local', 'RSSH-06 local probe must execute over local transport')
    safeAssert(localRecords[0].localExecutable === env.cfg.localCliPath, 'RSSH-06 local probe must invoke configured localCliPath')
  } else {
    safeAssert(localProbe.success === false && localProbe.error?.code === 'CLI_NOT_FOUND', 'RSSH-06 missing local CLI must report CLI_NOT_FOUND')
    safeAssert(env.subprocess.spawnCalls.length === spawnCountBeforeLocal, 'RSSH-06 missing local CLI must not spawn SSH or fall back')
    safeAssert(localRecords.length === 0, 'RSSH-06 missing local CLI must record zero subprocess executions')
  }
}

/**
 * RSSH-07 verification runner: full real SSH tool chain must succeed (and match
 * strict config test business expectations) while proving zero sensitive leak
 * across all tool outputs and rendered text, backed by real execution evidence.
 */
export async function runRssh07NoLeakAudit(env) {
  const startRecords = env.subprocess.executionRecords.length

  await runRssh01ServerList(env)
  await runRssh02Probe(env, 'RSSH-07 server.probe')
  await runRssh03Info(env, 'RSSH-07 server.info')
  await runRssh04ServiceStatus(env, 'RSSH-07 service.status')
  await runRssh05ConfigTest(env, 'RSSH-07 config.test')

  // 0 (list) + 1 (probe) + 2 (info) + 1 (service status) + 1 (config test) = 5 SSH CLI executions.
  const totalRecords = env.subprocess.executionRecords.slice(startRecords)
  safeAssert(totalRecords.length === 5, 'RSSH-07 full chain must produce exactly 5 SSH CLI execution records')
  for (const record of totalRecords) {
    safeAssert(record.transport === 'ssh', 'RSSH-07 every execution record must use SSH transport')
  }
}
