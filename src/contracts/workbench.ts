/**
 * Host-agnostic async workbench data contracts for Fast-Https UI.
 *
 * UI components consume only these interfaces. Host-specific RPC/transport,
 * theme, navigation, and future MCP Apps / Windows adapters live outside
 * `src/ui/` and satisfy `WorkbenchDataPort` / `WorkbenchHostAdapter`.
 */

export type WorkbenchPageId =
  | 'overview'
  | 'patrol'
  | 'logs'
  | 'diagnosis'
  | 'detail'
  | 'settings'

export type LogKind = 'access' | 'error'

export type LogSince = '15m' | '30m' | '1h' | '6h' | '24h'

export type LogSourceState = 'scanned' | 'empty' | 'missing' | 'unknown'

export type RequestPhase = 'idle' | 'loading' | 'success' | 'empty' | 'error' | 'cancelled'

export type StatusTone = 'blue' | 'green' | 'amber' | 'red' | 'violet' | 'dim'

export type WorkbenchThemeMode = 'light' | 'dark'

export type WorkbenchThemePreference = 'host' | 'light' | 'dark'

export type WorkbenchAccent = 'blue' | 'gray'

export type WorkbenchDensity = 'normal' | 'dense'

export type WorkbenchTimezone = 'cst' | 'utc'

export type DataMode = 'demo' | 'live'

export interface WorkbenchDisplayPrefs {
  themePreference: WorkbenchThemePreference
  accent: WorkbenchAccent
  density: WorkbenchDensity
  timezone: WorkbenchTimezone
}

export interface ApiError {
  code: string
  message: string
}

export interface AsyncState<T> {
  phase: RequestPhase
  data: T | null
  error: ApiError | null
  updatedAt: string | null
}

export function createIdleState<T>(): AsyncState<T> {
  return { phase: 'idle', data: null, error: null, updatedAt: null }
}

export interface ServerPermissions {
  read: boolean
  writeConfig: false
  lifecycle: false
  commandTimeoutSecs: number
  defaultServer: boolean
}

export interface ServerSummary {
  id: string
  label: string
  mode: 'ssh' | 'local'
  operations: 'read-only'
  permissions: ServerPermissions
}

export interface HostInfo {
  pluginName: string
  pluginVersion: string
  nodeVersion: string
  readonly: true
  defaultServerStatus: string
  commandTimeoutSecs: number
  maxReadBytes: number
}

export interface ServerListSnapshot {
  servers: ServerSummary[]
  host: HostInfo
}

export interface ServerObservation {
  serverId: string
  source: 'logs' | 'patrol' | 'probe' | 'detail' | 'diagnosis'
  label: string
  status: 'ok' | 'empty' | 'missing' | 'unknown' | 'restricted' | 'partial' | 'cancelled' | 'error'
  tone: StatusTone
  summary: string
  errorCode?: string
  observedAt: string
  logKind?: LogKind
}

export interface OperationResult<T> {
  success: boolean
  serverId: string
  data: T | null
  error: ApiError | null
  warning?: string
  untrusted: true
  observedAt: string
}

export interface ProbeData {
  cli_version?: string | null
  server_version?: string | null
}

export interface ServiceStatusData {
  status?: string
  running?: boolean
  pid?: number | null
  stale_pid?: boolean
  source?: string
  version?: string | null
  observed_at?: string | null
  ports?: Array<{ port?: number; reachable?: boolean; [key: string]: unknown }>
  [key: string]: unknown
}

export interface RuntimeStatusData {
  state?: string
  status?: string
  running?: boolean
  source?: string
  pid?: number | null
  started_at?: string | null
  observed_at?: string | null
  uptime_seconds?: number | null
  uptime_secs?: number | null
  requests?: {
    active?: number | null
    total?: number | null
  } | null
  connections?: {
    accepted_total?: number | null
    active?: number | null
    closed_total?: number | null
    rejected_total?: number | null
  } | null
  req_total?: number | null
  accepted_total?: number | null
  conn_accepted?: number | null
  conn_closed?: number | null
  active_connections?: number | null
  [key: string]: unknown
}

export interface ConfigTestData {
  valid?: boolean
  file?: string
  errors?: unknown[]
  warnings?: unknown[]
  [key: string]: unknown
}

export interface ConfigShowData {
  source?: string
  config_file?: string
  files?: string[]
  config?: Record<string, unknown>
  sites?: unknown[]
  redacted?: boolean
  projection_mode?: 'sanitized-structured' | string
  [key: string]: unknown
}

export interface SiteLocationItem {
  url?: string
  path?: string
  type?: string
  root?: string
  proxy_pass?: string
  upstream?: string
  target?: string
  index?: string[]
  [key: string]: unknown
}

export interface SiteItem {
  name?: string
  server_name?: string
  listen?: string | number | Array<string | number>
  port?: number
  enabled?: boolean
  tls?: boolean
  ssl?: boolean
  file?: string
  locations?: Array<string | SiteLocationItem>
  [key: string]: unknown
}

