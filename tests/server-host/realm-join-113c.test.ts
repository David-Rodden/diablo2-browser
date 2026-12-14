/**
 * Closed-realm join path of `D2gsKernelBridge113c` (`realmHost` option).
 *
 * Ground truth is the real 1.13c `D2Game.dll` hosted as a realm server by
 * `tools/oracle/realm-probe/`; the observations these tests pin down are recorded in
 * `kb/network/d2game-realm-host-interface-113c.md` (sections 4 and 5):
 *
 * - realm game: `bGameType = 0`, callback table registered at `[0x6FD31C3C]` / `[0x6FD31C40]`;
 * - `C2S 0x68` is answered through FindPlayerToken, a rejected token gets no reply;
 * - accepted: `S2C 0x01` + `S2C 0x00`, GetDatabaseCharacter, and `S2C 0x02` only once the host
 *   has delivered the save (`#10035`) with the echoed player data;
 * - `C2S 0x6B` validates the character status (`0x6FD0BAF0`) and reports the translated wire code
 *   (`0x6FD19F68`): ladder character into a non-ladder game -> `B4 1A`, non-ladder character into
 *   a ladder game -> `B4 19`;
 * - EnterGame on the join tick, LeaveGame on removal (class / level `0` without a player unit).
 */

import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'

import { writeD2sChecksum } from '../../src/netproto/d2s/d2s-format.ts'
import {
  LocalKernelD2gsAdapter113c,
  REALM_JOIN_ERROR_WIRE_CODES_6FD19F68_113C,
  compareFileTime113c,
  translateJoinErrorToWire_6FD0DD59_113c,
  validateCharacterStatusForGame_6FD0BAF0_113c,
  type D2gsRealmEnterGameInfo113c,
  type D2gsRealmHost113c,
  type D2gsRealmLeaveGameInfo113c,
  type RealmStatusCheckInput113c,
} from '../../src/server-host/index.ts'
import { encodeC2s0x68Logon } from '../../tools/oracle/multi-client-replay.ts'
import {
  getSharedBootstrapResolver,
  type AreaBootstrapResolver,
} from '../oracle/play/play-recording-suite-helper.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const SAVES = resolve(HERE, '../fixtures/oracle/saves/k9')

const TOKEN = 0x00001234
const PLAYER_DATA = 0x50524f42
const PLAYER_INFO = { lo: 0x4d41524b, hi: 0x01d00000 } as const

function loadSave(name: string): Uint8Array {
  return new Uint8Array(readFileSync(resolve(SAVES, name)))
}

/** Returns a copy of `save` with status flag bits changed and the header checksum rewritten. */
function withStatus(save: Uint8Array, set: number, clear = 0): Uint8Array {
  const out = save.slice()
  out[0x24] = ((out[0x24]! & ~clear) | set) & 0xff
  writeD2sChecksum(out)
  return out
}

interface RealmHarness {
  readonly adapter: LocalKernelD2gsAdapter113c
  readonly gameId: number
  readonly tokenCalls: Array<{ readonly charName: string; readonly token: number; readonly gameId: number }>
  readonly charRequests: Array<{ readonly clientId: number; readonly charName: string; readonly accountName: string }>
  readonly entered: D2gsRealmEnterGameInfo113c[]
  readonly left: D2gsRealmLeaveGameInfo113c[]
  readonly packets: Map<number, Uint8Array[]>
  opcodes(clientId: number): number[]
  close(): void
}

