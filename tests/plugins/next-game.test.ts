import { describe, expect, it } from 'vitest'
import {
  createNextGamePlugin,
  incrementGameName,
  NEXT_GAME_PLUGIN_ID,
  NEXT_GAME_TOOLBAR_BUTTON_ID,
  nextGamePlugin,
  type NextGamePluginInstance,
} from '../../plugins/next-game/index.ts'
import {
  containsCjkCharacters,
  validatePluginRegistry,
} from '../../src/client/plugin-host/api.ts'
import { PluginConfigStore } from '../../src/client/plugin-host/plugin-config-store.ts'
import {
  PluginHost,
  type PluginHostToolbarPort,
  type ToolbarContributionSpec,
} from '../../src/client/plugin-host/plugin-host.ts'
import { OnlineSession } from '../../src/client/session/online-session.ts'
import { SettingsStore } from '../../src/client/settings/settings-store.ts'
import {
  DATATBLS_CalculateMonsterStatsByLevel113c,
  STATLIST_GetUnitStat113c,
} from '../../src/server/common/statlist.ts'
import {
  GAME_GetEffectivePlayerCount113c,
  MONSTER_GetPlayerCountExpBonusPct113c,
  MONSTER_GetPlayerCountHpBonusPct113c,
} from '../../src/server/game/regpop-spawn-113c.ts'
import {
  LocalKernelD2gsAdapter113c,
  LocalLobbyProvider,
  registerDefaultLocalServerHooks,
} from '../../src/server-host/loopback-adapter.ts'
import {
  readD2sSave113c,
  verifyD2sChecksum,
  type ClientCommand,
  type D2OnlineFlow,
  type GameCreateSpec,
  type GameServerAdapter,
  type ServerEvent,
} from '../../src/netproto/index.ts'

function readKernelMonsterStats(
  adapter: LocalKernelD2gsAdapter113c,
  pMonster: number,
  classId: number,
): {
  readonly hp: number
  readonly maxHp: number
  readonly experience: number
  readonly monsterPlayerCount: number
  readonly baseMinHp: number
  readonly baseMaxHp: number
  readonly baseExp: number
} {
  const { m, pGame } = adapter.bridge
  const hp = STATLIST_GetUnitStat113c(m, pMonster, 6, 0) >> 8
  const maxHp = STATLIST_GetUnitStat113c(m, pMonster, 7, 0) >> 8
  const mlvl = STATLIST_GetUnitStat113c(m, pMonster, 12, 0) | 0
  const experience = STATLIST_GetUnitStat113c(m, pMonster, 13, 0) | 0
  const monsterPlayerCount = STATLIST_GetUnitStat113c(m, pMonster, 100, 0) | 0
  const bExpansion = m.u8((pGame + 0x6a) >>> 0) !== 0 || m.u32((pGame + 0x74) >>> 0) !== 0 ? 1 : 0
  const nDiff = m.u8((pGame + 0x6d) >>> 0) | 0
  const pCalcBlock = m.alloc(0x38) >>> 0
  m.fill(pCalcBlock, 0x38, 0)
  DATATBLS_CalculateMonsterStatsByLevel113c(m, classId, bExpansion, nDiff, mlvl, 7, pCalcBlock)
  return {
    hp,
    maxHp,
    experience,
    monsterPlayerCount,
    baseMinHp: m.u32(pCalcBlock) | 0,
    baseMaxHp: m.u32((pCalcBlock + 0x04) >>> 0) | 0,
    baseExp: m.u32((pCalcBlock + 0x10) >>> 0) | 0,
  }
}

class MemoryStorage implements Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  private readonly map = new Map<string, string>()
  getItem(key: string): string | null {
    return this.map.get(key) ?? null
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value)
  }
  removeItem(key: string): void {
    this.map.delete(key)
  }
}

function createMockGameAdapter(initialEvents: readonly ServerEvent[] = []): GameServerAdapter {
  const listeners = new Set<(ev: ServerEvent) => void>()
  let attached = false
  return {
    state: 'ingame',
    stats: {
      rttMs: 24,
      bytesIn: 0,
      bytesOut: 0,
      packetsIn: 0,
      packetsOut: 0,
      unknownPackets: 0,
      opaquePackets: 0,
      protocolErrors: 0,
    },
    onEvent(cb) {
      listeners.add(cb)
      if (!attached) {
        attached = true
        for (const ev of initialEvents) {
          cb(ev)
        }
      }
      return () => {
        listeners.delete(cb)
      }
    },
    onClose() {
      return () => {}
    },
    send() {},
    leave() {},
  }
}

