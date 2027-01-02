/**
 * Validation, policy enforcement (R01/R03/R04), revision hashing, and
 * secret-free DTO projection for graphical server onboarding.
 *
 * @module dsh-connect-fast-https/lib/onboarding/validation
 */

import { createHash } from 'node:crypto'
import { redactText } from '../cli/redact.js'
import { validateSshConfig } from '../ssh-target.js'
import { classifyInvalidServerId, inspectDefaultServer, validateServerEntries } from '../target-policy.js'

/** Server-approved CLI location presets (R01: browsers cannot pass arbitrary cliPath). */
export const APPROVED_CLI_PRESETS = Object.freeze({
  default: 'fast-https',
  'usr-bin': '/usr/bin/fast-https',
  'usr-local-bin': '/usr/local/bin/fast-https',
})

const PRESET_REVERSE = new Map(Object.entries(APPROVED_CLI_PRESETS).map(([k, v]) => [v, k]))
const ALLOWED_TEST_KEYS = new Set(['mode', 'label', 'cliPreset', 'ssh', 'probeLevel'])
const ALLOWED_CREATE_WRAPPER_KEYS = new Set(['server', 'expectedRevision', 'verificationToken'])
const ALLOWED_CREATE_SERVER_KEYS = new Set(['id', 'label', 'mode', 'cliPreset', 'ssh'])
const ALLOWED_UPDATE_WRAPPER_KEYS = new Set(['id', 'patch', 'expectedRevision', 'verificationToken'])
const ALLOWED_UPDATE_PATCH_KEYS = new Set(['label', 'mode', 'ssh'])
const ALLOWED_DELETE_WRAPPER_KEYS = new Set(['id', 'expectedRevision'])
const ALLOWED_SSH_KEYS = new Set(['host', 'port', 'user', 'privateKeyPath', 'knownHostsFile', 'connectTimeoutSecs'])

const MAX_LABEL_LEN = 128
const MAX_PATH_LEN = 512
const MAX_HOST_LEN = 253
const MAX_USER_LEN = 64
const MAX_TOKEN_LEN = 256
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/

/** Stable typed error for onboarding domain operations. */
export class OnboardingError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {Record<string, unknown>} [details={}]
   */
  constructor(code, message, details = {}) {
    super(redactText(String(message ?? 'onboarding operation failed')).text)
    this.name = 'OnboardingError'
    this.code = code
    this.details = details
  }
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
export function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Strictly reject unknown/disallowed keys (including allow, cliPath, extraArgs,
 * passwordEnv, passphraseEnv, process, tested, testPassed, version, capabilities).
 *
 * @param {unknown} value
 * @param {Set<string>} allowed
 * @param {string} [label='payload']
 * @returns {Record<string, unknown>}
 */
export function assertAllowedKeys(value, allowed, label = 'payload') {
  if (!isPlainObject(value)) {
    throw new OnboardingError('INVALID_ARGUMENT', `${label} must be a JSON object`)
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new OnboardingError(
        'INVALID_ARGUMENT',
        `unsupported field "${redactText(key).text.slice(0, 48)}" in ${label}`,
      )
    }
  }
  return value
}

export function assertTestPayloadKeys(payload) {
  return assertAllowedKeys(payload ?? {}, ALLOWED_TEST_KEYS, 'test-connection payload')
}

export function assertCreateWrapperKeys(payload) {
  return assertAllowedKeys(payload ?? {}, ALLOWED_CREATE_WRAPPER_KEYS, 'create payload')
}

export function assertUpdateWrapperKeys(payload) {
  return assertAllowedKeys(payload ?? {}, ALLOWED_UPDATE_WRAPPER_KEYS, 'update payload')
}

export function assertDeleteWrapperKeys(payload) {
  return assertAllowedKeys(payload ?? {}, ALLOWED_DELETE_WRAPPER_KEYS, 'delete payload')
}

/**
 * Resolve an approved CLI preset enum to its concrete executable path.
 * @param {unknown} preset
 * @returns {string}
 */
export function resolveApprovedCliPath(preset) {
  if (preset === undefined || preset === null || preset === '') {
    return APPROVED_CLI_PRESETS.default
  }
  if (typeof preset !== 'string' || !Object.hasOwn(APPROVED_CLI_PRESETS, preset)) {
    throw new OnboardingError(
      'INVALID_ARGUMENT',
      'cliPreset must be one of: default, usr-bin, usr-local-bin',
    )
  }
  return APPROVED_CLI_PRESETS[/** @type {keyof typeof APPROVED_CLI_PRESETS} */ (preset)]
}

