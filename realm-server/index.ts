/**
 * Guarded CLI entrypoint & public barrel for the closed-realm daemon (`realm-server/index.ts`,
 * SPEC.md §6.1).
 *
 * Configuration resolution order (highest precedence last):
 *   1. JSON config file (`--config=<path>` or `REALM_SERVER_CONFIG`)
 *   2. Environment variables (`REALM_SERVER_HOST`, `REALM_SERVER_PORT`, `REALM_SERVER_DATA_DIR`,
 *      `REALM_SERVER_DRLG_DIR`, `REALM_SERVER_TLS_CERT`, `REALM_SERVER_TLS_KEY`,
 *      `REALM_SERVER_TLS_CA`, `REALM_SERVER_DEV_NO_TLS`, `REALM_SERVER_CORS_ORIGINS`,
 *      `REALM_SERVER_TRUST_PROXY`, `REALM_SERVER_LOG_LEVEL`, `REALM_SERVER_MAX_GAMES_PER_WORKER`,
 *      `REALM_SERVER_MAX_WORKERS`, `REALM_SERVER_WORKER_MODE`, `REALM_SERVER_ENABLE_BNET_EVENTS`,
 *      `REALM_SERVER_SESSION_RESUME_GRACE_MS`, `REALM_SERVER_MAX_RESUME_BUFFER_FRAMES`,
 *      `REALM_SERVER_MAX_RESUME_BUFFER_BYTES`, `REALM_SERVER_WORLD_EVENT_SCOPE`,
 *      `REALM_SERVER_SOJ_THRESHOLD_MIN`, `REALM_SERVER_SOJ_THRESHOLD_MAX`,
 *      `REALM_SERVER_MOTD`, `REALM_SERVER_MAX_FRIENDS`, `REALM_SERVER_MAX_SQUELCHED`,
 *      `REALM_ADMIN_HOST`, `REALM_ADMIN_PORT`, `REALM_ADMIN_TOKEN`, `REALM_ADMIN_ACCOUNTS_FILE`,
 *      `REALM_ADMIN_ALLOW_NON_LOCALHOST`)
 *   3. CLI flags (`--host=`, `--port=`, `--data-dir=`, `--drlg-dir=`, `--tls-cert=`, `--tls-key=`,
 *      `--tls-ca=`, `--dev-no-tls`, `--cors-origin=`, `--trust-proxy`, `--log-level=`,
 *      `--max-games-per-worker=`, `--max-workers=`, `--worker-mode=`, `--enable-bnet-events`,
 *      `--session-resume-grace-ms=`, `--max-resume-buffer-frames=`, `--max-resume-buffer-bytes=`,
 *      `--world-event-scope=`, `--soj-threshold-min=`, `--soj-threshold-max=`,
 *      `--motd=`, `--max-friends=`, `--max-squelched=`, `--admin-host=`, `--admin-port=`,
 *      `--admin-token=`, `--admin-accounts-file=`, `--allow-non-localhost-admin`)
 *
 * Strictly erasable TypeScript (Boundary Rule 13).
 */

import { readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AdminServerConfigInput } from './admin/index.ts'
import type {
  RealmServerConfigInput,
  RealmTlsConfig,
  RealmWorkerMode,
  RealmWorldEventScope,
  RealmWorldEventsConfigInput,
} from './config.ts'
import type { RealmLogLevel } from './logger.ts'
import { startRealmServer } from './server.ts'