function createRealmGame(
  resolver: AreaBootstrapResolver,
  hostSave: Uint8Array,
  hostOverrides: Partial<D2gsRealmHost113c> = {},
): RealmHarness {
  const tokenCalls: RealmHarness['tokenCalls'] = []
  const charRequests: RealmHarness['charRequests'] = []
  const entered: D2gsRealmEnterGameInfo113c[] = []
  const left: D2gsRealmLeaveGameInfo113c[] = []
  const realmHost: D2gsRealmHost113c = {
    findPlayerToken(charName, token, gameId) {
      tokenCalls.push({ charName, token, gameId })
      return token === TOKEN ? { accountName: 'acct', playerData: PLAYER_DATA } : null
    },
    getDatabaseCharacter(clientId, charName, accountName) {
      charRequests.push({ clientId, charName, accountName })
    },
    enterGame(info) {
      entered.push(info)
    },
    leaveGame(info) {
      left.push(info)
    },
    ...hostOverrides,
  }
  const adapter = new LocalKernelD2gsAdapter113c({
    charName: 'MpSorc',
    d2s: hostSave,
    difficulty: 0,
    mapSeed: 0x12345678,
    resolveAreaBootstrap: resolver,
    realmHost,
  })
  const packets = new Map<number, Uint8Array[]>()
  const unsub = adapter.bridge.onUncompressedS2CPacket((pkt) => {
    let list = packets.get(pkt.clientId)
    if (list === undefined) {
      list = []
      packets.set(pkt.clientId, list)
    }
    list.push(pkt.bytes.slice())
  })
  adapter.bridge.stepFrame()
  return {
    adapter,
    gameId: adapter.bridge.m.u16((adapter.bridge.pGame + 0x28) >>> 0),
    tokenCalls,
    charRequests,
    entered,
    left,
    packets,
    opcodes: (clientId) => (packets.get(clientId) ?? []).map((p) => p[0]!),
    close: () => {
      unsub()
      adapter.close()
    },
  }
}

function attachRealmClient(h: RealmHarness, clientId: number, charName: string, charClass: number) {
  return h.adapter.bridge.registerHeadlessClient(clientId, {
    defaultCharName: charName,
    defaultCharClass: charClass as 0 | 1 | 2 | 3 | 4 | 5 | 6,
    wireFormat: 'uncompressed',
    deferJoinTick: true,
    logonComplete: true,
  })
}

/** `C2S 0x68` .. `C2S 0x6B` for one realm client; returns the `S2C 0xB4` wire code or `null`. */
function joinRealmClient(
  h: RealmHarness,
  clientId: number,
  charName: string,
  charClass: number,
  save: Uint8Array,
  playerInfo: { readonly lo: number; readonly hi: number } = PLAYER_INFO,
): number | null {
  attachRealmClient(h, clientId, charName, charClass)
  h.adapter.bridge.feedC2SPacket(clientId, encodeC2s0x68Logon(charClass, charName, h.gameId, TOKEN))
  h.adapter.bridge.stepFrame()
  expect(h.adapter.bridge.deliverRealmCharacter(clientId, { save, playerData: PLAYER_DATA, playerInfo })).toBe(
    save.byteLength,
  )
  h.adapter.bridge.feedC2SPacket(clientId, new Uint8Array([0x6b]))
  h.adapter.bridge.stepFrame()
  h.adapter.bridge.stepFrame()
  const reject = (h.packets.get(clientId) ?? []).find((p) => p[0] === 0xb4)
  if (reject === undefined) return null
  expect(reject.byteLength).toBe(5)
  return new DataView(reject.buffer, reject.byteOffset, 5).getUint32(1, true)
}