/**
 * Reverse-map a stored cliPath onto a non-leaking preset label.
 * Custom hand-configured paths collapse to `'custom'` (R04).
 * @param {string | undefined} cliPath
 * @returns {'default' | 'usr-bin' | 'usr-local-bin' | 'custom'}
 */
export function classifyCliPreset(cliPath) {
  const value = typeof cliPath === 'string' && cliPath.length > 0 ? cliPath : 'fast-https'
  return /** @type {'default' | 'usr-bin' | 'usr-local-bin' | 'custom'} */ (
    PRESET_REVERSE.get(value) ?? 'custom'
  )
}

/** @param {unknown} value @param {string} field @param {number} maxLen */
function readCleanString(value, field, maxLen, { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new OnboardingError('INVALID_ARGUMENT', `${field} is required`)
    return ''
  }
  if (typeof value !== 'string') {
    throw new OnboardingError('INVALID_ARGUMENT', `${field} must be a string`)
  }
  if (value.length > maxLen) {
    throw new OnboardingError('INVALID_ARGUMENT', `${field} exceeds maximum length`)
  }
  if (CONTROL_RE.test(value)) {
    throw new OnboardingError('INVALID_ARGUMENT', `${field} contains control characters`)
  }
  if (required && value.trim().length === 0) {
    throw new OnboardingError('INVALID_ARGUMENT', `${field} is required`)
  }
  return value
}

/**
 * Derive a stable owner session key from an authenticated DSH Peer.
 * Rejects missing or non-owner peers.
 * @param {unknown} peer
 * @returns {string}
 */
export function deriveOwnerKey(peer) {
  if (!peer || typeof peer !== 'object') {
    throw new OnboardingError('FORBIDDEN', 'authenticated owner session is required')
  }
  const p = /** @type {Record<string, any>} */ (peer)
  if (!p.principal || p.principal.kind !== 'owner') {
    throw new OnboardingError('FORBIDDEN', 'authenticated owner session is required')
  }
  const principalId = typeof p.principal.id === 'string' && p.principal.id.length > 0 ? p.principal.id : 'owner'
  const peerId = typeof p.id === 'string' && p.id.length > 0 ? p.id : 'default-peer'
  return `${principalId}:${peerId}`
}

/**
 * Validate and normalize an SSH options block submitted via management RPC.
 * @param {unknown} raw
 * @param {string} [serverId='']
 * @param {Record<string, unknown>} [base={}]
 */
export function normalizeSshInput(raw, serverId = '', base = {}) {
  const obj = assertAllowedKeys(raw ?? {}, ALLOWED_SSH_KEYS, 'ssh')
  const merged = {
    host: Object.hasOwn(obj, 'host') ? readCleanString(obj.host, 'ssh.host', MAX_HOST_LEN, { required: true }) : (base.host ?? ''),
    port: Object.hasOwn(obj, 'port') ? obj.port : (base.port ?? 22),
    user: Object.hasOwn(obj, 'user') ? readCleanString(obj.user, 'ssh.user', MAX_USER_LEN, { required: true }) : (base.user ?? ''),
    privateKeyPath: Object.hasOwn(obj, 'privateKeyPath')
      ? readCleanString(obj.privateKeyPath, 'ssh.privateKeyPath', MAX_PATH_LEN)
      : (base.privateKeyPath ?? ''),
    knownHostsFile: Object.hasOwn(obj, 'knownHostsFile')
      ? readCleanString(obj.knownHostsFile, 'ssh.knownHostsFile', MAX_PATH_LEN)
      : (base.knownHostsFile ?? ''),
    connectTimeoutSecs: Object.hasOwn(obj, 'connectTimeoutSecs')
      ? obj.connectTimeoutSecs
      : (base.connectTimeoutSecs ?? 10),
    passwordEnv: '',
    passphraseEnv: '',
    extraArgs: [],
  }
  try {
    const validated = validateSshConfig(merged, serverId)
    return {
      host: validated.host,
      port: validated.port,
      user: validated.user,
      privateKeyPath: validated.privateKeyPath,
      knownHostsFile: validated.knownHostsFile,
      connectTimeoutSecs: validated.connectTimeoutSecs,
      passwordEnv: '',
      passphraseEnv: '',
      extraArgs: [],
    }
  } catch (error) {
    throw new OnboardingError('INVALID_ARGUMENT', error instanceof Error ? error.message : 'invalid ssh configuration')
  }
}

