/**
 * @file tests/oracle/k5/bridge-vs-replay-s2c.test.ts
 * `[K5 / #2031]` Dual-drive S2C raw byte-equality gate:
 * Drives BOTH `D2gsKernelBridge113c` (`src/server/net/d2gs-kernel-bridge-113c.ts`) and
 * `ReplayKernel113c` (`bootFromSnapshot113c` / `stepFrame113c`) independently from the exact same
 * 1.13c snapshot & C2S script and asserts whole-packet, in-order, raw byte-for-byte S2C equality
 * with zero filtering, masking, sorting, deduping, or truncation.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { STATLIST_GetUnitStat113c } from '../../../src/d2kern-113c/common/statlist.ts'
import { UNIT_MONSTER } from '../../../src/d2kern-113c/common/unit.ts'
import { SUNIT_GetServerUnit113c } from '../../../src/d2kern-113c/game/game-strc.ts'
import { D2UnitStrc } from '../../../src/d2kern-113c/mem/layout.generated.ts'
import { beginVaTrace113c, endVaTrace113c } from '../../../src/d2kern-113c/va-trace-113c.ts'
import { D2gsKernelBridge113c } from '../../../src/server/net/d2gs-kernel-bridge-113c.ts'
import {
  compareS2CStreamsByteExact113c,
  hexToBytes113c,
  runDualDriveS2C113c,
  type DualDriveResult113c,
} from '../../../tools/oracle/kern-replay/bridge-driver.ts'
import { REPO_ROOT_113C, loadGolden113c } from '../../../tools/oracle/kern-replay/replay-113c.ts'

const PHASE_2B1_MONSTER_SPAWN_VAS_113C: readonly string[] = [
  'D2Game:0x6FD0EF10', // MONSTER_Create113c
  'D2Game:0x6FCCFDB0', // MONSTER_InitStats113c
  'D2Game:0x6FCD0320', // MONSTER_InitMonsterUnit113c
  'D2Game:0x6FD00110', // SUNIT_InitUnitSeed113c
  'D2Game:0x6FCCF730', // MONSTER_ChooseOutfit113c
  'D2Game:0x6FC67A20', // REGPOP_PopulateRoomMonsters113c
  'D2Game:0x6FCACA20', // D2GAME_PACKET_SendMonsterAssign113c
  'D2Common:0x6FDA4A00', // DATATBLS_CalculateMonsterStatsByLevel113c
]

const PHASE_2B2_COMBAT_EXP_VAS_113C: readonly string[] = [
  'D2Game:0x6FCEE9D0', // C2S_Packet06_LeftSkillOnUnit113c
  'D2Game:0x6FCFDE90', // SUNITDMG_CheckToHit113c
  'D2Game:0x6FCFC530', // SUNITDMG_ComputeWeaponBaseDamage113c
  'D2Game:0x6FCFD450', // SUNITDMG_FillDamageValues113c
  'D2Game:0x6FCFED30', // SUNITDMG_ExecuteEvents113c
  'D2Game:0x6FCFCF20', // SUNITDMG_ApplySideEffectsAndKill113c
  'D2Game:0x6FCFE6D0', // SUNITDMG_AddPlayerExperienceAndCheckLevelUp113c
]

const MONSTER_PARITY_STATS_113C: readonly number[] = [
  6, 7, 12, 13, 31, 36, 37, 39, 41, 43, 45,
]

interface Extracted0xAcRecord113c {
  readonly frame: number
  readonly unitId: number
  readonly classId: number
  readonly bytes: Uint8Array
}

function extract0xAcPackets113c(
  s2cByFrame: readonly (readonly Uint8Array[])[],
  firstFrame: number,
): Extracted0xAcRecord113c[] {
  const out: Extracted0xAcRecord113c[] = []
  for (let i = 0; i < s2cByFrame.length; i++) {
    const pkts = s2cByFrame[i]!
    for (let j = 0; j < pkts.length; j++) {
      const pkt = pkts[j]!
      if (pkt.byteLength >= 7 && pkt[0] === 0xac) {
        const dv = new DataView(pkt.buffer, pkt.byteOffset, pkt.byteLength)
        out.push({
          frame: firstFrame + i,
          unitId: dv.getUint32(1, true) >>> 0,
          classId: dv.getUint16(5, true),
          bytes: pkt,
        })
      }
    }
  }
  return out
}

function assertMonsterKernelStateParity113c(
  res: DualDriveResult113c,
  acRecords: readonly Extracted0xAcRecord113c[],
): void {
  const checked = new Set<number>()
  let liveChecked = 0
  for (const rec of acRecords) {
    if (checked.has(rec.unitId)) continue
    checked.add(rec.unitId)
    const pBridge = SUNIT_GetServerUnit113c(
      res.bridgeMemory,
      res.bridgePGame,
      UNIT_MONSTER,
      rec.unitId,
    ) >>> 0
    const pReplay = SUNIT_GetServerUnit113c(
      res.replayMemory,
      res.replayPGame,
      UNIT_MONSTER,
      rec.unitId,
    ) >>> 0
    expect(
      pBridge === 0,
      `bridge vs replay monster presence mismatch for uid=${rec.unitId}`,
    ).toBe(pReplay === 0)
    if (pBridge === 0 && pReplay === 0) continue
    liveChecked++
    expect(res.bridgeMemory.get(pBridge, D2UnitStrc.dwClassId) >>> 0).toBe(
      res.replayMemory.get(pReplay, D2UnitStrc.dwClassId) >>> 0,
    )
    expect(res.bridgeMemory.u32((pBridge + 0x20) >>> 0) >>> 0).toBe(
      res.replayMemory.u32((pReplay + 0x20) >>> 0) >>> 0,
    )
    expect(res.bridgeMemory.u32((pBridge + 0x24) >>> 0) >>> 0).toBe(
      res.replayMemory.u32((pReplay + 0x24) >>> 0) >>> 0,
    )
    for (const statId of MONSTER_PARITY_STATS_113C) {
      expect(
        STATLIST_GetUnitStat113c(res.bridgeMemory, pBridge, statId, 0) | 0,
        `uid=${rec.unitId} statId=${statId} mismatch`,
      ).toBe(STATLIST_GetUnitStat113c(res.replayMemory, pReplay, statId, 0) | 0)
    }
  }
  expect(liveChecked, 'expected at least one live post-boot monster to verify').toBeGreaterThan(0)
}

export interface ExpectedBridgeReplayDivergence113c {
  readonly id: string
  readonly targetPhase: '2B' | '2C' | '2D' | '2E'
  readonly bridgeIntercept: string
  readonly targetKernelSymbol: string
  readonly parityScenario: string
  readonly notes: string
}

/**
 * Shrink-only ledger of gameplay paths in `D2gsKernelBridge113c` not yet rewired to pure
 * `src/d2kern-113c/` handlers. Each phase removes its entries until Phase 2E empties this array.
 * Retired in Phase 2B-1: `monster-spawn-stats` (8 -> 7).
 * Retired in Phase 2B-2b: `combat-skills-and-exp` (7 -> 6).
 */
