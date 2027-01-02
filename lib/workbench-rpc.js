/**
 * Protected read-only RPC bridge between the DSH browser workbench and the
 * shared `ServerRegistry`.
 *
 * Security model:
 * - Mounted exclusively through DSH's authenticated `ctx.connection.rpc.handle`
 *   channel (`/fast-https`), which enforces `auth: 'required'`, Host/Origin
 *   request trust, and Web Token/Cookie verification.
 * - Rejects non-owner peers (`peer.principal.kind !== 'owner'`).
 * - Exposes a strict allowlist of 11 read-only endpoints matching the existing
 *   seven tools; never exposes write, lifecycle, shell, path, or credential
 *   operations.
 * - Enforces explicit exact `server` IDs (`allowDefaultServer: false`) on every
 *   single-target endpoint and collapses unknown/unauthorized targets into an
 *   indistinguishable `SERVER_UNAVAILABLE` error.
 * - Propagates `AbortSignal` directly to `ServerRegistry` and subprocesses.
 *
 * @module dsh-connect-fast-https/lib/workbench-rpc
 */

import { readFileSync } from 'node:fs'
import { isSanitizedAbortError } from './cli/spawn.js'
import { isSensitiveKey, redactText } from './cli/redact.js'
import { OnboardingError } from './onboarding/validation.js'
import { OperationRefusedError, sanitizeEchoedServerId } from './target-policy.js'

/** Authenticated DSH Connection RPC channel prefix owned by this plugin. */
export const WORKBENCH_RPC_CHANNEL = '/fast-https'

/** Exact allowlist of read-only RPC endpoints exposed to the browser workbench. */
export const WORKBENCH_RPC_ENDPOINTS = Object.freeze([
  'servers/list',
  'server/probe',
  'service/status',
  'runtime/status',
  'config/test',
  'config/show',
  'site/list',
  'site/show',
  'cert/list',
  'cert/check',
  'logs/query',
])

/** Exact allowlist of owner-only server management RPC endpoints (never exposed as AI tools). */
export const WORKBENCH_MANAGEMENT_RPC_ENDPOINTS = Object.freeze([
  'server/config-list',
  'server/test-connection',
  'server/create',
  'server/update',
  'server/delete',
])

/** Combined RPC endpoints served by this plugin on `/fast-https`. */
export const ALL_WORKBENCH_RPC_ENDPOINTS = Object.freeze([
  ...WORKBENCH_RPC_ENDPOINTS,
  ...WORKBENCH_MANAGEMENT_RPC_ENDPOINTS,
])

const ENDPOINT_SET = new Set(WORKBENCH_RPC_ENDPOINTS)
const MANAGEMENT_ENDPOINT_SET = new Set(WORKBENCH_MANAGEMENT_RPC_ENDPOINTS)
const ALLOWED_LOG_QUERY_KEYS = new Set(['server', 'action', 'since', 'limit', 'domain', 'status'])
const ALLOWED_SINGLE_SERVER_KEYS = new Set(['server'])
const ALLOWED_SITE_SHOW_KEYS = new Set(['server', 'name'])
const ALLOWED_CERT_CHECK_KEYS = new Set(['server', 'domain'])
const MAX_STRING_ARG_LEN = 256

let cachedPluginMeta = null
function getPluginMeta() {
  if (cachedPluginMeta !== null) return cachedPluginMeta
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    cachedPluginMeta = {
      name: typeof pkg.name === 'string' ? pkg.name : 'dsh-connect-fast-https',
      version: typeof pkg.version === 'string' ? pkg.version : '0.0.1',
    }
  } catch {
    cachedPluginMeta = { name: 'dsh-connect-fast-https', version: '0.0.1' }
  }
  return cachedPluginMeta
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** @param {string} code @param {string} message @param {Record<string, unknown>} [details] */
function rpcFail(code, message, details = {}) {
  return {
    ok: false,
    error: {
      code,
      message: redactText(String(message ?? 'request failed')).text,
      details,
    },
  }
}

