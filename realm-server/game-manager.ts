/**
 * Authoritative closed-realm game lifecycle & character-lock coordinator
 * (`realm-server/game-manager.ts`, SPEC.md §6.2 & §7.3 hooks).
 *
 * Bridges pure Phase 4 domain services (`GameDirectoryService`, `SessionService`,
 * `CharacterService`, `LadderService`), atomic `RealmStorage` character locks, single-flight
 * `SaveCoordinator`, `WorkerScheduler`, and `/ws/game` client sockets.
 *
 * Key invariants:
 * - Main thread is the SOLE owner of disk I/O and character locks (zero disk access in workers).
 * - Synchronous per-game slot reservation prevents concurrent `/join` calls from exceeding `maxPlayers` (<= 8).
 * - Character lock lifecycle: `pending` (acquired on `/join` with `O_CREAT|O_EXCL`) -> `ingame`
 *   (on kernel `EnterGame` with `workerId`) -> released ONLY after `SaveCoordinator.waitForChar()`
 *   finishes on `LeaveGame`/`UnlockDatabaseCharacter`/disconnect/shutdown — OR atomically handed
 *   off in-place to `admin_maintenance` when `pendingAdminHold` is armed (`kickAndAcquireAdminHold`).
 * - Worker crash recovery: closes affected `/ws/game` sockets with `1011`, removes games from
 *   directory, awaits any in-flight save, verifies/restores latest valid `.d2s` backup, releases
 *   every lock owned by the crashed `workerId`, and logs a structured `level: "error"` alert.
 *
 * Strictly erasable TypeScript (Boundary Rule 13).
 */

import { randomBytes } from 'node:crypto'
import {
  REALM_GAME_PROTOCOL_VERSION_113C,
  type CharClassId,
  type RealmGameControlPayload,
  type RealmGameHelloC2s,
  type RealmJoinGameTicket,
} from '../src/netproto/index.ts'
import {
  MAX_PLAYERS_PER_GAME,
  RealmDomainError,
  RoomControlError,
  canonicalRealmKey,
  encodeBytesBase64Url,
  encodeSafeStorageKey,
  getRoomControlSpec,
  validateRealmD2sBytes,
  type AccountService,
  type CharacterLockInfo,
  type CharacterService,
  type D2gsRealmCloseGameInfo113c,
  type GameDirectoryService,
  type LadderService,
  type RealmGameCharacterDescriptor,
  type RealmGameJoinToken,
  type RealmGameRecord,
  type RealmSaveReason,
  type RealmStorage,
  type RoomControlCommand,
  type RoomControlExecuteResult,
  type RoomControlSnapshot,
  type SessionService,
} from '../src/server-host/index.ts'
import { DEFAULT_SESSION_RESUME_GRACE_MS, type RealmWorldEventScope } from './config.ts'
import type { RealmLogger } from './logger.ts'
import type { SaveCoordinator, SaveExecutionResult } from './save-coordinator.ts'
import type {
  WorkerCrashEvent,
  WorkerInGameWhisperEvent,
  WorkerScheduler,
  WorkerSojSoldEvent,
} from './scheduler.ts'
import type { WorkerRealmCallbackPayload, WorkerStatsSnapshot } from './worker-protocol.ts'
import {
  resolveWorldEventBucket,
  type WorldEventActiveRoom,
  type WorldEventManager,
  type WorldEventNotifyBatchResult,
  type WorldEventRoomInfo,
  type WorldEventSingleRoomTriggerResult,
  type WorldEventTriggerBatchResult,
  type WorldEventTriggerRoomOptions,
} from './world-events.ts'

export interface GameClientWsSink {
  sendS2c(bytes: Uint8Array): void
  sendControl?(payload: RealmGameControlPayload): void
  close(code: number, reason: string, sendCloseFrame?: boolean): void
}

export interface AcceptedGameWsHello {
  readonly gameId: number
  readonly clientId: number
  readonly workerId: number
  readonly ticket: RealmGameJoinToken
  readonly charClass: CharClassId
  readonly address: string
  readonly lockToken: string
  cancelBeforeAttach(): Promise<void>
}

export interface AdminRoomPlayerView {
  readonly clientId: number
  readonly charName: string
  readonly accountName: string
  readonly charClass: number
  readonly level: number
  readonly areaId: number
  readonly rttMs: number
  readonly entered: boolean
  readonly connectedAt: number
  readonly inGrace?: boolean | undefined
  readonly disconnectedAt?: number | null | undefined
}

export interface AdminRoomSummary {
  readonly gameId: number
  readonly name: string
  readonly description: string
  readonly hasPassword: boolean
  readonly difficulty: 0 | 1 | 2
  readonly expansion: boolean
  readonly hardcore: boolean
  readonly ladder: boolean
  readonly maxPlayers: number
  readonly playerCount: number
  readonly pendingCount: number
  readonly uptimeSec: number
  readonly workerId: number
  readonly threadId: number
  readonly hasFullDrlg: boolean
  readonly tickAvgMs: number
  readonly tickP99Ms: number
  readonly sandbox: boolean
  readonly paused: boolean
  readonly locked: boolean
  readonly activeModifierCount: number
  readonly createdAt: number
}

export interface AdminRoomDetail extends AdminRoomSummary {
  readonly frame: number
  readonly controls: RoomControlSnapshot
  readonly players: readonly AdminRoomPlayerView[]
}

export interface AdminOnlinePlayerView extends AdminRoomPlayerView {
  readonly gameId: number
  readonly gameName: string
  readonly workerId: number
}

export interface AdminHoldAcquireResult {
  readonly acquired: true
  readonly kicked: boolean
  readonly lock: CharacterLockInfo
}

export interface AdminForceCloseRoomOptions {
  readonly reason?: string | undefined
  readonly broadcastMessage?: string | undefined
  readonly saveReason?: RealmSaveReason | undefined
}

export interface AdminForceCloseRoomResult {
  readonly gameId: number
  readonly roomName: string
  readonly closed: true
  readonly sandbox: boolean
  readonly reason: string
  readonly kickedPlayers: number
  readonly savedPlayers: number
  readonly saveFailures: number
  readonly cancelledPendingJoins: number
  readonly broadcastSent: boolean
  readonly broadcastRecipients: number
}

export interface GameCreateRequestInput {
  readonly accountName: string
  readonly charName: string
  readonly name: string
  readonly password?: string | undefined
  readonly description?: string | undefined
  readonly difficulty?: 0 | 1 | 2 | undefined
  readonly maxPlayers?: number | undefined
  readonly levelDiff?: number | undefined
}

export interface GameJoinRequestInput {
  readonly accountName: string
  readonly charName: string
  readonly gameName: string
  readonly password?: string | undefined
}

interface InFlightCreateEntry {
  readonly gameId: number
  cancelled: boolean
  readonly done: Promise<void>
}

interface PendingJoinEntry {
  readonly gameSessionId: string
  readonly gameId: number
  readonly workerId: number
  readonly charName: string
  readonly accountName: string
  readonly charClass: CharClassId
  readonly lockToken: string
  readonly expiresAt: number
  consumedOrCancelled: boolean
}

interface InFlightJoinEntry {
  readonly gameId: number
  readonly workerId: number
  readonly charName: string
  readonly accountName: string
  readonly lockToken: string
  lockAcquired: boolean
  cancelled: boolean
  readonly done: Promise<void>
  readonly resolveDone: () => void
}

interface AcceptedPendingAttachEntry {
  readonly gameId: number
  readonly clientId: number
  readonly workerId: number
  readonly charName: string
  readonly accountName: string
  readonly lockToken: string
  cancelled: boolean
  readonly releaseLockOnce: () => Promise<void>
}

interface ActiveClientEntry {
  readonly gameId: number
  readonly clientId: number
  readonly workerId: number
  readonly charName: string
  readonly accountName: string
  address: string
  charClass: number
  level: number
  areaId: number
  rttMs: number
  readonly lockToken: string
  lockState: 'pending' | 'ingame' | 'released'
  lockTransitionPromise: Promise<void> | null
  lockReleasePromise: Promise<void> | null
  attachedToWorker: boolean
  socketClosed: boolean
  cancelledBeforeAttach: boolean
  attachPromise: Promise<void> | null
  entered: boolean
  readonly connectedAt: number
  logonTimer: ReturnType<typeof setTimeout> | null
  inGrace: boolean
  disconnectedAt: number | null
  graceTimer: ReturnType<typeof setTimeout> | null
  disconnecting: boolean
  kickInProgressCount: number
  readonly sink: GameClientWsSink
}

interface GameRuntimeMeta {
  readonly gameId: number
  readonly name: string
  readonly workerId: number
  readonly threadId: number
  readonly createdAt: number
  readonly hasFullDrlg: boolean
}

interface AdminHoldWaiter {
  readonly adminHoldToken: string
  readonly resolve: (lock: CharacterLockInfo) => void
  readonly reject: (err: Error) => void
}

interface VerifiableCharacterStore {
  verifyOrRestoreLatestBackupBySafeKey(
    safeKey: string,
    displayCharName: string,
    restoredAt: number,
  ): Promise<{ readonly d2sValid: boolean; readonly restoredBackupId?: string | undefined }>
}

function hasSafeKeyVerifier(store: unknown): store is VerifiableCharacterStore {
  return (
    typeof store === 'object' &&
    store !== null &&
    'verifyOrRestoreLatestBackupBySafeKey' in store &&
    typeof (store as { readonly verifyOrRestoreLatestBackupBySafeKey?: unknown })
      .verifyOrRestoreLatestBackupBySafeKey === 'function'
  )
}

function randomNonZeroU32(): number {
  const val = randomBytes(4).readUInt32LE(0) >>> 0
  return val === 0 ? 1 : val
}

function makeClientKey(gameId: number, clientId: number): string {
  return `${gameId}:${clientId}`
}

function buildCharDescriptor(
  charName: string,
  accountName: string,
  d2sBytes: Uint8Array,
  summary: { readonly charClass: CharClassId; readonly level: number; readonly progression?: number | undefined },
  playerInfoFileTime: { readonly lo: number; readonly hi: number },
): RealmGameCharacterDescriptor {
  const statusFlags = d2sBytes.byteLength > 0x24 ? d2sBytes[0x24]! : 0x20
  const progression =
    summary.progression !== undefined
      ? summary.progression & 0x1f
      : d2sBytes.byteLength > 0x25
        ? d2sBytes[0x25]! & 0x1f
        : 0
  return {
    charName,
    accountName,
    charClass: summary.charClass,
    level: summary.level,
    statusFlags,
    progression,
    playerInfoFileTime,
  }
}

export const MAX_PENDING_INGAME_WHISPERS = 16

export interface InGameWhisperEvent extends WorkerInGameWhisperEvent {
  readonly ip: string
}

export interface GamePresenceChangeEvent {
  readonly accountName: string
  readonly charName: string
  readonly gameId: number
  readonly gameName: string
  readonly hasPassword: boolean
  readonly expansion: boolean
  readonly hardcore: boolean
  readonly ladder: boolean
  readonly difficulty: 0 | 1 | 2
}

export interface GameManagerOptions {
  readonly bootId: string
  readonly storage: RealmStorage
  readonly accounts: AccountService
  readonly characters: CharacterService
  readonly sessions: SessionService
  readonly games: GameDirectoryService
  readonly ladder: LadderService
  readonly saveCoordinator: SaveCoordinator
  readonly logger: RealmLogger
  readonly joinTokenTtlMs: number
  readonly c2sLogonTimeoutMs: number
  readonly sessionResumeGraceMs?: number | undefined
  readonly onPlayerEnteredGame?: ((ev: GamePresenceChangeEvent) => void) | undefined
  readonly onPlayerLeftGame?: ((ev: GamePresenceChangeEvent) => void) | undefined
  readonly onInGameWhisper?: ((ev: InGameWhisperEvent) => Promise<void> | void) | undefined
  readonly consumeInGameWhisperRateLimit?: ((accountName: string, ip: string) => boolean) | undefined
}

export class GameManager {
  private readonly bootId: string
  private readonly storage: RealmStorage
  private readonly accounts: AccountService
  private readonly characters: CharacterService
  private readonly sessions: SessionService
  private readonly games: GameDirectoryService
  private readonly ladder: LadderService
  private readonly saveCoordinator: SaveCoordinator
  private readonly logger: RealmLogger
  private readonly joinTokenTtlMs: number
  private readonly c2sLogonTimeoutMs: number
  private readonly sessionResumeGraceMs: number
  private readonly onPlayerEnteredGame?: ((ev: GamePresenceChangeEvent) => void) | undefined
  private readonly onPlayerLeftGame?: ((ev: GamePresenceChangeEvent) => void) | undefined
  private readonly onInGameWhisper?: ((ev: InGameWhisperEvent) => Promise<void> | void) | undefined
  private readonly consumeInGameWhisperRateLimit?: ((accountName: string, ip: string) => boolean) | undefined

  private scheduler: WorkerScheduler | null = null
  private worldEvents: WorldEventManager | null = null
  private readonly runtimeByGameId = new Map<number, GameRuntimeMeta>()
  /** Authoritative main-thread defense-in-depth latch for sandboxed rooms (blocks saves & ladder). */
  private readonly sandboxGameIds = new Set<number>()
  /** Monotonic confirmed sandbox set: once latched ON by the worker, error rollback never clears `sandboxGameIds`. */
  private readonly confirmedSandboxGameIds = new Set<number>()
  /** Per-room serialized FIFO promise chain for `executeRoomControl` to eliminate concurrent sandbox/reset TOCTOU races. */
  private readonly roomControlQueueByGameId = new Map<number, Promise<void>>()
  /** Original `maxPlayers` captured at room creation for fallback snapshots. */
  private readonly initialMaxPlayersByGameId = new Map<number, number>()
  /** Authoritative main-thread mirror of paused rooms for out-of-band `/ws/game` CONTROL frame sync. */
  private readonly pausedGameIds = new Set<number>()
  private readonly pendingTickets = new Map<string, PendingJoinEntry>()
  private readonly inFlightJoinsByChar = new Map<string, Set<InFlightJoinEntry>>()
  private readonly acceptedJoinsByChar = new Map<string, AcceptedPendingAttachEntry>()
  private readonly clientsByKey = new Map<string, ActiveClientEntry>()
  private readonly clientByChar = new Map<string, ActiveClientEntry>()
  private readonly crashRecoveryBarrierByChar = new Map<string, Promise<void>>()
  private readonly adminHoldWaiters = new Map<string, AdminHoldWaiter[]>()
  private readonly inFlightLockReleases = new Set<Promise<void>>()
  private readonly closingGameIds = new Set<number>()
  private readonly closingReasonByGameId = new Map<number, string>()
  private readonly closingSavePromisesByGameId = new Map<number, Promise<SaveExecutionResult>[]>()
  private readonly inFlightCloseByGameId = new Map<number, Promise<AdminForceCloseRoomResult>>()
  private readonly inFlightCreateByGameId = new Map<number, InFlightCreateEntry>()
  private readonly inGameWhisperTailByAccount = new Map<string, Promise<void>>()
  private readonly inGameWhisperPendingCountByAccount = new Map<string, number>()
  private readonly backpressureNotifiedByAccount = new Set<string>()
  private readonly throttleNoticeInFlightByAccount = new Set<string>()
  private nextClientId = 1
  private nextGameData = 1
  private shuttingDown = false
  private draining = false
  private drainReason: string | null = null

  constructor(options: GameManagerOptions) {
    this.bootId = options.bootId
    this.storage = options.storage
    this.accounts = options.accounts
    this.characters = options.characters
    this.sessions = options.sessions
    this.games = options.games
    this.ladder = options.ladder
    this.saveCoordinator = options.saveCoordinator
    this.logger = options.logger
    this.joinTokenTtlMs = options.joinTokenTtlMs
    this.c2sLogonTimeoutMs = options.c2sLogonTimeoutMs
    this.sessionResumeGraceMs = options.sessionResumeGraceMs ?? DEFAULT_SESSION_RESUME_GRACE_MS
    this.onPlayerEnteredGame = options.onPlayerEnteredGame
    this.onPlayerLeftGame = options.onPlayerLeftGame
    this.onInGameWhisper = options.onInGameWhisper
    this.consumeInGameWhisperRateLimit = options.consumeInGameWhisperRateLimit
  }

  bindScheduler(scheduler: WorkerScheduler): void {
    this.scheduler = scheduler
  }

  bindWorldEvents(worldEvents: WorldEventManager): void {
    this.worldEvents = worldEvents
  }

  setShuttingDown(value: boolean): void {
    this.shuttingDown = value
  }

  get isShuttingDown(): boolean {
    return this.shuttingDown
  }

  setDraining(enabled: boolean, reason?: string | null): void {
    this.draining = enabled
    this.drainReason =
      enabled && typeof reason === 'string' && reason.trim().length > 0 ? reason.trim() : null
  }

  get isDraining(): boolean {
    return this.draining
  }

  private makeDrainingError(): RealmDomainError {
    const message =
      this.drainReason !== null
        ? `Realm server is draining: ${this.drainReason}`
        : 'Realm server is draining and not accepting new games'
    return new RealmDomainError('SERVER_FULL', message, 503, { apiCode: 'SERVER_DRAINING' })
  }

  private requireScheduler(): WorkerScheduler {
    if (this.scheduler === null) {
      throw new Error('GameManager scheduler is not bound')
    }
    return this.scheduler
  }

  private allocateClientId(): number {
    const id = this.nextClientId >>> 0
    this.nextClientId = id >= 0xffff_ffff ? 1 : (id + 1) >>> 0
    return id === 0 ? 1 : id
  }

  private allocateGameData(): number {
    const id = this.nextGameData >>> 0
    this.nextGameData = id >= 0xffff_ffff ? 1 : (id + 1) >>> 0
    return id === 0 ? 1 : id
  }

