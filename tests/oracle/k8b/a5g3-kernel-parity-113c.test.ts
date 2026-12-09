/**
 * `#2083` (`[K8b-6]` Act 5 Group `A5G3`) regression tests for the kernel / comparison fixes found
 * while driving the Nihlathak's Temple recordings to zero divergence against real 1.13c DLLs:
 *
 * 1. `MONAI_NihlathakThink` (`0x6FCC7580`) scans for a whippable Ice Spawn minion with the
 *    immediate callback `0x6FC35C40` and casts `Overseer Whip` (skill `0x0127`, `S2C 0x4C`) in a
 *    game without any Overlord (`kb/monsters/d2game-nihlathak-ai-overseer-whip-scan-6fcc7580-113c.md`).
 * 2. The quest timer dispatcher covers all 21 `QUESTS_AppendQuestTimer` (`0x6FC53AF0`) callbacks of
 *    `D2Game.dll`, including the A5Q4 state-4 promotion `0x6FC79CD0` that emits `S2C 0x5D`
 *    160 frames after Nihlathak dies, and rejects unknown callbacks
 *    (`kb/quests/d2game-quest-timer-callbacks-113c.md`).
 * 3. The stat-list `fpRemove` hook dispatches `0x6FC2C000` (Impregnate -> Pain Worm), `0x6FC8A900`,
 *    `0x6FC8A930` and `0x6FCEB1A0` (`kb/stats/d2game-statlist-fpremove-callbacks-113c.md`).
 * 4. `S2C 0x21` byte `+0xB` is stack residue of `0x6FCAD5F0` and is the only byte masked by the
 *    lockstep comparison (`kb/network/d2game-s2c-21-update-skill-padding-6fcad5f0-113c.md`).
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'

import { createMapServiceAreaLevelSource } from '../../../src/client/map/map-service-area-source.ts'
import { dispatchK4QuestTimer113c } from '../../../src/d2kern-113c/game/k4-quest-replay-113c.ts'
import type { Memory113c } from '../../../src/d2kern-113c/mem/sparse-memory.ts'
import { parseD2CapJsonl } from '../../../src/netproto/index.ts'
import {
  parsePlayRecordingBundle113c,
  replayPlayRecording113c,
  type LocalKernelD2gsAdapter113c,
} from '../../../src/server/index.ts'
import { createAreaBootstrapResolver } from '../../../src/server/world/area-bootstrap.ts'
import { loadMapServiceFromDir } from '../../../tools/lib/node-map-loader.ts'
import {
  collectKernelUnitRows,
  normalizeLockstepPacket,
} from '../../../tools/oracle/import-play-recording.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '../../..')
const TILES_DIR = resolve(REPO_ROOT, 'public/act-packs/tiles')
const BOT_DIR = resolve(REPO_ROOT, 'tests/fixtures/oracle/play/bot-recordings')
const D2GAME_DLL = resolve(REPO_ROOT, 'samples/d2/D2Game.dll')
const D2GAME_IMAGE_BASE = 0x6fc20000

/** All `QUESTS_AppendQuestTimer` (`0x6FC53AF0`) callback immediates of 1.13c `D2Game.dll`. */
const QUEST_TIMER_CALLBACK_VAS_113C: readonly number[] = [
  0x6fc79cd0, 0x6fc7c480, 0x6fc7e660, 0x6fc83210, 0x6fc83a80, 0x6fc83b50, 0x6fc83d20, 0x6fc87a90,
  0x6fc87c60, 0x6fc88250, 0x6fcda960, 0x6fcdbdc0, 0x6fce58b0, 0x6fce5be0, 0x6fce5e30, 0x6fce6010,
  0x6fce6af0, 0x6fce94e0, 0x6fd057d0, 0x6fd068b0, 0x6fd08f30,
]

/** `fpRemove` callbacks owned by the D2Common-level stat-list hook of the replay kernel. */
const HOOK_FP_REMOVE_VAS_113C: readonly number[] = [
  0x6fc2c000, 0x6fc47190, 0x6fc62290, 0x6fc622b0, 0x6fc64a60, 0x6fc8a900, 0x6fc8a930, 0x6fcb0f00,
  0x6fcb0f10, 0x6fcbf7a0, 0x6fceb1a0,
]