/** @param {unknown} value */
function rpcOk(value) {
  return { ok: true, value }
}

const SENSITIVE_KEY_EXTRA_RE =
  /(?:^|_)(?:key_file|key_path|ssl_key|cert_key|certificate_key|account_key|ca_key|dhparam_key|pem_key|key_pem|private_key|priv_key|client_key|secret_file|token_file|credential_file)(?:_|$)/
const SENSITIVE_PATH_RE =
  /(?:^|[\\/])(?:\.ssh|\.credentials(?:\.ya?ml)?|id_(?:rsa|ed25519|ecdsa|dsa)|authorized_keys|known_hosts)(?:$|[\\/])|\.(?:key|pem|p12|pfx|jks|kdbx)$/i
const MAX_SANITIZE_DEPTH = 16

function normalizeWorkbenchKey(key) {
  return String(key ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
}

function isWorkbenchSecretKey(key) {
  if (isSensitiveKey(key)) return true
  const norm = normalizeWorkbenchKey(key)
  if (!norm) return false
  if (SENSITIVE_KEY_EXTRA_RE.test(norm)) return true
  if (norm.endsWith('_key_file') || norm.endsWith('_key_path')) return true
  if (norm.includes('private_key') || norm.includes('key_pem') || norm.includes('pem_key')) return true
  return false
}

function isSensitiveFilePath(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed) return false
  if (/^\/etc\/ssh(?:\/|$)/i.test(trimmed)) return true
  return SENSITIVE_PATH_RE.test(trimmed)
}

function sanitizeWorkbenchValue(node, seen, depth, markRedacted) {
  if (typeof node === 'string') {
    const cleaned = redactText(node)
    if (cleaned.redacted) markRedacted()
    if (isSensitiveFilePath(cleaned.text)) {
      markRedacted()
      return '[redacted-path]'
    }
    return cleaned.text
  }
  if (node === null || typeof node !== 'object') return node
  if (depth >= MAX_SANITIZE_DEPTH) {
    markRedacted()
    return '[truncated-depth]'
  }
  if (seen.has(node)) {
    markRedacted()
    return '[circular]'
  }
  seen.add(node)
  if (Array.isArray(node)) {
    return node.map((item) => sanitizeWorkbenchValue(item, seen, depth + 1, markRedacted))
  }
  /** @type {Record<string, unknown>} */
  const out = {}
  for (const key of Object.keys(node)) {
    if (isWorkbenchSecretKey(key)) {
      markRedacted()
      continue
    }
    out[key] = sanitizeWorkbenchValue(node[key], seen, depth + 1, markRedacted)
  }
  return out
}

/**
 * Apply defense-in-depth server-side sanitization before exposing structured
 * payloads (`config/show`, `site/show`, `cert/list`, `cert/check`) to browser UI.
 *
 * @param {string} endpoint
 * @param {unknown} data
 */