  private countReservedSlots(gameId: number): number {
    const uniqueChars = new Set<string>()
    const dir = this.games.getGameById(gameId)
    if (dir !== undefined && dir !== null) {
      for (const p of dir.players) {
        uniqueChars.add(canonicalRealmKey(p.name))
      }
    }
    for (const set of this.inFlightJoinsByChar.values()) {
      for (const inf of set) {
        if (inf.gameId === gameId && !inf.cancelled) {
          uniqueChars.add(canonicalRealmKey(inf.charName))
        }
      }
    }
    for (const p of this.pendingTickets.values()) {
      if (p.gameId === gameId && !p.consumedOrCancelled) {
        uniqueChars.add(canonicalRealmKey(p.charName))
      }
    }
    for (const acc of this.acceptedJoinsByChar.values()) {
      if (acc.gameId === gameId && !acc.cancelled) {
        uniqueChars.add(canonicalRealmKey(acc.charName))
      }
    }
    for (const c of this.clientsByKey.values()) {
      if (c.gameId === gameId) {
        uniqueChars.add(canonicalRealmKey(c.charName))
      }
    }
    return uniqueChars.size
  }

  private clearGraceState(entry: ActiveClientEntry): void {
    if (entry.graceTimer !== null) {
      clearTimeout(entry.graceTimer)
      entry.graceTimer = null
    }
    entry.inGrace = false
    entry.disconnectedAt = null
  }

  private buildGamePresenceEvent(
    entry: ActiveClientEntry,
    game: RealmGameRecord | null,
  ): GamePresenceChangeEvent {
    const runtime = this.runtimeByGameId.get(entry.gameId)
    return {
      accountName: entry.accountName,
      charName: entry.charName,
      gameId: entry.gameId,
      gameName: game?.name ?? runtime?.name ?? '',
      // Fail-safe: if game metadata is unavailable, treat as private so game names never leak.
      hasPassword: game !== null ? game.hasPassword : true,
      expansion: game?.expansion ?? true,
      hardcore: game?.hardcore ?? false,
      ladder: game?.ladder ?? false,
      difficulty: game?.difficulty ?? 0,
    }
  }

