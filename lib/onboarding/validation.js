/**
 * Validation, policy enforcement (R01/R02/R03/R04), trusted SSH identity
 * catalog, revision hashing, and secret-free DTO projection for graphical
 * server onboarding.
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
// R01: Browsers may NOT submit privateKeyPath, knownHostsFile, or any host file path.
const ALLOWED_SSH_KEYS = new Set([
  'host',
  'port',
  'user',
  'connectTimeoutSecs',
  'authMode',
  'identityRefId',
  'hostKeyRefId',
])

const MAX_LABEL_LEN = 128
const MAX_HOST_LEN = 253
const MAX_USER_LEN = 64
const MAX_TOKEN_LEN = 256
const MAX_REF_ID_LEN = 96
const REF_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/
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

/**
 * Host/administrator-owned catalog of approved SSH identity references,
 * known_hosts references, and SSH config aliases (R01).
 *
 * Browsers can only select IDs registered here; they can never supply raw
 * privateKeyPath, knownHostsFile, or arbitrary host file paths.
 */
export class TrustedSshIdentityCatalog {
  /**
   * @param {{
   *   identities?: Array<{ id: string, label?: string, privateKeyPath: string, knownHostsFile?: string }>,
   *   hostKeyFiles?: Array<{ id: string, label?: string, knownHostsFile: string }>,
   *   allowedAliases?: string[],
   * }} [options={}]
   */
  constructor({ identities = [], hostKeyFiles = [], allowedAliases = [] } = {}) {
    /** @type {Map<string, { id: string, label: string, privateKeyPath: string, knownHostsFile: string }>} */
    this.identities = new Map()
    /** @type {Map<string, { id: string, label: string, knownHostsFile: string }>} */
    this.hostKeyFiles = new Map()
    /** @type {Set<string>} */
    this.allowedAliases = new Set()

    for (const item of identities) {
      if (!item || !REF_ID_RE.test(item.id) || typeof item.privateKeyPath !== 'string' || !item.privateKeyPath.trim()) {
        continue
      }
      this.identities.set(item.id, {
        id: item.id,
        label: typeof item.label === 'string' && item.label.length > 0 ? item.label : item.id,
        privateKeyPath: item.privateKeyPath,
        knownHostsFile: typeof item.knownHostsFile === 'string' ? item.knownHostsFile : '',
      })
    }

    for (const item of hostKeyFiles) {
      if (!item || !REF_ID_RE.test(item.id) || typeof item.knownHostsFile !== 'string' || !item.knownHostsFile.trim()) {
        continue
      }
      this.hostKeyFiles.set(item.id, {
        id: item.id,
        label: typeof item.label === 'string' && item.label.length > 0 ? item.label : item.id,
        knownHostsFile: item.knownHostsFile,
      })
    }

    for (const alias of allowedAliases) {
      if (typeof alias === 'string' && alias.trim().length > 0 && !CONTROL_RE.test(alias) && !/\s/.test(alias)) {
        this.allowedAliases.add(alias.trim())
      }
    }
  }

  /** @param {string} refId */
  resolveIdentity(refId) {
    if (typeof refId !== 'string' || !REF_ID_RE.test(refId)) {
      throw new OnboardingError('UNAUTHORIZED_IDENTITY_REF', 'identity reference is not registered or authorized')
    }
    const found = this.identities.get(refId)
    if (!found) {
      throw new OnboardingError('UNAUTHORIZED_IDENTITY_REF', 'identity reference is not registered or authorized')
    }
    return found
  }

  /** @param {string} refId */
  resolveHostKeyFile(refId) {
    if (typeof refId !== 'string' || !REF_ID_RE.test(refId)) {
      throw new OnboardingError('UNAUTHORIZED_HOST_KEY_REF', 'host key reference is not registered or authorized')
    }
    const found = this.hostKeyFiles.get(refId)
    if (!found) {
      throw new OnboardingError('UNAUTHORIZED_HOST_KEY_REF', 'host key reference is not registered or authorized')
    }
    return found
  }

  /** @param {string} alias */
  isAliasAllowed(alias) {
    return typeof alias === 'string' && this.allowedAliases.has(alias)
  }