function sanitizeWorkbenchPayload(endpoint, data) {
  if (
    endpoint !== 'config/show' &&
    endpoint !== 'site/show' &&
    endpoint !== 'cert/list' &&
    endpoint !== 'cert/check'
  ) {
    return data
  }
  if (data === null || data === undefined || typeof data !== 'object') return data

  let redacted = false
  const markRedacted = () => { redacted = true }
  const seen = new WeakSet()

  if (endpoint === 'config/show' && isPlainObject(data)) {
    const files = Array.isArray(data.files)
      ? data.files
          .filter((item) => typeof item === 'string')
          .map((item) => {
            if (isSensitiveFilePath(item)) {
              markRedacted()
              return '[redacted-path]'
            }
            const cleaned = redactText(item)
            if (cleaned.redacted) markRedacted()
            return cleaned.text
          })
      : undefined
    const configFile = typeof data.config_file === 'string'
      ? (isSensitiveFilePath(data.config_file)
          ? (markRedacted(), '[redacted-path]')
          : (() => {
              const cleaned = redactText(data.config_file)
              if (cleaned.redacted) markRedacted()
              return cleaned.text
            })())
      : undefined
    return {
      ...(typeof data.source === 'string' ? { source: redactText(data.source).text } : {}),
      ...(configFile !== undefined ? { config_file: configFile } : {}),
      ...(files !== undefined ? { files } : {}),
      ...(data.config !== undefined
        ? { config: sanitizeWorkbenchValue(data.config, seen, 1, markRedacted) }
        : {}),
      ...(Array.isArray(data.sites)
        ? { sites: sanitizeWorkbenchValue(data.sites, seen, 1, markRedacted) }
        : {}),
      projection_mode: 'sanitized-structured',
      ...(redacted || data.redacted === true ? { redacted: true } : {}),
    }
  }

  const sanitized = sanitizeWorkbenchValue(data, seen, 0, markRedacted)
  if (isPlainObject(sanitized) && (redacted || data.redacted === true)) {
    sanitized.redacted = true
  }
  return sanitized
}

/**
 * Strip `undefined` / `null` recursively so envelopes remain clean JSON values.
 * Keep explicit `null` inside `data` only where callers expect it (e.g. `server_version: null`).
 * @param {Record<string, unknown>} result
 */
function normalizeOperationResult(result, expectedServerId, endpoint) {
  if (!isPlainObject(result)) {
    return rpcOk({
      success: false,
      server_id: expectedServerId,
      data: null,
      error: { code: 'INVALID_ARGUMENT', message: 'unexpected empty response from host registry' },
      untrusted: true,
    })
  }
  const safeData = result.success === true && result.data !== undefined && result.data !== null
    ? sanitizeWorkbenchPayload(endpoint, result.data)
    : (result.data ?? null)
  return rpcOk({
    success: result.success === true,
    server_id: typeof result.server_id === 'string' ? result.server_id : expectedServerId,
    data: safeData,
    error: isPlainObject(result.error)
      ? {
          code: typeof result.error.code === 'string' ? result.error.code : 'ERROR',
          message: redactText(typeof result.error.message === 'string' ? result.error.message : 'operation failed').text,
        }
      : null,
    warning: typeof result.warning === 'string' && result.warning.length > 0
      ? redactText(result.warning).text
      : undefined,
    untrusted: true,
  })
}

/**
 * Validate payload object keys strictly against an allowlist.
 * @param {unknown} payload
 * @param {Set<string>} allowedKeys
 */
function validatePayloadKeys(payload, allowedKeys) {
  if (payload === undefined || payload === null) return { ok: true, obj: {} }
  if (!isPlainObject(payload)) {
    return { ok: false, error: 'request payload must be a JSON object' }
  }
  for (const key of Object.keys(payload)) {
    if (!allowedKeys.has(key)) {
      return { ok: false, error: `unsupported parameter "${redactText(key).text.slice(0, 48)}"` }
    }
  }
  return { ok: true, obj: payload }
}

/** @param {Record<string, unknown>} obj @param {string} key */
function readRequiredString(obj, key) {
  const value = obj[key]
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_STRING_ARG_LEN) {
    return { ok: false, error: `parameter "${key}" must be a non-empty string` }
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return { ok: false, error: `parameter "${key}" contains control characters` }
  }
  return { ok: true, value }
}

/**
 * Convert `OperationRefusedError`, `AbortError`, and unexpected errors into
 * uniform, non-leaking RPC failures.
 *
 * @param {unknown} error
 * @param {import('./service.js').ServerRegistry} registry
 * @param {unknown} requestedServer
 * @param {AbortSignal | undefined} signal
 */