  private emitPlayerEnteredGame(entry: ActiveClientEntry, game: RealmGameRecord | null): void {
    if (this.onPlayerEnteredGame === undefined) return
    const ev = this.buildGamePresenceEvent(entry, game)
    try {
      this.onPlayerEnteredGame(ev)
    } catch (err) {
      this.logger.warn('game-manager', 'onPlayerEnteredGame callback threw', {
        gameId: entry.gameId,
        charName: entry.charName,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  /**
   * Centralized strictly-once exit hook across all game exit paths.
   *
   * Session Resume (#2200) contract:
   * - Temporary grace-window detach (`handleClientSocketClosed` returning `true`) does NOT call
   *   `emitPlayerLeftGameIfEntered` because the player remains in-game until grace expires or is evicted.
   * - Final grace-timeout / grace-abort / kick / worker-disconnect teardown routes through
   *   `emitPlayerLeftGameIfEntered(entry, preCapturedGame)` strictly once.
   */
  private emitPlayerLeftGameIfEntered(
    entry: ActiveClientEntry,
    preCapturedGame?: RealmGameRecord | null,
  ): void {
    if (!entry.entered) return
    entry.entered = false
    if (this.onPlayerLeftGame === undefined) return
    const game = preCapturedGame ?? this.games.getGameById(entry.gameId)
    const ev = this.buildGamePresenceEvent(entry, game)
    try {
      this.onPlayerLeftGame(ev)
    } catch (err) {
      this.logger.warn('game-manager', 'onPlayerLeftGame callback threw', {
        gameId: entry.gameId,
        charName: entry.charName,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  private removeActiveClientEntry(
    entry: ActiveClientEntry,
    preCapturedGame?: RealmGameRecord | null,
  ): void {
    if (entry.logonTimer !== null) {
      clearTimeout(entry.logonTimer)
      entry.logonTimer = null
    }
    this.clearGraceState(entry)
    const key = makeClientKey(entry.gameId, entry.clientId)
    if (this.clientsByKey.get(key) === entry) {
      this.clientsByKey.delete(key)
    }
    const charKey = canonicalRealmKey(entry.charName)
    if (this.clientByChar.get(charKey) === entry) {
      this.clientByChar.delete(charKey)
    }
    this.emitPlayerLeftGameIfEntered(entry, preCapturedGame)
  }

  private trackLockRelease(promise: Promise<void>): Promise<void> {
    this.inFlightLockReleases.add(promise)
    void promise.finally(() => {
      this.inFlightLockReleases.delete(promise)
    })
    return promise
  }

  private async notifyAdminHoldIfHandedOff(charName: string): Promise<void> {
    const key = canonicalRealmKey(charName)
    const waiters = this.adminHoldWaiters.get(key)
    if (waiters === undefined || waiters.length === 0) return
    const current = await this.storage.locks.getCharLock(charName).catch(() => null)
    if (current === null || current.state !== 'admin_maintenance') return
    const remaining: AdminHoldWaiter[] = []
    for (const w of waiters) {
      if (current.lockToken === w.adminHoldToken) {
        w.resolve(current)
      } else {
        remaining.push(w)
      }
    }
    if (remaining.length === 0) {
      this.adminHoldWaiters.delete(key)
    } else {
      this.adminHoldWaiters.set(key, remaining)
    }
  }

  private async releaseLockByToken(charName: string, lockToken: string): Promise<void> {
    try {
      const deleted = await this.storage.locks.releaseCharLock(charName, lockToken)
      if (!deleted) {
        await this.notifyAdminHoldIfHandedOff(charName)
      }
    } catch (err) {
      if (err instanceof RealmDomainError && err.code === 'LOCK_TOKEN_MISMATCH') {
        await this.notifyAdminHoldIfHandedOff(charName)
        return
      }
      this.logger.error('game-manager', 'Failed to release character lock', {
        charName,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  private releaseClientLockOnce(entry: ActiveClientEntry): Promise<void> {
    if (entry.lockReleasePromise !== null) {
      return entry.lockReleasePromise
    }
    const charKey = canonicalRealmKey(entry.charName)
    const task = this.trackLockRelease(
      (async () => {
        if (entry.lockTransitionPromise !== null) {
          await entry.lockTransitionPromise.catch(() => {})
        }
        // CRITICAL: Never release a character lock while any save (or retry) is still in flight.
        await this.saveCoordinator.waitForChar(entry.charName)
        // CRITICAL (I1): Never release a lock ahead of an active worker crash-recovery .d2s restore.
        const barrier = this.crashRecoveryBarrierByChar.get(charKey)
        if (barrier !== undefined) {
          await barrier.catch(() => {})
        }
        if (entry.lockState === 'released') return
        entry.lockState = 'released'
        await this.releaseLockByToken(entry.charName, entry.lockToken)
      })(),
    )
    entry.lockReleasePromise = task
    return task
  }

  private async loadOwnedCharacter(accountName: string, charName: string) {
    const cleanName = typeof charName === 'string' ? charName.trim() : ''
    if (cleanName.length === 0) {
      throw new RealmDomainError('BAD_REQUEST', 'charName is required', 400)
    }
    const view = await this.characters.getCharacter(cleanName)
    if (view === null) {
      throw new RealmDomainError('CHARACTER_NOT_FOUND', `Character "${cleanName}" not found`, 404)
    }
    if (canonicalRealmKey(view.meta.accountName) !== canonicalRealmKey(accountName)) {
      throw new RealmDomainError(
        'FORBIDDEN',
        `Character "${cleanName}" does not belong to account "${accountName}"`,
        403,
      )
    }
    return view
  }

  /** Creates a new closed-realm game in the directory and instantiates its bridge on the least-loaded shard. */
  async createGame(input: GameCreateRequestInput): Promise<RealmGameRecord> {
    if (this.shuttingDown) {
      throw new RealmDomainError('SERVER_FULL', 'Realm server is shutting down', 503)
    }
    if (this.draining) {
      throw this.makeDrainingError()
    }
    const scheduler = this.requireScheduler()
    const charView = await this.loadOwnedCharacter(input.accountName, input.charName)
    if (this.shuttingDown) {
      throw new RealmDomainError('SERVER_FULL', 'Realm server is shutting down', 503)
    }
    if (this.draining) {
      throw this.makeDrainingError()
    }
    const creator = buildCharDescriptor(
      charView.meta.charName,
      charView.meta.accountName,
      charView.d2sBytes,
      charView.summary,
      charView.meta.playerInfoFileTime,
    )
    const clampedMaxPlayers =
      input.maxPlayers !== undefined && Number.isFinite(input.maxPlayers)
        ? Math.max(1, Math.min(MAX_PLAYERS_PER_GAME, Math.trunc(input.maxPlayers)))
        : MAX_PLAYERS_PER_GAME

    const record = this.games.createGame({
      name: input.name,
      ...(input.password !== undefined ? { password: input.password } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.difficulty !== undefined ? { difficulty: input.difficulty } : {}),
      maxPlayers: clampedMaxPlayers,
      ...(input.levelDiff !== undefined ? { levelDiff: input.levelDiff } : {}),
      creator,
    })

    const gameData = this.allocateGameData()
    let resolveCreateDone!: () => void
    const createDone = new Promise<void>((res) => {
      resolveCreateDone = res
    })
    const createState: InFlightCreateEntry = {
      gameId: record.gameId,
      cancelled: false,
      done: createDone,
    }
    this.inFlightCreateByGameId.set(record.gameId, createState)

    try {
      const assigned = await scheduler.createGame({
        gameId: record.gameId,
        name: record.name,
        ...(input.password !== undefined ? { password: input.password } : {}),
        description: record.description,
        difficulty: record.difficulty,
        expansion: record.expansion,
        hardcore: record.hardcore,
        ladder: record.ladder,
        maxPlayers: record.maxPlayers,
        initSeed: randomNonZeroU32(),
        objectSeed: randomNonZeroU32(),
        gameData,
      })
      if (
        this.shuttingDown ||
        this.draining ||
        createState.cancelled ||
        this.closingGameIds.has(record.gameId) ||
        this.games.getGameById(record.gameId) === null
      ) {
        const rollbackSaveReason: RealmSaveReason = this.shuttingDown
          ? 'shutdown'
          : this.draining
            ? 'drain_close'
            : 'admin_close'
        await scheduler.endGame(record.gameId, rollbackSaveReason).catch(() => false)
        if (this.shuttingDown) {
          throw new RealmDomainError('SERVER_FULL', 'Realm server is shutting down', 503)
        }
        if (this.draining) {
          throw this.makeDrainingError()
        }
        throw new RealmDomainError(
          'GAME_NOT_FOUND',
          `Game "${record.name}" was closed during creation`,
          404,
        )
      }
      this.games.setWorkerId(record.gameId, assigned.workerId)
      this.initialMaxPlayersByGameId.set(record.gameId, record.maxPlayers)
      this.runtimeByGameId.set(record.gameId, {
        gameId: record.gameId,
        name: record.name,
        workerId: assigned.workerId,
        threadId: assigned.threadId,
        createdAt: record.createdAt,
        hasFullDrlg: assigned.hasFullDrlg,
      })
      this.saveCoordinator.recordGameCreated(record.gameId, record.createdAt)
      this.logger.info('game-manager', 'Created realm game', {
        gameId: record.gameId,
        gameName: record.name,
        workerId: assigned.workerId,
        threadId: assigned.threadId,
        difficulty: record.difficulty,
        expansion: record.expansion,
        hardcore: record.hardcore,
        ladder: record.ladder,
        hasFullDrlg: assigned.hasFullDrlg,
      })
      return this.games.getGameById(record.gameId) ?? { ...record, workerId: assigned.workerId }
    } catch (err) {
      this.games.removeGame(record.gameId)
      this.runtimeByGameId.delete(record.gameId)
      this.sandboxGameIds.delete(record.gameId)
      this.confirmedSandboxGameIds.delete(record.gameId)
      this.roomControlQueueByGameId.delete(record.gameId)
      this.initialMaxPlayersByGameId.delete(record.gameId)
      this.pausedGameIds.delete(record.gameId)
      this.saveCoordinator.removeGame(record.gameId)
      throw err
    } finally {
      if (this.inFlightCreateByGameId.get(record.gameId) === createState) {
        this.inFlightCreateByGameId.delete(record.gameId)
      }
      resolveCreateDone()
    }
  }

  /**
   * Validates eligibility, reserves a slot (`<= maxPlayers <= 8`), acquires an exclusive `pending`
   * character lock (`O_CREAT|O_EXCL`), and mints a single-use `/ws/game` join ticket.
   */
  async issueJoinTicket(input: GameJoinRequestInput): Promise<RealmJoinGameTicket> {
    if (this.shuttingDown) {
      throw new RealmDomainError('SERVER_FULL', 'Realm server is shutting down', 503)
    }
    const charView = await this.loadOwnedCharacter(input.accountName, input.charName)
    const descriptor = buildCharDescriptor(
      charView.meta.charName,
      charView.meta.accountName,
      charView.d2sBytes,
      charView.summary,
      charView.meta.playerInfoFileTime,
    )
    const game = this.games.assertCanJoin(input.gameName, {
      ...(input.password !== undefined ? { password: input.password } : {}),
      character: descriptor,
    })
    if (game.locked) {
      throw new RealmDomainError(
        'BAD_REQUEST',
        `Game "${game.name}" is locked by administrator`,
        409,
        { apiCode: 'ROOM_LOCKED' },
      )
    }
    const runtime = this.runtimeByGameId.get(game.gameId)
    if (runtime === undefined || this.closingGameIds.has(game.gameId)) {
      throw new RealmDomainError(
        'GAME_NOT_FOUND',
        this.closingGameIds.has(game.gameId)
          ? `Game "${input.gameName}" is closing`
          : `Game "${input.gameName}" is not active`,
        404,
      )
    }

    // Reserve slot & register in-flight join synchronously BEFORE awaiting lock acquisition (C3).
    const reserved = this.countReservedSlots(game.gameId)
    if (reserved >= game.maxPlayers) {
      throw new RealmDomainError('GAME_FULL', `Game "${game.name}" is full`, 409)
    }
    const lockToken = encodeBytesBase64Url(randomBytes(16))
    const charKey = canonicalRealmKey(charView.meta.charName)
    let resolveDone!: () => void
    const done = new Promise<void>((res) => {
      resolveDone = res
    })
    const inFlight: InFlightJoinEntry = {
      gameId: game.gameId,
      workerId: runtime.workerId,
      charName: charView.meta.charName,
      accountName: charView.meta.accountName,
      lockToken,
      lockAcquired: false,
      cancelled: false,
      done,
      resolveDone,
    }
    let inflightSet = this.inFlightJoinsByChar.get(charKey)
    if (inflightSet === undefined) {
      inflightSet = new Set()
      this.inFlightJoinsByChar.set(charKey, inflightSet)
    }
    inflightSet.add(inFlight)

    const nowMs = Date.now()
    let lockAcquired = false
    try {
      await this.storage.locks.acquireCharLock(charView.meta.charName, {
        accountName: charView.meta.accountName,
        state: 'pending',
        owner: 'game',
        bootId: this.bootId,
        lockToken,
        acquiredAt: nowMs,
        gameId: game.gameId,
        workerId: runtime.workerId,
        expiresAt: nowMs + this.joinTokenTtlMs,
      })
      lockAcquired = true
      inFlight.lockAcquired = true

      // Re-verify post-lock: shutdown, cancellation/kick, ban, pendingAdminHold, and live room (C3).
      const [acctAfter, lockAfter] = await Promise.all([
        this.accounts.getAccount(charView.meta.accountName),
        this.storage.locks.getCharLock(charView.meta.charName),
      ])
      if (this.shuttingDown) {
        throw new RealmDomainError('SERVER_FULL', 'Realm server is shutting down', 503)
      }
      if (acctAfter === null || acctAfter.banned) {
        throw new RealmDomainError('ACCOUNT_BANNED', 'Account is banned', 403)
      }
      if (!this.runtimeByGameId.has(game.gameId) || this.closingGameIds.has(game.gameId)) {
        throw new RealmDomainError(
          'GAME_NOT_FOUND',
          this.closingGameIds.has(game.gameId)
            ? `Game "${game.name}" is closing`
            : `Game "${game.name}" closed`,
          404,
        )
      }
      const dirAfter = this.games.getGameById(game.gameId)
      if (dirAfter === null) {
        throw new RealmDomainError('GAME_NOT_FOUND', `Game "${game.name}" closed`, 404)
      }
      if (dirAfter.locked) {
        throw new RealmDomainError(
          'BAD_REQUEST',
          `Game "${dirAfter.name}" is locked by administrator`,
          409,
          { apiCode: 'ROOM_LOCKED' },
        )
      }
      if (
        inFlight.cancelled ||
        lockAfter === null ||
        lockAfter.lockToken !== lockToken ||
        lockAfter.pendingAdminHold === true ||
        lockAfter.state === 'admin_maintenance'
      ) {
        throw new RealmDomainError(
          'CHARACTER_LOCKED',
          `Character "${charView.meta.charName}" join was cancelled for maintenance`,
          409,
        )
      }

      const ticket = this.sessions.issueGameJoinToken({
        gameId: game.gameId,
        gameName: game.name,
        charName: charView.meta.charName,
        accountName: charView.meta.accountName,
        ttlMs: this.joinTokenTtlMs,
      })
      this.pendingTickets.set(ticket.gameSessionId, {
        gameSessionId: ticket.gameSessionId,
        gameId: game.gameId,
        workerId: runtime.workerId,
        charName: charView.meta.charName,
        accountName: charView.meta.accountName,
        charClass: charView.summary.charClass,
        lockToken,
        expiresAt: ticket.expiresAt,
        consumedOrCancelled: false,
      })

      return {
        gameId: ticket.gameId,
        gameToken: ticket.gameToken,
        gameSessionId: ticket.gameSessionId,
        wsGamePath: '/ws/game',
        expiresAt: ticket.expiresAt,
      }
    } catch (err) {
      if (lockAcquired) {
        await this.releaseLockByToken(charView.meta.charName, lockToken)
      }
      throw err
    } finally {
      inflightSet.delete(inFlight)
      if (inflightSet.size === 0 && this.inFlightJoinsByChar.get(charKey) === inflightSet) {
        this.inFlightJoinsByChar.delete(charKey)
      }
      resolveDone()
    }
  }

  /**
   * Validates `/ws/game` binary `HELLO`, checks `version === 0x0D`, authenticates bearer token,
   * and atomically consumes the single-use join ticket.
   */
  async acceptGameWsHello(
    hello: RealmGameHelloC2s,
    address: string,
  ): Promise<AcceptedGameWsHello> {
    if (this.shuttingDown) {
      throw new RealmDomainError('SERVER_FULL', 'Realm server is shutting down', 503)
    }
    if (hello.version !== REALM_GAME_PROTOCOL_VERSION_113C) {
      throw new RealmDomainError(
        'BAD_REQUEST',
        `Unsupported client version 0x${(hello.version >>> 0).toString(16)} (expected 0x0d)`,
        400,
        { apiCode: 'GAME_VERSION_MISMATCH' },
      )
    }
    const session = await this.sessions.requireSession(hello.sessionToken)
    const account = await this.accounts.getAccount(session.accountName)
    if (account === null) {
      throw new RealmDomainError('UNAUTHENTICATED', 'Account no longer exists', 401)
    }
    if (account.banned) {
      throw new RealmDomainError('ACCOUNT_BANNED', 'Account is banned', 403)
    }

    let ticket: RealmGameJoinToken
    try {
      ticket = this.sessions.consumeGameJoinToken(hello.gameSessionId, {
        gameId: hello.gameId,
        gameToken: hello.gameToken,
        charName: hello.charName,
        accountName: session.accountName,
      })
    } catch (err) {
      // M2: release pending lock immediately when consumeGameJoinToken detects expiration.
      if (err instanceof RealmDomainError && err.code === 'GAME_TICKET_EXPIRED') {
        const expired = this.pendingTickets.get(hello.gameSessionId)
        if (expired !== undefined && !expired.consumedOrCancelled) {
          expired.consumedOrCancelled = true
          this.pendingTickets.delete(hello.gameSessionId)
          await this.releaseLockByToken(expired.charName, expired.lockToken)
        }
      }
      throw err
    }

    const pending = this.pendingTickets.get(ticket.gameSessionId)
    if (pending === undefined || pending.consumedOrCancelled) {
      throw new RealmDomainError('INVALID_GAME_TICKET', 'Join ticket state is no longer valid', 401)
    }
    pending.consumedOrCancelled = true
    this.pendingTickets.delete(ticket.gameSessionId)

    const charKey = canonicalRealmKey(pending.charName)
    const runtime = this.runtimeByGameId.get(ticket.gameId)
    const dir = this.games.getGameById(ticket.gameId)
    if (
      this.shuttingDown ||
      this.closingGameIds.has(ticket.gameId) ||
      runtime === undefined ||
      dir === null
    ) {
      await this.releaseLockByToken(pending.charName, pending.lockToken)
      throw new RealmDomainError(
        this.shuttingDown ? 'SERVER_FULL' : 'GAME_NOT_FOUND',
        this.shuttingDown
          ? 'Realm server is shutting down'
          : this.closingGameIds.has(ticket.gameId)
            ? 'Game is closing'
            : 'Game is no longer active',
        this.shuttingDown ? 503 : 404,
      )
    }
    if (dir.locked) {
      await this.releaseLockByToken(pending.charName, pending.lockToken)
      throw new RealmDomainError(
        'BAD_REQUEST',
        `Game "${dir.name}" is locked by administrator`,
        409,
        { apiCode: 'ROOM_LOCKED' },
      )
    }

    // Count currently attached + accepted-not-yet-attached sockets (pending was just popped above).
    let activeCount = 0
    for (const c of this.clientsByKey.values()) {
      if (c.gameId === ticket.gameId) activeCount++
    }
    for (const acc of this.acceptedJoinsByChar.values()) {
      if (acc.gameId === ticket.gameId && !acc.cancelled) activeCount++
    }
    if (activeCount >= dir.maxPlayers) {
      await this.releaseLockByToken(pending.charName, pending.lockToken)
      throw new RealmDomainError('GAME_FULL', `Game "${dir.name}" is full`, 409)
    }

    const clientId = this.allocateClientId()
    let releasePromise: Promise<void> | null = null
    const acceptedEntry: AcceptedPendingAttachEntry = {
      gameId: ticket.gameId,
      clientId,
      workerId: runtime.workerId,
      charName: pending.charName,
      accountName: pending.accountName,
      lockToken: pending.lockToken,
      cancelled: false,
      releaseLockOnce: () => {
        if (releasePromise !== null) return releasePromise
        if (this.acceptedJoinsByChar.get(charKey) === acceptedEntry) {
          this.acceptedJoinsByChar.delete(charKey)
        }
        releasePromise = this.trackLockRelease(
          (async () => {
            const barrier = this.crashRecoveryBarrierByChar.get(charKey)
            if (barrier !== undefined) await barrier.catch(() => {})
            await this.releaseLockByToken(pending.charName, pending.lockToken)
          })(),
        )
        return releasePromise
      },
    }
    // Synchronously bridge pendingTickets -> acceptedJoinsByChar with ZERO tracking gap (C3).
    this.acceptedJoinsByChar.set(charKey, acceptedEntry)

    return {
      gameId: ticket.gameId,
      clientId,
      workerId: runtime.workerId,
      ticket,
      charClass: pending.charClass,
      address,
      lockToken: pending.lockToken,
      cancelBeforeAttach: async () => {
        acceptedEntry.cancelled = true
        await acceptedEntry.releaseLockOnce()
      },
    }
  }

  /**
   * Attaches a validated `/ws/game` client socket to its worker shard.
   * Caller MUST send binary `HELLO S2C { ok: true, gameId }` BEFORE calling this method so the
   * worker's immediate `[0xAF, 0x01]` greeting arrives strictly after `HELLO S2C`.
   */
  async attachGameClient(accepted: AcceptedGameWsHello, sink: GameClientWsSink): Promise<void> {
    const scheduler = this.requireScheduler()
    const key = makeClientKey(accepted.gameId, accepted.clientId)
    const charKey = canonicalRealmKey(accepted.ticket.charName)
    const pendingAccept = this.acceptedJoinsByChar.get(charKey)
    const pendingMatches =
      pendingAccept !== undefined && pendingAccept.lockToken === accepted.lockToken

    // Race-free pre-map guard: reject BEFORE touching clientsByKey/clientByChar so a cancelled
    // or closing join can never clobber an active entry or be double-counted.
    if (
      this.shuttingDown ||
      this.closingGameIds.has(accepted.gameId) ||
      !this.runtimeByGameId.has(accepted.gameId) ||
      !pendingMatches ||
      pendingAccept.cancelled
    ) {
      if (pendingMatches) {
        this.acceptedJoinsByChar.delete(charKey)
      }
      await accepted.cancelBeforeAttach()
      if (this.shuttingDown) {
        throw new RealmDomainError('SERVER_FULL', 'Realm server is shutting down', 503)
      }
      if (this.closingGameIds.has(accepted.gameId) || !this.runtimeByGameId.has(accepted.gameId)) {
        throw new RealmDomainError(
          'GAME_NOT_FOUND',
          this.closingGameIds.has(accepted.gameId) ? 'Game is closing' : 'Game is no longer active',
          404,
        )
      }
      throw new RealmDomainError('CHARACTER_LOCKED', 'Join cancelled before worker attach', 409)
    }

    this.acceptedJoinsByChar.delete(charKey)

    const entry: ActiveClientEntry = {
      gameId: accepted.gameId,
      clientId: accepted.clientId,
      workerId: accepted.workerId,
      charName: accepted.ticket.charName,
      accountName: accepted.ticket.accountName,
      address: accepted.address,
      charClass: accepted.charClass,
      level: 1,
      areaId: 1,
      rttMs: 0,
      lockToken: accepted.lockToken,
      lockState: 'pending',
      lockTransitionPromise: null,
      lockReleasePromise: null,
      attachedToWorker: false,
      socketClosed: false,
      cancelledBeforeAttach: false,
      attachPromise: null,
      entered: false,
      connectedAt: Date.now(),
      logonTimer: null,
      inGrace: false,
      disconnectedAt: null,
      graceTimer: null,
      disconnecting: false,
      kickInProgressCount: 0,
      sink,
    }
    this.clientsByKey.set(key, entry)
    this.clientByChar.set(charKey, entry)

    const runAttach = async (): Promise<void> => {
      try {
        // Re-check shutdown, closing room, live game, lock state, ban, and pendingAdminHold right before worker attach (C3).
        const [acctNow, lockNow] = await Promise.all([
          this.accounts.getAccount(entry.accountName),
          this.storage.locks.getCharLock(entry.charName),
        ])
        const dirNow = this.games.getGameById(accepted.gameId)
        if (
          this.shuttingDown ||
          this.closingGameIds.has(accepted.gameId) ||
          entry.socketClosed ||
          entry.cancelledBeforeAttach ||
          !this.runtimeByGameId.has(accepted.gameId) ||
          dirNow === null ||
          dirNow.locked ||
          acctNow === null ||
          acctNow.banned ||
          lockNow === null ||
          lockNow.lockToken !== entry.lockToken ||
          lockNow.pendingAdminHold === true ||
          lockNow.state === 'admin_maintenance'
        ) {
          this.removeActiveClientEntry(entry)
          await this.releaseClientLockOnce(entry)
          if (this.shuttingDown) {
            throw new RealmDomainError('SERVER_FULL', 'Realm server is shutting down', 503)
          }
          if (acctNow?.banned) {
            throw new RealmDomainError('ACCOUNT_BANNED', 'Account is banned', 403)
          }
          if (
            this.closingGameIds.has(accepted.gameId) ||
            !this.runtimeByGameId.has(accepted.gameId) ||
            dirNow === null
          ) {
            throw new RealmDomainError(
              'GAME_NOT_FOUND',
              this.closingGameIds.has(accepted.gameId)
                ? 'Game is closing'
                : 'Game is no longer active',
              404,
            )
          }
          if (dirNow.locked) {
            throw new RealmDomainError(
              'BAD_REQUEST',
              `Game "${dirNow.name}" is locked by administrator`,
              409,
              { apiCode: 'ROOM_LOCKED' },
            )
          }
          if (
            lockNow?.pendingAdminHold === true ||
            lockNow?.state === 'admin_maintenance' ||
            entry.cancelledBeforeAttach
          ) {
            throw new RealmDomainError('CHARACTER_LOCKED', 'Character join cancelled for maintenance', 409)
          }
          if (entry.socketClosed) {
            return
          }
          throw new RealmDomainError('GAME_NOT_FOUND', 'Game is no longer active', 404)
        }

        await scheduler.attachClient(accepted.gameId, {
          clientId: accepted.clientId,
          charName: accepted.ticket.charName,
          accountName: accepted.ticket.accountName,
          charClass: accepted.charClass,
          gameToken: accepted.ticket.gameToken,
          playerData: accepted.ticket.playerData,
          address: accepted.address,
        })
        entry.attachedToWorker = true

        // If socket closed or admin cancelled/closed room while attachClient was in flight, tear down now (C1/C2).
        if (
          entry.socketClosed ||
          entry.cancelledBeforeAttach ||
          entry.disconnecting ||
          this.shuttingDown ||
          this.closingGameIds.has(entry.gameId)
        ) {
          this.clearGraceState(entry)
          entry.disconnecting = true
          const sent = scheduler.disconnectClient(entry.gameId, entry.clientId)
          if (!sent) {
            const preCapturedGame = this.games.getGameById(entry.gameId)
            this.games.removePlayer(entry.gameId, entry.charName)
            this.removeActiveClientEntry(entry, preCapturedGame)
            await this.releaseClientLockOnce(entry)
            entry.sink.close(
              1000,
              this.closingReasonByGameId.get(entry.gameId) ?? 'Disconnected from game',
              false,
            )
          }
          return
        }
        if (this.pausedGameIds.has(entry.gameId) || this.sandboxGameIds.has(entry.gameId)) {
          entry.sink.sendControl?.({
            paused: this.pausedGameIds.has(entry.gameId),
            sandbox: this.sandboxGameIds.has(entry.gameId),
          })
        }

        // Start C2S 0x68/0x6B logon timeout strictly AFTER worker attach completes (C1).
        if (!entry.entered && this.clientsByKey.get(key) === entry) {
          entry.logonTimer = setTimeout(() => {
            entry.logonTimer = null
            if (!entry.entered && this.clientsByKey.get(key) === entry) {
              this.logger.warn('game-manager', 'Client timed out before completing C2S 0x68/0x6B logon', {
                gameId: entry.gameId,
                clientId: entry.clientId,
                charName: entry.charName,
              })
              this.clearGraceState(entry)
              entry.disconnecting = true
              sink.close(4001, 'D2GS logon timeout', false)
              const sent = scheduler.disconnectClient(entry.gameId, entry.clientId)
              if (!sent) {
                const preCapturedGame = this.games.getGameById(entry.gameId)
                this.games.removePlayer(entry.gameId, entry.charName)
                this.removeActiveClientEntry(entry, preCapturedGame)
                void this.releaseClientLockOnce(entry)
              }
            }
          }, this.c2sLogonTimeoutMs)
        }
      } catch (err) {
        const preCapturedGame = this.games.getGameById(entry.gameId)
        this.games.removePlayer(entry.gameId, entry.charName)
        this.removeActiveClientEntry(entry, preCapturedGame)
        await this.releaseClientLockOnce(entry)
        throw err
      }
    }

    const p = runAttach()
    entry.attachPromise = p
    await p
  }

  forwardClientC2s(gameId: number, clientId: number, bytes: Uint8Array): void {
    this.scheduler?.sendC2sBytes(gameId, clientId, bytes)
  }

  private hasActiveIngameLock(entry: ActiveClientEntry): boolean {
    return (
      entry.lockState === 'ingame' ||
      (entry.lockState === 'pending' && entry.lockTransitionPromise !== null)
    )
  }

  /**
   * Handles a `/ws/game` socket close for `(gameId, clientId)`.
   * Returns `true` iff the client entered the disconnect grace window (character remains in room
   * and keeps its `ingame` lock until resumed or the grace timer expires).
   */
  handleClientSocketClosed(
    gameId: number,
    clientId: number,
    opts?: { readonly abnormal?: boolean | undefined },
  ): boolean {
    const key = makeClientKey(gameId, clientId)
    const entry = this.clientsByKey.get(key)
    if (entry === undefined) return false
    if (entry.logonTimer !== null) {
      clearTimeout(entry.logonTimer)
      entry.logonTimer = null
    }
    // C1: if attachClient is still in flight, post-attach branch will handle disconnect/unlock.
    if (!entry.attachedToWorker) {
      this.clearGraceState(entry)
      entry.socketClosed = true
      entry.disconnecting = true
      return false
    }

    const canEnterGrace =
      opts?.abnormal === true &&
      this.sessionResumeGraceMs > 0 &&
      !this.shuttingDown &&
      entry.entered &&
      entry.attachedToWorker &&
      !entry.cancelledBeforeAttach &&
      !entry.disconnecting &&
      entry.kickInProgressCount === 0 &&
      this.hasActiveIngameLock(entry) &&
      this.runtimeByGameId.has(gameId) &&
      !this.closingGameIds.has(gameId)

    if (canEnterGrace) {
      if (!entry.inGrace) {
        entry.socketClosed = true
        entry.inGrace = true
        entry.disconnectedAt = Date.now()
        entry.graceTimer = setTimeout(() => {
          this.handleGraceTimeout(entry)
        }, this.sessionResumeGraceMs)
        this.logger.info('game-manager', 'Client entered session resume grace window', {
          gameId,
          clientId,
          charName: entry.charName,
          graceMs: this.sessionResumeGraceMs,
        })
      }
      return true
    }

    this.clearGraceState(entry)
    entry.socketClosed = true
    entry.disconnecting = true
    const sent = this.scheduler?.disconnectClient(gameId, clientId) ?? false
    if (!sent) {
      const preCapturedGame = this.games.getGameById(gameId)
      this.games.removePlayer(gameId, entry.charName)
      this.removeActiveClientEntry(entry, preCapturedGame)
      void this.releaseClientLockOnce(entry)
    }
    return false
  }

  private handleGraceTimeout(entry: ActiveClientEntry): void {
    const key = makeClientKey(entry.gameId, entry.clientId)
    if (
      this.clientsByKey.get(key) !== entry ||
      !entry.inGrace ||
      entry.disconnecting ||
      this.closingGameIds.has(entry.gameId)
    ) {
      return
    }
    this.clearGraceState(entry)
    entry.socketClosed = true
    entry.disconnecting = true
    this.logger.info('game-manager', 'Session resume grace window expired; disconnecting character', {
      gameId: entry.gameId,
      clientId: entry.clientId,
      charName: entry.charName,
    })
    entry.sink.close(4008, 'Session resume grace expired', false)
    const sent = this.scheduler?.disconnectClient(entry.gameId, entry.clientId) ?? false
    if (!sent) {
      const preCapturedGame = this.games.getGameById(entry.gameId)
      this.games.removePlayer(entry.gameId, entry.charName)
      this.removeActiveClientEntry(entry, preCapturedGame)
      void this.releaseClientLockOnce(entry)
    }
  }

  /** Validates bearer `sessionToken` and non-banned account status for `/ws/game` session resume. */
  async authenticateResumeAccount(
    sessionToken: string,
  ): Promise<{ readonly accountName: string }> {
    if (this.shuttingDown) {
      throw new RealmDomainError('SERVER_FULL', 'Realm server is shutting down', 503)
    }
    const session = await this.sessions.requireSession(sessionToken)
    const account = await this.accounts.getAccount(session.accountName)
    if (account === null) {
      throw new RealmDomainError('UNAUTHENTICATED', 'Account no longer exists', 401)
    }
    if (account.banned) {
      throw new RealmDomainError('ACCOUNT_BANNED', 'Account is banned', 403)
    }
    return { accountName: session.accountName }
  }

  /** Synchronously checks whether `(gameId, clientId)` is eligible for `/ws/game` session resume. */
  canResumeClient(gameId: number, clientId: number): boolean {
    if (this.shuttingDown) return false
    if (this.closingGameIds.has(gameId)) return false
    if (!this.runtimeByGameId.has(gameId)) return false
    const entry = this.clientsByKey.get(makeClientKey(gameId, clientId))
    if (entry === undefined) return false
    if (!entry.entered || !entry.attachedToWorker) return false
    if (entry.cancelledBeforeAttach || entry.disconnecting || entry.kickInProgressCount > 0) return false
    if (entry.socketClosed && !entry.inGrace) return false
    if (!this.hasActiveIngameLock(entry)) return false
    return true
  }

  /**
   * Synchronously commits a validated resume, cancels any grace timer, and returns the live
   * authoritative `{ paused, sandbox }` room control state for immediate client reconciliation.
   */
  markClientResumed(
    gameId: number,
    clientId: number,
    address?: string,
  ): { readonly ok: true; readonly paused: boolean; readonly sandbox: boolean } | { readonly ok: false } {
    if (!this.canResumeClient(gameId, clientId)) {
      return { ok: false }
    }
    const entry = this.clientsByKey.get(makeClientKey(gameId, clientId))
    if (entry === undefined) {
      return { ok: false }
    }
    this.clearGraceState(entry)
    entry.socketClosed = false
    if (address !== undefined && address.length > 0) {
      entry.address = address
    }
    this.logger.info('game-manager', 'Resumed game client session', {
      gameId,
      clientId,
      charName: entry.charName,
    })
    return {
      ok: true,
      paused: this.pausedGameIds.has(gameId),
      sandbox: this.sandboxGameIds.has(gameId),
    }
  }

  /**
   * Immediately aborts an active/grace client session (e.g. authenticated `RESUME_BUFFER_OVERFLOW`
   * or invalid future `lastAckSeq`), closes its logical sink, and dispatches worker disconnect +
   * save + lock release so the player can rejoin cleanly from lobby without `409 CHARACTER_LOCKED`.
   */
  abortClientGrace(gameId: number, clientId: number, reason: string, closeCode = 4009): void {
    const key = makeClientKey(gameId, clientId)
    const entry = this.clientsByKey.get(key)
    if (entry === undefined) return
    this.clearGraceState(entry)
    if (entry.logonTimer !== null) {
      clearTimeout(entry.logonTimer)
      entry.logonTimer = null
    }
    if (entry.disconnecting) {
      entry.sink.close(closeCode, reason, false)
      return
    }
    entry.socketClosed = true
    entry.disconnecting = true
    entry.sink.close(closeCode, reason, false)
    const sent = this.scheduler?.disconnectClient(gameId, clientId) ?? false
    if (!sent) {
      const preCapturedGame = this.games.getGameById(gameId)
      this.games.removePlayer(gameId, entry.charName)
      this.removeActiveClientEntry(entry, preCapturedGame)
      void this.releaseClientLockOnce(entry)
    }
  }

  // ─── Worker Event Callbacks ────────────────────────────────────────────────

  handleWorkerS2cBytes(gameId: number, clientId: number, bytes: Uint8Array): void {
    const entry = this.clientsByKey.get(makeClientKey(gameId, clientId))
    if (entry === undefined) return
    entry.sink.sendS2c(bytes)
  }

  handleWorkerClientRejected(
    gameId: number,
    clientId: number,
    charName: string,
    code: string,
    message: string,
  ): void {
    this.logger.warn('game-manager', 'Rejected D2GS client packet', {
      gameId,
      clientId,
      charName,
      code,
      reason: message,
    })
    const entry = this.clientsByKey.get(makeClientKey(gameId, clientId))
    if (entry === undefined) return
    this.clearGraceState(entry)
    entry.disconnecting = true
    entry.sink.close(4002, code, false)
  }

  handleWorkerClientDisconnected(
    gameId: number,
    clientId: number,
    charName: string,
    _accountName: string,
    _leaveGameFired: boolean,
  ): void {
    const key = makeClientKey(gameId, clientId)
    const entry = this.clientsByKey.get(key)
    if (entry === undefined) return
    const preCapturedGame = this.games.getGameById(gameId)
    this.games.removePlayer(gameId, charName)
    entry.disconnecting = true
    const charKey = canonicalRealmKey(charName)
    if (this.clientByChar.get(charKey) === entry) {
      this.clientByChar.delete(charKey)
    }
    this.removeActiveClientEntry(entry, preCapturedGame)
    void this.releaseClientLockOnce(entry)
    const closeReason = this.closingReasonByGameId.get(gameId) ?? 'Disconnected from game'
    entry.sink.close(1000, closeReason, true)
  }

  handleWorkerRealmCallback(workerId: number, payload: WorkerRealmCallbackPayload): void {
    switch (payload.cb) {
      case 'get_char': {
        const key = makeClientKey(payload.gameId, payload.clientId)
        const entry = this.clientsByKey.get(key)
        if (entry === undefined) return
        void this.fulfillGetDatabaseCharacter(entry, payload.playerData)
        break
      }
      case 'save_char': {
        if (this.sandboxGameIds.has(payload.gameId)) {
          this.logger.info('game-manager', 'Suppressed save_char callback for sandboxed game', {
            gameId: payload.gameId,
            charName: payload.charName,
            reason: payload.reason,
          })
          break
        }
        // Synchronously registers in-flight save before any subsequent `leave_game` runs.
        const savePromise = this.saveCoordinator.enqueueSave({
          gameId: payload.gameId,
          charName: payload.charName,
          accountName: payload.accountName,
          d2sBytes: payload.d2sBytes,
          reason: payload.reason,
        })
        const closingSaves = this.closingSavePromisesByGameId.get(payload.gameId)
        if (closingSaves !== undefined) {
          closingSaves.push(savePromise)
        }
        void savePromise.catch(() => {})
        break
      }
      case 'save_unchanged': {
        if (this.runtimeByGameId.has(payload.gameId)) {
          this.saveCoordinator.recordSaveActivity(payload.gameId)
        }
        break
      }
      case 'unlock_char': {
        const entry = this.clientByChar.get(canonicalRealmKey(payload.info.charName))
        if (entry !== undefined && entry.gameId === payload.gameId) {
          void this.releaseClientLockOnce(entry)
        }
        break
      }
      case 'enter_game': {
        const byChar = this.clientByChar.get(canonicalRealmKey(payload.info.charName))
        const entry =
          this.clientsByKey.get(makeClientKey(payload.gameId, payload.clientId)) ??
          (byChar !== undefined && byChar.gameId === payload.gameId ? byChar : undefined)
        if (entry !== undefined) {
          if (entry.logonTimer !== null) {
            clearTimeout(entry.logonTimer)
            entry.logonTimer = null
          }
          const wasEntered = entry.entered
          entry.entered = true
          entry.charClass = payload.info.charClass
          entry.level = payload.info.level
          entry.areaId = payload.areaId
          const validClass = (
            payload.info.charClass >= 0 && payload.info.charClass <= 6 ? payload.info.charClass : 0
          ) as CharClassId
          try {
            this.games.addPlayer(payload.gameId, {
              name: entry.charName,
              accountName: entry.accountName,
              charClass: validClass,
              level: payload.info.level,
            })
          } catch (err) {
            this.logger.warn('game-manager', 'Failed adding entered player to directory', {
              gameId: payload.gameId,
              charName: entry.charName,
              error: err instanceof Error ? err.message : String(err),
            })
          }
          if (!wasEntered) {
            this.emitPlayerEnteredGame(entry, this.games.getGameById(payload.gameId))
          }
          if (entry.lockState === 'pending') {
            const transitionTask = this.storage.locks
              .transitionCharLock(entry.charName, entry.lockToken, {
                state: 'ingame',
                owner: 'game',
                gameId: payload.gameId,
                workerId,
              })
              .then(() => {
                if (entry.lockState === 'pending') {
                  entry.lockState = 'ingame'
                }
                if (entry.lockTransitionPromise === transitionTask) {
                  entry.lockTransitionPromise = null
                }
              })
              .catch((err: unknown) => {
                if (entry.lockTransitionPromise === transitionTask) {
                  entry.lockTransitionPromise = null
                }
                if (entry.lockState === 'released' || entry.disconnecting) {
                  this.clearGraceState(entry)
                  return
                }
                this.logger.error('game-manager', 'Failed to transition character lock to ingame; kicking client', {
                  gameId: payload.gameId,
                  workerId,
                  charName: entry.charName,
                  error: err instanceof Error ? err.message : String(err),
                })
                this.clearGraceState(entry)
                entry.socketClosed = true
                entry.disconnecting = true
                entry.sink.close(1011, 'Character lock transition failed', false)
                const sched = this.scheduler
                if (sched !== null) {
                  void sched
                    .kickClient(payload.gameId, entry.clientId)
                    .then((kicked) => {
                      if (
                        !kicked &&
                        this.clientsByKey.get(makeClientKey(payload.gameId, entry.clientId)) === entry
                      ) {
                        const preCapturedGame = this.games.getGameById(payload.gameId)
                        this.games.removePlayer(payload.gameId, entry.charName)
                        this.removeActiveClientEntry(entry, preCapturedGame)
                        void this.releaseClientLockOnce(entry)
                      }
                    })
                    .catch(() => {
                      const gameGone =
                        !this.runtimeByGameId.has(payload.gameId) ||
                        sched.getWorkerIdForGame(payload.gameId) === undefined
                      if (
                        gameGone &&
                        this.clientsByKey.get(makeClientKey(payload.gameId, entry.clientId)) === entry
                      ) {
                        const preCapturedGame = this.games.getGameById(payload.gameId)
                        this.games.removePlayer(payload.gameId, entry.charName)
                        this.removeActiveClientEntry(entry, preCapturedGame)
                        void this.releaseClientLockOnce(entry)
                      }
                    })
                } else {
                  const preCapturedGame = this.games.getGameById(payload.gameId)
                  this.games.removePlayer(payload.gameId, entry.charName)
                  this.removeActiveClientEntry(entry, preCapturedGame)
                  void this.releaseClientLockOnce(entry)
                }
              })
            entry.lockTransitionPromise = transitionTask
          }
        }
        break
      }
      case 'leave_game': {
        const byChar = this.clientByChar.get(canonicalRealmKey(payload.info.charName))
        const entry =
          this.clientsByKey.get(makeClientKey(payload.gameId, payload.info.clientId)) ??
          (byChar !== undefined && byChar.gameId === payload.gameId ? byChar : undefined)
        const preCapturedGame = this.games.getGameById(payload.gameId)
        const removeName = entry?.charName ?? payload.info.charName
        this.games.removePlayer(payload.gameId, removeName)
        if (entry !== undefined) {
          this.clearGraceState(entry)
          entry.disconnecting = true
          if (entry.logonTimer !== null) {
            clearTimeout(entry.logonTimer)
            entry.logonTimer = null
          }
          this.emitPlayerLeftGameIfEntered(entry, preCapturedGame)
          void this.releaseClientLockOnce(entry)
        }
        break
      }
      case 'update_ladder': {
        if (this.sandboxGameIds.has(payload.gameId)) {
          this.logger.info('game-manager', 'Suppressed update_ladder callback for sandboxed game', {
            gameId: payload.gameId,
            charName: payload.info.charName,
          })
          break
        }
        void this.ladder.updateFromKernel(payload.info).catch((err: unknown) => {
          this.logger.error('game-manager', 'Failed to update ladder from kernel callback', {
            gameId: payload.gameId,
            charName: payload.info.charName,
            error: err instanceof Error ? err.message : String(err),
          })
        })
        break
      }
      case 'level_up': {
        const entry = this.clientByChar.get(canonicalRealmKey(payload.info.charName))
        if (entry !== undefined && entry.gameId === payload.gameId) {
          entry.level = payload.info.level
        }
        this.games.updatePlayerLevel(payload.gameId, payload.info.charName, payload.info.level)
        break
      }
    }
  }

  private async fulfillGetDatabaseCharacter(
    entry: ActiveClientEntry,
    playerData: number,
  ): Promise<void> {
    const key = makeClientKey(entry.gameId, entry.clientId)
    try {
      await this.saveCoordinator.waitForChar(entry.charName)
      if (this.clientsByKey.get(key) !== entry) return
      const rec = await this.storage.characters.get(entry.charName)
      if (this.clientsByKey.get(key) !== entry) return
      if (rec === null) {
        this.scheduler?.deliverCharacter(entry.gameId, entry.clientId, playerData, { lo: 0, hi: 0 }, null)
        return
      }
      entry.level = rec.meta.summary.level
      entry.charClass = rec.meta.summary.charClass
      this.scheduler?.deliverCharacter(
        entry.gameId,
        entry.clientId,
        playerData,
        rec.meta.playerInfoFileTime,
        rec.d2sBytes,
      )
    } catch (err) {
      this.logger.error('game-manager', 'Failed to load character save for getDatabaseCharacter', {
        gameId: entry.gameId,
        clientId: entry.clientId,
        charName: entry.charName,
        error: err instanceof Error ? err.message : String(err),
      })
      if (this.clientsByKey.get(key) === entry) {
        this.scheduler?.deliverCharacter(entry.gameId, entry.clientId, playerData, { lo: 0, hi: 0 }, null)
      }
    }
  }

  handleWorkerGameClosed(
    workerId: number,
    gameId: number,
    info: D2gsRealmCloseGameInfo113c,
  ): void {
    const meta = this.runtimeByGameId.get(gameId)
    const preCapturedGame = this.games.getGameById(gameId)
    this.runtimeByGameId.delete(gameId)
    this.sandboxGameIds.delete(gameId)
    this.confirmedSandboxGameIds.delete(gameId)
    this.roomControlQueueByGameId.delete(gameId)
    this.initialMaxPlayersByGameId.delete(gameId)
    this.pausedGameIds.delete(gameId)
    this.saveCoordinator.removeGame(gameId)
    this.games.removeGame(gameId)

    // Cancel any in-flight, accepted-not-yet-attached, and pending joins pointing to the closed game (C3).
    for (const set of this.inFlightJoinsByChar.values()) {
      for (const inf of set) {
        if (inf.gameId === gameId) inf.cancelled = true
      }
    }
    for (const acc of Array.from(this.acceptedJoinsByChar.values())) {
      if (acc.gameId !== gameId) continue
      acc.cancelled = true
      void this.trackLockRelease(acc.releaseLockOnce())
    }
    for (const [sid, pending] of Array.from(this.pendingTickets.entries())) {
      if (pending.gameId !== gameId) continue
      pending.consumedOrCancelled = true
      this.pendingTickets.delete(sid)
      this.sessions.revokeGameJoinToken(sid)
      void this.trackLockRelease(this.releaseLockByToken(pending.charName, pending.lockToken))
    }

    // Release any lingering attached client entries.
    const closeReason = this.closingReasonByGameId.get(gameId) ?? 'Game closed'
    for (const [, entry] of Array.from(this.clientsByKey.entries())) {
      if (entry.gameId !== gameId) continue
      entry.disconnecting = true
      this.removeActiveClientEntry(entry, preCapturedGame)
      void this.releaseClientLockOnce(entry)
      entry.sink.close(1000, closeReason, true)
    }

    this.logger.info('game-manager', 'Closed realm game', {
      gameId,
      gameName: meta?.name,
      workerId,
      totalEnter: info.totalEnter,
      lifeSeconds: info.lifeSeconds,
    })
  }

  /**
   * Recovers cleanly from an unexpected worker shard crash (SPEC.md §6.2):
   * 1. Closes all `/ws/game` sockets for that worker's games with `1011`.
   * 2. Removes those games from `GameDirectoryService` and revokes pending tickets.
   * 3. For every affected character lock owned by `workerId`, awaits in-flight save, verifies
   *    live `.d2s` integrity (restoring latest valid backup if corrupt), and releases the lock.
   */
  async handleWorkerCrash(event: WorkerCrashEvent): Promise<void> {
    const affectedGameSet = new Set<number>(event.affectedGameIds)
    for (const [gid, meta] of this.runtimeByGameId.entries()) {
      if (meta.workerId === event.workerId) affectedGameSet.add(gid)
    }
    for (const rec of this.games.listGameRecords()) {
      if (rec.workerId === event.workerId) affectedGameSet.add(rec.gameId)
    }

    const locksToRecover = new Map<
      string,
      {
        readonly charName: string
        readonly lockToken: string
        readonly transitionPromise: Promise<void> | null
        readonly entry?: ActiveClientEntry | undefined
      }
    >()

    // I1: Create a crash-recovery barrier synchronously BEFORE any await so concurrent
    // `releaseClientLockOnce()` calls wait for `.d2s` verification/restore and never race-delete locks.
    let resolveBarrier!: () => void
    const barrierPromise = new Promise<void>((res) => {
      resolveBarrier = res
    })
    const barrierChars = new Set<string>()
    const registerBarrier = (charKey: string): void => {
      const existing = this.crashRecoveryBarrierByChar.get(charKey)
      if (existing !== undefined) {
        this.crashRecoveryBarrierByChar.set(
          charKey,
          Promise.allSettled([existing, barrierPromise]).then(() => {}),
        )
      } else {
        this.crashRecoveryBarrierByChar.set(charKey, barrierPromise)
      }
      barrierChars.add(charKey)
    }

    try {
      // Capture game metadata BEFORE removing games so presence leave notices preserve hasPassword.
      const preCapturedGames = new Map<number, RealmGameRecord | null>()
      for (const gid of affectedGameSet) {
        preCapturedGames.set(gid, this.games.getGameById(gid))
      }
      const crashedEntries: ActiveClientEntry[] = []

      // 1. Close all bound /ws/game sockets with 1011, mark lockState released synchronously, and clear maps.
      for (const [ckey, entry] of Array.from(this.clientsByKey.entries())) {
        if (entry.workerId !== event.workerId && !affectedGameSet.has(entry.gameId)) continue
        if (entry.logonTimer !== null) {
          clearTimeout(entry.logonTimer)
          entry.logonTimer = null
        }
        this.clearGraceState(entry)
        entry.disconnecting = true
        entry.cancelledBeforeAttach = true
        // Prevent any in-flight releaseClientLockOnce from deleting the lock before backup restore.
        entry.lockState = 'released'
        this.clientsByKey.delete(ckey)
        const charKey = canonicalRealmKey(entry.charName)
        if (this.clientByChar.get(charKey) === entry) {
          this.clientByChar.delete(charKey)
        }
        crashedEntries.push(entry)
        registerBarrier(charKey)
        locksToRecover.set(charKey, {
          charName: entry.charName,
          lockToken: entry.lockToken,
          transitionPromise: entry.lockTransitionPromise,
          entry,
        })
        // Close with RFC 6455 1011 Internal Error directly (no app-level CLOSE frame).
        entry.sink.close(1011, 'Game worker crashed', false)
      }

      // 2. Cancel unconsumed pending join tickets, accepted-not-yet-attached, and in-flight joins.
      for (const [charKey, acc] of Array.from(this.acceptedJoinsByChar.entries())) {
        if (acc.workerId !== event.workerId && !affectedGameSet.has(acc.gameId)) continue
        acc.cancelled = true
        this.acceptedJoinsByChar.delete(charKey)
        registerBarrier(charKey)
        if (!locksToRecover.has(charKey)) {
          locksToRecover.set(charKey, {
            charName: acc.charName,
            lockToken: acc.lockToken,
            transitionPromise: null,
          })
        }
      }
      for (const [charKey, set] of this.inFlightJoinsByChar.entries()) {
        for (const inf of set) {
          if (inf.workerId === event.workerId || affectedGameSet.has(inf.gameId)) {
            inf.cancelled = true
            registerBarrier(charKey)
          }
        }
      }
      for (const [sid, pending] of Array.from(this.pendingTickets.entries())) {
        if (pending.workerId !== event.workerId && !affectedGameSet.has(pending.gameId)) continue
        pending.consumedOrCancelled = true
        this.pendingTickets.delete(sid)
        this.sessions.revokeGameJoinToken(sid)
        const charKey = canonicalRealmKey(pending.charName)
        registerBarrier(charKey)
        if (!locksToRecover.has(charKey)) {
          locksToRecover.set(charKey, {
            charName: pending.charName,
            lockToken: pending.lockToken,
            transitionPromise: null,
          })
        }
      }

      // 3. Remove affected games from directory and runtime tracking.
      for (const gid of affectedGameSet) {
        this.runtimeByGameId.delete(gid)
        this.sandboxGameIds.delete(gid)
        this.confirmedSandboxGameIds.delete(gid)
        this.roomControlQueueByGameId.delete(gid)
        this.initialMaxPlayersByGameId.delete(gid)
        this.pausedGameIds.delete(gid)
        this.saveCoordinator.removeGame(gid)
        this.games.removeGame(gid)
      }
      for (const entry of crashedEntries) {
        this.emitPlayerLeftGameIfEntered(entry, preCapturedGames.get(entry.gameId) ?? null)
      }

      // 4. Also scan persistent locks for any lock owned by `event.workerId` under current `bootId`.
      try {
        const persistedLocks = await this.storage.locks.listLocks()
        for (const lock of persistedLocks) {
          if (lock.bootId !== this.bootId) continue
          if (lock.state === 'admin_maintenance') continue
          if (
            lock.workerId === event.workerId ||
            (lock.gameId !== undefined && affectedGameSet.has(lock.gameId))
          ) {
            const charKey = canonicalRealmKey(lock.charName)
            registerBarrier(charKey)
            if (!locksToRecover.has(charKey)) {
              locksToRecover.set(charKey, {
                charName: lock.charName,
                lockToken: lock.lockToken,
                transitionPromise: null,
              })
            }
          }
        }
      } catch (err) {
        this.logger.error('game-manager', 'Failed to enumerate persistent locks during crash recovery', {
          workerId: event.workerId,
          error: err instanceof Error ? err.message : String(err),
        })
      }

      // 5. Verify/restore live .d2s integrity and release every recovered character lock.
      const recoveredChars: string[] = []
      const restoredBackups: Array<{ readonly charName: string; readonly backupId: string }> = []
      const nowMs = Date.now()
      for (const item of locksToRecover.values()) {
        if (item.transitionPromise !== null) {
          await item.transitionPromise.catch(() => {})
        }
        await this.saveCoordinator.waitForChar(item.charName)
        const check = await this.verifyOrRestoreCharacterD2s(item.charName, nowMs)
        if (!check.d2sValid) {
          if (check.restoredBackupId !== undefined) {
            restoredBackups.push({ charName: item.charName, backupId: check.restoredBackupId })
            this.logger.error('game-manager', 'Restored corrupt live .d2s from backup after worker crash', {
              alert: 'CORRUPT_SAVE_RESTORED',
              workerId: event.workerId,
              charName: item.charName,
              restoredBackupId: check.restoredBackupId,
            })
          } else {
            this.logger.error('game-manager', 'Corrupt live .d2s detected after worker crash with no valid backup', {
              alert: 'CORRUPT_SAVE_NO_BACKUP',
              workerId: event.workerId,
              charName: item.charName,
            })
          }
        }
        await this.releaseLockByToken(item.charName, item.lockToken)
        recoveredChars.push(item.charName)
      }

      this.logger.error('game-manager', 'Completed worker crash recovery', {
        alert: 'WORKER_CRASH_RECOVERED',
        workerId: event.workerId,
        threadId: event.threadId,
        exitCode: event.exitCode,
        affectedGameIds: Array.from(affectedGameSet),
        recoveredChars,
        restoredBackups,
      })
    } finally {
      for (const charKey of barrierChars) {
        if (this.crashRecoveryBarrierByChar.get(charKey) === barrierPromise) {
          this.crashRecoveryBarrierByChar.delete(charKey)
        }
      }
      resolveBarrier()
    }
  }

  private async verifyOrRestoreCharacterD2s(
    charName: string,
    nowMs: number,
  ): Promise<{ readonly d2sValid: boolean; readonly restoredBackupId?: string | undefined }> {
    if (hasSafeKeyVerifier(this.storage.characters)) {
      const safeKey = encodeSafeStorageKey(canonicalRealmKey(charName))
      return await this.storage.characters.verifyOrRestoreLatestBackupBySafeKey(safeKey, charName, nowMs)
    }
    let liveMissing = false
    try {
      const rec = await this.storage.characters.get(charName)
      if (rec === null) {
        liveMissing = true
      } else {
        validateRealmD2sBytes(rec.d2sBytes)
        return { d2sValid: true }
      }
    } catch {
      // Live save read failed or bytes are corrupt; do NOT treat as missing!
      liveMissing = false
    }
    const backups = await this.storage.characters.listBackups(charName).catch(() => [])
    for (const b of backups) {
      try {
        await this.storage.characters.restoreBackup(charName, b.versionId, nowMs)
        return { d2sValid: false, restoredBackupId: b.versionId }
      } catch {
        // Try next older backup.
      }
    }
    return { d2sValid: liveMissing && backups.length === 0 }
  }

  // ─── Periodic Maintenance & Shutdown ───────────────────────────────────────

  /** Sweeps expired pending join tickets/locks, prunes expired sessions, and triggers due periodic saves. */
  async runMaintenanceSweep(nowMs = Date.now()): Promise<{
    readonly expiredPendingTickets: number
    readonly prunedSessions: number
    readonly periodicSaveGames: number
  }> {
    let expiredPendingTickets = 0
    for (const [sid, pending] of Array.from(this.pendingTickets.entries())) {
      if (nowMs >= pending.expiresAt) {
        pending.consumedOrCancelled = true
        this.pendingTickets.delete(sid)
        this.sessions.revokeGameJoinToken(sid)
        await this.releaseLockByToken(pending.charName, pending.lockToken)
        expiredPendingTickets++
      }
    }

    const pruned = await this.sessions.pruneExpired()

    let periodicSaveGames = 0
    if (!this.shuttingDown && this.scheduler !== null) {
      const due = this.saveCoordinator.getGamesDueForPeriodicSave(nowMs, (gid) => {
        if (this.sandboxGameIds.has(gid) || this.closingGameIds.has(gid)) return false
        const g = this.games.getGameById(gid)
        return g !== null && g.players.length > 0
      })
      for (const gid of due) {
        this.saveCoordinator.recordSaveActivity(gid, nowMs)
        periodicSaveGames++
        void this.scheduler.saveAllPlayers(gid).catch((err: unknown) => {
          this.logger.warn('game-manager', 'Periodic saveAllPlayers failed', {
            gameId: gid,
            error: err instanceof Error ? err.message : String(err),
          })
        })
      }
    }

    return {
      expiredPendingTickets,
      prunedSessions: pruned.sessions,
      periodicSaveGames,
    }
  }

  /** Ends every active game across all shards (triggering final saves + S2C B0/06 + LeaveGame/CloseGame). */
  async shutdownAllGames(timeoutMs?: number): Promise<void> {
    this.shuttingDown = true
    const deadlineMs = timeoutMs !== undefined ? Date.now() + Math.max(0, timeoutMs) : undefined
    // Cancel all in-flight, accepted-not-yet-attached, and pending join tickets first (C3).
    for (const set of this.inFlightJoinsByChar.values()) {
      for (const inf of set) {
        inf.cancelled = true
      }
    }
    for (const acc of Array.from(this.acceptedJoinsByChar.values())) {
      acc.cancelled = true
      void acc.releaseLockOnce()
    }
    for (const [sid, pending] of Array.from(this.pendingTickets.entries())) {
      pending.consumedOrCancelled = true
      this.pendingTickets.delete(sid)
      this.sessions.revokeGameJoinToken(sid)
      void this.trackLockRelease(this.releaseLockByToken(pending.charName, pending.lockToken))
    }
    for (const entry of this.clientsByKey.values()) {
      this.clearGraceState(entry)
      entry.disconnecting = true
      if (!entry.attachedToWorker) {
        entry.cancelledBeforeAttach = true
      }
    }
    for (const ic of this.inFlightCreateByGameId.values()) {
      ic.cancelled = true
    }
    if (this.scheduler !== null) {
      await this.scheduler.endAllGames()
    }
    if (this.inFlightCloseByGameId.size > 0) {
      const pendingCloses = Promise.allSettled(Array.from(this.inFlightCloseByGameId.values()))
      if (deadlineMs !== undefined) {
        await this.awaitBounded(pendingCloses, deadlineMs)
      } else {
        await pendingCloses
      }
    }
    if (this.inFlightCreateByGameId.size > 0) {
      const pendingCreates = Promise.allSettled(
        Array.from(this.inFlightCreateByGameId.values()).map((c) => c.done),
      )
      if (deadlineMs !== undefined) {
        await this.awaitBounded(pendingCreates, deadlineMs)
      } else {
        await pendingCreates
      }
    }
  }

  private async awaitBounded(promise: Promise<unknown>, deadlineMs: number): Promise<boolean> {
    const remainingMs = Math.max(0, deadlineMs - Date.now())
    if (remainingMs === 0) return false
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      return await Promise.race<boolean>([
        promise.then(() => true, () => true),
        new Promise<boolean>((resolvePromise) => {
          timer = setTimeout(() => resolvePromise(false), remainingMs)
        }),
      ])
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  /**
   * Boundedly awaits completed lock releases and cleans up remaining game locks for this bootId.
   * CRITICAL (C6): NEVER blocks past `timeoutMs` and NEVER releases a character lock whose save
   * is still in flight (leaving it on disk so next-boot `recoverStaleLocks` verifies/restores `.d2s`).
   */
  async releaseAllOwnedLocks(timeoutMs = 5_000): Promise<void> {
    const deadlineMs = Date.now() + Math.max(0, timeoutMs)

    // Reject any pending admin hold waiters on shutdown.
    for (const waiters of this.adminHoldWaiters.values()) {
      for (const w of waiters) {
        w.reject(new Error('Realm server is shutting down'))
      }
    }
    this.adminHoldWaiters.clear()

    // Wait boundedly for any in-flight join / lock-release tasks.
    const inFlightJoinPromises: Promise<void>[] = []
    for (const set of this.inFlightJoinsByChar.values()) {
      for (const inf of set) {
        inf.cancelled = true
        inFlightJoinPromises.push(inf.done)
      }
    }
    if (inFlightJoinPromises.length > 0) {
      await this.awaitBounded(Promise.allSettled(inFlightJoinPromises), deadlineMs)
    }
    for (const acc of Array.from(this.acceptedJoinsByChar.values())) {
      acc.cancelled = true
      await this.awaitBounded(acc.releaseLockOnce(), deadlineMs)
    }

    while (this.inFlightLockReleases.size > 0) {
      const done = await this.awaitBounded(
        Promise.allSettled(Array.from(this.inFlightLockReleases)),
        deadlineMs,
      )
      if (!done) break
    }

    // Close lingering active client sockets; release locks ONLY for chars with no in-flight save!
    for (const entry of Array.from(this.clientsByKey.values())) {
      if (entry.logonTimer !== null) {
        clearTimeout(entry.logonTimer)
        entry.logonTimer = null
      }
      this.clearGraceState(entry)
      entry.disconnecting = true
      entry.sink.close(1001, 'Server shutting down', false)
      if (this.saveCoordinator.hasInFlightForChar(entry.charName)) {
        this.logger.warn(
          'game-manager',
          'Preserving character lock on shutdown due to un-drained save (next boot will recover)',
          { charName: entry.charName, gameId: entry.gameId },
        )
        continue
      }
      await this.awaitBounded(this.releaseClientLockOnce(entry), deadlineMs)
    }
    this.clientsByKey.clear()
    this.clientByChar.clear()

    // Safety sweep: release remaining pending/ingame locks owned by this bootId ONLY when drained.
    try {
      const remaining = await this.storage.locks.listLocks()
      for (const lock of remaining) {
        if (lock.bootId !== this.bootId || lock.state === 'admin_maintenance') continue
        if (this.saveCoordinator.hasInFlightForChar(lock.charName)) {
          this.logger.warn(
            'game-manager',
            'Preserving persisted lock on shutdown because save is still in flight',
            { charName: lock.charName, gameId: lock.gameId },
          )
          continue
        }
        await this.awaitBounded(this.releaseLockByToken(lock.charName, lock.lockToken), deadlineMs)
      }
    } catch (err) {
      this.logger.warn('game-manager', 'Failed final lock cleanup sweep during shutdown', {
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  // ─── Phase 6 Admin API Hooks ───────────────────────────────────────────────

  listRooms(nowMs = Date.now()): readonly AdminRoomSummary[] {
    const statsByWorker = new Map<number, WorkerStatsSnapshot>()
    if (this.scheduler !== null) {
      for (const s of this.scheduler.getWorkerStats()) {
        statsByWorker.set(s.workerId, s)
      }
    }
    const records = this.games.listGameRecords()
    return records.map((rec) => {
      const meta = this.runtimeByGameId.get(rec.gameId)
      const workerId = meta?.workerId ?? rec.workerId ?? 0
      const wStats = statsByWorker.get(workerId)
      const gStats = wStats?.games.find((g) => g.gameId === rec.gameId)
      let pendingCount = 0
      for (const p of this.pendingTickets.values()) {
        if (p.gameId === rec.gameId && !p.consumedOrCancelled) pendingCount++
      }
      return {
        gameId: rec.gameId,
        name: rec.name,
        description: rec.description,
        hasPassword: rec.hasPassword,
        difficulty: rec.difficulty,
        expansion: rec.expansion,
        hardcore: rec.hardcore,
        ladder: rec.ladder,
        maxPlayers: rec.maxPlayers,
        playerCount: rec.players.length,
        pendingCount,
        uptimeSec: Math.max(0, Math.floor((nowMs - rec.createdAt) / 1000)),
        workerId,
        threadId: meta?.threadId ?? wStats?.threadId ?? 0,
        hasFullDrlg: meta?.hasFullDrlg ?? false,
        tickAvgMs: wStats?.histogram.avgMs ?? 0,
        tickP99Ms: wStats?.histogram.p99Ms ?? 0,
        sandbox: this.sandboxGameIds.has(rec.gameId) || gStats?.sandbox === true,
        paused: this.pausedGameIds.has(rec.gameId) || gStats?.paused === true,
        locked: rec.locked,
        activeModifierCount: gStats?.activeModifierCount ?? 0,
        createdAt: rec.createdAt,
      }
    })
  }

  async getRoomDetail(gameId: number): Promise<AdminRoomDetail | null> {
    const rec = this.games.getGameById(gameId)
    if (rec === null) return null
    const meta = this.runtimeByGameId.get(gameId)
    const workerId = meta?.workerId ?? rec.workerId ?? 0
    const allStats =
      this.scheduler !== null ? await this.scheduler.refreshWorkerStats(1_500, workerId) : []
    const wStats = allStats.find((s) => s.workerId === workerId)
    const gStats = wStats?.games.find((g) => g.gameId === gameId)

    const liveByClient = new Map<number, { readonly areaId: number; readonly rttMs: number; readonly level: number }>()
    if (gStats !== undefined) {
      for (const p of gStats.players) {
        liveByClient.set(p.clientId, { areaId: p.areaId, rttMs: p.rttMs, level: p.level })
      }
    }

    const players: AdminRoomPlayerView[] = []
    for (const c of this.clientsByKey.values()) {
      if (c.gameId !== gameId) continue
      const live = liveByClient.get(c.clientId)
      players.push({
        clientId: c.clientId,
        charName: c.charName,
        accountName: c.accountName,
        charClass: c.charClass,
        level: live?.level ?? c.level,
        areaId: live?.areaId ?? c.areaId,
        rttMs: live?.rttMs ?? c.rttMs,
        entered: c.entered,
        connectedAt: c.connectedAt,
        inGrace: c.inGrace,
        disconnectedAt: c.disconnectedAt,
      })
    }

    let pendingCount = 0
    for (const p of this.pendingTickets.values()) {
      if (p.gameId === gameId && !p.consumedOrCancelled) pendingCount++
    }

    const initialMaxPlayers = this.initialMaxPlayersByGameId.get(gameId) ?? rec.maxPlayers
    const fallbackControls: RoomControlSnapshot = {
      sandbox: this.sandboxGameIds.has(gameId) || gStats?.sandbox === true,
      sandboxEnabledAtMs: null,
      paused: this.pausedGameIds.has(gameId) || gStats?.paused === true,
      locked: rec.locked,
      maxPlayers: rec.maxPlayers,
      initialMaxPlayers,
      slowMo: gStats?.slowMo === true,
      keepEmptyAlive: false,
      emptyExtendedUntilMs: null,
      active: {},
      supportedControlIds: [],
    }
    let controls = fallbackControls
    let controlsFromWorker = false
    if (this.scheduler !== null) {
      try {
        controls = await this.scheduler.getRoomControls(gameId)
        controlsFromWorker = true
      } catch {
        controls = fallbackControls
      }
    }
    if (controlsFromWorker) {
      this.handleWorkerRoomControlState(
        gameId,
        controls.paused,
        controls.sandbox,
        controls.locked,
        controls.maxPlayers,
        controls.slowMo,
      )
    }

    return {
      gameId: rec.gameId,
      name: rec.name,
      description: rec.description,
      hasPassword: rec.hasPassword,
      difficulty: rec.difficulty,
      expansion: rec.expansion,
      hardcore: rec.hardcore,
      ladder: rec.ladder,
      maxPlayers: controls.maxPlayers,
      playerCount: rec.players.length,
      pendingCount,
      uptimeSec: Math.max(0, Math.floor((Date.now() - rec.createdAt) / 1000)),
      workerId,
      threadId: meta?.threadId ?? wStats?.threadId ?? 0,
      hasFullDrlg: meta?.hasFullDrlg ?? gStats?.hasFullDrlg ?? false,
      tickAvgMs: wStats?.histogram.avgMs ?? 0,
      tickP99Ms: wStats?.histogram.p99Ms ?? 0,
      sandbox: controls.sandbox,
      paused: controls.paused,
      locked: controls.locked,
      activeModifierCount: Object.keys(controls.active).length,
      createdAt: rec.createdAt,
      frame: gStats?.frame ?? 0,
      controls,
      players,
    }
  }

  listOnlinePlayers(): readonly AdminOnlinePlayerView[] {
    const out: AdminOnlinePlayerView[] = []
    for (const c of this.clientsByKey.values()) {
      const meta = this.runtimeByGameId.get(c.gameId)
      out.push({
        gameId: c.gameId,
        gameName: meta?.name ?? '',
        workerId: c.workerId,
        clientId: c.clientId,
        charName: c.charName,
        accountName: c.accountName,
        charClass: c.charClass,
        level: c.level,
        areaId: c.areaId,
        rttMs: c.rttMs,
        entered: c.entered,
        connectedAt: c.connectedAt,
        inGrace: c.inGrace,
        disconnectedAt: c.disconnectedAt,
      })
    }
    return out
  }

  /**
   * Kicks an active character (saving BEFORE removing via kernel `kickClient`) and awaits save +
   * lock release. Also cancels any accepted-not-yet-attached, pending, or in-flight join.
   * CRITICAL (C2): NEVER swallows `kickClient` RPC failures/timeouts on a live worker to release
   * the lock — propagates the error to prevent split-brain lock handoff!
   */
  async kickPlayer(charName: string, reason = 'Kicked by administrator'): Promise<boolean> {
    const charKey = canonicalRealmKey(charName)
    let kickedAny = false

    // 1. Cancel any in-flight issueJoinTicket() for this character and wait for it to finish/release.
    const inflightSet = this.inFlightJoinsByChar.get(charKey)
    if (inflightSet !== undefined && inflightSet.size > 0) {
      const snapshot = Array.from(inflightSet)
      for (const inf of snapshot) {
        inf.cancelled = true
      }
      await Promise.allSettled(snapshot.map((inf) => inf.done))
      kickedAny = true
    }

    // 2. Cancel any accepted-not-yet-attached HELLO handshake for this character.
    const accepted = this.acceptedJoinsByChar.get(charKey)
    if (accepted !== undefined) {
      accepted.cancelled = true
      await accepted.releaseLockOnce()
      kickedAny = true
    }

    // 3. Cancel any unconsumed pending join ticket for this character.
    for (const [sid, pending] of Array.from(this.pendingTickets.entries())) {
      if (canonicalRealmKey(pending.charName) !== charKey) continue
      pending.consumedOrCancelled = true
      this.pendingTickets.delete(sid)
      this.sessions.revokeGameJoinToken(sid)
      await this.releaseLockByToken(pending.charName, pending.lockToken)
      kickedAny = true
    }

    // 4. Kick active client entry (if still attaching, mark cancelled and wait for attach to settle).
    const entry = this.clientByChar.get(charKey)
    if (entry !== undefined) {
      if (!entry.attachedToWorker) {
        entry.cancelledBeforeAttach = true
        if (entry.attachPromise !== null) {
          await entry.attachPromise.catch(() => {})
        }
        if (entry.lockReleasePromise !== null) {
          await entry.lockReleasePromise
          return true
        }
        if (this.clientByChar.get(charKey) !== entry) {
          return true
        }
      }

      this.logger.info('game-manager', 'Kicking player character', {
        gameId: entry.gameId,
        clientId: entry.clientId,
        charName: entry.charName,
        reason,
      })

      const wasInGrace = entry.inGrace || entry.graceTimer !== null
      let incrementedKickCount = false
      if (wasInGrace) {
        this.clearGraceState(entry)
        entry.socketClosed = true
        entry.disconnecting = true
        entry.sink.close(1000, reason, false)
      } else {
        entry.kickInProgressCount += 1
        incrementedKickCount = true
      }

      if (this.scheduler !== null) {
        try {
          await this.scheduler.kickClient(entry.gameId, entry.clientId)
          entry.disconnecting = true
        } catch (err) {
          const gameGone =
            !this.runtimeByGameId.has(entry.gameId) ||
            this.scheduler.getWorkerIdForGame(entry.gameId) === undefined
          if (!gameGone && entry.lockReleasePromise === null) {
            this.logger.error('game-manager', 'kickClient RPC failed on live worker; keeping lock intact', {
              gameId: entry.gameId,
              clientId: entry.clientId,
              charName: entry.charName,
              error: err instanceof Error ? err.message : String(err),
            })
            throw err
          }
          entry.disconnecting = true
          // Worker/game is confirmed gone: wait for crash recovery (if any) or existing release.
          await this.scheduler.waitForCrashRecoveries()
          if (entry.lockReleasePromise !== null) {
            await entry.lockReleasePromise
          } else {
            await this.releaseClientLockOnce(entry)
          }
          return true
        } finally {
          if (incrementedKickCount) {
            entry.kickInProgressCount = Math.max(0, entry.kickInProgressCount - 1)
          }
        }
      } else {
        entry.disconnecting = true
        if (incrementedKickCount) {
          entry.kickInProgressCount = Math.max(0, entry.kickInProgressCount - 1)
        }
      }

      await this.saveCoordinator.waitForChar(entry.charName)
      if (entry.lockReleasePromise !== null) {
        await entry.lockReleasePromise
      } else {
        await this.releaseClientLockOnce(entry)
      }
      return true
    }

    return kickedAny
  }

  /** Cancels in-flight/accepted/pending unconsumed join tickets for `accountName` and releases their pending locks without kicking already-attached characters. */
  async cancelPendingTicketsForAccount(accountName: string): Promise<number> {
    const acctKey = canonicalRealmKey(accountName)
    let cancelled = 0
    for (const set of Array.from(this.inFlightJoinsByChar.values())) {
      const matching = Array.from(set).filter((inf) => canonicalRealmKey(inf.accountName) === acctKey)
      if (matching.length === 0) continue
      for (const inf of matching) {
        inf.cancelled = true
      }
      await Promise.allSettled(matching.map((inf) => inf.done))
      cancelled += matching.length
    }
    for (const acc of Array.from(this.acceptedJoinsByChar.values())) {
      if (canonicalRealmKey(acc.accountName) !== acctKey) continue
      acc.cancelled = true
      await acc.releaseLockOnce()
      cancelled++
    }
    for (const [sid, pending] of Array.from(this.pendingTickets.entries())) {
      if (canonicalRealmKey(pending.accountName) !== acctKey) continue
      pending.consumedOrCancelled = true
      this.pendingTickets.delete(sid)
      this.sessions.revokeGameJoinToken(sid)
      await this.releaseLockByToken(pending.charName, pending.lockToken)
      cancelled++
    }
    return cancelled
  }

  /** Kicks every active in-game character and cancels every pending/in-flight join for `accountName`. */
  async kickAllForAccount(accountName: string, reason = 'Account disconnected'): Promise<number> {
    const acctKey = canonicalRealmKey(accountName)
    const charNames = new Set<string>()
    for (const set of this.inFlightJoinsByChar.values()) {
      for (const inf of set) {
        if (canonicalRealmKey(inf.accountName) === acctKey) {
          inf.cancelled = true
          charNames.add(inf.charName)
        }
      }
    }
    for (const acc of this.acceptedJoinsByChar.values()) {
      if (canonicalRealmKey(acc.accountName) === acctKey) {
        acc.cancelled = true
        charNames.add(acc.charName)
      }
    }
    for (const pending of this.pendingTickets.values()) {
      if (canonicalRealmKey(pending.accountName) === acctKey) {
        charNames.add(pending.charName)
      }
    }
    for (const entry of this.clientsByKey.values()) {
      if (canonicalRealmKey(entry.accountName) === acctKey) {
        charNames.add(entry.charName)
      }
    }
    let kicked = 0
    for (const name of charNames) {
      const ok = await this.kickPlayer(name, reason).catch((err: unknown) => {
        this.logger.error('game-manager', 'Failed to kick character during account disconnect', {
          accountName,
          charName: name,
          error: err instanceof Error ? err.message : String(err),
        })
        return false
      })
      if (ok) kicked++
    }
    return kicked
  }

  /**
   * TOCTOU-free atomic maintenance hold (SPEC.md §7.3):
   * - If unlocked: directly acquires `admin_maintenance` with `adminHoldToken` (`O_CREAT|O_EXCL`).
   * - If locked (`pending`/`ingame`): arms `setPendingAdminHold(charName, true, adminHoldToken)`,
   *   kicks the player (saving first!) bounded by the shared `timeoutMs` deadline, and waits until
   *   the lock transitions in-place to `admin_maintenance` with ZERO unlock gap!
   * - Cancels the pending hold cleanly on timeout/error with ZERO unhandled rejections (C2/C3).
   */
  async kickAndAcquireAdminHold(
    charName: string,
    adminHoldToken: string,
    reason = 'Admin maintenance',
    timeoutMs = 10_000,
  ): Promise<AdminHoldAcquireResult> {
    if (typeof adminHoldToken !== 'string' || adminHoldToken.trim().length === 0) {
      throw new RealmDomainError('BAD_REQUEST', 'adminHoldToken must be a non-empty string', 400)
    }
    const meta = await this.storage.characters.getMeta(charName)
    if (meta === null) {
      throw new RealmDomainError('CHARACTER_NOT_FOUND', `Character "${charName}" not found`, 404)
    }
    const canonicalName = meta.charName
    const charKey = canonicalRealmKey(canonicalName)
    const deadlineMs = Date.now() + Math.max(1, timeoutMs)

    const makeTimeoutError = (): RealmDomainError =>
      new RealmDomainError(
        'CHARACTER_LOCKED',
        `Timed out waiting for admin maintenance hold on "${canonicalName}"`,
        409,
      )

    const raceDeadline = async <T>(promise: Promise<T>): Promise<T> => {
      const remaining = Math.max(0, deadlineMs - Date.now())
      if (remaining === 0) {
        promise.catch(() => {})
        throw makeTimeoutError()
      }
      let t: ReturnType<typeof setTimeout> | null = null
      try {
        return await Promise.race<T>([
          promise,
          new Promise<T>((_res, rej) => {
            t = setTimeout(() => rej(makeTimeoutError()), remaining)
          }),
        ])
      } catch (err) {
        promise.catch(() => {})
        throw err
      } finally {
        if (t !== null) clearTimeout(t)
      }
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      const existing = await this.storage.locks.getCharLock(canonicalName)
      if (existing === null) {
        try {
          const lock = await this.storage.locks.acquireCharLock(canonicalName, {
            accountName: meta.accountName,
            state: 'admin_maintenance',
            owner: 'admin_maintenance',
            bootId: this.bootId,
            lockToken: adminHoldToken,
            acquiredAt: Date.now(),
          })
          return { acquired: true, kicked: false, lock }
        } catch (err) {
          if (err instanceof RealmDomainError && err.code === 'CHARACTER_LOCKED' && attempt === 0) {
            continue // Raced with a join — retry into arm-and-kick path.
          }
          throw err
        }
      }

      if (existing.state === 'admin_maintenance') {
        throw new RealmDomainError(
          'CHARACTER_LOCKED',
          `Character "${canonicalName}" is already in admin_maintenance`,
          409,
        )
      }

      // Arm pendingAdminHold atomically BEFORE kicking!
      try {
        await this.storage.locks.setPendingAdminHold(canonicalName, true, adminHoldToken)
      } catch (err) {
        if (err instanceof RealmDomainError && err.code === 'LOCK_TOKEN_MISMATCH' && attempt === 0) {
          continue // Lock was just released — loop to acquire directly.
        }
        throw err
      }

      let waiterRef: AdminHoldWaiter | null = null
      let timer: ReturnType<typeof setTimeout> | null = null
      try {
        const remainingForHold = Math.max(1, deadlineMs - Date.now())
        const holdPromise = new Promise<CharacterLockInfo>((resolveHold, rejectHold) => {
          waiterRef = { adminHoldToken, resolve: resolveHold, reject: rejectHold }
          const list = this.adminHoldWaiters.get(charKey)
          if (list !== undefined) {
            list.push(waiterRef)
          } else {
            this.adminHoldWaiters.set(charKey, [waiterRef])
          }
          timer = setTimeout(() => {
            rejectHold(makeTimeoutError())
          }, remainingForHold)
        })
        // Attach noop rejection handler immediately so timeout during kickPlayer NEVER emits unhandledRejection (C3).
        holdPromise.catch(() => {})

        const kicked = await raceDeadline(this.kickPlayer(canonicalName, reason))
        // Check if handoff already completed during kickPlayer.
        const afterKick = await raceDeadline(this.storage.locks.getCharLock(canonicalName))
        if (
          afterKick !== null &&
          afterKick.state === 'admin_maintenance' &&
          afterKick.lockToken === adminHoldToken
        ) {
          return { acquired: true, kicked, lock: afterKick }
        }
        if (afterKick === null) {
          throw new RealmDomainError(
            'CHARACTER_LOCKED',
            `Character lock for "${canonicalName}" disappeared before admin hold handoff`,
            409,
          )
        }
        const lock = await holdPromise
        return { acquired: true, kicked, lock }
      } catch (err) {
        // Cancel armed pending hold (or release if it handed off just as we timed out).
        const cur = await this.storage.locks.getCharLock(canonicalName).catch(() => null)
        if (cur !== null) {
          if (cur.state === 'admin_maintenance' && cur.lockToken === adminHoldToken) {
            await this.storage.locks.releaseCharLock(canonicalName, adminHoldToken).catch(() => {})
          } else if (cur.pendingAdminHold === true && cur.adminHoldToken === adminHoldToken) {
            await this.storage.locks
              .setPendingAdminHold(canonicalName, false, adminHoldToken)
              .catch(() => {})
          }
        }
        throw err
      } finally {
        if (timer !== null) clearTimeout(timer)
        if (waiterRef !== null) {
          const list = this.adminHoldWaiters.get(charKey)
          if (list !== undefined) {
            const next = list.filter((w) => w !== waiterRef)
            if (next.length === 0) {
              this.adminHoldWaiters.delete(charKey)
            } else {
              this.adminHoldWaiters.set(charKey, next)
            }
          }
        }
      }
    }

    throw new RealmDomainError(
      'CHARACTER_LOCKED',
      `Failed to acquire admin maintenance hold for "${canonicalName}"`,
      409,
    )
  }

  /** Returns the authoritative room-control snapshot from the hosting worker shard. */
  async getRoomControls(gameId: number): Promise<RoomControlSnapshot> {
    if (this.closingGameIds.has(gameId)) {
      throw new RealmDomainError('BAD_REQUEST', `Room ${gameId} is closing`, 409, {
        apiCode: 'ROOM_CLOSING',
      })
    }
    if (!this.runtimeByGameId.has(gameId) || this.scheduler === null) {
      throw new RealmDomainError('GAME_NOT_FOUND', `Room ${gameId} not found`, 404)
    }
    const snap = await this.scheduler.getRoomControls(gameId)
    this.handleWorkerRoomControlState(
      gameId,
      snap.paused,
      snap.sandbox,
      snap.locked,
      snap.maxPlayers,
      snap.slowMo,
    )
    return snap
  }

  /**
   * Executes a modular room-control command (`set_sandbox` | `execute` | `cancel` | `reset_all`).
   * Serializes execution per `gameId` to eliminate concurrent sandbox/reset TOCTOU races,
   * pre-latches `sandboxGameIds` BEFORE dispatching any sandbox-enabling RPC to eliminate any
   * race window where an in-flight `save_char` or `update_ladder` could slip through to disk,
   * and tracks monotonic `confirmedSandboxGameIds` so error-path rollback can NEVER clear
   * Sandbox Mode once confirmed latched ON.
   */
  async executeRoomControl(
    gameId: number,
    command: RoomControlCommand,
  ): Promise<RoomControlExecuteResult> {
    const prev = this.roomControlQueueByGameId.get(gameId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((res) => {
      release = res
    })
    const tail = prev.then(
      () => current,
      () => current,
    )
    this.roomControlQueueByGameId.set(gameId, tail)
    await prev
    try {
      return await this.executeRoomControlSerialized(gameId, command)
    } finally {
      release()
      if (this.roomControlQueueByGameId.get(gameId) === tail) {
        this.roomControlQueueByGameId.delete(gameId)
      }
    }
  }

  private async executeRoomControlSerialized(
    gameId: number,
    command: RoomControlCommand,
  ): Promise<RoomControlExecuteResult> {
    if (this.closingGameIds.has(gameId)) {
      throw new RealmDomainError('BAD_REQUEST', `Room ${gameId} is closing`, 409, {
        apiCode: 'ROOM_CLOSING',
      })
    }
    if (!this.runtimeByGameId.has(gameId) || this.scheduler === null) {
      throw new RealmDomainError('GAME_NOT_FOUND', `Room ${gameId} not found`, 404)
    }
    const wasConfirmedSandbox = this.confirmedSandboxGameIds.has(gameId)
    const wasAlreadySandbox = wasConfirmedSandbox || this.sandboxGameIds.has(gameId)

    // Atomic non-sandbox RBAC precondition inside the serialized per-room critical section.
    if (command.action !== 'set_sandbox' && command.requireNonSandbox === true) {
      const trimmedId =
        command.action === 'reset_all' ? 'ctrl_reset_all' : command.controlId.trim()
      const isReset = command.action === 'reset_all' || trimmedId === 'ctrl_reset_all'
      if (isReset) {
        if (wasAlreadySandbox) {
          throw new RoomControlError(
            'INSUFFICIENT_PERMISSION',
            'Sandbox control permission (rooms:control_sandbox) is required to reset a sandboxed room.',
            403,
            { requiredPermission: 'rooms:control_sandbox', controlId: 'ctrl_reset_all' },
          )
        }
      } else if (
        (command.action === 'execute' && command.enableSandbox === true) ||
        getRoomControlSpec(trimmedId)?.requiresSandbox === true
      ) {
        throw new RoomControlError(
          'INSUFFICIENT_PERMISSION',
          `Sandbox control permission (rooms:control_sandbox) is required for '${trimmedId}'.`,
          403,
          { requiredPermission: 'rooms:control_sandbox', controlId: trimmedId },
        )
      }
    }

    const specForLatch =
      command.action === 'execute' ? getRoomControlSpec(command.controlId.trim()) : undefined
    const mayEnableSandbox =
      (command.action === 'set_sandbox' && command.enabled) ||
      (command.action === 'execute' &&
        command.enableSandbox === true &&
        specForLatch?.requiresSandbox !== false)
    if (mayEnableSandbox) {
      this.sandboxGameIds.add(gameId)
    }
    try {
      const res = await this.scheduler.executeRoomControl(gameId, command)
      if (!res.snapshot.sandbox && mayEnableSandbox && !this.confirmedSandboxGameIds.has(gameId)) {
        this.sandboxGameIds.delete(gameId)
      }
      this.handleWorkerRoomControlState(
        gameId,
        res.snapshot.paused,
        res.snapshot.sandbox,
        res.snapshot.locked,
        res.snapshot.maxPlayers,
        res.snapshot.slowMo,
      )
      return res
    } catch (err) {
      const isCleanRejection =
        err instanceof RoomControlError ||
        (err instanceof RealmDomainError && err.code === 'BAD_REQUEST')
      if (
        !wasAlreadySandbox &&
        !this.confirmedSandboxGameIds.has(gameId) &&
        mayEnableSandbox &&
        isCleanRejection
      ) {
        this.sandboxGameIds.delete(gameId)
      }
      throw err
    }
  }

  /**
   * Atomically force-closes an active room:
   * 1. Latches `closingGameIds` synchronously and cancels all in-flight/accepted/pending/attaching joins.
   * 2. Optionally broadcasts a pre-close `S2C 0x26` notice before disconnecting clients.
   * 3. Invokes kernel `endGame` (saving dirty normal-room characters while respecting sandbox isolation).
   * 4. Awaits all enqueued saves and character lock releases (respecting C6 during shutdown) before returning.
   */
  async forceCloseRoom(
    gameId: number,
    opts?: AdminForceCloseRoomOptions,
  ): Promise<AdminForceCloseRoomResult> {
    if (this.inFlightCloseByGameId.has(gameId)) {
      throw new RealmDomainError('BAD_REQUEST', `Room ${gameId} is already closing`, 409, {
        apiCode: 'ROOM_CLOSING',
      })
    }
    const runtime = this.runtimeByGameId.get(gameId)
    const dir = this.games.getGameById(gameId)
    if (runtime === undefined && dir === null) {
      throw new RealmDomainError('GAME_NOT_FOUND', `Room ${gameId} not found`, 404)
    }

    const reason =
      opts?.reason !== undefined && opts.reason.trim().length > 0
        ? opts.reason.trim()
        : 'Closed by administrator'
    const roomName = runtime?.name ?? dir?.name ?? ''
    const isSandbox = this.sandboxGameIds.has(gameId)

    // Synchronously latch closing state and cancel any in-flight create or pre-attach joins BEFORE yielding.
    this.closingGameIds.add(gameId)
    this.closingReasonByGameId.set(gameId, reason)
    const savePromises: Promise<SaveExecutionResult>[] = []
    this.closingSavePromisesByGameId.set(gameId, savePromises)
    const inFlightCreate = this.inFlightCreateByGameId.get(gameId)
    if (inFlightCreate !== undefined) {
      inFlightCreate.cancelled = true
    }

    const cancelledJoinPromises: Promise<unknown>[] = []
    let cancelledPendingJoins = 0
    const cancelledAttachEntries: ActiveClientEntry[] = []

    try {
      for (const set of this.inFlightJoinsByChar.values()) {
        for (const inf of set) {
          if (inf.gameId !== gameId || inf.cancelled) continue
          inf.cancelled = true
          cancelledJoinPromises.push(inf.done)
          cancelledPendingJoins++
        }
      }
      for (const acc of Array.from(this.acceptedJoinsByChar.values())) {
        if (acc.gameId !== gameId || acc.cancelled) continue
        acc.cancelled = true
        cancelledJoinPromises.push(acc.releaseLockOnce())
        cancelledPendingJoins++
      }
      for (const [sid, pending] of Array.from(this.pendingTickets.entries())) {
        if (pending.gameId !== gameId || pending.consumedOrCancelled) continue
        pending.consumedOrCancelled = true
        this.pendingTickets.delete(sid)
        this.sessions.revokeGameJoinToken(sid)
        cancelledJoinPromises.push(
          this.trackLockRelease(this.releaseLockByToken(pending.charName, pending.lockToken)),
        )
        cancelledPendingJoins++
      }
      // Capture mid-attach entries BEFORE awaiting any attachPromise so Step 5 awaits their locks,
      // and immediately evict any grace-suspended clients so their grace timers cannot race with
      // forceCloseRoom and late resume attempts immediately get 4008 RESUME_EXPIRED.
      for (const c of this.clientsByKey.values()) {
        if (c.gameId !== gameId) continue
        if (!c.attachedToWorker) {
          c.cancelledBeforeAttach = true
          cancelledAttachEntries.push(c)
        } else if (c.inGrace || c.graceTimer !== null) {
          this.clearGraceState(c)
          c.socketClosed = true
          c.disconnecting = true
          c.sink.close(1000, reason, false)
        }
      }
      cancelledPendingJoins += cancelledAttachEntries.length
    } catch (syncErr) {
      this.closingGameIds.delete(gameId)
      this.closingReasonByGameId.delete(gameId)
      this.closingSavePromisesByGameId.delete(gameId)
      throw syncErr
    }

    let closePromise!: Promise<AdminForceCloseRoomResult>
    closePromise = Promise.resolve().then(async (): Promise<AdminForceCloseRoomResult> => {
      try {
        // Fast path when racing with an in-flight createGame that has not yet populated runtimeByGameId:
        // zero clients/tickets can exist yet; mark create cancelled, remove directory metadata immediately,
        // and tear down worker game if already assigned (otherwise createGame rolls back on resolution).
        if (inFlightCreate !== undefined && !this.runtimeByGameId.has(gameId)) {
          this.games.removeGame(gameId)
          this.sandboxGameIds.delete(gameId)
          this.confirmedSandboxGameIds.delete(gameId)
          this.roomControlQueueByGameId.delete(gameId)
          this.initialMaxPlayersByGameId.delete(gameId)
          this.pausedGameIds.delete(gameId)
          this.saveCoordinator.removeGame(gameId)
          const saveReason: RealmSaveReason = opts?.saveReason ?? 'admin_close'
          if (
            this.scheduler !== null &&
            this.scheduler.getWorkerIdForGame(gameId) !== undefined
          ) {
            await this.scheduler.endGame(gameId, saveReason).catch(() => false)
          }
          if (cancelledJoinPromises.length > 0) {
            await Promise.allSettled(cancelledJoinPromises)
          }
          this.logger.info('game-manager', 'Force-closed room during in-flight creation', {
            gameId,
            roomName,
            reason,
            cancelledPendingJoins,
          })
          return {
            gameId,
            roomName,
            closed: true,
            sandbox: isSandbox,
            reason,
            kickedPlayers: 0,
            savedPlayers: 0,
            saveFailures: 0,
            cancelledPendingJoins,
            broadcastSent: false,
            broadcastRecipients: 0,
          }
        }

        if (cancelledAttachEntries.length > 0) {
          await Promise.allSettled(
            cancelledAttachEntries.map((e) => e.attachPromise ?? Promise.resolve()),
          )
        }

        // Snapshot truly attached entries (excluding cancelledAttachEntries so inline & thread match).
        const attachedEntries = Array.from(this.clientsByKey.values()).filter(
          (c) => c.gameId === gameId && !c.cancelledBeforeAttach,
        )
        const kickedPlayers = attachedEntries.length

        // Step 3: Optional pre-close S2C 0x26 broadcast.
        let broadcastSent = false
        let broadcastRecipients = 0
        const broadcastMessage = opts?.broadcastMessage
        if (
          broadcastMessage !== undefined &&
          broadcastMessage.length > 0 &&
          this.scheduler !== null
        ) {
          try {
            broadcastRecipients = await this.scheduler.broadcastChat(
              gameId,
              'all',
              broadcastMessage,
              {
                senderName: 'Server',
                chatType: 4,
                color: 4,
              },
            )
            broadcastSent = true
          } catch (err) {
            this.logger.warn(
              'game-manager',
              'Pre-close broadcast failed; continuing room force-close',
              {
                gameId,
                roomName,
                error: err instanceof Error ? err.message : String(err),
              },
            )
          }
        }

        // Step 4: Atomic kernel save + kick + room destroy via scheduler.endGame.
        const saveReason: RealmSaveReason = opts?.saveReason ?? 'admin_close'
        let endGameReturned = false
        if (this.scheduler !== null) {
          try {
            endGameReturned = await this.scheduler.endGame(gameId, saveReason)
          } catch (err) {
            const gameGone =
              !this.runtimeByGameId.has(gameId) ||
              this.scheduler.getWorkerIdForGame(gameId) === undefined
            if (!gameGone) {
              this.logger.error(
                'game-manager',
                'endGame RPC failed on live worker during forceCloseRoom; keeping locks intact',
                {
                  gameId,
                  roomName,
                  error: err instanceof Error ? err.message : String(err),
                },
              )
              throw err
            }
            this.logger.warn(
              'game-manager',
              'Worker crashed or game ended concurrently during forceCloseRoom; awaiting crash recovery',
              {
                gameId,
                roomName,
                error: err instanceof Error ? err.message : String(err),
              },
            )
            await this.scheduler.waitForCrashRecoveries()
          }
        }

        // Step 5: Await ALL cancelled joins, ALL saves, and ALL lock releases before returning.
        if (cancelledJoinPromises.length > 0) {
          await Promise.allSettled(cancelledJoinPromises)
        }

        let savedPlayers = 0
        let saveFailures = 0
        if (savePromises.length > 0) {
          const settledSaves = await Promise.allSettled(savePromises)
          const savedCharKeys = new Set<string>()
          for (const item of settledSaves) {
            if (item.status === 'fulfilled') {
              if (item.value.ok) {
                savedCharKeys.add(canonicalRealmKey(item.value.charName))
              } else {
                saveFailures++
              }
            } else {
              saveFailures++
            }
          }
          savedPlayers = savedCharKeys.size
        }

        const allClientEntries = [...attachedEntries, ...cancelledAttachEntries]
        for (const entry of allClientEntries) {
          if (this.shuttingDown && this.saveCoordinator.hasInFlightForChar(entry.charName)) {
            // Preserve C6 lock-on-disk recovery invariant during shutdown.
            continue
          }
          await this.saveCoordinator.waitForChar(entry.charName)
          if (this.shuttingDown && this.saveCoordinator.hasInFlightForChar(entry.charName)) {
            continue
          }
          if (entry.lockReleasePromise !== null) {
            await entry.lockReleasePromise
          } else {
            await this.releaseClientLockOnce(entry)
          }
        }

        // Defensive cleanup if endGame returned false and game is gone on worker while metadata remained.
        const workerStillHasGame =
          this.scheduler !== null && this.scheduler.getWorkerIdForGame(gameId) !== undefined
        if (
          !endGameReturned &&
          !workerStillHasGame &&
          (this.runtimeByGameId.has(gameId) || this.games.getGameById(gameId) !== null)
        ) {
          const preCapturedGame = this.games.getGameById(gameId)
          this.runtimeByGameId.delete(gameId)
          this.sandboxGameIds.delete(gameId)
          this.confirmedSandboxGameIds.delete(gameId)
          this.roomControlQueueByGameId.delete(gameId)
          this.initialMaxPlayersByGameId.delete(gameId)
          this.pausedGameIds.delete(gameId)
          this.saveCoordinator.removeGame(gameId)
          this.games.removeGame(gameId)
          for (const entry of Array.from(this.clientsByKey.values())) {
            if (entry.gameId !== gameId) continue
            entry.disconnecting = true
            this.removeActiveClientEntry(entry, preCapturedGame)
            entry.sink.close(1000, reason, true)
            if (!(this.shuttingDown && this.saveCoordinator.hasInFlightForChar(entry.charName))) {
              await (entry.lockReleasePromise ?? this.releaseClientLockOnce(entry))
            }
          }
        }

        this.logger.info('game-manager', 'Force-closed realm room', {
          gameId,
          roomName,
          sandbox: isSandbox,
          reason,
          kickedPlayers,
          savedPlayers,
          saveFailures,
          cancelledPendingJoins,
          broadcastSent,
          broadcastRecipients,
        })

        return {
          gameId,
          roomName,
          closed: true,
          sandbox: isSandbox,
          reason,
          kickedPlayers,
          savedPlayers,
          saveFailures,
          cancelledPendingJoins,
          broadcastSent,
          broadcastRecipients,
        }
      } finally {
        this.closingGameIds.delete(gameId)
        this.closingReasonByGameId.delete(gameId)
        this.closingSavePromisesByGameId.delete(gameId)
        if (this.inFlightCloseByGameId.get(gameId) === closePromise) {
          this.inFlightCloseByGameId.delete(gameId)
        }
      }
    })

    this.inFlightCloseByGameId.set(gameId, closePromise)
    return await closePromise
  }

  /** Force-closes every active room (or joins any in-flight close), ignoring rooms that closed naturally. */
  async forceCloseAllRooms(opts?: AdminForceCloseRoomOptions): Promise<{
    readonly closedRooms: number
    readonly failedRooms: number
    readonly kickedPlayers: number
    readonly savedPlayers: number
  }> {
    const gameIds = new Set<number>()
    for (const gid of this.runtimeByGameId.keys()) gameIds.add(gid)
    for (const gid of this.inFlightCloseByGameId.keys()) gameIds.add(gid)
    for (const gid of this.inFlightCreateByGameId.keys()) gameIds.add(gid)

    if (gameIds.size === 0) {
      return { closedRooms: 0, failedRooms: 0, kickedPlayers: 0, savedPlayers: 0 }
    }

    const closeOpts: AdminForceCloseRoomOptions = {
      ...(opts?.reason !== undefined ? { reason: opts.reason } : {}),
      ...(opts?.broadcastMessage !== undefined ? { broadcastMessage: opts.broadcastMessage } : {}),
      saveReason: opts?.saveReason ?? 'drain_close',
    }

    const results = await Promise.allSettled(
      Array.from(gameIds).map(async (gid) => {
        const existing = this.inFlightCloseByGameId.get(gid)
        if (existing !== undefined) {
          return await existing
        }
        try {
          return await this.forceCloseRoom(gid, closeOpts)
        } catch (err) {
          if (err instanceof RealmDomainError && err.code === 'GAME_NOT_FOUND') {
            return null
          }
          if (err instanceof RealmDomainError && err.details?.apiCode === 'ROOM_CLOSING') {
            const raced = this.inFlightCloseByGameId.get(gid)
            if (raced !== undefined) {
              return await raced
            }
            return null
          }
          throw err
        }
      }),
    )

    let closedRooms = 0
    let failedRooms = 0
    let kickedPlayers = 0
    let savedPlayers = 0
    for (const r of results) {
      if (r.status === 'fulfilled') {
        if (r.value !== null) {
          closedRooms++
          kickedPlayers += r.value.kickedPlayers
          savedPlayers += r.value.savedPlayers
        }
      } else {
        failedRooms++
        this.logger.error('game-manager', 'Failed to force-close room during forceCloseAllRooms', {
          error: r.reason instanceof Error ? r.reason.message : String(r.reason),
        })
      }
    }

    return { closedRooms, failedRooms, kickedPlayers, savedPlayers }
  }

  /**
   * Synchronizes authoritative room-control pause/sandbox/lock/maxPlayers state from the worker,
   * updates `GameDirectoryService` immediately, and pushes an out-of-band `/ws/game` `CONTROL (0x05)`
   * frame to every connected client in `gameId` whenever `paused` or `sandbox` changes.
   */
  handleWorkerRoomControlState(
    gameId: number,
    paused: boolean,
    sandbox: boolean,
    locked?: boolean | undefined,
    maxPlayers?: number | undefined,
    _slowMo?: boolean | undefined,
  ): void {
    const cached =
      locked === undefined || maxPlayers === undefined
        ? this.scheduler?.getRoomControlState(gameId)
        : undefined
    const resolvedLocked = locked ?? cached?.locked
    const resolvedMaxPlayers = maxPlayers ?? cached?.maxPlayers
    if (resolvedLocked !== undefined) {
      this.games.setLocked(gameId, resolvedLocked)
    }
    if (resolvedMaxPlayers !== undefined && Number.isFinite(resolvedMaxPlayers)) {
      this.games.setMaxPlayers(gameId, resolvedMaxPlayers)
    }

    const prevPaused = this.pausedGameIds.has(gameId)
    const prevSandbox = this.confirmedSandboxGameIds.has(gameId)
    if (paused) {
      this.pausedGameIds.add(gameId)
    } else {
      this.pausedGameIds.delete(gameId)
    }
    if (sandbox) {
      this.sandboxGameIds.add(gameId)
      this.confirmedSandboxGameIds.add(gameId)
    }
    if (prevPaused === paused && prevSandbox === sandbox) return
    const payload: RealmGameControlPayload = { paused, sandbox }
    for (const client of this.clientsByKey.values()) {
      if (client.gameId !== gameId || (client.socketClosed && !client.inGrace) || client.disconnecting) {
        continue
      }
      client.sink.sendControl?.(payload)
    }
  }

  // ─── Cross-Room Battle.net World Events (Issue #2203) ──────────────────────

  /**
   * Routes a genuine in-game Stone of Jordan merchant sale (`C2S 0x33`) to `WorldEventManager`.
   * Defense-in-depth drops ONLY when world events are disabled, the room is sandboxed, the room
   * record is missing, or the room is Classic (`!expansion`). Never drops an already-consumed SoJ
   * on `closingGameIds` or `shuttingDown` so consumed SoJ credit is durably persisted.
   */
  handleWorkerWorldEventSojSold(event: WorkerSojSoldEvent): void {
    if (this.worldEvents === null || !this.worldEvents.enabled) return
    if (this.sandboxGameIds.has(event.gameId)) {
      this.logger.info('game-manager', 'Suppressed world_event_soj_sold callback for sandboxed game', {
        workerId: event.workerId,
        gameId: event.gameId,
        clientId: event.clientId,
        charName: event.charName,
        accountName: event.accountName,
        itemId: event.itemId,
      })
      return
    }
    const rec = this.games.getGameById(event.gameId)
    if (rec === null || !rec.expansion) return

    void this.worldEvents
      .handleInGameSojSale({
        workerId: event.workerId,
        gameId: event.gameId,
        clientId: event.clientId,
        charName: event.charName,
        accountName: event.accountName,
        itemId: event.itemId,
        room: {
          expansion: rec.expansion,
          hardcore: rec.hardcore,
          ladder: rec.ladder,
          difficulty: rec.difficulty,
          sandbox: false,
        },
      })
      .catch((err: unknown) => {
        this.logger.error('game-manager', 'Failed to process world event SoJ sale', {
          workerId: event.workerId,
          gameId: event.gameId,
          clientId: event.clientId,
          charName: event.charName,
          itemId: event.itemId,
          error: err instanceof Error ? err.message : String(err),
        })
      })
  }

  /**
   * Lists live rooms eligible for World Event status/fan-out, iterating `runtimeByGameId`
   * (strictly excluding `inFlightCreateByGameId` and `closingGameIds`).
   */
  listWorldEventRooms(scope: RealmWorldEventScope): readonly WorldEventActiveRoom[] {
    const out: WorldEventActiveRoom[] = []
    for (const gameId of this.runtimeByGameId.keys()) {
      if (this.inFlightCreateByGameId.has(gameId) || this.closingGameIds.has(gameId)) continue
      const rec = this.games.getGameById(gameId)
      if (rec === null) continue
      out.push({
        gameId: rec.gameId,
        name: rec.name,
        difficulty: rec.difficulty,
        expansion: rec.expansion,
        hardcore: rec.hardcore,
        ladder: rec.ladder,
        sandbox: this.sandboxGameIds.has(gameId),
        bucket: resolveWorldEventBucket(scope, {
          expansion: rec.expansion,
          hardcore: rec.hardcore,
          ladder: rec.ladder,
        }),
      })
    }
    return out
  }

  /**
   * Returns room metadata for single-room World Event targeting.
   * Checks `closingGameIds` (`409 ROOM_CLOSING`) BEFORE `runtimeByGameId`/`games` (`404 GAME_NOT_FOUND`).
   */
  getWorldEventRoomInfo(gameId: number): WorldEventRoomInfo {
    if (this.closingGameIds.has(gameId)) {
      throw new RealmDomainError('BAD_REQUEST', `Room ${gameId} is closing`, 409, {
        apiCode: 'ROOM_CLOSING',
      })
    }
    const runtime = this.runtimeByGameId.get(gameId)
    const rec = this.games.getGameById(gameId)
    if (runtime === undefined || rec === null || this.inFlightCreateByGameId.has(gameId)) {
      throw new RealmDomainError('GAME_NOT_FOUND', `Room ${gameId} not found`, 404)
    }
    return {
      gameId: rec.gameId,
      name: rec.name,
      difficulty: rec.difficulty,
      expansion: rec.expansion,
      hardcore: rec.hardcore,
      ladder: rec.ladder,
      sandbox: this.sandboxGameIds.has(gameId),
    }
  }

  /** Resilient per-room `Promise.allSettled` fan-out for SoJ count notices (`S2C 0x5A` + optional `0x26`). */
  async notifyWorldEventSojToRooms(
    gameIds: readonly number[],
    sojCount: number,
    emitS2c0x26: boolean,
  ): Promise<WorldEventNotifyBatchResult> {
    if (this.scheduler === null || gameIds.length === 0) {
      return { notifiedRooms: 0, notifiedClients: 0 }
    }
    const scheduler = this.scheduler
    const targetIds = gameIds.filter(
      (gid) =>
        this.runtimeByGameId.has(gid) &&
        !this.closingGameIds.has(gid) &&
        !this.sandboxGameIds.has(gid),
    )
    if (targetIds.length === 0) {
      return { notifiedRooms: 0, notifiedClients: 0 }
    }
    const settled = await Promise.allSettled(
      targetIds.map((gid) => scheduler.notifyWorldEventSoj(gid, sojCount, emitS2c0x26)),
    )
    let notifiedRooms = 0
    let notifiedClients = 0
    for (let i = 0; i < settled.length; i++) {
      const item = settled[i]!
      if (item.status === 'fulfilled') {
        if (item.value.accepted) {
          notifiedRooms++
          notifiedClients += item.value.deliveredClients
        }
      } else {
        this.logger.warn('game-manager', 'Failed to notify room of SoJ count', {
          gameId: targetIds[i],
          sojCount,
          error: item.reason instanceof Error ? item.reason.message : String(item.reason),
        })
      }
    }
    return { notifiedRooms, notifiedClients }
  }

  /** Arms Diablo Clone walk in a single targeted room (preserving `alreadySpawned` telemetry). */
  async triggerWorldEventDcloneInRoom(
    gameId: number,
    opts: WorldEventTriggerRoomOptions,
  ): Promise<WorldEventSingleRoomTriggerResult> {
    if (
      this.scheduler === null ||
      !this.runtimeByGameId.has(gameId) ||
      this.closingGameIds.has(gameId) ||
      (this.sandboxGameIds.has(gameId) && opts.allowSandbox !== true)
    ) {
      return { armed: false, alreadyWalked: false, alreadySpawned: false, deliveredClients: 0 }
    }
    try {
      return await this.scheduler.triggerWorldEventDclone(gameId, opts)
    } catch (err) {
      this.logger.warn('game-manager', 'Failed to trigger Diablo Clone in room', {
        gameId,
        error: err instanceof Error ? err.message : String(err),
      })
      return { armed: false, alreadyWalked: false, alreadySpawned: false, deliveredClients: 0 }
    }
  }

  /** Resilient per-room `Promise.allSettled` fan-out for Diablo Clone walks (`S2C 0x5A` + optional `0x26`). */
  async triggerWorldEventDcloneInRooms(
    gameIds: readonly number[],
    opts: WorldEventTriggerRoomOptions,
  ): Promise<WorldEventTriggerBatchResult> {
    if (this.scheduler === null || gameIds.length === 0) {
      return { triggeredRooms: 0, alreadyWalkedRooms: 0, deliveredWalkClients: 0 }
    }
    const scheduler = this.scheduler
    const targetIds = gameIds.filter(
      (gid) =>
        this.runtimeByGameId.has(gid) &&
        !this.closingGameIds.has(gid) &&
        (opts.allowSandbox === true || !this.sandboxGameIds.has(gid)),
    )
    if (targetIds.length === 0) {
      return { triggeredRooms: 0, alreadyWalkedRooms: 0, deliveredWalkClients: 0 }
    }
    const settled = await Promise.allSettled(
      targetIds.map((gid) => scheduler.triggerWorldEventDclone(gid, opts)),
    )
    let triggeredRooms = 0
    let alreadyWalkedRooms = 0
    let deliveredWalkClients = 0
    for (let i = 0; i < settled.length; i++) {
      const item = settled[i]!
      if (item.status === 'fulfilled') {
        if (item.value.armed) {
          triggeredRooms++
          deliveredWalkClients += item.value.deliveredClients
        } else if (item.value.alreadyWalked) {
          alreadyWalkedRooms++
        }
      } else {
        this.logger.warn('game-manager', 'Failed to trigger Diablo Clone in room', {
          gameId: targetIds[i],
          error: item.reason instanceof Error ? item.reason.message : String(item.reason),
        })
      }
    }
    return { triggeredRooms, alreadyWalkedRooms, deliveredWalkClients }
  }

  // ─── In-Game Whisper Routing & Targeted S2C 0x26 Delivery (Issue #2207) ────

  private isClientDeliverable(entry: ActiveClientEntry): boolean {
    return (
      entry.entered &&
      entry.attachedToWorker &&
      !entry.disconnecting &&
      (!entry.socketClosed || entry.inGrace) &&
      !this.closingGameIds.has(entry.gameId)
    )
  }

  /**
   * Resolves a deliverable active in-game client for whisper delivery.
   * When `strictAccount === true` (or `charName` is omitted), automatically skips closing or
   * disconnecting rooms and picks any healthy active character on `accountName`.
   */
  findActiveInGameClient(query: {
    readonly accountName: string
    readonly charName?: string | undefined
    readonly strictAccount?: boolean | undefined
  }): {
    readonly gameId: number
    readonly clientId: number
    readonly charName: string
    readonly accountName: string
  } | null {
    const acctKey = canonicalRealmKey(query.accountName)
    if (acctKey.length === 0) return null

    if (query.charName !== undefined && query.strictAccount !== true) {
      const entry = this.clientByChar.get(canonicalRealmKey(query.charName))
      if (
        entry !== undefined &&
        this.isClientDeliverable(entry) &&
        canonicalRealmKey(entry.accountName) === acctKey
      ) {
        return {
          gameId: entry.gameId,
          clientId: entry.clientId,
          charName: entry.charName,
          accountName: entry.accountName,
        }
      }
      return null
    }

    if (query.charName !== undefined) {
      const preferred = this.clientByChar.get(canonicalRealmKey(query.charName))
      if (
        preferred !== undefined &&
        this.isClientDeliverable(preferred) &&
        canonicalRealmKey(preferred.accountName) === acctKey
      ) {
        return {
          gameId: preferred.gameId,
          clientId: preferred.clientId,
          charName: preferred.charName,
          accountName: preferred.accountName,
        }
      }
    }

    for (const entry of this.clientsByKey.values()) {
      if (canonicalRealmKey(entry.accountName) === acctKey && this.isClientDeliverable(entry)) {
        return {
          gameId: entry.gameId,
          clientId: entry.clientId,
          charName: entry.charName,
          accountName: entry.accountName,
        }
      }
    }
    return null
  }

  /**
   * Delivers a single targeted `S2C 0x26` chat packet to `(gameId, clientId)`.
   * Catches any worker RPC rejection (worker crash, timeout) and returns `false`.
   */
  async sendChatToClient(
    gameId: number,
    clientId: number,
    message: string,
    opts: {
      readonly chatType: number
      readonly color: number
      readonly senderName: string
    },
  ): Promise<boolean> {
    if (this.scheduler === null || this.shuttingDown || this.closingGameIds.has(gameId)) {
      return false
    }
    const entry = this.clientsByKey.get(makeClientKey(gameId, clientId))
    if (entry === undefined || !this.isClientDeliverable(entry)) {
      return false
    }
    try {
      const sent = await this.scheduler.broadcastChat(gameId, clientId, message, opts)
      return sent > 0
    } catch (err) {
      this.logger.warn('game-manager', 'Targeted S2C 0x26 delivery failed', {
        gameId,
        clientId,
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  }

  /** Delivers an incoming green `S2C 0x26` (`chatType=0x02, color=0x02`) whisper to an active in-game account. */
  async sendWhisperToAccount(
    recipientAccount: string,
    recipientCharName: string | undefined,
    senderDisplayName: string,
    message: string,
    strictAccount?: boolean,
  ): Promise<boolean> {
    const target = this.findActiveInGameClient({
      accountName: recipientAccount,
      ...(recipientCharName !== undefined ? { charName: recipientCharName } : {}),
      ...(strictAccount !== undefined ? { strictAccount } : {}),
    })
    if (target === null) return false
    return await this.sendChatToClient(target.gameId, target.clientId, message, {
      chatType: 0x02,
      color: 0x02,
      senderName: senderDisplayName,
    })
  }

  /**
   * Handles an intercepted `C2S 0x15` whisper IPC event from a game worker on the authoritative
   * main thread:
   * 1. Verifies authoritative `ActiveClientEntry` identity (never trusts worker strings).
   * 2. Enforces unified per-account + per-IP rate limiting synchronously BEFORE queueing,
   *    coalescing throttle notices to at most 1 in-flight RPC per burst.
   * 3. Serializes routing on a bounded per-account FIFO queue (`MAX_PENDING_INGAME_WHISPERS = 16`)
   *    with coalesced backpressure notices and full empty-key map cleanup.
   */
  handleWorkerInGameWhisper(event: WorkerInGameWhisperEvent): void {
    const key = makeClientKey(event.gameId, event.clientId)
    const entry = this.clientsByKey.get(key)
    if (
      entry === undefined ||
      !entry.entered ||
      entry.disconnecting ||
      this.shuttingDown ||
      this.closingGameIds.has(entry.gameId)
    ) {
      return
    }
    const acctKey = canonicalRealmKey(entry.accountName)

    if (
      this.consumeInGameWhisperRateLimit !== undefined &&
      !this.consumeInGameWhisperRateLimit(entry.accountName, entry.address)
    ) {
      if (!this.throttleNoticeInFlightByAccount.has(acctKey)) {
        this.throttleNoticeInFlightByAccount.add(acctKey)
        void this.sendChatToClient(
          entry.gameId,
          entry.clientId,
          'You are sending whispers too quickly; please wait.',
          { chatType: 0x04, color: 0x01, senderName: '' },
        ).finally(() => {
          this.throttleNoticeInFlightByAccount.delete(acctKey)
        })
      }
      return
    }

    const pending = this.inGameWhisperPendingCountByAccount.get(acctKey) ?? 0
    if (pending >= MAX_PENDING_INGAME_WHISPERS) {
      if (!this.backpressureNotifiedByAccount.has(acctKey)) {
        this.backpressureNotifiedByAccount.add(acctKey)
        void this.sendChatToClient(
          entry.gameId,
          entry.clientId,
          'Too many pending whispers; please wait.',
          { chatType: 0x04, color: 0x01, senderName: '' },
        )
      }
      return
    }

    this.inGameWhisperPendingCountByAccount.set(acctKey, pending + 1)
    const prev = this.inGameWhisperTailByAccount.get(acctKey)
    const runTask = async (): Promise<void> => {
      if (
        this.shuttingDown ||
        this.clientsByKey.get(key) !== entry ||
        !entry.entered ||
        entry.disconnecting ||
        this.closingGameIds.has(entry.gameId)
      ) {
        return
      }
      if (event.usageError !== undefined) {
        await this.sendChatToClient(entry.gameId, entry.clientId, event.usageError, {
          chatType: 0x04,
          color: 0x01,
          senderName: '',
        })
        return
      }
      if (this.onInGameWhisper === undefined) return
      try {
        await this.onInGameWhisper({
          ...event,
          charName: entry.charName,
          accountName: entry.accountName,
          ip: entry.address,
        })
      } catch (err) {
        this.logger.warn('game-manager', 'Error handling in-game whisper', {
          gameId: entry.gameId,
          clientId: entry.clientId,
          accountName: entry.accountName,
          charName: entry.charName,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    const tail: Promise<void> = (
      prev !== undefined ? prev.then(runTask, runTask) : runTask()
    ).finally(() => {
      const next = (this.inGameWhisperPendingCountByAccount.get(acctKey) ?? 0) - 1
      if (next <= 0) {
        this.inGameWhisperPendingCountByAccount.delete(acctKey)
      } else {
        this.inGameWhisperPendingCountByAccount.set(acctKey, next)
      }
      if (next < MAX_PENDING_INGAME_WHISPERS) {
        this.backpressureNotifiedByAccount.delete(acctKey)
      }
      if (this.inGameWhisperTailByAccount.get(acctKey) === tail) {
        this.inGameWhisperTailByAccount.delete(acctKey)
      }
    })
    this.inGameWhisperTailByAccount.set(acctKey, tail)
  }

  /** Broadcasts an in-game `S2C 0x26` system chat message to one room or all rooms. */
  async broadcastToRooms(
    gameId: number | 'all',
    message: string,
    opts?: {
      readonly senderName?: string | undefined
      readonly chatType?: number | undefined
      readonly color?: number | undefined
    },
  ): Promise<number> {
    if (this.scheduler === null) return 0
    if (gameId !== 'all') {
      return await this.scheduler.broadcastChat(gameId, 'all', message, opts)
    }
    const gids = Array.from(this.runtimeByGameId.keys())
    const counts = await Promise.all(
      gids.map((gid) => this.scheduler!.broadcastChat(gid, 'all', message, opts).catch(() => 0)),
    )
    let total = 0
    for (const c of counts) total += c
    return total
  }

  /** Returns `true` if `accountName` currently has any entered in-game character. */
  isAccountInGame(accountName: string, gameId?: number): boolean {
    const acctKey = canonicalRealmKey(accountName)
    for (const c of this.clientsByKey.values()) {
      if (c.entered && canonicalRealmKey(c.accountName) === acctKey) {
        if (gameId === undefined || c.gameId === gameId) return true
      }
    }
    return false
  }

  get activeGameCount(): number {
    return this.runtimeByGameId.size
  }

  get onlinePlayerCount(): number {
    let count = 0
    for (const c of this.clientsByKey.values()) {
      if (c.entered) count++
    }
    return count
  }

  get attachedClientCount(): number {
    return this.clientsByKey.size
  }

  get pendingTicketCount(): number {
    return this.pendingTickets.size
  }

  get graceClientCount(): number {
    let count = 0
    for (const c of this.clientsByKey.values()) {
      if (c.inGrace) count++
    }
    return count
  }
}