export {
  DEFAULT_DRLG_BUNDLE_DIR,
  DEFAULT_MAX_CONSECUTIVE_WORKER_CRASHES,
  DEFAULT_MAX_GAMES_PER_WORKER,
  DEFAULT_MAX_RESUME_BUFFER_BYTES,
  DEFAULT_MAX_RESUME_BUFFER_FRAMES,
  DEFAULT_REALM_HOST,
  DEFAULT_REALM_LIMITS,
  DEFAULT_REALM_PORT,
  DEFAULT_SESSION_RESUME_GRACE_MS,
  DEFAULT_SOJ_THRESHOLD_MAX,
  DEFAULT_SOJ_THRESHOLD_MIN,
  DEFAULT_WORKER_CRASH_MAX_RESPAWN_DELAY_MS,
  DEFAULT_WORKER_HEALTHY_RESET_MS,
  DEFAULT_WORLD_EVENTS_CONFIG,
  DEFAULT_WORLD_EVENT_SCOPE,
  MAX_SOJ_THRESHOLD_DELTA,
  isLoopbackBindHost,
  resolveRealmServerConfig,
  type RealmLimitsConfig,
  type RealmRateBucketConfig,
  type RealmRateLimitConfig,
  type RealmServerConfig,
  type RealmServerConfigInput,
  type RealmTlsConfig,
  type RealmWorkerMode,
  type RealmWorldEventBucketKey,
  type RealmWorldEventScope,
  type RealmWorldEventsConfig,
  type RealmWorldEventsConfigInput,
} from './config.ts'
export {
  S2cRetransmitBuffer,
  type S2cBufferedFrame,
  type S2cRetransmitAckResult,
  type S2cRetransmitBufferOptions,
  type S2cRetransmitSliceResult,
} from './s2c-retransmit-buffer.ts'
export {
  MAX_DRLG_DECOMPRESSED_BYTES,
  loadSharedDrlgBundle,
  toDrlgBundleData,
  type SharedDrlgBundle,
} from './drlg-loader.ts'
export {
  RealmLogger,
  createRealmLogger,
  redactLogFields,
  type RealmLogEntry,
  type RealmLogLevel,
} from './logger.ts'
export {
  ConnectionTracker,
  TokenBucketRateLimiter,
  extractClientIp,
  normalizeIpAddress,
} from './rate-limit.ts'
export {
  SaveCoordinator,
  type EnqueueSaveInput,
  type FlushSavesResult,
  type SaveCoordinatorOptions,
  type SaveExecutionResult,
} from './save-coordinator.ts'
export { LIVE_SEED_LOOP_CLOCK_PROVIDER_113C } from './seed-loop-clock.ts'
export {
  RealmWorkerHost,
  TickLatencyTracker,
  createEmptyTickHistogram,
  mergeTickHistograms,
} from './game-worker.ts'
export {
  WorkerScheduler,
  type AssignedGameResult,
  type WorkerCrashEvent,
  type WorkerSchedulerHandlers,
  type WorkerSchedulerOptions,
} from './scheduler.ts'
export {
  GameManager,
  MAX_PENDING_INGAME_WHISPERS,
  type AdminForceCloseRoomOptions,
  type AdminForceCloseRoomResult,
  type AdminHoldAcquireResult,
  type AdminOnlinePlayerView,
  type AdminRoomDetail,
  type AdminRoomPlayerView,
  type AdminRoomSummary,
  type GamePresenceChangeEvent,
  type InGameWhisperEvent,
} from './game-manager.ts'
export { ChatWsServer, type ChatWsServerOptions } from './chat-ws.ts'
export { GameWsServer } from './game-ws.ts'
export {
  startRealmServer,
  type RealmBanDisconnectResult,
  type RealmBroadcastRequest,
  type RealmBroadcastResult,
  type RealmDrainStateSnapshot,
  type RealmServerHandle,
  type RealmServerServices,
  type RealmServerStatusSnapshot,
  type RealmSetDrainRequest,
  type RealmSetDrainResult,
  type RealmSetMotdOptions,
  type RealmSetMotdResult,
} from './server.ts'
export {
  TICK_HISTOGRAM_BOUNDS_MS,
  TICK_HISTOGRAM_LABELS,
  type MainToWorkerMessage,
  type TickLatencyHistogramSnapshot,
  type WorkerGameRuntimeInfo,
  type WorkerInGameWhisperEvent,
  type WorkerPlayerRuntimeInfo,
  type WorkerRealmCallbackPayload,
  type WorkerSojSoldEvent,
  type WorkerStatsSnapshot,
  type WorkerToMainMessage,
  type WorkerWorldEventSojNotifyResult,
  type WorkerWorldEventTriggerDcloneResult,
} from './worker-protocol.ts'
export {
  FileWorldEventStore,
  MAX_ADMIN_SOJ_DELTA,
  MAX_WORLD_EVENT_NEXT_THRESHOLD,
  MAX_WORLD_EVENT_SOJ_COUNT,
  WORLD_EVENTS_FILE_NAME,
  WORLD_EVENTS_SCHEMA_VERSION,
  WorldEventManager,
  getBucketKeysForScope,
  isValidBucketForScope,
  resolveWorldEventBucket,
  type AdminAdjustSojRequest,
  type AdminAdjustSojResult,
  type AdminTriggerDcloneBucketResult,
  type AdminTriggerDcloneRequest,
  type AdminTriggerDcloneResult,
  type AdminTriggerDcloneRoomResult,
  type InGameSojSaleInput,
  type InGameSojSaleResult,
  type WorldEventActiveRoom,
  type WorldEventBucketRecord,
  type WorldEventBucketSnapshot,
  type WorldEventBucketState,
  type WorldEventManagerOptions,
  type WorldEventNotifyBatchResult,
  type WorldEventRoomFlags,
  type WorldEventRoomGateway,
  type WorldEventRoomInfo,
  type WorldEventSingleRoomTriggerResult,
  type WorldEventStoreReadResult,
  type WorldEventTriggerBatchResult,
  type WorldEventTriggerRoomOptions,
  type WorldEventsFileData,
  type WorldEventsStatusSnapshot,
} from './world-events.ts'
export {
  ADMIN_ID_RE,
  ADMIN_PERMISSIONS,
  ADMIN_PERMISSION_SET,
  ADMIN_ROLES,
  ADMIN_ROLE_PERMISSIONS,
  ADMIN_SCRYPT_KEY_BYTES,
  ADMIN_SCRYPT_SALT_BYTES,
  ADMIN_SECURITY_HEADERS,
  AdminAuditLog,
  AdminAuthBusyError,
  AdminAuthenticator,
  DEFAULT_ADMIN_ACTOR_HEADER,
  DEFAULT_ADMIN_HOST,
  DEFAULT_ADMIN_MAX_FAILED_AUTH_PER_MINUTE,
  DEFAULT_ADMIN_MAX_FAILED_AUTH_PER_PRINCIPAL_PER_MINUTE,
  DEFAULT_ADMIN_MAX_JSON_BODY_BYTES,
  DEFAULT_ADMIN_MAX_SAVE_IMPORT_BYTES,
  DEFAULT_ADMIN_PORT,
  DEFAULT_ADMIN_SCRYPT_PARAMS,
  DEFAULT_AUDIT_READ_LIMIT,
  DEFAULT_AUTH_CACHE_TTL_MS,
  LEGACY_ADMIN_PRINCIPAL_ID,
  MAX_ADMIN_ACCOUNTS,
  MAX_ADMIN_ACCOUNTS_FILE_BYTES,
  MAX_ADMIN_CREDENTIAL_LENGTH,
  MAX_ADMIN_DISPLAY_NAME_LENGTH,
  MAX_ADMIN_SCRYPT_MEM_BYTES,
  MAX_ADMIN_SCRYPT_WORK,
  MAX_ADMIN_SECRET_LENGTH,
  MAX_ADMIN_SECRET_SALT_BYTES,
  MAX_AUDIT_READ_LIMIT,
  MAX_AUTH_CACHE_ENTRIES,
  MAX_CONCURRENT_SCRYPT,
  MAX_QUEUED_SCRYPT,
  MIN_ADMIN_SECRET_LENGTH,
  MIN_ADMIN_SECRET_SALT_BYTES,
  PROMETHEUS_CONTENT_TYPE,
  RESERVED_ADMIN_IDS,
  createAdminRequestHandler,
  doesRoomControlRequireSandbox,
  doesRoomSnapshotRequireSandboxReset,
  extractCandidatePrincipalKey,
  formatPrometheusMetrics,
  getRequiredRoomControlCancelPermission,
  getRequiredRoomControlExecutePermission,
  getRequiredRoomControlResetPermission,
  hasAdminPermission,
  hasPermission,
  hashAdminSecret,
  hashAdminSecretSaltedSha256,
  hashAdminSecretScrypt,
  hashAdminTokenSha256,
  isAdminPermission,
  isAdminRole,
  isLoopbackAdminHost,
  loadAdminAccountsFileSync,
  resolveAdminRoutePolicy,
  resolveAdminServerConfig,
  resolveEffectivePermissions,
  sanitizeAuditParams,
  sanitizeAuditText,
  startAdminServer,
  validateAdminAccounts,
  validateAdminSecretHash,
  verifyAdminSecret,
  verifyAdminSecretHash,
  type AdminAccountConfigInput,
  type AdminAuditAppendInput,
  type AdminAuditEntry,
  type AdminAuthRateLimitCheck,
  type AdminAuthRateLimitState,
  type AdminAuthenticateOptions,
  type AdminAuthenticatorOptions,
  type AdminPermission,
  type AdminPermissionSubject,
  type AdminRole,
  type AdminRoutePolicy,
  type AdminRouterDeps,
  type AdminScryptSecretHash,
  type AdminSecretHash,
  type AdminSecretScheme,
  type AdminServerConfig,
  type AdminServerConfigInput,
  type AdminServerHandle,
  type AdminSha256SaltedSecretHash,
  type AuthenticatedAdminPrincipal,
  type HashAdminSecretOptions,
  type HashAdminSecretScryptOptions,
  type HashAdminSecretSha256Options,
  type LoadAdminAccountsFileResult,
  type PrometheusExtraMetrics,
  type ResolvedAdminAccount,
  type ResolvedEffectivePermissions,
} from './admin/index.ts'