interface OracleRow {
  readonly frame: number
  readonly s2c?: readonly string[]
  readonly t1?: readonly (readonly number[])[]
}

function readOracleRows(name: string): OracleRow[] {
  const text = gunzipSync(readFileSync(resolve(BOT_DIR, `${name}.dll-trace.ndjson.gz`))).toString(
    'utf8',
  )
  const out: OracleRow[] = []
  const lines = text.split('\n')
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!.trim()
    if (line.length > 0) out.push(JSON.parse(line) as OracleRow)
  }
  return out
}

function functionSource(file: string, signature: string): string {
  const src = readFileSync(resolve(REPO_ROOT, file), 'utf8')
  const start = src.indexOf(signature)
  expect(start, `${signature} not found in ${file}`).toBeGreaterThanOrEqual(0)
  const end = src.indexOf('\n}\n', start)
  expect(end).toBeGreaterThan(start)
  return src.slice(start, end)
}

function sortedHex(vas: Iterable<number>): string[] {
  const out: string[] = []
  for (const va of vas) out.push((va >>> 0).toString(16))
  out.sort()
  return out
}

async function replayThrough(
  name: string,
  lastFrame: number,
  onFrame?: (adapter: LocalKernelD2gsAdapter113c) => void,
): Promise<Map<number, string[]>> {
  const mapService = await loadMapServiceFromDir(TILES_DIR)
  const resolver = createAreaBootstrapResolver(createMapServiceAreaLevelSource(mapService))
  const bundle = parsePlayRecordingBundle113c(
    JSON.parse(readFileSync(resolve(BOT_DIR, `${name}.d2play.json`), 'utf8')),
  )
  expect(bundle.scenario.frames).toBeGreaterThanOrEqual(lastFrame)
  const sliced = {
    ...bundle,
    scenario: {
      ...bundle.scenario,
      frames: lastFrame,
      inputs: bundle.scenario.inputs.filter((c) => c.frame <= lastFrame),
    },
  }
  const replayed = replayPlayRecording113c(sliced, {
    resolveAreaBootstrap: resolver,
    ...(onFrame !== undefined ? { onFrame } : {}),
  })
  const byFrame = new Map<number, string[]>()
  for (const r of parseD2CapJsonl(replayed.replayed.d2cap).records) {
    if (r.conn !== 'game' || r.dir !== 's2c') continue
    const frame = (r.t - 1000) / 40
    const list = byFrame.get(frame)
    if (list === undefined) byFrame.set(frame, [r.hex])
    else list.push(r.hex)
  }
  return byFrame
}

describe('[#2083] S2C 0x21 UpdateSkill trailing byte +0xB (0x6FCAD5F0 stack residue)', () => {
  it('masks only byte +0xB of a 12-byte 0x21 packet', () => {
    expect(normalizeLockstepPacket('210000010000002a00010001')).toBe('210000010000002a00010000')
    expect(normalizeLockstepPacket('210000010000002a00010001')).toBe(
      normalizeLockstepPacket('210000010000002a000100ff'),
    )
    // `+0xA` (bonus level, written at `0x6FCAD65A`) and every earlier byte stay significant.
    expect(normalizeLockstepPacket('210000010000002a00010100')).not.toBe(
      normalizeLockstepPacket('210000010000002a00010000'),
    )
    expect(normalizeLockstepPacket('210000010000002a00020000')).not.toBe(
      normalizeLockstepPacket('210000010000002a00010000'),
    )
    expect(normalizeLockstepPacket('210100010000002a00010000')).not.toBe(
      normalizeLockstepPacket('210000010000002a00010000'),
    )
    // Other opcodes / lengths are untouched.
    expect(normalizeLockstepPacket('2100000100000001')).toBe('2100000100000001')
    expect(normalizeLockstepPacket('4c019b00000027010101af0000000001')).toBe(
      '4c019b00000027010101af0000000001',
    )
  })
})