function mapCaughtError(error, registry, requestedServer, signal) {
  if (signal?.aborted || (error instanceof Error && (error.name === 'AbortError' || isSanitizedAbortError(error)))) {
    return rpcFail('ABORTED', 'request was cancelled before completion')
  }

  if (error instanceof OperationRefusedError) {
    const allowedIds = registry.list().map((s) => s.id)
    const knownText = allowedIds.length > 0 ? allowedIds.join(', ') : '(none)'
    const hasExplicitServer = typeof requestedServer === 'string' && requestedServer.trim().length > 0

    if (!hasExplicitServer) {
      if (allowedIds.length === 0) {
        return rpcFail('SERVER_UNAVAILABLE', 'no fast-https server is configured yet')
      }
      return rpcFail('SERVER_REQUIRED', `explicit server id is required; known ids: ${knownText}`)
    }

    const safe = sanitizeEchoedServerId(requestedServer)
    if (error.code === 'invalid-server') {
      return rpcFail(
        'INVALID_SERVER',
        safe !== null
          ? `batch or wildcard server selector "${safe}" is not supported; specify one exact server id`
          : 'batch or wildcard server selector is not supported',
      )
    }

    // Collapse unknown and read-denied targets identically.
    return rpcFail(
      'SERVER_UNAVAILABLE',
      safe !== null
        ? `unknown server "${safe}"; known ids: ${knownText}`
        : `requested server is not available; known ids: ${knownText}`,
    )
  }

  return rpcFail('INTERNAL_ERROR', 'host read-only operation failed unexpectedly')
}

/**
 * Build a read-only server list snapshot without leaking SSH paths, hostnames,
 * ports, usernames, CLI paths, or credential references.
 *
 * @param {import('./service.js').ServerRegistry} registry
 * @param {object} meta
 */
function buildServerListSnapshot(registry, meta) {
  const defaultState = registry.inspectDefaultServer()
  const servers = registry.list().map((server) => ({
    id: server.id,
    label: server.label,
    mode: server.mode,
    operations: server.operations,
    permissions: {
      read: true,
      writeConfig: false,
      lifecycle: false,
      commandTimeoutSecs: registry.limits?.commandTimeoutSecs ?? 30,
      defaultServer: defaultState.status === 'valid' && defaultState.id === server.id,
    },
  }))

  return {
    servers,
    host: {
      pluginName: meta.name,
      pluginVersion: meta.version,
      nodeVersion: process.version,
      readonly: true,
      defaultServerStatus: defaultState.status,
      commandTimeoutSecs: registry.limits?.commandTimeoutSecs ?? 30,
      maxReadBytes: registry.limits?.maxReadBytes ?? 262144,
    },
  }
}

/**
 * Create the DSH `ConnectionRpcHandler` backed by an existing `ServerRegistry`
 * and optional `ServerOnboardingService`.
 *
 * @param {import('./service.js').ServerRegistry} registry
 * @param {{
 *   logger?: { warn?: (msg: string) => void },
 *   onboarding?: import('./onboarding/service.js').ServerOnboardingService,
 * }} [options]
 */