/**
 * Normalize a temporary target specification for `server/test-connection`.
 * @param {unknown} payload
 */
export function normalizeTestCandidate(payload) {
  const obj = assertTestPayloadKeys(payload)
  const mode = obj.mode === undefined ? 'local' : obj.mode
  if (mode !== 'local' && mode !== 'ssh') {
    throw new OnboardingError('INVALID_ARGUMENT', 'mode must be "local" or "ssh"')
  }
  const probeLevel = obj.probeLevel === undefined ? 'version' : obj.probeLevel
  if (probeLevel !== 'version' && probeLevel !== 'standard') {
    throw new OnboardingError('INVALID_ARGUMENT', 'probeLevel must be "version" or "standard"')
  }
  const label = readCleanString(obj.label, 'label', MAX_LABEL_LEN)
  const cliPath = resolveApprovedCliPath(obj.cliPreset)
  const ssh = mode === 'ssh'
    ? normalizeSshInput(obj.ssh, '')
    : {
        host: '',
        port: 22,
        user: '',
        privateKeyPath: '',
        knownHostsFile: '',
        connectTimeoutSecs: 10,
        passwordEnv: '',
        passphraseEnv: '',
        extraArgs: [],
      }

  return {
    entry: {
      id: '__onboarding_probe__',
      label: label || 'probe',
      mode,
      cliPath,
      ssh,
      allow: { read: true, writeConfig: false, lifecycle: false },
    },
    probeLevel,
    fingerprint: computeConnectionFingerprint({ mode, cliPath, ssh }),
  }
}

/**
 * Validate and normalize a new server entry for `server/create`.
 * Enforces R01 (cliPreset only) and R03 (always locked read-only).
 *
 * @param {unknown} rawServer
 * @param {readonly Record<string, any>[]} existingServers
 */
export function normalizeCreateCandidate(rawServer, existingServers = []) {
  const obj = assertAllowedKeys(rawServer, ALLOWED_CREATE_SERVER_KEYS, 'server')
  const id = readCleanString(obj.id, 'server.id', 128, { required: true })
  const invalidReason = classifyInvalidServerId(id)
  if (invalidReason !== null) {
    throw new OnboardingError('INVALID_SERVER_ID', `server id is invalid (${invalidReason})`)
  }
  const normalizedKey = id.normalize('NFKC').toLowerCase()
  if (existingServers.some((s) => String(s?.id ?? '').normalize('NFKC').toLowerCase() === normalizedKey)) {
    throw new OnboardingError('SERVER_ID_CONFLICT', 'a server with the same id already exists')
  }

  const mode = obj.mode === undefined ? 'local' : obj.mode
  if (mode !== 'local' && mode !== 'ssh') {
    throw new OnboardingError('INVALID_ARGUMENT', 'server.mode must be "local" or "ssh"')
  }
  const label = readCleanString(obj.label, 'server.label', MAX_LABEL_LEN)
  const cliPath = resolveApprovedCliPath(obj.cliPreset)
  const ssh = mode === 'ssh'
    ? normalizeSshInput(obj.ssh, id)
    : {
        host: '',
        port: 22,
        user: '',
        privateKeyPath: '',
        knownHostsFile: '',
        connectTimeoutSecs: 10,
        passwordEnv: '',
        passphraseEnv: '',
        extraArgs: [],
      }

  const entry = {
    id,
    label,
    mode,
    cliPath,
    installDir: '',
    paths: { configDir: '', logDir: '', dataDir: '' },
    ssh,
    process: {
      manager: 'unknown',
      unit: '',
      startCommand: '',
      stopCommand: '',
      restartCommand: '',
      statusCommand: '',
    },
    apiBaseUrl: '',
    apiTokenEnv: '',
    // R03: Newly created servers are strictly read-only.
    allow: { read: true, writeConfig: false, lifecycle: false },
  }

  validateServerEntries([...existingServers, entry])
  return {
    entry,
    fingerprint: computeConnectionFingerprint(entry),
  }
}

/**
 * Validate and apply a patch to an existing server entry for `server/update`.
 * Enforces:
 * - R01: cliPath / cliPreset cannot be modified (preserved verbatim).
 * - R03: existing allow is preserved verbatim (read=false is never auto-enabled;
 *   elevated targets cannot change connection identity).
 *
 * @param {Record<string, any>} existing
 * @param {unknown} rawPatch
 */