export const EXPECTED_BRIDGE_REPLAY_DIVERGENCES_113C: readonly ExpectedBridgeReplayDivergence113c[] = [
  {
    id: 'kernel-item-units',
    targetPhase: '2C',
    bridgeIntercept: 'D2gsKernelBridge113c.ownedItems / groundItems',
    targetKernelSymbol: 'ITEMS_DeserializeAndPlaceItemListFromJMStream_6FC74810_113c',
    parityScenario: 'k2-item-pickup-drop',
    notes: 'Owned & ground items are tracked in legacy TS ItemData arrays instead of kernel D2UnitStrc item units.',
  },
  {
    id: 'monster-drops',
    targetPhase: '2C',
    bridgeIntercept: 'D2gsKernelBridge113c.rollAndSpawnMonsterDrops113c',
    targetKernelSymbol: 'ITEMS_DropMonsterTreasure_6FC32D60_113c',
    parityScenario: 'k2-monster-drops',
    notes: 'Monster death drops still roll through legacy executeDropPipeline and legacy gold-on-NoDrop fallback.',
  },
  {
    id: 'inventory-equip-belt-potions',
    targetPhase: '2D',
    bridgeIntercept: 'D2gsKernelBridge113c.onUnhandledOpcode (0x16..0x26, 0x29, 0x2A, 0x60, 0x63)',
    targetKernelSymbol: 'C2S_Packet16..26_* / POTION_UsePotion_6FCCEDC0_113c',
    parityScenario: 'k4-inventory-potion-belt',
    notes: 'Inventory, equipment, belt, and potion C2S opcodes still route through legacy bridge handlers.',
  },
  {
    id: 'npc-trade-vendor-gamble',
    targetPhase: '2D',
    bridgeIntercept: 'D2gsKernelBridge113c.onUnhandledOpcode (0x13, 0x2F..0x35, 0x38)',
    targetKernelSymbol: 'NPCTRADE_* / NPCS_* / ITEMS_GetTransactionCost113c',
    parityScenario: 'k4-vendor-gamble',
    notes: 'NPC interact, trade, vendor stock, gamble, repair, and Cain identify still use legacy bridge handlers.',
  },
  {
    id: 'cube-socket-gold',
    targetPhase: '2D',
    bridgeIntercept: 'D2gsKernelBridge113c.onUnhandledOpcode (0x28, 0x4F, 0x50)',
    targetKernelSymbol: 'CUBE_TransmuteHoradricCubeItems_6FC92FC0_113c / C2S_Packet28 / C2S_Packet50',
    parityScenario: 'k4-cube-transmute',
    notes: 'Horadric Cube transmute, socketing, stash gold, and gold drop still route through legacy bridge handlers.',
  },
  {
    id: 'drlg-world-and-slice-standins',
    targetPhase: '2E',
    bridgeIntercept: 'D2gsKernelBridge113c.initFreshKernelWorld / warpClientToArea / 0x49 / standalone synthetic 0x0F,0x0D / SLICE_*',
    targetKernelSymbol: 'DRLG full world + GAME_UpdateActRooms113c + full 0x6FC4E050',
    parityScenario: 'k4-waypoint-travel',
    notes: 'Standalone single-room bootstrap, synthetic local-sync shims (0x0F/0x0D), and SLICE_* stand-ins remain until Phase 2E.',
  },
]