export function createWorkbenchRpcHandler(registry, options = {}) {
  const meta = getPluginMeta()
  const onboarding = options.onboarding

  return async function handleWorkbenchRpc(endpoint, payload, signal, peer) {
    // Only authenticated owner peers may invoke workbench operations.
    if (!peer || !peer.principal || peer.principal.kind !== 'owner') {
      return rpcFail('FORBIDDEN', 'workbench RPC requires an authenticated owner session')
    }

    if (typeof endpoint === 'string' && MANAGEMENT_ENDPOINT_SET.has(endpoint)) {
      if (!onboarding) {
        return rpcFail('CONFIG_EDITOR_UNAVAILABLE', 'server management service is not available on this host')
      }
      if (signal?.aborted) {
        return rpcFail('ABORTED', 'request was cancelled before execution')
      }
      try {
        switch (endpoint) {
          case 'server/config-list': {
            const checked = validatePayloadKeys(payload, new Set())
            if (!checked.ok) return rpcFail('INVALID_ARGUMENT', checked.error)
            return rpcOk(await onboarding.configList(peer))
          }
          case 'server/test-connection':
            return rpcOk(await onboarding.testConnection(payload, signal, peer))
          case 'server/create':
            return rpcOk(await onboarding.createServer(payload, signal, peer))
          case 'server/update':
            return rpcOk(await onboarding.updateServer(payload, signal, peer))
          case 'server/delete':
            return rpcOk(await onboarding.deleteServer(payload, signal, peer))
          default:
            return rpcFail('METHOD_NOT_FOUND', 'unsupported management endpoint')
        }
      } catch (error) {
        if (error instanceof OnboardingError) {
          return rpcFail(error.code, error.message, error.details)
        }
        if (signal?.aborted || (error instanceof Error && (error.name === 'AbortError' || isSanitizedAbortError(error)))) {
          return rpcFail('ABORTED', 'request was cancelled before completion')
        }
        options.logger?.warn?.('workbench management RPC handler failed unexpectedly')
        return rpcFail('INTERNAL_ERROR', 'server management operation failed unexpectedly')
      }
    }

    if (typeof endpoint !== 'string' || !ENDPOINT_SET.has(endpoint)) {
      return rpcFail('METHOD_NOT_FOUND', `unknown read-only endpoint "${redactText(String(endpoint ?? '')).text.slice(0, 64)}"`)
    }

    if (signal?.aborted) {
      return rpcFail('ABORTED', 'request was cancelled before execution')
    }

    if (endpoint === 'servers/list') {
      const checked = validatePayloadKeys(payload, new Set())
      if (!checked.ok) return rpcFail('INVALID_ARGUMENT', checked.error)
      return rpcOk(buildServerListSnapshot(registry, meta))
    }

    let requestedServer
    try {
      if (endpoint === 'logs/query') {
        const checked = validatePayloadKeys(payload, ALLOWED_LOG_QUERY_KEYS)
        if (!checked.ok) return rpcFail('INVALID_ARGUMENT', checked.error)
        const serverArg = readRequiredString(checked.obj, 'server')
        if (!serverArg.ok) return rpcFail('INVALID_ARGUMENT', serverArg.error)
        requestedServer = serverArg.value
        const actionArg = readRequiredString(checked.obj, 'action')
        if (!actionArg.ok) return rpcFail('INVALID_ARGUMENT', actionArg.error)
        if (actionArg.value !== 'access' && actionArg.value !== 'error') {
          return rpcFail('INVALID_ARGUMENT', 'logs/query action must be "access" or "error"')
        }
        const args = { ...checked.obj, server: serverArg.value, action: actionArg.value }
        const result = await registry.queryLogs(args, signal)
        return normalizeOperationResult(result, serverArg.value, endpoint)
      }

      if (endpoint === 'site/show') {
        const checked = validatePayloadKeys(payload, ALLOWED_SITE_SHOW_KEYS)
        if (!checked.ok) return rpcFail('INVALID_ARGUMENT', checked.error)
        const serverArg = readRequiredString(checked.obj, 'server')
        if (!serverArg.ok) return rpcFail('INVALID_ARGUMENT', serverArg.error)
        const nameArg = readRequiredString(checked.obj, 'name')
        if (!nameArg.ok) return rpcFail('INVALID_ARGUMENT', nameArg.error)
        requestedServer = serverArg.value
        const target = registry.require(serverArg.value, 'read', { allowDefaultServer: false })
        const result = await registry.siteShow(target.id, nameArg.value, signal)
        return normalizeOperationResult(result, target.id, endpoint)
      }

      if (endpoint === 'cert/check') {
        const checked = validatePayloadKeys(payload, ALLOWED_CERT_CHECK_KEYS)
        if (!checked.ok) return rpcFail('INVALID_ARGUMENT', checked.error)
        const serverArg = readRequiredString(checked.obj, 'server')
        if (!serverArg.ok) return rpcFail('INVALID_ARGUMENT', serverArg.error)
        const domainArg = readRequiredString(checked.obj, 'domain')
        if (!domainArg.ok) return rpcFail('INVALID_ARGUMENT', domainArg.error)
        requestedServer = serverArg.value
        const target = registry.require(serverArg.value, 'read', { allowDefaultServer: false })
        const result = await registry.certCheck(target.id, domainArg.value, signal)
        return normalizeOperationResult(result, target.id, endpoint)
      }

      // Remaining single-target read-only endpoints accept strictly `{ server }`.
      const checked = validatePayloadKeys(payload, ALLOWED_SINGLE_SERVER_KEYS)
      if (!checked.ok) return rpcFail('INVALID_ARGUMENT', checked.error)
      const serverArg = readRequiredString(checked.obj, 'server')
      if (!serverArg.ok) return rpcFail('INVALID_ARGUMENT', serverArg.error)
      requestedServer = serverArg.value
      const target = registry.require(serverArg.value, 'read', { allowDefaultServer: false })

      let result
      switch (endpoint) {
        case 'server/probe':
          result = await registry.probe(target.id, signal)
          break
        case 'service/status':
          result = await registry.serviceStatus(target.id, signal)
          break
        case 'runtime/status':
          result = await registry.runtimeStatus(target.id, signal)
          break
        case 'config/test':
          result = await registry.configTest(target.id, signal)
          break
        case 'config/show':
          result = await registry.configShow(target.id, signal)
          break
        case 'site/list':
          result = await registry.siteList(target.id, signal)
          break
        case 'cert/list':
          result = await registry.certList(target.id, signal)
          break
        default:
          return rpcFail('METHOD_NOT_FOUND', 'unsupported endpoint')
      }
      return normalizeOperationResult(result, target.id, endpoint)
    } catch (error) {
      const mapped = mapCaughtError(error, registry, requestedServer, signal)
      if (mapped.error.code === 'INTERNAL_ERROR') {
        options.logger?.warn?.('workbench RPC handler failed with an unexpected error')
      }
      return mapped
    }
  }
}