describe('next-game plugin (+1 seamless room switcher)', () => {
  it('increments room numbers while preserving zero-padding and 15-character limit', () => {
    expect(incrementGameName('baal-01')).toBe('baal-02')
    expect(incrementGameName('baal-09')).toBe('baal-10')
    expect(incrementGameName('baal-99')).toBe('baal-100')
    expect(incrementGameName('mf1')).toBe('mf2')
    expect(incrementGameName('cow')).toBe('cow1')
    expect(incrementGameName('1')).toBe('2')
    expect(incrementGameName('')).toBe('game1')
    // 15-char cap check: "abcdefghijklm99" (15 chars) -> "abcdefghijkl100" (15 chars)
    const capped = incrementGameName('abcdefghijklm99')
    expect(capped).toBe('abcdefghijkl100')
    expect(capped.length).toBeLessThanOrEqual(15)
  })

  it('registers toolbar button with label "+1" and passes bilingual validation', async () => {
    expect(() => validatePluginRegistry([nextGamePlugin])).not.toThrow()
    expect(containsCjkCharacters(nextGamePlugin.name.en)).toBe(false)
    expect(containsCjkCharacters(nextGamePlugin.description.en)).toBe(false)

    const settingsStore = new SettingsStore({
      storage: new MemoryStorage(),
      defaultLang: 'zh',
      syncGlobalLang: false,
    })
    const session = new OnlineSession({ settingsStore, leaseStorage: null })
    const buttons = new Map<string, Extract<ToolbarContributionSpec, { kind: 'button' }>>()
    const toolbarPort: PluginHostToolbarPort = {
      setPluginsButtonState() {},
      addContribution(spec) {
        if (spec.kind === 'button') {
          buttons.set(spec.domId, spec)
        }
        return () => {
          buttons.delete(spec.domId)
        }
      },
    }

    const plugin = createNextGamePlugin({ settleDelayMs: 0, retryDelayMs: 0 })
    const configStore = new PluginConfigStore([plugin], { storage: new MemoryStorage() })
    const host = new PluginHost({
      plugins: [plugin],
      configStore,
      session,
      toolbar: toolbarPort,
      settingsStore,
      autoStart: false,
    })

    await host.start()

    const btn = buttons.get(NEXT_GAME_TOOLBAR_BUTTON_ID)
    expect(btn).toBeDefined()
    expect(btn?.label).toEqual({ zh: '+1', en: '+1' })

    // Clicking while not in game sets a friendly warning status without throwing
    btn?.onClick()
    const warnStatus = host.getStatus(NEXT_GAME_PLUGIN_ID)
    expect(warnStatus.level).toBe('warn')
    expect(containsCjkCharacters(warnStatus.text.en)).toBe(false)

    // Disabling removes the "+1" toolbar button
    await host.setEnabled(NEXT_GAME_PLUGIN_ID, false)
    expect(buttons.has(NEXT_GAME_TOOLBAR_BUTTON_ID)).toBe(false)

    await host.destroy()
    session.destroy()
  })

  it('leaves current game, increments room +1, retries transient CHARLOCKED, and teleports directly to current Act town without entering lobby phase', async () => {
    const createdSpecs: GameCreateSpec[] = []
    const joinedGames: Array<{ name: string; password: string }> = []
    let leaveToLobbyCount = 0
    let joinAttemptsForGame2 = 0

    const mockFlow: D2OnlineFlow = {
      state: 'idle',
      sessionLost: null,
      onState: () => () => {},
      onSessionLost: () => () => {},
      async connectBnet() {},
      async connect() {},
      async loginOrRegister() {},
      onChannelEvent: () => () => {},
      onChatEvent: () => () => {},
      async createAccount() {},
      async login() {},
      async listRealms() {
        return [{ id: 1, title: 'D2CS', description: 'Realm' }]
      },
      async enterRealm() {
        return [
          {
            name: 'SorcRunner',
            charClass: 1,
            level: 88,
            act: 3,
            difficulty: 2,
            hardcore: false,
            expansion: true,
            ladder: true,
            dead: false,
            expiresAt: 0,
            equipmentGraphics: new Uint8Array(0),
            rawStatString: new Uint8Array(0),
          },
        ]
      },
      async realmLogon() {
        return []
      },
      async listCharacters() {
        return []
      },
      async listChars() {
        return []
      },
      async createCharacter() {},
      async createChar() {},
      async deleteCharacter() {},
      async deleteChar() {},
      async upgradeCharacter() {},
      async upgradeChar() {},
      async selectCharacter() {},
      async charLogon() {},
      async listGames() {
        return []
      },
      async getGameInfo() {
        throw new Error('not used')
      },
      async createGame(spec) {
        createdSpecs.push(spec)
      },
      async joinGame(name, password = '') {
        joinedGames.push({ name, password })
        if (name === 'meph-01') {
          return createMockGameAdapter([
            {
              type: 'GameFlags',
              difficulty: 2,
              hardcore: false,
              expansion: true,
              ladder: true,
            },
            {
              type: 'LoadAct',
              act: 2, // 0-based Act 3
              mapSeed: 0x11112222,
              areaId: 102, // Durance of Hate Level 3
            },
            {
              type: 'UnitAssign',
              isSelf: true,
              unit: {
                unitType: 0,
                id: 1,
                classId: 1,
                name: 'SorcRunner',
                x: 17560,
                y: 8068,
              },
            },
          ])
        }
        // Simulate transient PvPGN d2dbs CHARLOCKED (0xB4 reason=0x06) on the first attempt of meph-02
        joinAttemptsForGame2++
        if (joinAttemptsForGame2 === 1) {
          const err = Object.assign(
            new Error('Unable to enter game: character is already in a game, reason=0x06'),
            { packetId: 0xb4 },
          )
          throw err
        }
        // Second attempt succeeds and spawns the player in Act 3 Town (Kurast Docks, areaId 75)
        return createMockGameAdapter([
          {
            type: 'GameFlags',
            difficulty: 2,
            hardcore: false,
            expansion: true,
            ladder: true,
          },
          {
            type: 'LoadAct',
            act: 2, // 0-based Act 3
            mapSeed: 0x33334444,
            areaId: 75, // Kurast Docks (Act 3 Town)
          },
          {
            type: 'UnitAssign',
            isSelf: true,
            unit: {
              unitType: 0,
              id: 1,
              classId: 1,
              name: 'SorcRunner',
              x: 5160,
              y: 5060,
            },
          },
          {
            type: 'UnitReassign',
            unitType: 0,
            id: 1,
            at: {
              x: 5160,
              y: 5060,
            },
            snap: true,
          },
        ])
      },
      async enterChat() {},
      async joinChannel() {},
      async sendChannelChat() {},
      async sendChat() {},
      async leaveToLobby() {
        leaveToLobbyCount++
      },
      async close() {},
    }

    const settingsStore = new SettingsStore({
      storage: new MemoryStorage(),
      defaultLang: 'zh',
      syncGlobalLang: false,
    })
    const session = new OnlineSession({
      settingsStore,
      leaseStorage: null,
      flowFactory: () => mockFlow,
    })

    await session.login({ username: 'hero', password: 'pw' })
    await session.selectCharacter('SorcRunner')
    await session.enterGame({
      mode: 'create',
      spec: {
        name: 'meph-01',
        password: '123',
        description: 'runs',
        difficulty: 2,
        maxPlayers: 8,
        levelDiff: 0xff,
      },
    })

    expect(session.phase).toBe('ingame')
    expect(session.getSnapshot().activeGameName).toBe('meph-01')
    expect(session.world.areaId).toBe(102)
    expect(session.world.self.x).toBe(17560)
    expect(session.world.self.y).toBe(8068)

    // Track every phase change emitted while switching from meph-01 -> meph-02
    const observedPhases: string[] = []
    session.onStateChange((snap) => {
      observedPhases.push(snap.phase)
    })

    let clickHandler: (() => void) | undefined
    const plugin = createNextGamePlugin({
      settleDelayMs: 0,
      retryDelayMs: 1,
      maxJoinAttempts: 3,
    })
    const host = new PluginHost({
      plugins: [plugin],
      configStore: new PluginConfigStore([plugin], { storage: new MemoryStorage() }),
      session,
      toolbar: {
        setPluginsButtonState() {},
        addContribution(spec) {
          if (spec.kind === 'button' && spec.domId === NEXT_GAME_TOOLBAR_BUTTON_ID) {
            clickHandler = spec.onClick
          }
          return () => {}
        },
      },
      settingsStore,
      autoStart: false,
    })

    await host.start()
    expect(clickHandler).toBeDefined()

    const inst = host.getInstance<NextGamePluginInstance>(NEXT_GAME_PLUGIN_ID)
    expect(inst).not.toBeNull()

    const nextRoom = await inst!.stepToNextGame()
    expect(nextRoom).toBe('meph-02')
    expect(leaveToLobbyCount).toBe(1)
    expect(joinAttemptsForGame2).toBe(2)
    expect(createdSpecs.at(-1)?.name).toBe('meph-02')
    expect(createdSpecs.at(-1)?.difficulty).toBe(2)

    // Crucial: session NEVER entered 'lobby' or 'entering-game', preventing any lobby UI flash!
    expect(observedPhases).not.toContain('lobby')
    expect(session.phase).toBe('ingame')
    expect(session.getSnapshot().activeGameName).toBe('meph-02')

    // Player is now standing in Act 3 Town (Kurast Docks, areaId 75) at (5160, 5060)
    expect(session.world.areaId).toBe(75)
    expect(session.world.self.x).toBe(5160)
    expect(session.world.self.y).toBe(5060)

    const status = host.getStatus(NEXT_GAME_PLUGIN_ID)
    expect(status.level).toBe('ok')
    expect(status.text.zh).toContain('meph-02')
    expect(containsCjkCharacters(status.text.en)).toBe(false)

    await host.destroy()
    session.destroy()
  })

  it('Issue #1703: +1 next-game inherits /players N and scales monster HP, XP, combat StatList, and drop monsterPlayerCount in the new room', async () => {
    const lobby = registerDefaultLocalServerHooks({ seed: 0x1703 })
    await lobby.createCharacter({ name: 'P8Runner', classId: 1 })

    const createdSpecs: GameCreateSpec[] = []
    const adaptersByGame = new Map<string, LocalKernelD2gsAdapter113c>()
    const bootstrapMonByGame = new Map<string, number>()
    const sentByGame = new Map<string, ClientCommand[]>()
    const TEST_MON_CLASS_ID = 0 // skeleton1 (Normal, bNoMult=0)

    const createRoomAdapter = async (
      gameName: string,
      spec?: GameCreateSpec,
    ): Promise<LocalKernelD2gsAdapter113c> => {
      const adapter = await lobby.enterGame({
        mode: 'create',
        charName: 'P8Runner',
        gameName,
        name: gameName,
        difficulty: spec?.difficulty ?? 0,
        playersX: spec?.playersX,
        spec,
      })
      // Spawn an initial preset monster during room initialization to verify
      // monsters created at room bootstrap also inherit /players N in d2kern-113c.
      const { pMonster } = adapter.bridge.createKernelMonsterInRoom({
        classId: TEST_MON_CLASS_ID,
        x: 5045,
        y: 5045,
      })
      bootstrapMonByGame.set(gameName, pMonster)
      const recorded: ClientCommand[] = []
      const origSend = adapter.send.bind(adapter)
      adapter.send = (cmd: ClientCommand): void => {
        recorded.push(cmd)
        origSend(cmd)
      }
      adaptersByGame.set(gameName, adapter)
      sentByGame.set(gameName, recorded)
      return adapter
    }

    let lastCreatedSpec: GameCreateSpec | undefined
    const mockFlow: D2OnlineFlow = {
      state: 'idle',
      sessionLost: null,
      onState: () => () => {},
      onSessionLost: () => () => {},
      async connectBnet() {},
      async connect() {},
      async loginOrRegister() {},
      onChannelEvent: () => () => {},
      onChatEvent: () => () => {},
      async createAccount() {},
      async login() {},
      async listRealms() {
        return [{ id: 1, title: 'D2CS', description: 'Realm' }]
      },
      async enterRealm() {
        return [
          {
            name: 'P8Runner',
            charClass: 1,
            level: 80,
            act: 1,
            difficulty: 0,
            hardcore: false,
            expansion: true,
            ladder: true,
            dead: false,
            expiresAt: 0,
            equipmentGraphics: new Uint8Array(0),
            rawStatString: new Uint8Array(0),
          },
        ]
      },
      async realmLogon() {
        return []
      },
      async listCharacters() {
        return []
      },
      async listChars() {
        return []
      },
      async createCharacter() {},
      async createChar() {},
      async deleteCharacter() {},
      async deleteChar() {},
      async upgradeCharacter() {},
      async upgradeChar() {},
      async selectCharacter() {},
      async charLogon() {},
      async listGames() {
        return []
      },
      async getGameInfo() {
        throw new Error('not used')
      },
      async createGame(spec) {
        createdSpecs.push(spec)
        lastCreatedSpec = spec
      },
      async joinGame(name) {
        return await createRoomAdapter(name, lastCreatedSpec)
      },
      async enterChat() {},
      async joinChannel() {},
      async sendChannelChat() {},
      async sendChat() {},
      async leaveToLobby() {},
      async close() {},
    }

    const settingsStore = new SettingsStore({
      storage: new MemoryStorage(),
      defaultLang: 'zh',
      syncGlobalLang: false,
    })
    const session = new OnlineSession({
      settingsStore,
      leaseStorage: null,
      flowFactory: () => mockFlow,
    })

    await session.login({ username: 'hero', password: 'pw' })
    await session.selectCharacter('P8Runner')
    await session.enterGame({
      mode: 'create',
      spec: {
        name: 'run-01',
        password: '',
        description: '',
        difficulty: 0,
        maxPlayers: 8,
        levelDiff: 0xff,
      },
    })

    const adapter1 = adaptersByGame.get('run-01')!
    expect(adapter1).toBeInstanceOf(LocalKernelD2gsAdapter113c)
    adapter1.stepFrame()
    expect(adapter1.getPlayersX()).toBe(1)
    expect(adapter1.bridge.getPlayersX()).toBe(1)
    expect(GAME_GetEffectivePlayerCount113c(adapter1.bridge.m, adapter1.bridge.pGame)).toBe(1)

    // Record 1-player baseline stats for bootstrap monster in run-01
    const mon1 = readKernelMonsterStats(adapter1, bootstrapMonByGame.get('run-01')!, TEST_MON_CLASS_ID)
    expect(mon1.baseMinHp).toBeGreaterThan(0)
    expect(mon1.maxHp).toBeGreaterThanOrEqual(mon1.baseMinHp)
    expect(mon1.maxHp).toBeLessThanOrEqual(mon1.baseMaxHp)
    expect(mon1.hp).toBe(mon1.maxHp)
    expect(mon1.experience).toBe(mon1.baseExp)
    expect(mon1.monsterPlayerCount).toBe(1)

    // /players is a local command only for gameType 0 (local kernel), as main.ts attaches it
    session.world.gameType = 0
    // Set /players 8 in run-01 -> scales newly spawned monsters per 1.13c D2Game:0x6FCCFDB0 (+350% HP/XP)
    expect(session.submitChatInput('/players 8', 1_000)).toBe(true)
    adapter1.stepFrame()
    expect(adapter1.getPlayersX()).toBe(8)
    expect(adapter1.bridge.getPlayersX()).toBe(8)
    expect(GAME_GetEffectivePlayerCount113c(adapter1.bridge.m, adapter1.bridge.pGame)).toBe(8)
    expect(MONSTER_GetPlayerCountHpBonusPct113c(adapter1.bridge.m, 8)).toBe(350)
    expect(MONSTER_GetPlayerCountExpBonusPct113c(adapter1.bridge.m, 8)).toBe(350)

    const p8InRun1 = adapter1.bridge.createKernelMonsterInRoom({
      classId: TEST_MON_CLASS_ID,
      x: 5048,
      y: 5048,
    })
    const p8InRun1Stats = readKernelMonsterStats(adapter1, p8InRun1.pMonster, TEST_MON_CLASS_ID)
    const expectedP8Exp = Math.floor((mon1.baseExp * 9) / 2)
    expect(p8InRun1Stats.monsterPlayerCount).toBe(8)
    expect(p8InRun1Stats.hp).toBe(p8InRun1Stats.maxHp)
    expect(p8InRun1Stats.maxHp).toBeGreaterThanOrEqual(Math.floor((mon1.baseMinHp * 9) / 2))
    expect(p8InRun1Stats.maxHp).toBeLessThanOrEqual(Math.floor((mon1.baseMaxHp * 9) / 2))
    expect(p8InRun1Stats.experience).toBe(expectedP8Exp)
    // Authentic 1.13c rule: already-spawned monster retains its spawn-time player count
    expect(readKernelMonsterStats(adapter1, bootstrapMonByGame.get('run-01')!, TEST_MON_CLASS_ID).monsterPlayerCount).toBe(1)

    // Activate next-game (+1) plugin and step from run-01 -> run-02
    const plugin = createNextGamePlugin({ settleDelayMs: 0, retryDelayMs: 0 })
    const host = new PluginHost({
      plugins: [plugin],
      configStore: new PluginConfigStore([plugin], { storage: new MemoryStorage() }),
      session,
      toolbar: {
        setPluginsButtonState() {},
        addContribution() {
          return () => {}
        },
      },
      settingsStore,
      autoStart: false,
    })
    await host.start()
    const inst = host.getInstance<NextGamePluginInstance>(NEXT_GAME_PLUGIN_ID)!

    const nextRoom2 = await inst.stepToNextGame()
    expect(nextRoom2).toBe('run-02')
    expect(createdSpecs.at(-1)?.name).toBe('run-02')
    expect(createdSpecs.at(-1)?.playersX).toBe(8)

    const adapter2 = adaptersByGame.get('run-02')!
    expect(adapter2).toBeInstanceOf(LocalKernelD2gsAdapter113c)
    // Single-player map seed is preserved on same-difficulty +1 room switch
    expect(adapter2.mapSeed).toBe(adapter1.mapSeed)
    // Even before stepping a frame, playersX is already 8 on the new room's kernel bridge
    expect(adapter2.getPlayersX()).toBe(8)
    expect(adapter2.bridge.getPlayersX()).toBe(8)
    expect(GAME_GetEffectivePlayerCount113c(adapter2.bridge.m, adapter2.bridge.pGame)).toBe(8)
    adapter2.stepFrame()
    expect(adapter2.getPlayersX()).toBe(8)

    // Verify wire command 'players set to 8' was also sent to run-02 for remote D2GS parity
    expect(
      sentByGame.get('run-02')?.some((c) => c.type === 'Chat' && c.text === 'players set to 8'),
    ).toBe(true)
    // Verify top-left chat overlay shows 'players set to 8' exactly once (no duplicate spam)
    expect(
      session.world.activeChatOverlayEntries.filter(
        (m) => m.kind === 'system' && m.text.toLowerCase() === 'players set to 8',
      ),
    ).toHaveLength(1)

    // Verify bootstrap monster spawned during run-02 room creation AND newly spawned monsters in run-02
    // both have 8-player HP, XP, and STAT_MONSTER_PLAYERCOUNT (100) = 8 (for NoDrop calculation)
    const bootstrapMon2 = readKernelMonsterStats(adapter2, bootstrapMonByGame.get('run-02')!, TEST_MON_CLASS_ID)
    expect(bootstrapMon2.baseMinHp).toBeGreaterThan(0)
    // Identical SP mapSeed produces the exact same initial monster HP roll -> exact 4.5x scaling
    expect(bootstrapMon2.maxHp).toBe(Math.floor((mon1.maxHp * 9) / 2))
    expect(bootstrapMon2.hp).toBe(bootstrapMon2.maxHp)
    expect(bootstrapMon2.experience).toBe(Math.floor((bootstrapMon2.baseExp * 9) / 2))
    expect(bootstrapMon2.monsterPlayerCount).toBe(8)

    const spawnedInRun2 = adapter2.bridge.createKernelMonsterInRoom({
      classId: TEST_MON_CLASS_ID,
      x: 5052,
      y: 5052,
    })
    const spawnedInRun2Stats = readKernelMonsterStats(adapter2, spawnedInRun2.pMonster, TEST_MON_CLASS_ID)
    expect(spawnedInRun2Stats.baseMinHp).toBeGreaterThan(0)
    expect(spawnedInRun2Stats.hp).toBe(spawnedInRun2Stats.maxHp)
    expect(spawnedInRun2Stats.maxHp).toBeGreaterThanOrEqual(Math.floor((spawnedInRun2Stats.baseMinHp * 9) / 2))
    expect(spawnedInRun2Stats.maxHp).toBeLessThanOrEqual(Math.floor((spawnedInRun2Stats.baseMaxHp * 9) / 2))
    expect(spawnedInRun2Stats.experience).toBe(Math.floor((spawnedInRun2Stats.baseExp * 9) / 2))
    expect(spawnedInRun2Stats.monsterPlayerCount).toBe(8)

    // Verify exported .d2s remains valid and keeps the SP map seed
    const exportedD2s = adapter2.exportD2s()
    expect(verifyD2sChecksum(exportedD2s)).toBe(true)
    expect(readD2sSave113c(exportedD2s).mapSeed).toBe(adapter1.mapSeed)

    await host.destroy()
    session.destroy()
    registerDefaultLocalServerHooks()
  })

  it('Issue #1703: Single Player standalone session supports +1 next-game and preserves /players N monster scaling', async () => {
    const lobby = registerDefaultLocalServerHooks({ seed: 0x2703 })
    await lobby.createCharacter({ name: 'SoloP8', classId: 1 })
    const characters = await lobby.listCharacters()
    const TEST_MON_CLASS_ID = 0 // skeleton1

    const settingsStore = new SettingsStore({
      storage: new MemoryStorage(),
      defaultLang: 'zh',
      syncGlobalLang: false,
    })
    const session = new OnlineSession({ settingsStore, leaseStorage: null })

    const adapter1 = await lobby.enterGame({ charName: 'SoloP8', difficulty: 0 })
    expect(adapter1).toBeInstanceOf(LocalKernelD2gsAdapter113c)
    session.attachGameServer(adapter1, {
      localCharacter: {
        characters,
        selectedName: 'SoloP8',
        writeProgression: (name, prog) => lobby.writeCharacterProgression(name, prog),
      },
    })
    session.tick(40, 40)
    expect(session.phase).toBe('ingame')
    expect(session.getSnapshot().activeGameName).toBe('SoloP81')

    expect(session.submitChatInput('/players 7', 100)).toBe(true)
    session.tick(40, 80)
    expect(adapter1.getPlayersX()).toBe(7)
    expect(adapter1.bridge.getPlayersX()).toBe(7)

    const plugin = createNextGamePlugin({ settleDelayMs: 0, retryDelayMs: 0 })
    const host = new PluginHost({
      plugins: [plugin],
      configStore: new PluginConfigStore([plugin], { storage: new MemoryStorage() }),
      session,
      toolbar: {
        setPluginsButtonState() {},
        addContribution() {
          return () => {}
        },
      },
      settingsStore,
      autoStart: false,
    })
    await host.start()
    const inst = host.getInstance<NextGamePluginInstance>(NEXT_GAME_PLUGIN_ID)!

    const nextRoom = await inst.stepToNextGame()
    expect(nextRoom).toBe('SoloP82')
    expect(session.phase).toBe('ingame')
    expect(session.getSnapshot().activeGameName).toBe('SoloP82')

    const adapter2 = (session as unknown as { gameAdapter: LocalKernelD2gsAdapter113c }).gameAdapter
    expect(adapter2).toBeInstanceOf(LocalKernelD2gsAdapter113c)
    expect(adapter2.mapSeed).toBe(adapter1.mapSeed)
    expect(adapter2.getPlayersX()).toBe(7)
    expect(adapter2.bridge.getPlayersX()).toBe(7)
    expect(GAME_GetEffectivePlayerCount113c(adapter2.bridge.m, adapter2.bridge.pGame)).toBe(7)

    const { pMonster } = adapter2.bridge.createKernelMonsterInRoom({
      classId: TEST_MON_CLASS_ID,
      x: 5045,
      y: 5045,
    })
    const mon = readKernelMonsterStats(adapter2, pMonster, TEST_MON_CLASS_ID)
    // 7 players -> +300% = (7 + 1) / 2 = 4x base HP and XP, STAT_MONSTER_PLAYERCOUNT (100) = 7
    expect(MONSTER_GetPlayerCountHpBonusPct113c(adapter2.bridge.m, 7)).toBe(300)
    expect(MONSTER_GetPlayerCountExpBonusPct113c(adapter2.bridge.m, 7)).toBe(300)
    expect(mon.hp).toBe(mon.maxHp)
    expect(mon.maxHp).toBeGreaterThanOrEqual(mon.baseMinHp * 4)
    expect(mon.maxHp).toBeLessThanOrEqual(mon.baseMaxHp * 4)
    expect(mon.maxHp % 4).toBe(0)
    expect(mon.experience).toBe(mon.baseExp * 4)
    expect(mon.monsterPlayerCount).toBe(7)

    const exportedD2s = adapter2.exportD2s()
    expect(verifyD2sChecksum(exportedD2s)).toBe(true)
    expect(readD2sSave113c(exportedD2s).mapSeed).toBe(adapter1.mapSeed)

    await host.destroy()
    session.destroy()
    registerDefaultLocalServerHooks()
  })
})