export interface SiteDetailData {
  name?: string
  source?: string
  merged?: boolean
  redacted?: boolean
  server?: {
    listen?: string | number | Array<string | number>
    server_name?: string | string[]
    enabled?: boolean
    tls?: boolean | Record<string, unknown>
    ssl?: boolean | Record<string, unknown>
    location?: SiteLocationItem[]
    locations?: Array<string | SiteLocationItem>
    [key: string]: unknown
  }
  [key: string]: unknown
}

export interface SiteListData {
  sites?: SiteItem[]
  include_dirs?: string[]
  [key: string]: unknown
}

export interface CertItem {
  domain?: string
  domains?: string[]
  san?: string[]
  subject?: string
  serial?: string
  status?: string
  not_before?: string
  expires_at?: string
  not_after?: string
  days_left?: number
  issuer?: string
  [key: string]: unknown
}

export interface CertListData {
  renew_before_days?: number
  certs?: CertItem[]
  certificates?: CertItem[]
  redacted?: boolean
  [key: string]: unknown
}

export interface CertCheckDetail {
  checked?: boolean
  ok?: boolean
  message?: string
  [key: string]: unknown
}

export interface CertCheckData {
  domain?: string
  passed?: boolean
  valid?: boolean
  status?: string
  issuer?: string
  not_before?: string
  expires_at?: string
  not_after?: string
  days_left?: number
  checks?: Record<string, CertCheckDetail | boolean | unknown>
  redacted?: boolean
  [key: string]: unknown
}

export type ServerDetailTab = 'metrics' | 'sites' | 'certs' | 'config'

export type DiagnosisCheckKey =
  | 'service'
  | 'runtime'
  | 'config'
  | 'accessLogs'
  | 'errorLogs'
  | 'sites'
  | 'certs'

export type AccessLogOutcome =
  | 'unchecked'
  | 'scanned'
  | 'empty'
  | 'missing'
  | 'unknown'
  | 'truncated_empty'
  | 'anomalous_empty'
  | 'denied'
  | 'error'

export type LogCoverageState = 'unchecked' | 'complete' | 'incomplete' | 'unavailable'

export interface DiagnosisTimelineItem {
  id: string
  time: string
  kind: LogKind
  title: string
  host: string
  badge: string
  tone: StatusTone
  clueNote: string
}

export interface DiagnosisFactItem {
  label: string
  value: string
  tone: StatusTone
}

export interface DiagnosisIssueItem {
  dimension: string
  code: string
  message: string
}

export interface DiagnosisBundle {
  serverId: string
  since: LogSince
  completedAt: string
  checkedKeys: DiagnosisCheckKey[]
  facts: DiagnosisFactItem[]
  denials: DiagnosisIssueItem[]
  failures: DiagnosisIssueItem[]
  gaps: string[]
  timeline: DiagnosisTimelineItem[]
  accessLogOutcome: AccessLogOutcome
  error502Count: number | null
  upstreamErrorCount: number | null
  logCoverage: LogCoverageState
}

export interface LogQueryParams {
  server: string
  action: LogKind
  since: LogSince
  limit: number
  domain?: string
  status?: string
}

export interface LogRecord {
  kind?: string
  time?: string
  timestamp?: string
  status?: number | string
  method?: string
  path?: string
  host?: string
  level?: string
  message?: string
  reason?: string
  rule?: string
  remote_addr?: string
  client?: string
  redacted?: boolean
  [key: string]: unknown
}

export interface LogTimeRange {
  since?: string
  earliest_scanned?: string
  latest_scanned?: string
  [key: string]: unknown
}

export interface LogQueryData {
  server: string
  action: LogKind
  records: LogRecord[]
  returned_count: number
  source_state: LogSourceState
  source_state_basis?: string
  cli_version?: string | null
  time_range?: LogTimeRange | null
  range_complete: boolean
  scan_truncated: boolean
  output_truncated: boolean
  limit_truncated: boolean
  record_truncated: boolean
  context_truncated: boolean
  truncated: boolean
  warnings: string[]
  redacted?: boolean
  scanned_bytes?: number
}

export interface LogQuerySnapshot {
  params: LogQueryParams
  result: OperationResult<LogQueryData>
}

export type PatrolItemPhase =
  | 'queued'
  | 'running'
  | 'success'
  | 'empty'
  | 'missing'
  | 'unknown'
  | 'restricted'
  | 'error'
  | 'cancelled'

export interface PatrolItemState {
  serverId: string
  phase: PatrolItemPhase
  summary: string
  params: LogQueryParams
  result: OperationResult<LogQueryData> | null
  errorCode?: string
  errorMessage?: string
  returnedCount?: number
  truncated?: boolean
  updatedAt?: string
}

export interface PatrolRun {
  kind: LogKind
  since: LogSince
  limit: number
  concurrency: number
  running: boolean
  cancelled: boolean
  startedAt?: string
  completedAt?: string
  durationMs?: number
  items: PatrolItemState[]
}

export interface LogsNavIntent {
  mode: 'snapshot' | 'query'
  serverId: string
  kind: LogKind
  since: LogSince
  limit?: number
  snapshot?: LogQuerySnapshot | null
  cancelled?: boolean
  nonce: number
}