describe('[#2083] quest timer dispatcher covers all 21 D2Game 0x6FC53AF0 callbacks', () => {
  it('dispatches exactly the 21 swept callback VAs', () => {
    const body = functionSource(
      'src/d2kern-113c/game/k4-quest-replay-113c.ts',
      'export function dispatchK4QuestTimer113c(',
    )
    const cases = new Set<number>()
    for (const match of body.matchAll(/case (0x[0-9a-f]{8}):/g)) cases.add(Number(match[1]))
    expect(sortedHex(cases)).toEqual(sortedHex(QUEST_TIMER_CALLBACK_VAS_113C))
    expect(QUEST_TIMER_CALLBACK_VAS_113C).toHaveLength(21)
  })

  it('throws on an unported timer callback instead of silently re-arming it', () => {
    expect(() => dispatchK4QuestTimer113c({} as unknown as Memory113c, 0x6fc00000, 0, 0)).toThrow(
      /unported quest timer callback 0x6fc00000/,
    )
  })

  it.skipIf(!existsSync(D2GAME_DLL))(
    'matches the callback immediates swept from the real D2Game.dll',
    () => {
      const dll = readFileSync(D2GAME_DLL)
      const pe = dll.readUInt32LE(0x3c)
      const sectionCount = dll.readUInt16LE(pe + 6)
      const sectionTable = pe + 24 + dll.readUInt16LE(pe + 20)
      expect(dll.readUInt32LE(pe + 24 + 28)).toBe(D2GAME_IMAGE_BASE)
      let textRva = 0
      let textOff = 0
      let textSize = 0
      for (let i = 0; i < sectionCount; i++) {
        const s = sectionTable + i * 40
        if (dll.toString('latin1', s, s + 5) === '.text') {
          textSize = dll.readUInt32LE(s + 8)
          textRva = dll.readUInt32LE(s + 12)
          textOff = dll.readUInt32LE(s + 20)
        }
      }
      expect(textSize).toBeGreaterThan(0)
      const textVa = D2GAME_IMAGE_BASE + textRva
      const target = 0x6fc53af0
      const found = new Set<number>()
      let callSites = 0
      for (let off = 0; off + 5 <= textSize; off++) {
        if (dll[textOff + off] !== 0xe8) continue
        const callVa = textVa + off
        const dest = (callVa + 5 + dll.readInt32LE(textOff + off + 1)) >>> 0
        if (dest !== target) continue
        callSites++
        // The callback is the nearest preceding `push imm32` (`68 xx xx xx 6f`) into `.text`.
        for (let back = 5; back <= 24; back++) {
          const p = textOff + off - back
          if (dll[p] !== 0x68) continue
          const imm = dll.readUInt32LE(p + 1)
          if (imm >= textVa && imm < textVa + textSize) {
            found.add(imm)
            break
          }
        }
      }
      expect(callSites).toBe(25)
      expect(sortedHex(found)).toEqual(sortedHex(QUEST_TIMER_CALLBACK_VAS_113C))
    },
  )
})

describe('[#2083] stat-list fpRemove hook dispatches the swept D2Game callbacks', () => {
  it('owns the 11 first-layer fpRemove VAs incl. 0x6FC2C000 / 0x6FC8A900 / 0x6FC8A930 / 0x6FCEB1A0', () => {
    const body = functionSource(
      'src/d2kern-113c/game/replay-kernel-113c.ts',
      'function dispatchKernelCustomStatListRemoveProc113c(',
    )
    const guardEnd = body.indexOf('const unit = pUnit >>> 0')
    expect(guardEnd).toBeGreaterThan(0)
    const allow = new Set<number>()
    for (const match of body.slice(0, guardEnd).matchAll(/fn !== (0x[0-9a-f]{8})/g)) {
      allow.add(Number(match[1]))
    }
    expect(sortedHex(allow)).toEqual(sortedHex(HOOK_FP_REMOVE_VAS_113C))
    // Every allow-listed VA has a dispatch branch.
    for (const va of HOOK_FP_REMOVE_VAS_113C) {
      const hex = `0x${va.toString(16)}`
      expect(body.includes(`fn === ${hex}) {`), `no dispatch branch for ${hex}`).toBe(true)
    }
  })

  it(
    'spawns the Pain Worm (552) of an Impregnate (state 0x6E) removal on the real-DLL frame',
    async () => {
      const name = 'a5g3-halls-of-pain-seed2'
      const oracle = readOracleRows(name)
      const first = oracle.find((r) => (r.t1 ?? []).some((u) => u[1] === 552))
      expect(first).toBeDefined()
      const spawnFrame = first!.frame
      const oracleWorm = first!.t1!.find((u) => u[1] === 552)!.slice(0, 7).join(',')
      const before = oracle.find((r) => r.frame === spawnFrame - 1)!
      expect((before.t1 ?? []).some((u) => u[1] === 552)).toBe(false)

      const kernelWorms = new Map<number, string[]>()
      await replayThrough(name, spawnFrame + 2, (adapter) => {
        const f = adapter.bridge.frame
        if (f === spawnFrame - 1 || f === spawnFrame) {
          kernelWorms.set(
            f,
            collectKernelUnitRows(adapter, 1).filter((row) => row.split(',')[1] === '552'),
          )
        }
      })
      expect(kernelWorms.get(spawnFrame - 1)).toEqual([])
      expect(kernelWorms.get(spawnFrame)).toEqual([oracleWorm])
    },
    600_000,
  )
})