  /**
   * Project only non-sensitive option labels/ids for the UI identity selector (R04).
   * Never exposes privateKeyPath, knownHostsFile, or host credentials.
   */
  listPublicOptions() {
    return {
      identityRefs: [...this.identities.values()].map((item) => ({
        id: item.id,
        label: item.label,
      })),
      hostKeyRefs: [...this.hostKeyFiles.values()].map((item) => ({
        id: item.id,
        label: item.label,
      })),
      allowedAliases: [...this.allowedAliases.values()],
    }
  }
}

export const EMPTY_SSH_IDENTITY_CATALOG = new TrustedSshIdentityCatalog()

/** @param {unknown} value @returns {value is Record<string, unknown>} */
export function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Strictly reject unknown/disallowed keys (including privateKeyPath,
 * knownHostsFile, allow, cliPath, extraArgs, passwordEnv, passphraseEnv,
 * process, tested, testPassed, version, capabilities, ownerId, sessionId,
 * peerId, principal).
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

export function classifyCliPreset(cliPath) {
  const value = typeof cliPath === 'string' && cliPath.length > 0 ? cliPath : 'fast-https'
  return /** @type {'default' | 'usr-bin' | 'usr-local-bin' | 'custom'} */ (
    PRESET_REVERSE.get(value) ?? 'custom'
  )
}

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

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
}

/**
 * Derive a strict, fallback-free session binding from a real DSH PeerScope (R02).
 *
 * Verified against DSH 0.3.0-rc.4:
 * - `PrincipalMap['owner']` is `{ readonly kind: 'owner' }` (no `principal.id`).
 * - `Peer` creates a unique in-process `id = randomUUID()` per authenticated
 *   browser login and exposes `signal: AbortSignal` tied to the session lifetime.
 *
 * Never falls back to fixed default strings like `'default-peer'` or `'owner'`.
 *
 * @param {unknown} peer
 * @returns {{ ownerKey: string, signal: AbortSignal | undefined }}
 */
export function deriveOwnerSessionBinding(peer) {
  if (!peer || typeof peer !== 'object') {
    throw new OnboardingError('FORBIDDEN', 'authenticated owner session is required')
  }
  const p = /** @type {Record<string, any>} */ (peer)
  if (!p.principal || typeof p.principal !== 'object' || p.principal.kind !== 'owner') {
    throw new OnboardingError('FORBIDDEN', 'authenticated owner session is required')
  }
  if (typeof p.id !== 'string' || p.id.trim().length === 0 || CONTROL_RE.test(p.id)) {
    throw new OnboardingError(
      'SESSION_IDENTITY_REQUIRED',
      'authenticated session is missing a trustworthy peer identifier',
    )
  }
  const signal = p.signal && typeof p.signal.aborted === 'boolean' ? p.signal : undefined
  if (signal?.aborted) {
    throw new OnboardingError('SESSION_IDENTITY_REQUIRED', 'authenticated session has expired or disconnected')
  }
  const principalHash = canonicalJson(p.principal)
  const ownerKey = createHash('sha256')
    .update(principalHash)
    .update('\0')
    .update(p.id)
    .digest('hex')
  return { ownerKey, signal }
}

/**
 * Resolve and validate client SSH input strictly through TrustedSshIdentityCatalog (R01).
 * Raw privateKeyPath / knownHostsFile are ALWAYS rejected from client input.
 *
 * @param {unknown} raw
 * @param {string} [serverId='']
 * @param {Record<string, unknown>} [base={}]
 * @param {TrustedSshIdentityCatalog} [catalog=EMPTY_SSH_IDENTITY_CATALOG]
 */