export interface WorkbenchDataPort {
  readonly dataMode: DataMode
  listServers(signal?: AbortSignal): Promise<ServerListSnapshot>
  probeServer(serverId: string, signal?: AbortSignal): Promise<OperationResult<ProbeData>>
  queryLogs(params: LogQueryParams, signal?: AbortSignal): Promise<OperationResult<LogQueryData>>
  getServiceStatus(serverId: string, signal?: AbortSignal): Promise<OperationResult<ServiceStatusData>>
  getRuntimeStatus(serverId: string, signal?: AbortSignal): Promise<OperationResult<RuntimeStatusData>>
  getConfigTest(serverId: string, signal?: AbortSignal): Promise<OperationResult<ConfigTestData>>
  getConfigShow(serverId: string, signal?: AbortSignal): Promise<OperationResult<ConfigShowData>>
  getSiteList(serverId: string, signal?: AbortSignal): Promise<OperationResult<SiteListData>>
  getSiteShow(serverId: string, name: string, signal?: AbortSignal): Promise<OperationResult<SiteDetailData>>
  getCertList(serverId: string, signal?: AbortSignal): Promise<OperationResult<CertListData>>
  checkCert(serverId: string, domain: string, signal?: AbortSignal): Promise<OperationResult<CertCheckData>>
}

export interface WorkbenchHostAdapter {
  /** Resolved theme reported by the host shell. */
  hostTheme: WorkbenchThemeMode
  /** Optional host callback to return to the primary conversation surface without resetting session state. */
  onReturnToHost?: () => void
  /** Host name shown in read-only metadata areas. */
  hostLabel?: string
}

/** Error thrown when an async workbench call is aborted by user or unmount. */
export class WorkbenchAbortError extends Error {
  constructor(message = '请求已取消') {
    super(message)
    this.name = 'AbortError'
  }
}

export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  if (error instanceof Error && (error.name === 'AbortError' || error.message === 'ABORTED')) {
    return true
  }
  if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ABORTED') {
    return true
  }
  return false
}

// ---------- FH-06B Host-Agnostic Server Onboarding Contracts ----------

export type CliPreset = 'default' | 'usr-bin' | 'usr-local-bin'

export type ConnectionTestPhase =
  | 'idle'
  | 'validating'
  | 'testing'
  | 'success'
  | 'failed'
  | 'cancelled'
  | 'stale'

export type ProbeCheckStatus = 'verified' | 'failed' | 'restricted' | 'not_tested'

export interface ConnectionTestEvidence {
  connection: 'verified' | 'failed' | 'cancelled' | 'timeout'
  hostKey: 'verified' | 'changed' | 'unverified' | 'not_applicable' | 'not_tested'
  cliVersion: string | null
  serverVersion: string | null
  versionCompatible: 'compatible' | 'incompatible' | 'unknown'
  serviceStatus: ProbeCheckStatus
  configRead: ProbeCheckStatus
  siteRead: ProbeCheckStatus
  certRead: ProbeCheckStatus
  logsRead: ProbeCheckStatus
}

export interface ConnectionTestResult {
  status: 'success' | 'failed'
  evidence: ConnectionTestEvidence
  verificationToken?: string
  expiresAt?: number
  error?: ApiError
}

export interface ServerConfigSummary {
  id: string
  label: string
  mode: 'local' | 'ssh'
  cliPreset: CliPreset | 'custom'
  cliTargetEditable: false
  commandTimeoutSecs: number
  isDefaultServer: boolean
  editable: boolean
  overrideLayer?: 'home' | 'cli'
  generation: number
  access: {
    read: boolean
    hasElevatedPermissions: boolean
  }
  ssh?: {
    host: string
    port: number
    user: string
    connectTimeoutSecs: number
    authMode: 'isolated-key' | 'host-config-or-agent'
    hasIdentityRef: boolean
    hasHostKeyFile: boolean
    hostKeyPolicy: 'strict'
  }
}

export type EditabilityState = 'editable' | 'overridden' | 'unknown' | 'unavailable'

export interface SshAuthOptionItem {
  id: string
  label: string
}

export interface SshAuthOptions {
  identityRefs: SshAuthOptionItem[]
  hostKeyRefs: SshAuthOptionItem[]
  allowedAliases: string[]
}

export interface ServerConfigSnapshot {
  revision: string
  editabilityState: EditabilityState
  writable: boolean
  canAttemptWrite: boolean
  consistencyState: 'healthy' | 'inconsistent'
  defaultServer: string
  defaultServerStatus: 'unset' | 'ignored-multi-server' | 'invalid' | 'unknown' | 'not-allowed' | 'valid'
  sshAuthOptions: SshAuthOptions
  servers: ServerConfigSummary[]
}

export interface ServerMutationResponse {
  snapshot: ServerConfigSnapshot
  committed: boolean
  cancelledAfterCommit?: boolean
  invalidatedCache?: boolean
  clearedDefaultServer?: boolean
}