const BOOL_CLI_FLAGS = new Set<string>([
  'dev-no-tls',
  'allow-insecure-non-local-http',
  'trust-proxy',
  'enable-bnet-events',
  'allow-non-localhost-admin',
])

const VALUE_CLI_FLAGS = new Set<string>([
  'config',
  'host',
  'port',
  'data-dir',
  'drlg-dir',
  'tls-cert',
  'tls-key',
  'tls-ca',
  'cors-origin',
  'trusted-proxy-hops',
  'log-level',
  'worker-mode',
  'max-games-per-worker',
  'max-workers',
  'session-resume-grace-ms',
  'max-resume-buffer-frames',
  'max-resume-buffer-bytes',
  'world-event-scope',
  'soj-threshold-min',
  'soj-threshold-max',
  'motd',
  'max-friends',
  'max-squelched',
  'admin-host',
  'admin-port',
  'admin-token',
  'admin-accounts-file',
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseBoolOpt(raw: string | undefined, label: string, allowEmptyUndefined = true): boolean | undefined {
  if (raw === undefined) return undefined
  const lower = raw.trim().toLowerCase()
  if (lower.length === 0 && allowEmptyUndefined) return undefined
  if (lower === '1' || lower === 'true' || lower === 'yes') return true
  if (lower === '0' || lower === 'false' || lower === 'no') return false
  throw new RangeError(`Expected boolean (true/false/1/0/yes/no) for ${label}, got "${raw}"`)
}

function parseIntOpt(raw: string, label: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new RangeError(`Expected non-negative integer for ${label}, got "${raw}"`)
  }
  return Number.parseInt(raw.trim(), 10)
}

function requireNonFalseFileTls(fileTls: RealmTlsConfig | undefined): Exclude<RealmTlsConfig, false> {
  if (fileTls !== undefined && fileTls !== false) {
    return fileTls
  }
  throw new Error(
    'TLS configuration is required (supply --tls-cert & --tls-key, config.tls, or explicit --dev-no-tls for local dev)',
  )
}

/** Parses CLI flags, env vars, and optional JSON config file with strict `file < env < CLI` precedence (I10). */
export function loadRealmServerConfigFromCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): RealmServerConfigInput {
  let configPath = env.REALM_SERVER_CONFIG
  const cliArgs = new Map<string, string>()
  const cliBools = new Map<string, boolean>()
  const cliCorsOrigins: string[] = []

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') break
    if (!arg.startsWith('--')) {
      throw new RangeError(`Unexpected positional argument "${arg}"`)
    }
    const eq = arg.indexOf('=')
    const key = eq >= 0 ? arg.slice(2, eq) : arg.slice(2)
    let val = eq >= 0 ? arg.slice(eq + 1) : undefined

    if (BOOL_CLI_FLAGS.has(key)) {
      if (val === undefined) {
        const next = argv[i + 1]
        if (next !== undefined && !next.startsWith('--')) {
          const lowerNext = next.trim().toLowerCase()
          if (
            lowerNext === 'true' ||
            lowerNext === 'false' ||
            lowerNext === '1' ||
            lowerNext === '0' ||
            lowerNext === 'yes' ||
            lowerNext === 'no'
          ) {
            val = next
            i++
          }
        }
      }
      const parsed = val === undefined ? true : parseBoolOpt(val, `--${key}`, false)!
      cliBools.set(key, parsed)
      continue
    }

    if (VALUE_CLI_FLAGS.has(key)) {
      if (val === undefined) {
        const next = argv[i + 1]
        if (next === undefined || next.startsWith('--')) {
          throw new RangeError(`Missing value for CLI flag --${key}`)
        }
        val = next
        i++
      }
      if (key === 'config') {
        configPath = val
      } else if (key === 'cors-origin') {
        for (const part of val.split(',')) {
          const trimmed = part.trim()
          if (trimmed.length > 0) cliCorsOrigins.push(trimmed)
        }
      } else {
        cliArgs.set(key, val)
      }
      continue
    }

    throw new RangeError(`Unknown CLI flag "--${key}"`)
  }

  let fileCfg: Partial<RealmServerConfigInput> = {}
  if (typeof configPath === 'string' && configPath.trim().length > 0) {
    const raw = readFileSync(resolve(configPath.trim()), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainObject(parsed)) {
      throw new TypeError('Realm server config file must contain a JSON object')
    }
    fileCfg = parsed as Partial<RealmServerConfigInput>
  }

  const host = cliArgs.get('host') ?? env.REALM_SERVER_HOST ?? fileCfg.host
  const portStr = cliArgs.get('port') ?? env.REALM_SERVER_PORT
  const port = portStr !== undefined ? parseIntOpt(portStr, 'port') : fileCfg.port
  const dataDir =
    cliArgs.get('data-dir') ?? env.REALM_SERVER_DATA_DIR ?? fileCfg.dataDir ?? './realm-data'
  const drlgBundleDir =
    cliArgs.get('drlg-dir') ?? env.REALM_SERVER_DRLG_DIR ?? fileCfg.drlgBundleDir

  // Strict `file < env < CLI` precedence for TLS (explicit CLI `--tls-cert`/`--tls-key` or
  // `--dev-no-tls=false` overrides `REALM_SERVER_DEV_NO_TLS=true` and `fileCfg.tls: false`).
  const cliDevNoTls = cliBools.get('dev-no-tls')
  const envDevNoTls = parseBoolOpt(env.REALM_SERVER_DEV_NO_TLS, 'REALM_SERVER_DEV_NO_TLS')
  const cliCert = cliArgs.get('tls-cert')
  const cliKey = cliArgs.get('tls-key')
  const envCert = env.REALM_SERVER_TLS_CERT
  const envKey = env.REALM_SERVER_TLS_KEY
  const tlsCa = cliArgs.get('tls-ca') ?? env.REALM_SERVER_TLS_CA
  const hasCliTls = cliCert !== undefined || cliKey !== undefined
  const hasEnvTls = envCert !== undefined || envKey !== undefined

  let tls: RealmTlsConfig
  if (cliDevNoTls === true && hasCliTls) {
    throw new RangeError('Cannot combine --dev-no-tls=true with --tls-cert/--tls-key')
  } else if (cliDevNoTls === true) {
    tls = false
  } else if (hasCliTls) {
    tls = {
      certPath: cliCert ?? envCert ?? '',
      keyPath: cliKey ?? envKey ?? '',
      ...(tlsCa !== undefined ? { caPath: tlsCa } : {}),
    }
  } else if (cliDevNoTls === false) {
    if (hasEnvTls) {
      tls = {
        certPath: envCert ?? '',
        keyPath: envKey ?? '',
        ...(tlsCa !== undefined ? { caPath: tlsCa } : {}),
      }
    } else {
      tls = requireNonFalseFileTls(fileCfg.tls)
    }
  } else if (envDevNoTls === true) {
    tls = false
  } else if (hasEnvTls) {
    tls = {
      certPath: envCert ?? '',
      keyPath: envKey ?? '',
      ...(tlsCa !== undefined ? { caPath: tlsCa } : {}),
    }
  } else if (envDevNoTls === false) {
    tls = requireNonFalseFileTls(fileCfg.tls)
  } else if (fileCfg.tls !== undefined) {
    tls = fileCfg.tls
  } else {
    throw new Error(
      'TLS configuration is required (supply --tls-cert & --tls-key, config.tls, or explicit --dev-no-tls for local dev)',
    )
  }

  let corsAllowedOrigins = fileCfg.corsAllowedOrigins
  if (typeof env.REALM_SERVER_CORS_ORIGINS === 'string' && env.REALM_SERVER_CORS_ORIGINS.trim().length > 0) {
    corsAllowedOrigins = env.REALM_SERVER_CORS_ORIGINS.split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
  }
  if (cliCorsOrigins.length > 0) {
    corsAllowedOrigins = cliCorsOrigins
  }

  const allowInsecureNonLocalHttp =
    cliBools.get('allow-insecure-non-local-http') ??
    parseBoolOpt(
      env.REALM_SERVER_ALLOW_INSECURE_NON_LOCAL_HTTP,
      'REALM_SERVER_ALLOW_INSECURE_NON_LOCAL_HTTP',
    ) ??
    fileCfg.allowInsecureNonLocalHttp ??
    false

  const trustProxy =
    cliBools.get('trust-proxy') ??
    parseBoolOpt(env.REALM_SERVER_TRUST_PROXY, 'REALM_SERVER_TRUST_PROXY') ??
    fileCfg.trustProxy ??
    false

  const trustedProxyHopsStr =
    cliArgs.get('trusted-proxy-hops') ?? env.REALM_SERVER_TRUSTED_PROXY_HOPS

  const enableBattleNetEvents =
    cliBools.get('enable-bnet-events') ??
    parseBoolOpt(env.REALM_SERVER_ENABLE_BNET_EVENTS, 'REALM_SERVER_ENABLE_BNET_EVENTS') ??
    fileCfg.enableBattleNetEvents ??
    false

  if (fileCfg.worldEvents !== undefined && !isPlainObject(fileCfg.worldEvents)) {
    throw new TypeError('Invalid config.worldEvents: expected plain object')
  }
  const worldEventScope =
    cliArgs.get('world-event-scope') ?? env.REALM_SERVER_WORLD_EVENT_SCOPE
  const sojThresholdMinStr =
    cliArgs.get('soj-threshold-min') ?? env.REALM_SERVER_SOJ_THRESHOLD_MIN
  const sojThresholdMaxStr =
    cliArgs.get('soj-threshold-max') ?? env.REALM_SERVER_SOJ_THRESHOLD_MAX
  const worldEvents: RealmWorldEventsConfigInput | undefined =
    worldEventScope !== undefined ||
    sojThresholdMinStr !== undefined ||
    sojThresholdMaxStr !== undefined ||
    fileCfg.worldEvents !== undefined
      ? {
          ...fileCfg.worldEvents,
          ...(worldEventScope !== undefined
            ? { scope: worldEventScope as RealmWorldEventScope }
            : {}),
          ...(sojThresholdMinStr !== undefined
            ? { sojThresholdMin: parseIntOpt(sojThresholdMinStr, 'soj-threshold-min') }
            : {}),
          ...(sojThresholdMaxStr !== undefined
            ? { sojThresholdMax: parseIntOpt(sojThresholdMaxStr, 'soj-threshold-max') }
            : {}),
        }
      : undefined

  const logLevel = (cliArgs.get('log-level') ?? env.REALM_SERVER_LOG_LEVEL ?? fileCfg.logLevel) as
    | RealmLogLevel
    | undefined
  const workerMode = (cliArgs.get('worker-mode') ??
    env.REALM_SERVER_WORKER_MODE ??
    fileCfg.workerMode) as RealmWorkerMode | undefined
  const maxGamesPerWorkerStr =
    cliArgs.get('max-games-per-worker') ?? env.REALM_SERVER_MAX_GAMES_PER_WORKER
  const maxWorkersStr = cliArgs.get('max-workers') ?? env.REALM_SERVER_MAX_WORKERS
  const motd = cliArgs.get('motd') ?? env.REALM_SERVER_MOTD ?? fileCfg.motd
  const maxFriendsStr = cliArgs.get('max-friends') ?? env.REALM_SERVER_MAX_FRIENDS
  const maxSquelchedStr = cliArgs.get('max-squelched') ?? env.REALM_SERVER_MAX_SQUELCHED

  const sessionResumeGraceMsStr =
    cliArgs.get('session-resume-grace-ms') ?? env.REALM_SERVER_SESSION_RESUME_GRACE_MS
  const maxResumeBufferFramesStr =
    cliArgs.get('max-resume-buffer-frames') ?? env.REALM_SERVER_MAX_RESUME_BUFFER_FRAMES
  const maxResumeBufferBytesStr =
    cliArgs.get('max-resume-buffer-bytes') ?? env.REALM_SERVER_MAX_RESUME_BUFFER_BYTES
  const resumeLimitOverrides: {
    sessionResumeGraceMs?: number
    maxResumeBufferFrames?: number
    maxResumeBufferBytes?: number
  } = {}
  if (sessionResumeGraceMsStr !== undefined) {
    resumeLimitOverrides.sessionResumeGraceMs = parseIntOpt(
      sessionResumeGraceMsStr,
      'session-resume-grace-ms',
    )
  }
  if (maxResumeBufferFramesStr !== undefined) {
    resumeLimitOverrides.maxResumeBufferFrames = parseIntOpt(
      maxResumeBufferFramesStr,
      'max-resume-buffer-frames',
    )
  }
  if (maxResumeBufferBytesStr !== undefined) {
    resumeLimitOverrides.maxResumeBufferBytes = parseIntOpt(
      maxResumeBufferBytesStr,
      'max-resume-buffer-bytes',
    )
  }
  const hasResumeLimitOverrides = Object.keys(resumeLimitOverrides).length > 0

  if (fileCfg.admin !== undefined && !isPlainObject(fileCfg.admin)) {
    throw new TypeError('Invalid config.admin: expected plain object')
  }
  const fileAdmin = fileCfg.admin as AdminServerConfigInput | undefined
  const adminHost = cliArgs.get('admin-host') ?? env.REALM_ADMIN_HOST ?? fileAdmin?.host
  const adminPortStr = cliArgs.get('admin-port') ?? env.REALM_ADMIN_PORT
  const adminPort =
    adminPortStr !== undefined ? parseIntOpt(adminPortStr, 'admin-port') : fileAdmin?.port
  const adminToken = cliArgs.get('admin-token') ?? env.REALM_ADMIN_TOKEN ?? fileAdmin?.token
  const cliAccountsFile = cliArgs.get('admin-accounts-file')
  const envAccountsFile = env.REALM_ADMIN_ACCOUNTS_FILE
  const hasCliOrEnvAccountsFile = cliAccountsFile !== undefined || envAccountsFile !== undefined
  const adminAccountsFile = cliAccountsFile ?? envAccountsFile ?? fileAdmin?.accountsFile
  const cliAllowNonLocalAdmin = cliBools.get('allow-non-localhost-admin')
  const envAllowNonLocalAdmin = parseBoolOpt(
    env.REALM_ADMIN_ALLOW_NON_LOCALHOST,
    'REALM_ADMIN_ALLOW_NON_LOCALHOST',
  )
  const allowNonLocalhostAdmin =
    cliAllowNonLocalAdmin ?? envAllowNonLocalAdmin ?? fileAdmin?.allowNonLocalhostAdmin ?? false
  // Strict file < env < CLI: only explicit `true` (not `=false`) activates admin when no other admin flag is supplied.
  const hasAdminCliOrEnv =
    cliArgs.has('admin-host') ||
    cliArgs.has('admin-port') ||
    cliArgs.has('admin-token') ||
    cliArgs.has('admin-accounts-file') ||
    (cliAllowNonLocalAdmin ?? envAllowNonLocalAdmin) === true ||
    env.REALM_ADMIN_HOST !== undefined ||
    env.REALM_ADMIN_PORT !== undefined ||
    env.REALM_ADMIN_TOKEN !== undefined ||
    env.REALM_ADMIN_ACCOUNTS_FILE !== undefined

  let adminConfig: AdminServerConfigInput | undefined
  if (hasAdminCliOrEnv || (fileAdmin !== undefined && fileAdmin.enabled !== false)) {
    const baseAdmin: Record<string, unknown> = fileAdmin !== undefined ? { ...fileAdmin } : {}
    // CLI/env `admin-accounts-file` cleanly overrides inline `fileCfg.admin.accounts`.
    if (hasCliOrEnvAccountsFile) {
      delete baseAdmin.accounts
    }
    delete baseAdmin.token
    delete baseAdmin.accountsFile
    adminConfig = {
      ...(baseAdmin as AdminServerConfigInput),
      enabled: true,
      ...(adminHost !== undefined ? { host: adminHost } : {}),
      ...(adminPort !== undefined ? { port: adminPort } : {}),
      allowNonLocalhostAdmin,
      ...(adminToken !== undefined ? { token: adminToken } : {}),
      ...(adminAccountsFile !== undefined ? { accountsFile: adminAccountsFile } : {}),
    }
  } else {
    adminConfig = fileAdmin
  }

  return {
    ...fileCfg,
    ...(host !== undefined ? { host } : {}),
    ...(port !== undefined ? { port } : {}),
    tls,
    allowInsecureNonLocalHttp,
    dataDir,
    ...(drlgBundleDir !== undefined ? { drlgBundleDir } : {}),
    ...(corsAllowedOrigins !== undefined ? { corsAllowedOrigins } : {}),
    trustProxy,
    ...(trustedProxyHopsStr !== undefined
      ? { trustedProxyHops: parseIntOpt(trustedProxyHopsStr, 'trusted-proxy-hops') }
      : {}),
    enableBattleNetEvents,
    ...(worldEvents !== undefined ? { worldEvents } : {}),
    ...(logLevel !== undefined ? { logLevel } : {}),
    ...(workerMode !== undefined ? { workerMode } : {}),
    ...(maxGamesPerWorkerStr !== undefined
      ? { maxGamesPerWorker: parseIntOpt(maxGamesPerWorkerStr, 'max-games-per-worker') }
      : {}),
    ...(maxWorkersStr !== undefined
      ? { maxWorkers: parseIntOpt(maxWorkersStr, 'max-workers') }
      : {}),
    ...(motd !== undefined ? { motd } : {}),
    ...(maxFriendsStr !== undefined
      ? { maxFriends: parseIntOpt(maxFriendsStr, 'max-friends') }
      : {}),
    ...(maxSquelchedStr !== undefined
      ? { maxSquelched: parseIntOpt(maxSquelchedStr, 'max-squelched') }
      : {}),
    ...(hasResumeLimitOverrides
      ? { limits: { ...fileCfg.limits, ...resumeLimitOverrides } }
      : {}),
    ...(adminConfig !== undefined ? { admin: adminConfig } : {}),
  }
}