const BASELINE_PARITY_SCENARIOS = new Set([
  'a1-town-walk',
  'p52-item-defense',
  'a1-bloodmoor-melee',
  'a1c-bloodmoor-fallen',
  'p52-dot-ticks',
  'p52-sorceress-elemental',
  'p52-necromancer-curses',
  'k6-nightmare-bloodmoor-combat',
])

describe('[K5 / #2031] Dual-Drive S2C Byte-Equality Harness (D2gsKernelBridge113c vs ReplayKernel113c)', () => {
  let townWalkResult: DualDriveResult113c | null = null

  it('achieves 0-mismatch raw whole-packet byte-for-byte S2C equality on a1-town-walk (748F, 103 pkts, 1,060 B)', () => {
    const res = runDualDriveS2C113c({ scenarioName: 'a1-town-walk' })
    townWalkResult = res
    console.log(res.summary)

    expect(res.bridge).toBeInstanceOf(D2gsKernelBridge113c)
    expect(res.worldsIndependent).toBe(true)
    expect(res.bridgeMemory).not.toBe(res.replayMemory)

    // Dynamic disjoint-memory proof: mutating an unused scratch address in bridgeMemory
    // leaves replayMemory completely untouched (still throws on unloaded byte read).
    const probeVa = 0x7f010ff0
    res.bridgeMemory.setU32(probeVa, 0x13572468)
    expect(res.bridgeMemory.u32(probeVa) >>> 0).toBe(0x13572468)
    expect(() => res.replayMemory.u32(probeVa)).toThrow(/unloaded/)

    expect(res.framesCompared).toBe(748)
    expect(res.replayS2cByFrame.length).toBe(748)
    expect(res.bridgeS2cByFrame.length).toBe(748)
    expect(res.comparison.replayPackets).toBe(103)
    expect(res.comparison.bridgePackets).toBe(103)
    expect(res.comparison.replayBytes).toBe(1060)
    expect(res.comparison.bridgeBytes).toBe(1060)
    expect(res.comparison.firstMismatch).toBeNull()
    expect(res.comparison.mismatchCount).toBe(0)
    expect(res.comparison.equal).toBe(true)
  }, 120_000)

  it('achieves 0-mismatch raw byte-for-byte S2C equality on p52-item-defense (1,598F, 134 pkts, 1,470 B) + 3-way real-DLL golden match + 5 post-boot 0xAC spawns', () => {
    beginVaTrace113c()
    let res: DualDriveResult113c
    let vaHits: Set<string>
    try {
      res = runDualDriveS2C113c({ scenarioName: 'p52-item-defense' })
    } finally {
      vaHits = endVaTrace113c()
    }
    console.log(res.summary)

    expect(res.bridge).toBeInstanceOf(D2gsKernelBridge113c)
    expect(res.worldsIndependent).toBe(true)
    expect(res.bridgeMemory).not.toBe(res.replayMemory)
    expect(res.framesCompared).toBe(1598)
    expect(res.replayS2cByFrame.length).toBe(1598)
    expect(res.bridgeS2cByFrame.length).toBe(1598)
    expect(res.comparison.replayPackets).toBe(134)
    expect(res.comparison.bridgePackets).toBe(134)
    expect(res.comparison.replayBytes).toBe(1470)
    expect(res.comparison.bridgeBytes).toBe(1470)
    expect(res.comparison.firstMismatch).toBeNull()
    expect(res.comparison.mismatchCount).toBe(0)
    expect(res.comparison.equal).toBe(true)

    // Verify all 5 post-boot 0xAC Zombie spawns (F229 uid 11/10/9, F697 uid 13/12),
    // kernel unit stats/seeds parity, and all 7 target monster-creation VAs hit.
    const acRecords = extract0xAcPackets113c(res.bridgeS2cByFrame, res.bootFrame + 1)
    expect(acRecords.length).toBe(5)
    expect(acRecords.map((r) => [r.frame, r.unitId, r.classId])).toEqual([
      [229, 11, 5],
      [229, 10, 5],
      [229, 9, 5],
      [697, 13, 5],
      [697, 12, 5],
    ])
    assertMonsterKernelStateParity113c(res, acRecords)
    for (const va of PHASE_2B1_MONSTER_SPAWN_VAS_113C) {
      expect(vaHits.has(va), `p52-item-defense must execute ${va}`).toBe(true)
    }

    // 3-way raw byte-exact verification against the real D2Game.dll golden trace
    // (including 34-byte 0x3E at F837 and 0x23 AssignSkill at F1099).
    const golden = loadGolden113c('p52-item-defense')
    const goldenS2cByFrame: Uint8Array[][] = []
    for (let f = res.bootFrame + 1; f <= res.endFrame; f++) {
      const gf = golden.frames.get(f)
      expect(gf, `golden missing F${f}`).toBeDefined()
      goldenS2cByFrame.push((gf!.s2c ?? []).map(hexToBytes113c))
    }
    const vsGolden = compareS2CStreamsByteExact113c(
      goldenS2cByFrame,
      res.bridgeS2cByFrame,
      res.bootFrame + 1,
    )
    expect(vsGolden.firstMismatch).toBeNull()
    expect(vsGolden.mismatchCount).toBe(0)
    expect(vsGolden.equal).toBe(true)
  }, 120_000)

  it('achieves 0-mismatch raw byte-for-byte S2C equality on a1-bloodmoor-melee (1,798F, 163 pkts, 1,839 B) + 3-way real-DLL golden match + combat/XP VA hits', () => {
    beginVaTrace113c()
    let res: DualDriveResult113c
    let vaHits: Set<string>
    try {
      res = runDualDriveS2C113c({ scenarioName: 'a1-bloodmoor-melee' })
    } finally {
      vaHits = endVaTrace113c()
    }
    console.log(res.summary)

    expect(res.bridge).toBeInstanceOf(D2gsKernelBridge113c)
    expect(res.worldsIndependent).toBe(true)
    expect(res.bridgeMemory).not.toBe(res.replayMemory)
    expect(res.framesCompared).toBe(1798)
    expect(res.replayS2cByFrame.length).toBe(1798)
    expect(res.bridgeS2cByFrame.length).toBe(1798)
    expect(res.comparison.replayPackets).toBe(163)
    expect(res.comparison.bridgePackets).toBe(163)
    expect(res.comparison.replayBytes).toBe(1839)
    expect(res.comparison.bridgeBytes).toBe(1839)
    expect(res.comparison.firstMismatch).toBeNull()
    expect(res.comparison.mismatchCount).toBe(0)
    expect(res.comparison.equal).toBe(true)

    for (const va of PHASE_2B2_COMBAT_EXP_VAS_113C) {
      expect(vaHits.has(va), `a1-bloodmoor-melee must execute ${va}`).toBe(true)
    }

    // 3-way raw byte-exact verification against the real D2Game.dll golden trace
    // (including F1106 0x9C Leather Gloves monster death drop and melee kill XP).
    const golden = loadGolden113c('a1-bloodmoor-melee')
    const goldenS2cByFrame: Uint8Array[][] = []
    for (let f = res.bootFrame + 1; f <= res.endFrame; f++) {
      const gf = golden.frames.get(f)
      expect(gf, `golden missing F${f}`).toBeDefined()
      goldenS2cByFrame.push((gf!.s2c ?? []).map(hexToBytes113c))
    }
    const vsGolden = compareS2CStreamsByteExact113c(
      goldenS2cByFrame,
      res.bridgeS2cByFrame,
      res.bootFrame + 1,
    )
    expect(vsGolden.firstMismatch).toBeNull()
    expect(vsGolden.mismatchCount).toBe(0)
    expect(vsGolden.equal).toBe(true)
  }, 120_000)

  it('achieves 0-mismatch raw byte-for-byte S2C equality on a1c-bloodmoor-fallen (full 1,998F, 289 pkts, 3,283 B, Zombie + Fallen spawns & combat)', () => {
    beginVaTrace113c()
    let res: DualDriveResult113c
    let vaHits: Set<string>
    try {
      res = runDualDriveS2C113c({ scenarioName: 'a1c-bloodmoor-fallen' })
    } finally {
      vaHits = endVaTrace113c()
    }
    console.log(res.summary)

    expect(res.bridge).toBeInstanceOf(D2gsKernelBridge113c)
    expect(res.worldsIndependent).toBe(true)
    expect(res.bridgeMemory).not.toBe(res.replayMemory)
    expect(res.framesCompared).toBe(1998)
    expect(res.replayS2cByFrame.length).toBe(1998)
    expect(res.bridgeS2cByFrame.length).toBe(1998)
    expect(res.comparison.replayPackets).toBe(289)
    expect(res.comparison.bridgePackets).toBe(289)
    expect(res.comparison.replayBytes).toBe(3283)
    expect(res.comparison.bridgeBytes).toBe(3283)
    expect(res.comparison.firstMismatch).toBeNull()
    expect(res.comparison.mismatchCount).toBe(0)
    expect(res.comparison.equal).toBe(true)

    const acRecords = extract0xAcPackets113c(res.bridgeS2cByFrame, res.bootFrame + 1)
    expect(acRecords.length).toBe(20)
    const spawnedClasses = new Set(acRecords.map((r) => r.classId))
    expect(spawnedClasses.has(5)).toBe(true) // Zombie
    expect(spawnedClasses.has(19)).toBe(true) // Fallen
    assertMonsterKernelStateParity113c(res, acRecords)
    for (const va of PHASE_2B1_MONSTER_SPAWN_VAS_113C) {
      expect(vaHits.has(va), `a1c-bloodmoor-fallen must execute ${va}`).toBe(true)
    }
  }, 120_000)

  it('achieves 0-mismatch raw byte-for-byte S2C equality on p52-dot-ticks (1,198F, 117 pkts, 1,183 B) + 3-way real-DLL golden match', () => {
    const res = runDualDriveS2C113c({ scenarioName: 'p52-dot-ticks' })
    console.log(res.summary)

    expect(res.bridge).toBeInstanceOf(D2gsKernelBridge113c)
    expect(res.worldsIndependent).toBe(true)
    expect(res.bridgeMemory).not.toBe(res.replayMemory)
    expect(res.framesCompared).toBe(1198)
    expect(res.replayS2cByFrame.length).toBe(1198)
    expect(res.bridgeS2cByFrame.length).toBe(1198)
    expect(res.comparison.replayPackets).toBe(117)
    expect(res.comparison.bridgePackets).toBe(117)
    expect(res.comparison.replayBytes).toBe(1183)
    expect(res.comparison.bridgeBytes).toBe(1183)
    expect(res.comparison.firstMismatch).toBeNull()
    expect(res.comparison.mismatchCount).toBe(0)
    expect(res.comparison.equal).toBe(true)

    const golden = loadGolden113c('p52-dot-ticks')
    const goldenS2cByFrame: Uint8Array[][] = []
    for (let f = res.bootFrame + 1; f <= res.endFrame; f++) {
      const gf = golden.frames.get(f)
      expect(gf, `golden missing F${f}`).toBeDefined()
      goldenS2cByFrame.push((gf!.s2c ?? []).map(hexToBytes113c))
    }
    const vsGolden = compareS2CStreamsByteExact113c(
      goldenS2cByFrame,
      res.bridgeS2cByFrame,
      res.bootFrame + 1,
    )
    expect(vsGolden.firstMismatch).toBeNull()
    expect(vsGolden.mismatchCount).toBe(0)
    expect(vsGolden.equal).toBe(true)
  }, 120_000)

  it('achieves 0-mismatch raw byte-for-byte S2C equality on p52-sorceress-elemental (1,798F, 84 pkts, 760 B)', () => {
    const res = runDualDriveS2C113c({
      scenarioName: 'p52-sorceress-elemental',
      snapshotPath: join(
        REPO_ROOT_113C,
        'tests/fixtures/oracle/k3/replay/p52-sorceress-elemental.snap-f002.ndjson.gz',
      ),
    })
    console.log(res.summary)

    expect(res.bridge).toBeInstanceOf(D2gsKernelBridge113c)
    expect(res.worldsIndependent).toBe(true)
    expect(res.bridgeMemory).not.toBe(res.replayMemory)
    expect(res.framesCompared).toBe(1798)
    expect(res.replayS2cByFrame.length).toBe(1798)
    expect(res.bridgeS2cByFrame.length).toBe(1798)
    expect(res.comparison.replayPackets).toBe(84)
    expect(res.comparison.bridgePackets).toBe(84)
    expect(res.comparison.replayBytes).toBe(760)
    expect(res.comparison.bridgeBytes).toBe(760)
    expect(res.comparison.firstMismatch).toBeNull()
    expect(res.comparison.mismatchCount).toBe(0)
    expect(res.comparison.equal).toBe(true)
  }, 120_000)

  it('achieves 0-mismatch raw byte-for-byte S2C equality on p52-necromancer-curses (1,998F, 191 pkts, 2,231 B)', () => {
    const res = runDualDriveS2C113c({
      scenarioName: 'p52-necromancer-curses',
      snapshotPath: join(
        REPO_ROOT_113C,
        'tests/fixtures/oracle/k3/replay/p52-necromancer-curses.snap-f002.ndjson.gz',
      ),
    })
    console.log(res.summary)

    expect(res.bridge).toBeInstanceOf(D2gsKernelBridge113c)
    expect(res.worldsIndependent).toBe(true)
    expect(res.bridgeMemory).not.toBe(res.replayMemory)
    expect(res.framesCompared).toBe(1998)
    expect(res.replayS2cByFrame.length).toBe(1998)
    expect(res.bridgeS2cByFrame.length).toBe(1998)
    expect(res.comparison.replayPackets).toBe(191)
    expect(res.comparison.bridgePackets).toBe(191)
    expect(res.comparison.replayBytes).toBe(2231)
    expect(res.comparison.bridgeBytes).toBe(2231)
    expect(res.comparison.firstMismatch).toBeNull()
    expect(res.comparison.mismatchCount).toBe(0)
    expect(res.comparison.equal).toBe(true)
  }, 120_000)

  it('achieves 0-mismatch raw byte-for-byte S2C equality on k6-nightmare-bloodmoor-combat (358F, 157 pkts, 1,561 B, kernel 0x3A/0x3B + combat)', () => {
    const scenarioPath = join(
      REPO_ROOT_113C,
      'tools/oracle/k6/scenarios/k6-nightmare-bloodmoor-combat.json',
    )
    const snapshotPath = join(
      REPO_ROOT_113C,
      'tests/fixtures/oracle/k6/k6-nightmare-bloodmoor-combat.snap-f002.ndjson.gz',
    )
    const scenario = JSON.parse(readFileSync(scenarioPath, 'utf8'))
    beginVaTrace113c()
    let res: DualDriveResult113c
    let vaHits: Set<string>
    try {
      res = runDualDriveS2C113c({
        scenarioName: 'k6-nightmare-bloodmoor-combat',
        scenario,
        snapshotPath,
      })
    } finally {
      vaHits = endVaTrace113c()
    }
    console.log(res.summary)

    expect(res.bridge).toBeInstanceOf(D2gsKernelBridge113c)
    expect(res.worldsIndependent).toBe(true)
    expect(res.bridgeMemory).not.toBe(res.replayMemory)
    expect(res.framesCompared).toBe(358)
    expect(res.replayS2cByFrame.length).toBe(358)
    expect(res.bridgeS2cByFrame.length).toBe(358)
    expect(res.comparison.replayPackets).toBe(157)
    expect(res.comparison.bridgePackets).toBe(157)
    expect(res.comparison.replayBytes).toBe(1561)
    expect(res.comparison.bridgeBytes).toBe(1561)
    expect(res.comparison.firstMismatch).toBeNull()
    expect(res.comparison.mismatchCount).toBe(0)
    expect(res.comparison.equal).toBe(true)
    expect(vaHits.has('D2Game:0x6FCEC960')).toBe(true) // C2S_Packet3A_AddStatPoint
    expect(vaHits.has('D2Game:0x6FCEDA20')).toBe(true) // C2S_Packet3B_SpendSkillPoint
  }, 120_000)

  it('negative comparator self-checks fail loudly on every class of S2C stream diff (byte, order, length, count, frame)', () => {
    const res = townWalkResult ?? runDualDriveS2C113c({ scenarioName: 'a1-town-walk' })
    const cloneStream = (src: readonly (readonly Uint8Array[])[]): Uint8Array[][] =>
      src.map((framePkts) => framePkts.map((p) => p.slice()))

    const firstNonEmptyIdx = res.replayS2cByFrame.findIndex((pkts) => pkts.length > 0)
    expect(firstNonEmptyIdx).toBeGreaterThanOrEqual(0)
    const multiPktIdx = res.replayS2cByFrame.findIndex((pkts) => {
      if (pkts.length < 2) return false
      const a = pkts[0]!
      const b = pkts[1]!
      if (a.byteLength !== b.byteLength) return true
      for (let i = 0; i < a.byteLength; i++) {
        if (a[i] !== b[i]) return true
      }
      return false
    })
    expect(multiPktIdx).toBeGreaterThanOrEqual(0)

    // 1. 1-byte mutation in bridge stream
    const modBridgeByte = cloneStream(res.bridgeS2cByFrame)
    modBridgeByte[firstNonEmptyIdx]![0]![0] ^= 0x01
    const cmp1 = compareS2CStreamsByteExact113c(res.replayS2cByFrame, modBridgeByte, 3)
    expect(cmp1.equal).toBe(false)
    expect(cmp1.firstMismatch?.kind).toBe('packet-byte')
    expect(cmp1.firstMismatch?.frame).toBe(3 + firstNonEmptyIdx)
    expect(cmp1.firstMismatch?.packetIndex).toBe(0)
    expect(cmp1.firstMismatch?.byteOffset).toBe(0)

    // 2. 1-byte mutation in replay stream
    const modReplayByte = cloneStream(res.replayS2cByFrame)
    const lastByteIdx = modReplayByte[firstNonEmptyIdx]![0]!.byteLength - 1
    modReplayByte[firstNonEmptyIdx]![0]![lastByteIdx] ^= 0xff
    const cmp2 = compareS2CStreamsByteExact113c(modReplayByte, res.bridgeS2cByFrame, 3)
    expect(cmp2.equal).toBe(false)
    expect(cmp2.firstMismatch?.kind).toBe('packet-byte')
    expect(cmp2.firstMismatch?.byteOffset).toBe(lastByteIdx)

    // 3. Packet-order swap within a multi-packet frame (no sorting)
    const swappedBridge = cloneStream(res.bridgeS2cByFrame)
    const framePkts = swappedBridge[multiPktIdx]!
    const tmp = framePkts[0]!
    framePkts[0] = framePkts[1]!
    framePkts[1] = tmp
    const cmp3 = compareS2CStreamsByteExact113c(res.replayS2cByFrame, swappedBridge, 3)
    expect(cmp3.equal).toBe(false)
    expect(cmp3.firstMismatch?.frame).toBe(3 + multiPktIdx)

    // 4. Packet-length diffs (+1 trailing zero byte and -1 truncated byte; no masking/truncation)
    const paddedBridge = cloneStream(res.bridgeS2cByFrame)
    const origPkt = paddedBridge[firstNonEmptyIdx]![0]!
    const extended = new Uint8Array(origPkt.byteLength + 1)
    extended.set(origPkt, 0)
    paddedBridge[firstNonEmptyIdx]![0] = extended
    const cmp4a = compareS2CStreamsByteExact113c(res.replayS2cByFrame, paddedBridge, 3)
    expect(cmp4a.equal).toBe(false)
    expect(cmp4a.firstMismatch?.kind).toBe('packet-length')

    const truncBridge = cloneStream(res.bridgeS2cByFrame)
    truncBridge[firstNonEmptyIdx]![0] = origPkt.slice(0, origPkt.byteLength - 1)
    const cmp4b = compareS2CStreamsByteExact113c(res.replayS2cByFrame, truncBridge, 3)
    expect(cmp4b.equal).toBe(false)
    expect(cmp4b.firstMismatch?.kind).toBe('packet-length')

    // 5. Packet-count diffs (drop 1 packet and duplicate 1 packet; no filtering/deduping)
    const droppedBridge = cloneStream(res.bridgeS2cByFrame)
    droppedBridge[firstNonEmptyIdx]!.pop()
    const cmp5a = compareS2CStreamsByteExact113c(res.replayS2cByFrame, droppedBridge, 3)
    expect(cmp5a.equal).toBe(false)
    expect(cmp5a.firstMismatch?.kind).toBe('packet-count')

    const dupBridge = cloneStream(res.bridgeS2cByFrame)
    dupBridge[firstNonEmptyIdx]!.push(dupBridge[firstNonEmptyIdx]![0]!.slice())
    const cmp5b = compareS2CStreamsByteExact113c(res.replayS2cByFrame, dupBridge, 3)
    expect(cmp5b.equal).toBe(false)
    expect(cmp5b.firstMismatch?.kind).toBe('packet-count')

    // 6. Frame-count diff
    const shorterBridge = cloneStream(res.bridgeS2cByFrame).slice(0, -1)
    const cmp6 = compareS2CStreamsByteExact113c(res.replayS2cByFrame, shorterBridge, 3)
    expect(cmp6.equal).toBe(false)
    expect(cmp6.firstMismatch?.kind).toBe('frame-count')

    // 7. Strict hexToBytes113c validation (rejects trailing non-hex, signs, and odd length)
    expect(() => hexToBytes113c('0z')).toThrow(/Invalid non-hex/)
    expect(() => hexToBytes113c('+1')).toThrow(/Invalid non-hex/)
    expect(() => hexToBytes113c('1g')).toThrow(/Invalid non-hex/)
    expect(() => hexToBytes113c('zz')).toThrow(/Invalid non-hex/)
    expect(() => hexToBytes113c('abc')).toThrow(/Invalid odd-length/)
    expect(Array.from(hexToBytes113c('0a 1b FF'))).toEqual([0x0a, 0x1b, 0xff])
  }, 120_000)

  it('validates EXPECTED_BRIDGE_REPLAY_DIVERGENCES_113C invariants (Phase 2B completely retired; 6 entries remaining)', () => {
    expect(EXPECTED_BRIDGE_REPLAY_DIVERGENCES_113C.length).toBe(6)
    const ids = new Set<string>()
    for (const d of EXPECTED_BRIDGE_REPLAY_DIVERGENCES_113C) {
      expect(d.id.trim().length).toBeGreaterThan(0)
      expect(ids.has(d.id), `duplicate divergence id ${d.id}`).toBe(false)
      ids.add(d.id)
      expect(['2C', '2D', '2E']).toContain(d.targetPhase)
      expect(d.bridgeIntercept.trim().length).toBeGreaterThan(0)
      expect(d.targetKernelSymbol.trim().length).toBeGreaterThan(0)
      expect(d.parityScenario.trim().length).toBeGreaterThan(0)
      expect(BASELINE_PARITY_SCENARIOS.has(d.parityScenario)).toBe(false)
    }
    expect(ids.has('combat-skills-and-exp')).toBe(false)
  })
})