export function normalizeSshInput(raw, serverId = '', base = {}, catalog = EMPTY_SSH_IDENTITY_CATALOG) {
  const obj = assertAllowedKeys(raw ?? {}, ALLOWED_SSH_KEYS, 'ssh')
  const host = Object.hasOwn(obj, 'host')
    ? readCleanString(obj.host, 'ssh.host', MAX_HOST_LEN, { required: true })
    : String(base.host ?? '')
  const port = Object.hasOwn(obj, 'port') ? obj.port : (base.port ?? 22)
  const user = Object.hasOwn(obj, 'user')
    ? readCleanString(obj.user, 'ssh.user', MAX_USER_LEN, { required: true })
    : String(base.user ?? '')
  const connectTimeoutSecs = Object.hasOwn(obj, 'connectTimeoutSecs')
    ? obj.connectTimeoutSecs
    : (base.connectTimeoutSecs ?? 10)

  const authMode = obj.authMode
  const hasIdentityRefId = Object.hasOwn(obj, 'identityRefId') && obj.identityRefId !== undefined && obj.identityRefId !== ''
  const hasHostKeyRefId = Object.hasOwn(obj, 'hostKeyRefId') && obj.hostKeyRefId !== undefined && obj.hostKeyRefId !== ''

  let resolvedPrivateKeyPath = String(base.privateKeyPath ?? '')
  let resolvedKnownHostsFile = String(base.knownHostsFile ?? '')

  if (authMode === 'identity-ref') {
    if (!hasIdentityRefId) {
      throw new OnboardingError('UNAUTHORIZED_IDENTITY_REF', 'identityRefId is required for identity-ref mode')
    }
    const idRef = readCleanString(obj.identityRefId, 'ssh.identityRefId', MAX_REF_ID_LEN, { required: true })
    const identity = catalog.resolveIdentity(idRef)
    resolvedPrivateKeyPath = identity.privateKeyPath
    if (hasHostKeyRefId) {
      const khRef = readCleanString(obj.hostKeyRefId, 'ssh.hostKeyRefId', MAX_REF_ID_LEN, { required: true })
      resolvedKnownHostsFile = catalog.resolveHostKeyFile(khRef).knownHostsFile
    } else if (identity.knownHostsFile) {
      resolvedKnownHostsFile = identity.knownHostsFile
    } else {
      resolvedKnownHostsFile = ''
    }
  } else if (authMode === 'ssh-alias') {
    if (hasIdentityRefId) {
      throw new OnboardingError('INVALID_ARGUMENT', 'identityRefId cannot be combined with ssh-alias mode')
    }
    if (!catalog.isAliasAllowed(host)) {
      throw new OnboardingError('UNAUTHORIZED_SSH_ALIAS', 'requested SSH alias is not authorized by the host')
    }
    resolvedPrivateKeyPath = ''
    if (hasHostKeyRefId) {
      const khRef = readCleanString(obj.hostKeyRefId, 'ssh.hostKeyRefId', MAX_REF_ID_LEN, { required: true })
      resolvedKnownHostsFile = catalog.resolveHostKeyFile(khRef).knownHostsFile
    } else {
      resolvedKnownHostsFile = ''
    }
  } else if (authMode !== undefined) {
    throw new OnboardingError('INVALID_ARGUMENT', 'ssh.authMode must be "identity-ref" or "ssh-alias"')
  } else {
    // Omitted authMode: only permitted if the client passes neither identityRefId nor unauthorized alias on create/test.
    if (hasIdentityRefId) {
      const idRef = readCleanString(obj.identityRefId, 'ssh.identityRefId', MAX_REF_ID_LEN, { required: true })
      const identity = catalog.resolveIdentity(idRef)
      resolvedPrivateKeyPath = identity.privateKeyPath
      if (identity.knownHostsFile && !hasHostKeyRefId) resolvedKnownHostsFile = identity.knownHostsFile
    }
    if (hasHostKeyRefId) {
      const khRef = readCleanString(obj.hostKeyRefId, 'ssh.hostKeyRefId', MAX_REF_ID_LEN, { required: true })
      resolvedKnownHostsFile = catalog.resolveHostKeyFile(khRef).knownHostsFile
    }
    if (!hasIdentityRefId && !base.privateKeyPath && !catalog.isAliasAllowed(host)) {
      throw new OnboardingError('UNAUTHORIZED_SSH_ALIAS', 'SSH target requires an authorized identityRefId or allowed alias')
    }
  }

  const merged = {
    host,
    port,
    user,
    privateKeyPath: resolvedPrivateKeyPath,
    knownHostsFile: resolvedKnownHostsFile,
    connectTimeoutSecs,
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

export function normalizeTestCandidate(payload, catalog = EMPTY_SSH_IDENTITY_CATALOG) {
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
    ? normalizeSshInput(obj.ssh, '', {}, catalog)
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

export function normalizeCreateCandidate(rawServer, existingServers = [], catalog = EMPTY_SSH_IDENTITY_CATALOG) {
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
    ? normalizeSshInput(obj.ssh, id, {}, catalog)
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
    allow: { read: true, writeConfig: false, lifecycle: false },
  }

  validateServerEntries([...existingServers, entry])
  return {
    entry,
    fingerprint: computeConnectionFingerprint(entry),
  }
}

export function normalizeUpdateCandidate(existing, rawPatch, catalog = EMPTY_SSH_IDENTITY_CATALOG) {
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
    if (Object.hasOwn(patch, 'ssh')) {
      nextSsh = normalizeSshInput(patch.ssh, existing.id, prevSsh, catalog)
    } else {
      // Editing label only: preserve existing hand-written SSH identity verbatim.
      nextSsh = structuredClone(prevSsh)
    }
  } else if (Object.hasOwn(patch, 'ssh')) {
    throw new OnboardingError('INVALID_ARGUMENT', 'cannot set ssh options when mode is "local"')
  }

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
 * Strip sensitive identity references and elevated permissions when duplicating
 * a server's base configuration (R01/R03).
 *
 * @param {Record<string, any>} summary
 */
export function projectDuplicateBaseConfig(summary) {
  const mode = summary?.mode === 'ssh' ? 'ssh' : 'local'
  return {
    id: '',
    label: summary?.label ? `${summary.label}（副本）` : '',
    mode,
    cliPreset: 'default',
    ...(mode === 'ssh'
      ? {
          ssh: {
            host: String(summary?.ssh?.host ?? ''),
            port: Number(summary?.ssh?.port ?? 22),
            user: String(summary?.ssh?.user ?? ''),
            connectTimeoutSecs: Number(summary?.ssh?.connectTimeoutSecs ?? 10),
          },
        }
      : {}),
  }
}

export function readOpaqueString(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > MAX_TOKEN_LEN || CONTROL_RE.test(value)) {
    throw new OnboardingError('INVALID_ARGUMENT', `${field} must be a non-empty string`)
  }
  return value.trim()
}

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

export function computeConfigRevision(config) {
  const canonical = {
    defaultServer: String(config?.defaultServer ?? ''),
    servers: (Array.isArray(config?.servers) ? config.servers : []).map((s) => ({
      id: String(s?.id ?? ''),
      label: String(s?.label ?? ''),
      mode: s?.mode === 'ssh' ? 'ssh' : 'local',
      cliPath: String(s?.cliPath ?? 'fast-https'),
      installDir: String(s?.installDir ?? ''),
      paths: {
        configDir: String(s?.paths?.configDir ?? ''),
        logDir: String(s?.paths?.logDir ?? ''),
        dataDir: String(s?.paths?.dataDir ?? ''),
      },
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
      process: {
        manager: String(s?.process?.manager ?? 'unknown'),
        unit: String(s?.process?.unit ?? ''),
        startCommand: String(s?.process?.startCommand ?? ''),
        stopCommand: String(s?.process?.stopCommand ?? ''),
        restartCommand: String(s?.process?.restartCommand ?? ''),
        statusCommand: String(s?.process?.statusCommand ?? ''),
      },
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
 * management snapshot (R04) with honest four-state editability reporting.
 */
export function buildConfigSnapshot({
  config,
  revision,
  editabilityState,
  consistencyState,
  overrideMap,
  getGeneration,
  sshAuthOptions = { identityRefs: [], hostKeyRefs: [], allowedAliases: [] },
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

  const state = consistencyState === 'inconsistent'
    ? 'unavailable'
    : (editabilityState ?? 'unavailable')
  const writable = state === 'editable'
  const canAttemptWrite = state === 'editable' || state === 'unknown'

  return {
    revision,
    editabilityState: state,
    writable,
    canAttemptWrite,
    consistencyState,
    defaultServer: String(config?.defaultServer ?? ''),
    defaultServerStatus: defaultState.status,
    sshAuthOptions,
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
        editable: canAttemptWrite && overrideLayer === undefined,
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