describe('closed-realm status validation (D2Game:0x6FD0BAF0) and wire translation (0x6FD19F68)', () => {
  const base: RealmStatusCheckInput113c = {
    statusWord: 0x20,
    gameExpansion: true,
    gameLadder: false,
    gameHardcore: false,
    difficulty: 0,
    realm: true,
    playerInfo: { lo: 1, hi: 0 },
    ladderSeasonStart: { lo: 0, hi: 0 },
  }
  const check = (over: Partial<RealmStatusCheckInput113c>): number =>
    validateCharacterStatusForGame_6FD0BAF0_113c({ ...base, ...over })

  it('translates internal codes through the 27-entry table, out-of-range through index 1', () => {
    expect(REALM_JOIN_ERROR_WIRE_CODES_6FD19F68_113C.length).toBe(27)
    expect(translateJoinErrorToWire_6FD0DD59_113c(0x19)).toBe(0x1a)
    expect(translateJoinErrorToWire_6FD0DD59_113c(0x1a)).toBe(0x19)
    expect(translateJoinErrorToWire_6FD0DD59_113c(0x08)).toBe(0x18)
    expect(translateJoinErrorToWire_6FD0DD59_113c(0x09)).toBe(0x17)
    expect(translateJoinErrorToWire_6FD0DD59_113c(0x0b)).toBe(0x14)
    expect(translateJoinErrorToWire_6FD0DD59_113c(0x1b)).toBe(0x0e)
    expect(translateJoinErrorToWire_6FD0DD59_113c(-1)).toBe(0x0e)
  })

  it('compares FILETIME values as unsigned 64-bit integers', () => {
    expect(compareFileTime113c({ lo: 0, hi: 0x80000000 }, { lo: 0xffffffff, hi: 0x7fffffff })).toBe(1)
    expect(compareFileTime113c({ lo: 0x80000000, hi: 1 }, { lo: 0x7fffffff, hi: 1 })).toBe(1)
    expect(compareFileTime113c({ lo: 5, hi: 1 }, { lo: 5, hi: 1 })).toBe(0)
    expect(compareFileTime113c({ lo: 5, hi: 0 }, { lo: 4, hi: 1 })).toBe(-1)
  })

  it('checks expansion, ladder, hardcore and difficulty progression in the binary order', () => {
    expect(check({})).toBe(0)
    expect(check({ gameExpansion: false })).toBe(0x08)
    expect(check({ statusWord: 0x00 })).toBe(0x09)
    // Ladder (realm only): a ladder flag counts only when the player info is later than the season start.
    expect(check({ statusWord: 0x60 })).toBe(0x19)
    expect(check({ statusWord: 0x60, gameLadder: true })).toBe(0)
    expect(check({ gameLadder: true })).toBe(0x1a)
    expect(check({ statusWord: 0x60, gameLadder: true, playerInfo: { lo: 0, hi: 0 } })).toBe(0x1a)
    expect(check({ statusWord: 0x60, playerInfo: { lo: 0, hi: 0 } })).toBe(0)
    expect(check({ statusWord: 0x60, realm: false })).toBe(0)
    expect(check({ gameLadder: true, realm: false })).toBe(0)
    // Expansion mismatch is reported before the ladder mismatch.
    expect(check({ statusWord: 0x40, gameLadder: false })).toBe(0x09)
    // Hardcore.
    expect(check({ statusWord: 0x2c, gameHardcore: true })).toBe(0x0a)
    expect(check({ statusWord: 0x24 })).toBe(0x0b)
    expect(check({ statusWord: 0x24, gameHardcore: true })).toBe(0)
    expect(check({ gameHardcore: true })).toBe(0x0c)
    // Difficulty progression (bits 8..12): expansion needs 5 / 10, classic 4 / 8.
    expect(check({ difficulty: 1, statusWord: 0x0420 })).toBe(0x0d)
    expect(check({ difficulty: 1, statusWord: 0x0520 })).toBe(0)
    expect(check({ difficulty: 2, statusWord: 0x0920 })).toBe(0x0e)
    expect(check({ difficulty: 2, statusWord: 0x0a20 })).toBe(0)
    expect(check({ difficulty: 1, statusWord: 0x0300, gameExpansion: false })).toBe(0x0d)
    expect(check({ difficulty: 1, statusWord: 0x0400, gameExpansion: false })).toBe(0)
    expect(check({ difficulty: 2, statusWord: 0x0700, gameExpansion: false })).toBe(0x0e)
    expect(check({ difficulty: 2, statusWord: 0x0800, gameExpansion: false })).toBe(0)
  })
})