export function normalizeUpdateCandidate(existing, rawPatch) {
  const patch = assertAllowedKeys(rawPatch, ALLOWED_UPDATE_PATCH_KEYS, 'patch')
  const nextLabel = Object.hasOwn(patch, 'label')
    ? readCleanString(patch.label, 'patch.label', MAX_LABEL_LEN)
    : (existing.label ?? '')

  const nextMode = Object.hasOwn(patch, 'mode') ? patch.mode : (existing.mode ?? 'local')
  if (nextMode !== 'local' && nextMode !== 'ssh') {
    throw new OnboardingError('INVALID_ARGUMENT', 'patch.mode must be "local" or "ssh"')
  }

  const prevSsh = existing.ssh ?? {}
  let nextSsh = structuredClone(prevSsh)
  if (nextMode === 'ssh') {
    nextSsh = Object.hasOwn(patch, 'ssh')
      ? normalizeSshInput(patch.ssh, existing.id, prevSsh)
      : normalizeSshInput({}, existing.id, prevSsh)
  } else if (Object.hasOwn(patch, 'ssh')) {
    throw new OnboardingError('INVALID_ARGUMENT', 'cannot set ssh options when mode is "local"')
  }

  // Preserve every untouched field (including custom cliPath, paths, process, api*, allow).
  const nextEntry = {
    ...structuredClone(existing),
    id: existing.id,
    label: nextLabel,
    mode: nextMode,
    cliPath: existing.cliPath ?? 'fast-https',
    ssh: nextSsh,
    allow: structuredClone(existing.allow ?? { read: true, writeConfig: false, lifecycle: false }),
  }

  const prevFingerprint = computeConnectionFingerprint(existing)
  const nextFingerprint = computeConnectionFingerprint(nextEntry)
  const identityChanged = prevFingerprint !== nextFingerprint
  const hasElevated = existing.allow?.writeConfig === true || existing.allow?.lifecycle === true

  if (identityChanged && hasElevated) {
    throw new OnboardingError(
      'ELEVATED_PERMISSION_IDENTITY_LOCKED',
      'cannot change connection identity on a server with elevated permissions',
    )
  }

  return {
    entry: nextEntry,
    identityChanged,
    prevFingerprint,
    fingerprint: nextFingerprint,
  }
}

/**
 * Validate a non-empty verification token or revision string.
 * @param {unknown} value
 * @param {string} field
 */
export function readOpaqueString(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > MAX_TOKEN_LEN || CONTROL_RE.test(value)) {
    throw new OnboardingError('INVALID_ARGUMENT', `${field} must be a non-empty string`)
  }
  return value.trim()
}

/**
 * Deterministic SHA-256 fingerprint of connection-identity parameters.
 * Any change to mode, cliPath, host, port, user, privateKeyPath, or
 * knownHostsFile produces a different fingerprint (display label excluded).
 *
 * @param {Record<string, any>} entry
 * @returns {string}
 */
export function computeConnectionFingerprint(entry) {
  const mode = entry?.mode === 'ssh' ? 'ssh' : 'local'
  const cliPath = typeof entry?.cliPath === 'string' && entry.cliPath.length > 0 ? entry.cliPath : 'fast-https'
  const ssh = mode === 'ssh' ? {
    host: String(entry?.ssh?.host ?? ''),
    port: Number(entry?.ssh?.port ?? 22),
    user: String(entry?.ssh?.user ?? ''),
    privateKeyPath: String(entry?.ssh?.privateKeyPath ?? ''),
    knownHostsFile: String(entry?.ssh?.knownHostsFile ?? ''),
  } : null
  return createHash('sha256').update(JSON.stringify({ mode, cliPath, ssh })).digest('hex')
}

/**
 * Compute a stable optimistic-concurrency revision hash over persisted servers
 * and defaultServer.
 *
 * @param {Record<string, any>} config
 * @returns {string}
 */