/**
 * Optionally attach the protected RPC channel when the host exposes
 * both `connection` (`dsh-client-connection`) and `webServer`.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {import('./service.js').ServerRegistry} registry
 * @param {{
 *   logger?: { info?: (msg: string) => void, warn?: (msg: string) => void },
 *   onboarding?: import('./onboarding/service.js').ServerOnboardingService,
 * }} [options]
 */
export function attachWorkbenchRpc(ctx, registry, options = {}) {
  const logger = options.logger
  if (typeof ctx.inject !== 'function') return undefined

  return ctx.inject(['connection', 'webServer'], (rpcCtx) => {
    const connection = rpcCtx.get ? rpcCtx.get('connection') : rpcCtx.connection
    if (!connection?.rpc || typeof connection.rpc.handle !== 'function') {
      logger?.warn?.('workbench RPC channel not mounted: host connection.rpc.handle is unavailable')
      return undefined
    }
    const handler = createWorkbenchRpcHandler(registry, { logger, onboarding: options.onboarding })
    const mount = () => {
      const dispose = connection.rpc.handle(WORKBENCH_RPC_CHANNEL, handler)
      logger?.info?.(`fast-https read-only workbench RPC mounted at ${WORKBENCH_RPC_CHANNEL}`)
      return () => {
        try {
          const out = dispose?.()
          if (out && typeof out.catch === 'function') {
            out.catch(() => {})
          }
        } catch {
          // Ignore teardown failures during host shutdown.
        }
      }
    }
    if (typeof rpcCtx.effect === 'function') {
      rpcCtx.effect(mount, 'dsh-connect-fast-https.workbench-rpc')
      return undefined
    }
    return mount()
  })
}