describe('closed-realm join through D2gsKernelBridge113c', () => {
  let resolver: AreaBootstrapResolver
  let hostSave: Uint8Array
  let palSave: Uint8Array

  beforeAll(async () => {
    resolver = await getSharedBootstrapResolver()
    hostSave = loadSave('k9-mp-sorc-host.d2s')
    palSave = loadSave('k9-mp-pal-guest.d2s')
  })

  it('creates a realm game: bGameType 0 with a registered callback table', () => {
    const h = createRealmGame(resolver, hostSave)
    try {
      const m = h.adapter.bridge.m
      expect(m.u8((h.adapter.bridge.pGame + 0x6a) >>> 0)).toBe(0)
      expect(m.u32(0x6fd31c3c)).not.toBe(0)
      expect(m.u32(0x6fd31c40)).toBe(1)
      expect(() => new LocalKernelD2gsAdapter113c({
        charName: 'MpSorc',
        d2s: hostSave,
        gameType: 2,
        resolveAreaBootstrap: resolver,
        realmHost: { findPlayerToken: () => null, getDatabaseCharacter: () => {} },
      })).toThrow(/realmHost requires gameType 0/)
    } finally {
      h.close()
    }
  })

  it('token -> S2C 01 00 -> host save -> S2C 02 -> C2S 6B -> EnterGame -> C2S 69 -> LeaveGame', () => {
    const h = createRealmGame(resolver, hostSave)
    try {
      const bridge = h.adapter.bridge
      const m = bridge.m
      const handle = attachRealmClient(h, 2, 'MpPal', 3)
      bridge.feedC2SPacket(2, encodeC2s0x68Logon(3, 'MpPal', h.gameId, TOKEN))
      bridge.stepFrame()

      expect(h.tokenCalls).toEqual([{ charName: 'MpPal', token: TOKEN, gameId: h.gameId }])
      expect(h.charRequests).toEqual([{ clientId: 2, charName: 'MpPal', accountName: 'acct' }])
      // Attached, but no `S2C 0x02` before the host has answered.
      expect(h.opcodes(2)).toEqual([0x01, 0x00])
      expect(m.u32((handle.pClient + 0x60) >>> 0)).toBe(PLAYER_DATA)
      expect(m.u32((handle.pClient + 0x178) >>> 0)).toBe(1)
      expect(String.fromCharCode(...[0, 1, 2, 3].map((i) => m.u8((handle.pClient + 0x1d + i) >>> 0)))).toBe('acct')

      // `C2S 0x6B` before the save: rejected like a missing upload, so use a fresh client for the
      // happy path and only check here that nothing is loaded while the host has not answered.
      expect(handle.getPlayerPtr()).toBe(0)

      expect(bridge.deliverRealmCharacter(2, { save: palSave, playerData: PLAYER_DATA, playerInfo: PLAYER_INFO })).toBe(
        palSave.byteLength,
      )
      expect(h.opcodes(2)).toEqual([0x01, 0x00, 0x02])
      expect(m.u32((handle.pClient + 0x190) >>> 0)).toBe(PLAYER_INFO.lo)
      expect(m.u32((handle.pClient + 0x194) >>> 0)).toBe(PLAYER_INFO.hi)
      // A second delivery is not expected by the engine and is ignored.
      expect(bridge.deliverRealmCharacter(2, { save: palSave, playerData: PLAYER_DATA, playerInfo: PLAYER_INFO })).toBe(0)

      expect(h.entered).toEqual([])
      bridge.feedC2SPacket(2, new Uint8Array([0x6b]))
      bridge.stepFrame()
      bridge.stepFrame()
      const pPlayer = handle.getPlayerPtr()
      expect(pPlayer).not.toBe(0)
      expect(m.u32((pPlayer + 0x04) >>> 0)).toBe(3)
      expect(h.opcodes(2)).not.toContain(0xb4)
      // Own player assignment. The packet order of this join stream is NOT compared with the
      // realm-probe recording: that one is the first player entering an empty game, while this
      // bridge always has the adapter's local player in the game already.
      expect(h.opcodes(2)).toContain(0x59)
      expect(h.entered.length).toBe(1)
      expect(h.entered[0]).toMatchObject({ gameId: h.gameId, charName: 'MpPal', charClass: 3 })
      expect(h.entered[0]!.level).toBeGreaterThan(0)
      expect(h.entered[0]!.status & 0x20).toBe(0x20)
      // Save buffer released after the load (`0x6FC7622D`).
      expect(m.u32((handle.pClient + 0x17c) >>> 0)).toBe(0)

      expect(h.left).toEqual([])
      bridge.feedC2SPacket(2, new Uint8Array([0x69]))
      bridge.stepFrame()
      expect(h.left.length).toBe(1)
      expect(h.left[0]).toMatchObject({
        gameId: h.gameId,
        clientId: 2,
        charName: 'MpPal',
        accountName: 'acct',
        charClass: 3,
        level: h.entered[0]!.level,
        playerData: PLAYER_DATA,
        locked: true,
        playerInfo: PLAYER_INFO,
      })
      expect(h.opcodes(2)).toContain(0x06)
      bridge.stepFrame()
      expect(h.left.length).toBe(1)
    } finally {
      h.close()
    }
  })

  it('gives no reply when FindPlayerToken refuses, the game id is wrong, or the name is taken', () => {
    const h = createRealmGame(resolver, hostSave)
    try {
      const bridge = h.adapter.bridge
      attachRealmClient(h, 2, 'BadTok', 3)
      bridge.feedC2SPacket(2, encodeC2s0x68Logon(3, 'BadTok', h.gameId, 0x9999))
      bridge.stepFrame()
      expect(h.tokenCalls.length).toBe(1)
      expect(h.charRequests).toEqual([])
      expect(h.opcodes(2)).toEqual([])
      bridge.feedC2SPacket(2, new Uint8Array([0x6b]))
      bridge.stepFrame()
      expect(h.opcodes(2)).toEqual([])
      expect(bridge.deliverRealmCharacter(2, { save: palSave, playerData: PLAYER_DATA, playerInfo: PLAYER_INFO })).toBe(0)

      attachRealmClient(h, 3, 'WrongGame', 3)
      bridge.feedC2SPacket(3, encodeC2s0x68Logon(3, 'WrongGame', (h.gameId + 1) & 0xffff, TOKEN))
      bridge.stepFrame()
      expect(h.tokenCalls.length).toBe(1)
      expect(h.opcodes(3)).toEqual([])

      // Name already present in the game (case-insensitive name hash): the host is not asked.
      attachRealmClient(h, 4, 'Twin', 3)
      bridge.feedC2SPacket(4, encodeC2s0x68Logon(3, 'mpsorc', h.gameId, TOKEN))
      bridge.stepFrame()
      expect(h.tokenCalls.length).toBe(1)
      expect(h.opcodes(4)).toEqual([])
      expect(h.left).toEqual([])
    } finally {
      h.close()
    }
  })

  it('drops the client when the host rejects it or does not echo the player data', () => {
    const h = createRealmGame(resolver, hostSave)
    try {
      const bridge = h.adapter.bridge
      const a = attachRealmClient(h, 2, 'NoEcho', 3)
      bridge.feedC2SPacket(2, encodeC2s0x68Logon(3, 'NoEcho', h.gameId, TOKEN))
      bridge.stepFrame()
      expect(bridge.deliverRealmCharacter(2, { save: palSave, playerData: 0, playerInfo: PLAYER_INFO })).toBe(0)
      expect(h.opcodes(2)).toEqual([0x01, 0x00])
      expect(bridge.isClientLinkedInGame(a.pClient)).toBe(false)
      expect(h.left.length).toBe(1)
      // No player unit yet: class, level, experience and status are reported as 0 (`0x6FC6BCB5`).
      expect(h.left[0]).toMatchObject({ clientId: 2, charName: 'NoEcho', charClass: 0, level: 0, experience: 0, status: 0, locked: true })

      const b = attachRealmClient(h, 3, 'Refused', 3)
      bridge.feedC2SPacket(3, encodeC2s0x68Logon(3, 'Refused', h.gameId, TOKEN))
      bridge.stepFrame()
      expect(bridge.deliverRealmCharacter(3, { save: null, playerData: PLAYER_DATA, playerInfo: PLAYER_INFO })).toBe(0)
      expect(h.opcodes(3)).toEqual([0x01, 0x00])
      expect(bridge.isClientLinkedInGame(b.pClient)).toBe(false)
      expect(h.left.length).toBe(2)
      expect(h.left[1]).toMatchObject({ clientId: 3, charName: 'Refused', charClass: 0 })
      expect(h.entered).toEqual([])
    } finally {
      h.close()
    }
  })

  it('rejects status mismatches on C2S 6B with the translated wire code', () => {
    // Non-ladder expansion softcore game.
    const h = createRealmGame(resolver, hostSave)
    try {
      expect(hostSave[0x24]! & 0x64).toBe(0x20)
      expect(palSave[0x24]! & 0x64).toBe(0x20)
      // Ladder character into a non-ladder game: internal 0x19 -> wire 0x1A.
      expect(joinRealmClient(h, 2, 'LadPal', 3, withStatus(palSave, 0x40))).toBe(0x1a)
      // Classic character into an expansion game: internal 0x09 -> wire 0x17.
      expect(joinRealmClient(h, 3, 'ClsPal', 3, withStatus(palSave, 0, 0x20))).toBe(0x17)
      // Hardcore character into a softcore game: internal 0x0B -> wire 0x14.
      expect(joinRealmClient(h, 4, 'HcPal', 3, withStatus(palSave, 0x04))).toBe(0x14)
      // A ladder flag that predates the season start is treated as non-ladder: accepted here.
      expect(joinRealmClient(h, 5, 'OldLad', 3, withStatus(palSave, 0x40), { lo: 0, hi: 0 })).toBeNull()
      expect(h.entered.map((e) => e.charName)).toEqual(['OldLad'])
      expect(h.left.map((l) => l.charName)).toEqual(['LadPal', 'ClsPal', 'HcPal'])
      for (const l of h.left) {
        expect(l.charClass).toBe(0)
      }
    } finally {
      h.close()
    }
  })

  it('applies the ladder rule in a ladder game, with the season start supplied by the host', () => {
    const season = { lo: 0, hi: 0x01c00000 }
    const h = createRealmGame(resolver, withStatus(hostSave, 0x40), { getLadderSeasonStart: () => season })
    try {
      expect(h.adapter.bridge.m.u32((h.adapter.bridge.pGame + 0x74) >>> 0)).toBe(1)
      // Non-ladder character into a ladder game: internal 0x1A -> wire 0x19.
      expect(joinRealmClient(h, 2, 'PlainPal', 3, palSave)).toBe(0x19)
      // Ladder character created before the season start: demoted, same rejection.
      expect(joinRealmClient(h, 3, 'StalePal', 3, withStatus(palSave, 0x40), { lo: 0, hi: 0x01b00000 })).toBe(0x19)
      // Ladder character of the current season: accepted.
      expect(joinRealmClient(h, 4, 'LadPal', 3, withStatus(palSave, 0x40), PLAYER_INFO)).toBeNull()
      expect(h.entered.map((e) => e.charName)).toEqual(['LadPal'])
      expect(h.entered[0]!.status & 0x40).toBe(0x40)
    } finally {
      h.close()
    }
  })
})