async function runCliMain(): Promise<void> {
  const configInput = loadRealmServerConfigFromCli(process.argv.slice(2))
  const handle = await startRealmServer(configInput)

  let stopping = false
  const onSignal = (signal: string): void => {
    if (stopping) return
    stopping = true
    handle.logger.info('cli', `Received ${signal}; shutting down realm server`)
    void handle
      .close()
      .then(() => {
        process.exit(0)
      })
      .catch((err: unknown) => {
        handle.logger.error('cli', 'Error during graceful shutdown', {
          error: err instanceof Error ? err.message : String(err),
        })
        process.exit(1)
      })
  }

  process.on('SIGTERM', () => onSignal('SIGTERM'))
  process.on('SIGINT', () => onSignal('SIGINT'))
}

function safeRealpath(filePath: string): string {
  try {
    return realpathSync(filePath)
  } catch {
    return resolve(filePath)
  }
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  safeRealpath(process.argv[1]) === safeRealpath(fileURLToPath(import.meta.url))

if (isEntrypoint) {
  void runCliMain().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err)
    process.stderr.write(
      `${JSON.stringify({ level: 'error', ts: new Date().toISOString(), component: 'cli', msg: 'Failed to start realm server', error: message })}\n`,
    )
    process.exit(1)
  })
}