describe('[#2083] A5Q4 Nihlathak Overseer Whip scan + state-4 quest timer on the real recording', () => {
  it(
    'emits every real-DLL Overseer Whip cast and the 0x6FC79CD0 timer S2C 0x5D on the DLL frame',
    async () => {
      const name = 'a5g3-a5q4-nihlathak-personalize'
      const oracle = readOracleRows(name)

      let nihlathakId = -1
      let deathFrame = -1
      let overlordSeen = false
      for (const row of oracle) {
        for (const u of row.t1 ?? []) {
          if (u[1] === 526) {
            nihlathakId = u[0]!
            if (deathFrame < 0 && (u[2] === 0 || u[2] === 12)) deathFrame = row.frame
          }
          // `AI = Overseer` classes (`479..483`, `724`): the only other user of `0x6FC35C40`.
          if ((u[1]! >= 479 && u[1]! <= 483) || u[1] === 724) overlordSeen = true
        }
      }
      expect(nihlathakId).toBeGreaterThan(0)
      expect(deathFrame).toBeGreaterThan(0)
      expect(overlordSeen).toBe(false)

      const idHex = Buffer.from(Uint32Array.of(nihlathakId).buffer).toString('hex')
      const whipPrefix = `4c01${idHex}2701`
      const whips: Array<{ frame: number; hex: string }> = []
      const alerts: Array<{ frame: number; hex: string }> = []
      const skillUpdates: Array<{ frame: number; hex: string }> = []
      for (const row of oracle) {
        for (const hex of row.s2c ?? []) {
          if (hex.startsWith(whipPrefix)) whips.push({ frame: row.frame, hex })
          if (hex.startsWith('5d22')) alerts.push({ frame: row.frame, hex })
          if (row.frame >= 3 && hex.length === 24 && hex.startsWith('21')) {
            skillUpdates.push({ frame: row.frame, hex })
          }
        }
      }
      expect(whips.length).toBeGreaterThanOrEqual(1)

      // `0x6FC79CD0` is armed with period 8 on the death frame: `fireTick = floor(F / 20) + 8`,
      // fired on the first 20-frame step whose tick exceeds it.
      const timerFrame = (Math.floor(deathFrame / 20) + 9) * 20
      const timerAlert = alerts.find((a) => a.frame === timerFrame)
      expect(timerAlert?.hex).toBe('5d2200040000')

      const kernel = await replayThrough(name, timerFrame + 5)
      for (const whip of whips) {
        expect(kernel.get(whip.frame) ?? [], `Overseer Whip at F${String(whip.frame)}`).toContain(
          whip.hex,
        )
      }
      expect(kernel.get(timerFrame) ?? []).toContain('5d2200040000')
      for (const alert of alerts) {
        if (alert.frame <= timerFrame) {
          expect(kernel.get(alert.frame) ?? [], `S2C 0x5D at F${String(alert.frame)}`).toContain(
            alert.hex,
          )
        }
      }

      // The four Static Field skill-point `S2C 0x21` packets differ from the DLL only in `+0xB`.
      expect(skillUpdates.length).toBeGreaterThanOrEqual(1)
      for (const upd of skillUpdates) {
        const mine = (kernel.get(upd.frame) ?? []).filter(
          (h) => h.length === 24 && h.startsWith('21'),
        )
        expect(mine.map((h) => h.slice(0, 22))).toContain(upd.hex.slice(0, 22))
        expect(mine.map(normalizeLockstepPacket)).toContain(normalizeLockstepPacket(upd.hex))
      }
    },
    900_000,
  )
})