export function computeConfigRevision(config) {
  const canonical = {
    defaultServer: String(config?.defaultServer ?? ''),
    servers: (Array.isArray(config?.servers) ? config.servers : []).map((s) => ({
      id: String(s?.id ?? ''),
      label: String(s?.label ?? ''),
      mode: s?.mode === 'ssh' ? 'ssh' : 'local',
      cliPath: String(s?.cliPath ?? 'fast-https'),
      installDir: String(s?.installDir ?? ''),
      paths: s?.paths ?? {},
      ssh: {
        host: String(s?.ssh?.host ?? ''),
        port: Number(s?.ssh?.port ?? 22),
        user: String(s?.ssh?.user ?? ''),
        knownHostsFile: String(s?.ssh?.knownHostsFile ?? ''),
        privateKeyPath: String(s?.ssh?.privateKeyPath ?? ''),
        passwordEnv: String(s?.ssh?.passwordEnv ?? ''),
        passphraseEnv: String(s?.ssh?.passphraseEnv ?? ''),
        extraArgs: Array.isArray(s?.ssh?.extraArgs) ? s.ssh.extraArgs : [],
        connectTimeoutSecs: Number(s?.ssh?.connectTimeoutSecs ?? 10),
      },
      process: s?.process ?? {},
      apiBaseUrl: String(s?.apiBaseUrl ?? ''),
      apiTokenEnv: String(s?.apiTokenEnv ?? ''),
      allow: {
        read: s?.allow?.read === true,
        writeConfig: s?.allow?.writeConfig === true,
        lifecycle: s?.allow?.lifecycle === true,
      },
    })),
  }
  const digest = createHash('sha256').update(JSON.stringify(canonical)).digest('hex').slice(0, 16)
  return `rev-${digest}`
}

/**
 * Project raw config and repository metadata into a minimal, secret-free
 * management snapshot (R04: no private key path, known_hosts path, or masked
 * credential fragments).
 *
 * @param {{
 *   config: Record<string, any>,
 *   revision: string,
 *   writable: boolean,
 *   consistencyState: 'healthy' | 'inconsistent',
 *   overrideMap?: Map<string, 'home' | 'cli'>,
 *   getGeneration?: (id: string) => number,
 * }} input
 */
export function buildConfigSnapshot({
  config,
  revision,
  writable,
  consistencyState,
  overrideMap,
  getGeneration,
}) {
  const servers = Array.isArray(config?.servers) ? config.servers : []
  const targets = new Map()
  for (const s of servers) {
    targets.set(s.id, { id: s.id, capabilities: { read: s?.allow?.read === true } })
  }
  const defaultState = inspectDefaultServer({
    targets,
    defaultServer: String(config?.defaultServer ?? ''),
    operation: 'read',
  })

  return {
    revision,
    writable,
    consistencyState,
    defaultServer: String(config?.defaultServer ?? ''),
    defaultServerStatus: defaultState.status,
    servers: servers.map((s) => {
      const overrideLayer = overrideMap?.get(s.id)
      const isSsh = s.mode === 'ssh'
      const hasIdentityRef = isSsh && typeof s.ssh?.privateKeyPath === 'string' && s.ssh.privateKeyPath.trim().length > 0
      const hasHostKeyFile = isSsh && typeof s.ssh?.knownHostsFile === 'string' && s.ssh.knownHostsFile.trim().length > 0
      const hasElevatedPermissions = s.allow?.writeConfig === true || s.allow?.lifecycle === true
      return {
        id: s.id,
        label: s.label || '',
        mode: isSsh ? 'ssh' : 'local',
        cliPreset: classifyCliPreset(s.cliPath),
        cliTargetEditable: false,
        commandTimeoutSecs: Number(config?.commandTimeoutSecs ?? 30),
        isDefaultServer: defaultState.status === 'valid' && defaultState.id === s.id,
        editable: writable && consistencyState === 'healthy' && overrideLayer === undefined,
        ...(overrideLayer !== undefined ? { overrideLayer } : {}),
        generation: typeof getGeneration === 'function' ? getGeneration(s.id) : 0,
        access: {
          read: s.allow?.read === true,
          hasElevatedPermissions,
        },
        ...(isSsh
          ? {
              ssh: {
                host: String(s.ssh?.host ?? ''),
                port: Number(s.ssh?.port ?? 22),
                user: String(s.ssh?.user ?? ''),
                connectTimeoutSecs: Number(s.ssh?.connectTimeoutSecs ?? 10),
                authMode: hasIdentityRef ? 'isolated-key' : 'host-config-or-agent',
                hasIdentityRef,
                hasHostKeyFile,
                hostKeyPolicy: 'strict',
              },
            }
          : {}),
      }
    }),
  }
}
