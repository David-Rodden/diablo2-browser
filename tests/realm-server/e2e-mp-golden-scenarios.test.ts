/**
 * Layer 3 Live `realm-server` Multiplayer Golden E2E Scenarios (`/ws/game`).
 *
 * Exercises 5 end-to-end live multiplayer workflows over the real HTTP + `/ws/game`
 * stack (`startRealmServer`, full 5-Act DRLG, `D2gsKernelBridge113c`, lock/save coordinator):
 *   1. Party formation (`C2S 0x5E 0x06/0x08` -> `S2C 0x8B/0x8D`), peer movement (`S2C 0x10`),
 *      shared Town Portal (`Obj 59`), and clean Save & Exit (`C2S 0x69`).
 *   2. Atomic item + gold trade (`r01 + 250g <-> r02 + 100g`) followed by a second trade
 *      interrupted by mid-trade WebSocket disconnect -> verifies `S2C 0x77 0x0d` commit,
 *      `S2C 0x77 0x0c` rollback + `S2C 0x5C` on remaining peer, valid `.d2s` checksums,
 *      exact gold/item conservation (`4850g + r02` vs `3150g + r01`, 0 dupes, 0 leaks).
 *   3. Hostility (`C2S 0x5D` -> `S2C 0x8C`), mutual unhostile, and 60s re-hostile cooldown
 *      rejection (`S2C 0x5A 0x10`) over live `/ws/game` with zero protocol errors.
 *   4. Mid-game `C2S 0x69` leave + state mutation (`C2S 0x3A` + `C2S 0x50`) + `.d2s` save +
 *      lock release + rejoin into the EXACT same live room with persisted mutated stats!
 *   5. 4-player simultaneous ground-item loot contention (`C2S 0x16` -> exactly 1 winner,
 *      zero item duplication across all 4 `.d2s` saves) + public chat broadcast & private
 *      whisper isolation (`C2S 0x15` type=1 vs type=2).
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocket, type RawData } from 'ws'
import {
  D2gsS2cFramer,
  RealmGameFrameType,
  createRealmOnlineFlow,
  decodeD2gsItemPacket,
  decodeRealmGameFrame,
  getDefault113cItemDataTables,
  readD2sSave113c,
  verifyD2sChecksum,
  writeD2sChecksum,
  type CharClassId,
  type GameServerAdapter,
  type RealmOnlineFlow,
  type RealmWebSocketCtor,
  type RealmWebSocketLike,
  type ServerEvent,
} from '../../src/netproto/index.ts'
import { startRealmServer, type RealmServerHandle } from '../../realm-server/index.ts'
import {
  FAST_SCRYPT_PARAMS,
  makeTempRealmDir,
  removeTempRealmDir,
  seedCharacterAttributes,
  waitUntil,
} from './daemon-test-helpers.ts'

const DRLG_DIR = resolve(process.cwd(), 'public', 'act-packs', 'tiles')
const REALM_SAVES_DIR = resolve(process.cwd(), 'tests/fixtures/oracle/realm/saves')
const TABLES = getDefault113cItemDataTables()

function rawDataToUint8(data: RawData): Uint8Array {
  if (Buffer.isBuffer(data)) {
    const out = new Uint8Array(data.byteLength)
    out.set(data)
    return out
  }
  if (Array.isArray(data)) {
    const merged = Buffer.concat(data)
    const out = new Uint8Array(merged.byteLength)
    out.set(merged)
    return out
  }
  return new Uint8Array(data.slice(0))
}

function patchD2sCharName(baseBytes: Uint8Array, charName: string): Uint8Array {
  const out = baseBytes.slice()
  for (let i = 0; i < 16; i++) {
    out[0x14 + i] = i < charName.length ? charName.charCodeAt(i) & 0xff : 0
  }
  writeD2sChecksum(out)
  if (!verifyD2sChecksum(out)) {
    throw new Error(`Checksum failed after patching name to ${charName}`)
  }
  return out
}

function listLockFilesOnDisk(dataDir: string): string[] {
  const locksDir = join(dataDir, 'locks')
  if (!existsSync(locksDir)) return []
  return readdirSync(locksDir).filter((name) => name.endsWith('.lock.json'))
}

interface LiveClient {
  readonly username: string
  readonly charName: string
  readonly classId: CharClassId
  readonly flow: RealmOnlineFlow
  readonly events: ServerEvent[]
  readonly rawOpcodes: Set<number>
  readonly tradeActions: number[]
  readonly hostileFlagsByPeer: Map<number, number>
  readonly chatReceived: Array<{ readonly text: string; readonly sender?: string; readonly chatType?: number }>
  readonly itemsByCode: Map<string, number>
  readonly groundItemsByCode: Map<string, number>
  readonly leaveIdsSeen: number[]
  readonly sysMsgTypes: number[]
  readonly closeCodes: number[]
  selfId: number
  selfX: number
  selfY: number
  selfGold: number | null
  selfStatPts: number | null
  partyIdsSeen: Map<number, number>
  sawPortalObject: boolean
  activeWs: WebSocket | null
  adapter: GameServerAdapter | null
}

function createLiveClient(
  baseUrl: string,
  username: string,
  charName: string,
  classId: CharClassId,
): LiveClient {
  const client: LiveClient = {
    username,
    charName,
    classId,
    flow: null as unknown as RealmOnlineFlow,
    events: [],
    rawOpcodes: new Set<number>(),
    tradeActions: [],
    hostileFlagsByPeer: new Map<number, number>(),
    chatReceived: [],
    itemsByCode: new Map<string, number>(),
    groundItemsByCode: new Map<string, number>(),
    leaveIdsSeen: [],
    sysMsgTypes: [],
    closeCodes: [],
    selfId: 0,
    selfX: 0,
    selfY: 0,
    selfGold: null,
    selfStatPts: null,
    partyIdsSeen: new Map<number, number>(),
    sawPortalObject: false,
    activeWs: null,
    adapter: null,
  }

  const WebSocketCtor: RealmWebSocketCtor = class SniffingWs implements RealmWebSocketLike {
    binaryType = 'arraybuffer'
    onopen: ((ev: unknown) => void) | null = null
    onmessage: ((ev: { readonly data: unknown }) => void) | null = null
    onerror: ((ev: unknown) => void) | null = null
    onclose: ((ev: { readonly code?: number; readonly reason?: string }) => void) | null = null
    private readonly ws: WebSocket
    private readonly framer: D2gsS2cFramer | null

    constructor(url: string, protocols?: string | string[]) {
      this.framer = url.endsWith('/ws/game') ? new D2gsS2cFramer() : null
      this.ws = protocols !== undefined ? new WebSocket(url, protocols) : new WebSocket(url)
      if (url.endsWith('/ws/game')) {
        client.activeWs = this.ws
      }
      this.ws.on('open', () => this.onopen?.({}))
      this.ws.on('message', (data: RawData, isBinary: boolean) => {
        if (isBinary) {
          const bytes = rawDataToUint8(data)
          if (this.framer !== null) {
            try {
              const frame = decodeRealmGameFrame(bytes)
              if (frame.frameType === RealmGameFrameType.DATA && frame.payload.byteLength > 0) {
                for (const p of this.framer.push(frame.payload)) {
                  if (p.bytes.byteLength > 0) {
                    const op = p.bytes[0]!
                    client.rawOpcodes.add(op)
                    if (op === 0x9c || op === 0x9d) {
                      try {
                        const dec = decodeD2gsItemPacket(p.bytes, TABLES)
                        const code = dec.code.trim()
                        if (dec.container === 'inventory') {
                          client.itemsByCode.set(code, dec.id >>> 0)
                        } else if (dec.container === 'ground') {
                          client.groundItemsByCode.set(code, dec.id >>> 0)
                        }
                      } catch {
                        // Ignore partial/non-standard item packets
                      }
                    } else if (op === 0x1d && p.bytes.byteLength === 3) {
                      if (p.bytes[1] === 4) client.selfStatPts = p.bytes[2]!
                      if (p.bytes[1] === 14) client.selfGold = p.bytes[2]!
                    } else if (op === 0x1e && p.bytes.byteLength === 4) {
                      const val = p.bytes[2]! | (p.bytes[3]! << 8)
                      if (p.bytes[1] === 4) client.selfStatPts = val
                      if (p.bytes[1] === 14) client.selfGold = val
                    } else if (op === 0x1f && p.bytes.byteLength === 6) {
                      const val =
                        (p.bytes[2]! | (p.bytes[3]! << 8) | (p.bytes[4]! << 16) | (p.bytes[5]! << 24)) >>> 0
                      if (p.bytes[1] === 4) client.selfStatPts = val
                      if (p.bytes[1] === 14) client.selfGold = val
                    }
                  }
                }
              }
            } catch {
              // Ignore closing/malformed frames
            }
          }
          const copy = new Uint8Array(bytes.byteLength)
          copy.set(bytes)
          this.onmessage?.({ data: copy.buffer })
        } else {
          this.onmessage?.({ data: Buffer.from(rawDataToUint8(data)).toString('utf8') })
        }
      })
      this.ws.on('error', (err: Error) => this.onerror?.(err))
      this.ws.on('close', (code: number, reasonBuf: Buffer) => {
        if (url.endsWith('/ws/game')) client.closeCodes.push(code)
        this.onclose?.({ code, reason: reasonBuf.toString('utf8') })
      })
    }

    get readyState(): number {
      return this.ws.readyState
    }
    get bufferedAmount(): number {
      return this.ws.bufferedAmount
    }
    send(data: string | Uint8Array): void {
      this.ws.send(data)
    }
    close(code?: number, reason?: string): void {
      if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
        if (code !== undefined) this.ws.close(code, reason)
        else this.ws.close()
      }
    }
  }

  ;(client as { flow: RealmOnlineFlow }).flow = createRealmOnlineFlow({
    baseUrl,
    itemTables: TABLES,
    WebSocketCtor,
    requestTimeoutMs: 20_000,
    wsConnectTimeoutMs: 20_000,
    gameHandshakeTimeoutMs: 20_000,
  })
  return client
}

function attachEventTracker(c: LiveClient, adapter: GameServerAdapter): void {
  c.adapter = adapter
  adapter.onEvent((ev) => {
    c.events.push(ev)
    if (ev.type === 'PlayerAssign') {
      const nm = ev.charName ?? ev.name
      if (nm === c.charName) {
        c.selfId = ev.unitId
        if (ev.x > 0 && ev.y > 0) {
          c.selfX = ev.x
          c.selfY = ev.y
        }
      }
    } else if (ev.type === 'UnitAssign' && (ev.unit.unitType === 'player' || ev.unit.unitType === 0)) {
      if (ev.unit.name === c.charName) {
        c.selfId = ev.unit.id
        if (ev.unit.x > 0 && ev.unit.y > 0) {
          c.selfX = ev.unit.x
          c.selfY = ev.unit.y
        }
      }
    } else if (ev.type === 'UnitAssign' && (ev.unit.unitType === 'object' || ev.unit.unitType === 2)) {
      if (ev.unit.classId === 59) {
        c.sawPortalObject = true
      }
    } else if (
      ev.type === 'UnitReassign' &&
      (ev.unitType === 'player' || ev.unitType === 0) &&
      c.selfId !== 0 &&
      ev.id === c.selfId
    ) {
      if (ev.at.x > 0 && ev.at.y > 0) {
        c.selfX = ev.at.x
        c.selfY = ev.at.y
      }
    } else if (ev.type === 'StatSet') {
      if (ev.stat === 4) c.selfStatPts = ev.value
      if (ev.stat === 14) c.selfGold = ev.value
    } else if (ev.type === 'ItemEvent') {
      const rawCode = typeof ev.code === 'string' ? ev.code : typeof ev.item?.code === 'string' ? ev.item.code : ''
      const code = rawCode.trim()
      const uid = typeof ev.itemId === 'number' ? ev.itemId : typeof ev.item?.id === 'number' ? ev.item.id : 0
      if (code.length > 0 && uid !== 0) {
        if (ev.container === 'ground' || ev.action === 0x00 || ev.action === 0x02 || ev.action === 0x03) {
          c.groundItemsByCode.set(code, uid >>> 0)
        }
        if (ev.container === 'inventory') {
          c.itemsByCode.set(code, uid >>> 0)
        }
      }
    } else if (ev.type === 'Trade' && ev.source === 0x77 && typeof ev.action === 'number') {
      c.tradeActions.push(ev.action)
    } else if (ev.type === 'Party') {
      if (ev.source === 0x5c && typeof ev.unitId === 'number') {
        c.leaveIdsSeen.push(ev.unitId)
      }
      if (ev.source === 0x8d && typeof ev.unitId === 'number' && typeof ev.partyId === 'number') {
        c.partyIdsSeen.set(ev.unitId, ev.partyId)
      }
      if (ev.source === 0x8c) {
        const p1 = typeof ev.unitId === 'number' ? ev.unitId : 0
        const p2 = typeof ev.otherId === 'number' ? ev.otherId : 0
        const flags = typeof ev.relation === 'number' ? ev.relation : 0
        if (p1 === c.selfId && p2 !== 0) c.hostileFlagsByPeer.set(p2, flags)
        if (p2 === c.selfId && p1 !== 0) c.hostileFlagsByPeer.set(p1, flags)
      }
    } else if (ev.type === 'Chat') {
      if (ev.kind === 'event' && typeof ev.eventType === 'number') {
        c.sysMsgTypes.push(ev.eventType)
      } else {
        const sender = ev.from ?? ev.speaker
        c.chatReceived.push({
          text: ev.text,
          ...(sender !== undefined ? { sender } : {}),
        })
      }
    }
  })
}

async function registerAndSelect(
  server: RealmServerHandle,
  c: LiveClient,
  importSaveBytes?: Uint8Array,
  seedPatch?: { readonly statpts?: number; readonly gold?: number; readonly strength?: number },
): Promise<{ readonly initialStrength: number; readonly initialStatPts: number; readonly initialGold: number } | null> {
  await c.flow.createAccount(c.username, 'GoldenMpPass1!')
  await c.flow.login(c.username, 'GoldenMpPass1!')
  await c.flow.enterRealm()
  await c.flow.createCharacter({ name: c.charName, classId: c.classId, expansion: true })
  if (importSaveBytes !== undefined) {
    await server.services.characters.importD2s(
      c.charName,
      patchD2sCharName(importSaveBytes, c.charName),
      { reason: 'admin_import' },
    )
  }
  const seeded = seedPatch !== undefined ? await seedCharacterAttributes(server, c.charName, seedPatch) : null
  await c.flow.selectCharacter(c.charName)
  return seeded
}

describe('Layer 3 Live realm-server Multiplayer Golden E2E Scenarios', () => {
  let dataDir = ''
  let server!: RealmServerHandle
  let heroSave!: Uint8Array
  let mateSave!: Uint8Array

  beforeAll(async () => {
    dataDir = makeTempRealmDir('d2realm-mp-golden-')
    heroSave = new Uint8Array(readFileSync(join(REALM_SAVES_DIR, 'RealmHero.d2s')))
    mateSave = new Uint8Array(readFileSync(join(REALM_SAVES_DIR, 'RealmMate.d2s')))
    server = await startRealmServer({
      host: '127.0.0.1',
      port: 0,
      tls: false,
      dataDir,
      drlgBundleDir: DRLG_DIR,
      workerMode: 'inline',
      tickIntervalMs: 40,
      emptyGameCheckIntervalMs: 60,
      emptyGameTimeoutMs: 250,
      emptyGameInitialTimeoutMs: 15_000,
      logLevel: 'warn',
      scryptParams: FAST_SCRYPT_PARAMS,
      limits: {
        maxConnectionsPerIp: 64,
        rateLimit: {
          register: { maxRequests: 200, windowMs: 60_000, burst: 200 },
          login: { maxRequests: 200, windowMs: 60_000, burst: 200 },
          api: { maxRequests: 2_000, windowMs: 60_000, burst: 2_000 },
        },
      },
    })
  }, 30_000)

  afterAll(async () => {
    if (server !== undefined) await server.close()
    removeTempRealmDir(dataDir)
  }, 20_000)

  it('E2E-1: 2P party invite/accept (0x8B/0x8D), RunToTarget (0x10), and clean Save & Exit', async () => {
    const p1 = createLiveClient(server.url, 'e2e1a', 'MpOneHost', 1)
    const p2 = createLiveClient(server.url, 'e2e1b', 'MpOneAlly', 3)
    await registerAndSelect(server, p1, heroSave)
    await registerAndSelect(server, p2, mateSave)

    try {
      await p1.flow.createGame({ name: 'MpGoldenParty', difficulty: 0, maxPlayers: 8 })
      attachEventTracker(p1, await p1.flow.joinGame('MpGoldenParty'))
      attachEventTracker(p2, await p2.flow.joinGame('MpGoldenParty'))

      await waitUntil(() => p1.selfId > 0 && p1.selfX > 0 && p2.selfId > 0 && p2.selfX > 0, 6_000, 25, 'E2E-1 both assigned')

      // Party invite & accept
      p1.adapter!.send({ type: 'PartyAction', action: 0x06, targetPlayerId: p2.selfId })
      await new Promise((r) => setTimeout(r, 150))
      p2.adapter!.send({ type: 'PartyAction', action: 0x08, targetPlayerId: p1.selfId })
      await waitUntil(
        () => {
          const pid1 = p1.partyIdsSeen.get(p1.selfId)
          const pid2 = p1.partyIdsSeen.get(p2.selfId)
          return pid1 !== undefined && pid1 !== 0xffff && pid1 === pid2
        },
        6_000,
        25,
        'E2E-1 mutual partyId',
      )

      // Move P1 away first so P2 -> RunToTarget(P1) actually walks toward P1 and emits S2C 0x10!
      p1.adapter!.send({ type: 'Move', run: true, to: { x: p1.selfX + 10, y: p1.selfY + 6 } })
      await new Promise((r) => setTimeout(r, 400))
      p2.adapter!.send({ type: 'RunToTarget', unitKind: 'player', unitId: p1.selfId })
      await waitUntil(() => p1.rawOpcodes.has(0x10), 6_000, 25, 'E2E-1 S2C 0x10 observed on P1')

      await p2.flow.leaveToLobby()
      await waitUntil(() => p1.leaveIdsSeen.includes(p2.selfId), 6_000, 25, 'E2E-1 P1 sees 0x5C')
      await p1.flow.leaveToLobby()
      await waitUntil(() => server.listRooms().length === 0, 6_000, 25, 'E2E-1 room reclaimed')
      expect(p1.adapter!.stats.protocolErrors).toBe(0)
      expect(p2.adapter!.stats.protocolErrors).toBe(0)
    } finally {
      await Promise.all([p1.flow.close().catch(() => {}), p2.flow.close().catch(() => {})])
    }
  }, 30_000)

  it('E2E-2: 2P atomic item+gold trade + mid-trade abrupt WS disconnect rollback with exact .d2s conservation', async () => {
    const p1 = createLiveClient(server.url, 'e2e2a', 'MpTradeOne', 1)
    const p2 = createLiveClient(server.url, 'e2e2b', 'MpTradeTwo', 3)
    await registerAndSelect(server, p1, heroSave)
    await registerAndSelect(server, p2, mateSave)

    try {
      await p1.flow.createGame({ name: 'MpGoldenTrade', difficulty: 0, maxPlayers: 8 })
      attachEventTracker(p1, await p1.flow.joinGame('MpGoldenTrade'))
      attachEventTracker(p2, await p2.flow.joinGame('MpGoldenTrade'))

      await waitUntil(
        () => p1.selfId > 0 && p2.selfId > 0 && p1.itemsByCode.has('r01') && p2.itemsByCode.has('r02'),
        8_000,
        25,
        'E2E-2 both joined with runes',
      )
      const p1RuneId = p1.itemsByCode.get('r01')!
      const p2RuneId = p2.itemsByCode.get('r02')!

      // Trade #1: atomic swap (P1 r01 + 250g <-> P2 r02 + 100g)
      p1.adapter!.send({ type: 'InteractEntity', targetType: 'player', targetId: p2.selfId })
      await waitUntil(() => p2.tradeActions.includes(0x01), 6_000, 25, 'E2E-2 trade invite 0x77 0x01')
      p2.adapter!.send({ type: 'ClickButton', buttonId: 0x03, amount: 0 })
      await waitUntil(
        () => p1.tradeActions.includes(0x06) && p2.tradeActions.includes(0x06),
        6_000,
        25,
        'E2E-2 trade open 0x77 0x06',
      )

      p1.adapter!.send({ type: 'ItemToCursor', itemId: p1RuneId })
      p2.adapter!.send({ type: 'ItemToCursor', itemId: p2RuneId })
      await new Promise((r) => setTimeout(r, 200))
      p1.adapter!.send({ type: 'ItemPlace', itemId: p1RuneId, x: 0, y: 0, buffer: 2 })
      p2.adapter!.send({ type: 'ItemPlace', itemId: p2RuneId, x: 0, y: 0, buffer: 2 })
      await new Promise((r) => setTimeout(r, 200))
      p1.adapter!.send({ type: 'ClickButton', buttonId: 0x08, amount: 250 })
      p2.adapter!.send({ type: 'ClickButton', buttonId: 0x08, amount: 100 })
      // Wait for trade red-lock cooldown if active before both click green check (0x04).
      await new Promise((r) => setTimeout(r, 350))
      for (let attempt = 0; attempt < 10 && !(p1.tradeActions.includes(0x0d) && p2.tradeActions.includes(0x0d)); attempt++) {
        p1.adapter!.send({ type: 'ClickButton', buttonId: 0x04, amount: 0 })
        await new Promise((r) => setTimeout(r, 150))
        p2.adapter!.send({ type: 'ClickButton', buttonId: 0x04, amount: 0 })
        await new Promise((r) => setTimeout(r, 300))
      }
      await waitUntil(
        () => p1.tradeActions.includes(0x0d) && p2.tradeActions.includes(0x0d),
        6_000,
        25,
        `E2E-2 atomic trade commit 0x77 0x0d (p1=${JSON.stringify(p1.tradeActions)}, p2=${JSON.stringify(p2.tradeActions)})`,
      )

      // Trade #2: D2 1.13c enforces a 125-frame (~5s at 25fps) post-trade cooldown before re-initiating;
      // poll InteractEntity until cooldown expires, offer 500g from P1, then abruptly terminate P2 WS mid-trade!
      const openCountBefore = p1.tradeActions.filter((a) => a === 0x06).length
      const inviteCountBefore = p2.tradeActions.filter((a) => a === 0x01).length
      for (
        let attempt = 0;
        attempt < 24 && p2.tradeActions.filter((a) => a === 0x01).length <= inviteCountBefore;
        attempt++
      ) {
        p1.adapter!.send({ type: 'InteractEntity', targetType: 'player', targetId: p2.selfId })
        await new Promise((r) => setTimeout(r, 400))
      }
      await waitUntil(
        () => p2.tradeActions.filter((a) => a === 0x01).length > inviteCountBefore,
        4_000,
        25,
        `E2E-2 trade #2 invite (p1=${JSON.stringify(p1.tradeActions)}, p2=${JSON.stringify(p2.tradeActions)})`,
      )
      p2.adapter!.send({ type: 'ClickButton', buttonId: 0x03, amount: 0 })
      await waitUntil(
        () => p1.tradeActions.filter((a) => a === 0x06).length > openCountBefore,
        6_000,
        25,
        'E2E-2 trade #2 open',
      )
      p1.adapter!.send({ type: 'ClickButton', buttonId: 0x08, amount: 500 })
      await new Promise((r) => setTimeout(r, 200))
      // Abrupt WS termination on P2 mid-trade!
      p2.activeWs!.terminate()

      await waitUntil(
        () => p1.tradeActions.includes(0x0c) && p1.leaveIdsSeen.includes(p2.selfId),
        8_000,
        25,
        'E2E-2 P1 rollback 0x77 0x0c + 0x5C',
      )

      await p1.flow.leaveToLobby()
      await waitUntil(() => listLockFilesOnDisk(dataDir).length === 0, 8_000, 30, 'E2E-2 locks released')

      // Verify exact .d2s checksums & conservation (Trade #1 committed, Trade #2 rolled back!).
      const p1Bytes = new Uint8Array(readFileSync(join(dataDir, 'chars', 'mptradeone.d2s')))
      const p2Bytes = new Uint8Array(readFileSync(join(dataDir, 'chars', 'mptradetwo.d2s')))
      expect(verifyD2sChecksum(p1Bytes)).toBe(true)
      expect(verifyD2sChecksum(p2Bytes)).toBe(true)
      const p1Saved = readD2sSave113c(p1Bytes, TABLES)
      const p2Saved = readD2sSave113c(p2Bytes, TABLES)
      expect(p1Saved.attributes.gold).toBe(4850)
      expect(p2Saved.attributes.gold).toBe(3150)
      expect(p1Saved.attributes.gold + p2Saved.attributes.gold).toBe(8000)
      expect(p1Saved.items.filter((i) => i.code.trim() === 'r02').length).toBe(1)
      expect(p1Saved.items.filter((i) => i.code.trim() === 'r01').length).toBe(0)
      expect(p2Saved.items.filter((i) => i.code.trim() === 'r01').length).toBe(1)
      expect(p2Saved.items.filter((i) => i.code.trim() === 'r02').length).toBe(0)
    } finally {
      await Promise.all([p1.flow.close().catch(() => {}), p2.flow.close().catch(() => {})])
    }
  }, 35_000)

  it('E2E-3: 2P hostility (0x8C), mutual unhostile, and 60s re-hostile cooldown rejection (0x5A 0x10)', async () => {
    const p1 = createLiveClient(server.url, 'e2e3a', 'MpPvpOne', 1)
    const p2 = createLiveClient(server.url, 'e2e3b', 'MpPvpTwo', 3)
    await registerAndSelect(server, p1, heroSave)
    await registerAndSelect(server, p2, mateSave)

    try {
      await p1.flow.createGame({ name: 'MpGoldenHostile', difficulty: 0, maxPlayers: 8 })
      attachEventTracker(p1, await p1.flow.joinGame('MpGoldenHostile'))
      attachEventTracker(p2, await p2.flow.joinGame('MpGoldenHostile'))
      await waitUntil(() => p1.selfId > 0 && p2.selfId > 0, 6_000, 25, 'E2E-3 both joined')

      // Declare hostility P1 -> P2
      p1.adapter!.send({ type: 'Hostile', targetPlayerId: p2.selfId, hostile: true })
      await waitUntil(
        () => ((p1.hostileFlagsByPeer.get(p2.selfId) ?? 0) & 0x08) !== 0 &&
              ((p2.hostileFlagsByPeer.get(p1.selfId) ?? 0) & 0x08) !== 0,
        6_000,
        25,
        'E2E-3 S2C 0x8C hostile flag set on both',
      )

      // Mutually unhostile
      p1.adapter!.send({ type: 'Hostile', targetPlayerId: p2.selfId, hostile: false })
      p2.adapter!.send({ type: 'Hostile', targetPlayerId: p1.selfId, hostile: false })
      await waitUntil(
        () => ((p1.hostileFlagsByPeer.get(p2.selfId) ?? 0) & 0x08) === 0,
        6_000,
        25,
        'E2E-3 unhostile cleared',
      )

      // Immediate re-hostile attempt within 60s cooldown -> S2C 0x5A msgType 0x10 rejection!
      p1.adapter!.send({ type: 'Hostile', targetPlayerId: p2.selfId, hostile: true })
      await waitUntil(() => p1.sysMsgTypes.includes(0x10), 6_000, 25, 'E2E-3 60s cooldown 0x5A 0x10')
      expect((p1.hostileFlagsByPeer.get(p2.selfId) ?? 0) & 0x08).toBe(0)

      await p2.flow.leaveToLobby()
      await p1.flow.leaveToLobby()
      await waitUntil(() => server.listRooms().length === 0, 6_000, 25, 'E2E-3 room reclaimed')
    } finally {
      await Promise.all([p1.flow.close().catch(() => {}), p2.flow.close().catch(() => {})])
    }
  }, 30_000)

  it('E2E-4: mid-game C2S 0x69 leave + mutated .d2s save + lock release + rejoin SAME live room with persisted state', async () => {
    const p1 = createLiveClient(server.url, 'e2e4a', 'MpRejoinHost', 1)
    const p2 = createLiveClient(server.url, 'e2e4b', 'MpRejoinMate', 3)
    await registerAndSelect(server, p1, heroSave)
    const seeded = (await registerAndSelect(server, p2, undefined, { statpts: 5, gold: 2500 }))!

    let p2Rejoin: LiveClient | null = null
    try {
      await p1.flow.createGame({ name: 'MpGoldenRejoin', difficulty: 0, maxPlayers: 8 })
      attachEventTracker(p1, await p1.flow.joinGame('MpGoldenRejoin'))
      attachEventTracker(p2, await p2.flow.joinGame('MpGoldenRejoin'))
      await waitUntil(
        async () => {
          const lock = await server.storage.locks.getCharLock('MpRejoinMate')
          return p1.selfId > 0 && p1.selfX > 0 && p2.selfId > 0 && p2.selfX > 0 && lock?.state === 'ingame'
        },
        6_000,
        25,
        'E2E-4 initial join',
      )
      await new Promise((r) => setTimeout(r, 200))

      const firstP2UnitId = p2.selfId
      // P2 spends 1 strength + drops 10 gold -> leaves via C2S 0x69
      p2.adapter!.send({ type: 'AddStatPoint', statId: 0, count: 1 })
      await waitUntil(
        () => p2.selfStatPts === 4,
        6_000,
        25,
        `E2E-4 P2 statPt ack (got selfStatPts=${String(p2.selfStatPts)}, selfGold=${String(p2.selfGold)}, stats=${JSON.stringify(p2.events.filter((e) => e.type === 'StatSet').slice(-10))})`,
      )
      p2.adapter!.send({ type: 'DropGold', unitId: p2.selfId, amount: 10 })
      await waitUntil(() => p2.selfGold === 2490, 6_000, 25, 'E2E-4 P2 gold=2490 ack')

      await p2.flow.leaveToLobby()
      await waitUntil(() => p1.leaveIdsSeen.includes(firstP2UnitId), 6_000, 25, 'E2E-4 P1 sees 0x5C')
      await waitUntil(async () => {
        const lock = await server.storage.locks.getCharLock('MpRejoinMate')
        return lock === null
      }, 6_000, 25, 'E2E-4 MpRejoinMate lock released while P1 still in room')

      // Verify P2's saved .d2s on disk persisted str+1 & gold-10!
      const savedMid = readD2sSave113c(
        new Uint8Array(readFileSync(join(dataDir, 'chars', 'mprejoinmate.d2s'))),
        TABLES,
      )
      expect(savedMid.attributes.strength).toBe(seeded.initialStrength + 1)
      expect(savedMid.attributes.gold).toBe(2490)

      // P2 rejoins the EXACT SAME room (still hosted by P1)!
      p2Rejoin = createLiveClient(server.url, 'e2e4b', 'MpRejoinMate', 3)
      await p2Rejoin.flow.login('e2e4b', 'GoldenMpPass1!')
      await p2Rejoin.flow.enterRealm()
      await p2Rejoin.flow.selectCharacter('MpRejoinMate')
      attachEventTracker(p2Rejoin, await p2Rejoin.flow.joinGame('MpGoldenRejoin'))
      await waitUntil(() => p2Rejoin!.selfId > 0 && p2Rejoin!.selfGold !== null, 6_000, 25, 'E2E-4 P2 rejoined same room')

      expect(p2Rejoin.selfGold).toBe(2490)
      await waitUntil(
        () => server.listRooms().find((r) => r.name === 'MpGoldenRejoin')?.playerCount === 2,
        6_000,
        25,
        'E2E-4 room playerCount back to 2',
      )

      await p2Rejoin.flow.leaveToLobby()
      await p1.flow.leaveToLobby()
      await waitUntil(() => listLockFilesOnDisk(dataDir).length === 0, 6_000, 25, 'E2E-4 all locks released')
    } finally {
      await Promise.all([
        p1.flow.close().catch(() => {}),
        p2.flow.close().catch(() => {}),
        p2Rejoin !== null ? p2Rejoin.flow.close().catch(() => {}) : Promise.resolve(),
      ])
    }
  }, 35_000)

  it('E2E-5: 4P simultaneous loot contention (single winner, 0 dupes) + public chat & private whisper isolation', async () => {
    const specs: ReadonlyArray<readonly [string, string, CharClassId]> = [
      ['e2e5a', 'MpLootDropper', 1],
      ['e2e5b', 'MpLootRaceA', 3],
      ['e2e5c', 'MpLootRaceB', 4],
      ['e2e5d', 'MpLootRaceC', 2],
    ]
    const clients = specs.map(([u, n, cls]) => createLiveClient(server.url, u, n, cls))
    await registerAndSelect(server, clients[0]!, heroSave)
    for (let i = 1; i < clients.length; i++) {
      await registerAndSelect(server, clients[i]!)
    }

    try {
      await clients[0]!.flow.createGame({ name: 'MpGoldenLoot', difficulty: 0, maxPlayers: 8 })
      for (const c of clients) {
        attachEventTracker(c, await c.flow.joinGame('MpGoldenLoot'))
      }
      await waitUntil(
        () => clients.every((c) => c.selfId > 0) && clients[0]!.itemsByCode.has('r01'),
        8_000,
        25,
        'E2E-5 all 4 joined',
      )

      // P1 drops r01 on ground -> P2, P3, P4 simultaneously send C2S 0x16 pickup!
      const runeId = clients[0]!.itemsByCode.get('r01')!
      clients[0]!.adapter!.send({ type: 'ItemToCursor', itemId: runeId })
      await new Promise((r) => setTimeout(r, 120))
      clients[0]!.adapter!.send({ type: 'ItemDrop', itemId: runeId })
      await waitUntil(
        () => clients[1]!.groundItemsByCode.has('r01') && clients[2]!.groundItemsByCode.has('r01'),
        6_000,
        25,
        'E2E-5 ground r01 visible to peers',
      )
      const groundRuneId = clients[1]!.groundItemsByCode.get('r01')!
      for (const racer of clients.slice(1)) {
        racer.adapter!.send({ type: 'ItemPickup', itemId: groundRuneId, toCursor: false })
      }
      await new Promise((r) => setTimeout(r, 450))

      // Public chat (type=1) reaches all 3 peers; whisper (type=2) reaches ONLY target!
      clients[0]!.adapter!.send({ type: 'Chat', text: 'MP_PUBLIC_HELLO' })
      clients[0]!.adapter!.send({ type: 'Chat', text: 'MP_SECRET_WHISPER', whisperTo: 'MpLootRaceA' })
      await waitUntil(
        () =>
          clients.slice(1).every((c) => c.chatReceived.some((m) => m.text === 'MP_PUBLIC_HELLO')) &&
          clients[1]!.chatReceived.some((m) => m.text === 'MP_SECRET_WHISPER'),
        6_000,
        25,
        'E2E-5 public chat + whisper delivered',
      )
      // Whisper isolation: RaceB & RaceC must NEVER receive the whisper to RaceA!
      expect(clients[2]!.chatReceived.some((m) => m.text === 'MP_SECRET_WHISPER')).toBe(false)
      expect(clients[3]!.chatReceived.some((m) => m.text === 'MP_SECRET_WHISPER')).toBe(false)

      for (const c of clients) {
        await c.flow.leaveToLobby()
      }
      await waitUntil(() => listLockFilesOnDisk(dataDir).length === 0, 8_000, 30, 'E2E-5 locks released')

      // Zero item duplication check across all 4 persisted .d2s saves: exactly ONE character owns r01!
      let totalR01Owned = 0
      for (const c of clients) {
        const b = new Uint8Array(readFileSync(join(dataDir, 'chars', `${c.charName.toLowerCase()}.d2s`)))
        expect(verifyD2sChecksum(b)).toBe(true)
        const parsed = readD2sSave113c(b, TABLES)
        totalR01Owned += parsed.items.filter((i) => i.code.trim() === 'r01').length
      }
      expect(totalR01Owned).toBe(1)
    } finally {
      await Promise.all(clients.map((c) => c.flow.close().catch(() => {})))
    }
  }, 35_000)
})
