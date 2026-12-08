/**
 * Act 5 Normal Goal Scripts (`[K8b-4]` / `#2081`, extensible through `K8b-8`) wiring `BotDriver`
 * C2S-only primitives and Act 5 level connectivity to the multi-Act goal registry
 * (`tools/oracle/bot/goal-registry.ts`).
 *
 * Strict Engineering Invariants:
 * 1. **Read-Only Observation**: Reads live state exclusively through `kernel-observer.ts`
 *    (zero memory writes, zero RNG consumption, zero lazy room allocation).
 * 2. **C2S-Only Actions**: Drives `LocalKernelD2gsAdapter113c` exclusively via `BotDriver` /
 *    `primitives.ts` legal 1.13c C2S packet helpers.
 * 3. **Determinism**: Zero `Math.random()`, zero `Date.now()`, zero `performance.now()`,
 *    deterministic tie-breaking throughout.
 * 4. **Strict Budget & Boundary Discipline**: Respects `driver.maxFrames` (`cell.maxFrames`),
 *    emits `C2S 0x40` (`checkpointQuestLog()`) at start, intermediate quest transitions, and
 *    completion for authoritative `S2C 0x28` + `S2C 0x52` trace evidence, and keeps `A5G1`
 *    strictly inside `L109, L110, L111, L112, L125, L126` (never entering `L113..L124` or
 *    `L127..L132`).
 */

import type { ActCatalogCell, ActGoalParams } from '../act-catalog-schema.ts'
import type { BotDriver } from './bot-driver.ts'
import {
  C2S_UNIT_TYPE_OBJECT,
  encodeInteractWithEntity,
  encodeRightSkillOnLocation,
  type SkillHand,
} from './c2s-encoders.ts'
import {
  registerCatalogGoalRunner,
  type CatalogGoalRunSummary,
} from './goal-registry.ts'
import {
  MISSILE_LOS_COLLIDE_MASK_113C,
  PLAYER_MOVE_COLLIDE_MASK_113C,
  isPlayerWaypointUnlocked,
  readActiveUnits,
  readGeneratedLevelRooms,
  readLoadedCollisionGrid,
  readPlayerInventoryItems,
  readPlayerQuestWord,
  type ObservedMonster,
  type ObservedObject,
  type ObservedPoint,
  type ObservedRoom2,
} from './kernel-observer.ts'
import { bucketKey, chebyshevDist, distSq, findPath, hasClearLine } from './pathfinder.ts'
import {
  interactWithNpcService,
  useRedOrSpecialPortal,
} from './primitives.ts'

/** Canonical Act 5 town NPC, destructible, & boss class IDs (`hcIdx`) verified from 1.13c `MonStats.txt`. */
export const ACT5_NPC_AND_BOSS_IDS = {
  LARZUK: 511, // 0x1FF larzuk
  ANYA_TOWN: 512, // 0x200 drehya
  MALAH: 513, // 0x201 malah
  NIHLATHAK_TOWN: 514, // 0x202 nihlathak
  QUAL_KEHK: 515, // 0x203 qual-kehk
  CAIN_TOWN: 520, // 0x208 cain6
  BARRICADE_DOOR_1: 432, // barricadedoor1 (Align=0, killable=1, resF=0, resC=50)
  BARRICADE_DOOR_2: 433, // barricadedoor2 (Align=0, killable=1, resF=0, resC=50)
  PRISON_DOOR: 434, // 0x1B2 prisondoor (A5Q2, Align=0, killable=1)
  BARRICADE_TOWER: 435, // barricadetower (Align=0, killable=1, resF=0, resC=50)
  BARRICADE_WALL_1: 524, // barricadewall1 (Align=0, killable=1, resF=0, resC=50)
  BARRICADE_WALL_2: 525, // barricadewall2 (Align=0, killable=1, resF=0, resC=50)
  THRESH_SOCKET: 443, // siegebeast3 (SU#51 Arreat Plateau L112)
  SHENK: 479, // overseer1 (SU#42 Siege Boss, Bloody Foothills L110)
  DAC_FARREN: 494, // imp3 (SU#48 Bloody Foothills L110)
  BLOODLORD_4: 509, // bloodlord4 (umon-only in L125, L126, L129)
} as const

/** Destructible stationary monster-typed barricades/doors in Act 5 outdoor siege/ridge areas. */
const ACT5_BARRICADE_DOOR_CLASS_SET: ReadonlySet<number> = new Set([
  ACT5_NPC_AND_BOSS_IDS.BARRICADE_DOOR_1,
  ACT5_NPC_AND_BOSS_IDS.BARRICADE_DOOR_2,
  ACT5_NPC_AND_BOSS_IDS.BARRICADE_WALL_1,
  ACT5_NPC_AND_BOSS_IDS.BARRICADE_WALL_2,
])

const ACT5_STATIONARY_DESTRUCTIBLE_CLASS_SET: ReadonlySet<number> = new Set([
  ACT5_NPC_AND_BOSS_IDS.BARRICADE_DOOR_1,
  ACT5_NPC_AND_BOSS_IDS.BARRICADE_DOOR_2,
  ACT5_NPC_AND_BOSS_IDS.PRISON_DOOR,
  ACT5_NPC_AND_BOSS_IDS.BARRICADE_TOWER,
  ACT5_NPC_AND_BOSS_IDS.BARRICADE_WALL_1,
  ACT5_NPC_AND_BOSS_IDS.BARRICADE_WALL_2,
])

const ACT5_SUICIDE_MINION_CLASS_SET: ReadonlySet<number> = new Set([
  461, 462, 463, 464, 465, 466, 467, 468,
])

/** Canonical Act 5 quest & landmark object class IDs verified from 1.13c `Objects.txt`. */
export const ACT5_QUEST_OBJECT_IDS = {
  TOWN_PORTAL: 59,
  RED_PORTAL: 60, // InitFn=12 (L111<->L125, L112<->L126)
  RESCUE_PORTAL: 189, // A5Q2 barbarian rescue portal spawned per pen
  HARROGATH_WAYPOINT: 429,
  HARROGATH_TOWN_GATE: 449, // OperateFn=61 (L109 -> L110 gate)
  CAGED_WUSSIE: 473, // InitFn=62 (L111 A5Q2 prison pen anchor)
  WILDERNESS_WAYPOINT: 496, // L111, L112 waypoints
} as const

/** Canonical Act 5 `LvlPrest.txt` `Def` IDs verified from 1.13c MPQ `LvlPrest.txt`. */
export const ACT5_LVL_PREST_IDS = {
  TOWN: 863,
  SIEGE_TO_TOWN: 865,
  SIEGE_STRIP_1: 866,
  SIEGE_DAC_FARREN_STRIP: 871, // strip06.ds1 (Dac Farren SU#48 around x=4440..4520)
  SIEGE_TO_BARRICADE: 879, // stripseigebar.ds1 (Shenk SU#42 at x=3800..3880)
  BARRICADE_TO_SIEGE: 880, // siege2barricade.ds1 (L111 WP + Eldritch)
  BARRICADE_TO_CAVE_N: 913, // NorthEntrance_Dirt.ds1 (L112 Thresh Socket + L113 Warp 71)
  BARRICADE_TO_CAVE_W: 914, // WestEntrance_Dirt.ds1 (L112 Thresh Socket + L113 Warp 71)
  BARRICADE_PRISON_MIN: 931, // SharpToothAA.ds1
  BARRICADE_PRISON_MAX: 938, // SharpToothDC.ds1
  BARRICADE_WP_DIRT: 953, // SiegeWaypoint1.ds1 (L112 WP)
  BARRICADE_WP_SNOW: 954, // SnowWaypoint1.ds1
  BARRICADE_HELL_PORTAL_N: 955, // hellwrpN.ds1 (L111->L125, L112->L126)
  BARRICADE_HELL_PORTAL_W: 956, // hellwrpW.ds1 (L111->L125, L112->L126)
} as const

/**
 * Canonical Act 5 quest NPC scroll IDs (`C2S 0x31`) verified directly from `D2Game.dll`:
 * - `ACT5Q1_NpcIntroAndRewardLarzuk_6FC7B4F0`: Larzuk (`0x1FF`) `0x4E6D` intro / `0x4E7A` reward (`w35 |= 0x0020`).
 * - `ACT5Q2_OnQualKehkScrollCallback_6FC7C9E0`: Qual-Kehk (`0x203`) `0x4E80` intro / `0x4E8E` runes (`w36 |= 0x0001`).
 */
export const ACT5_QUEST_SCROLL_IDS = {
  A5Q1_LARZUK_INTRO: 0x4e6d,
  A5Q1_LARZUK_REWARD: 0x4e7a,
  A5Q2_QUAL_KEHK_INTRO: 0x4e80,
  A5Q2_QUAL_KEHK_REWARD: 0x4e8e,
} as const

/** Fixed `L109` Harrogath preset landmark coordinates (`Expansion/Town/townWest.ds1`). */
const L109_LANDMARKS = {
  SPAWN: { x: 5098, y: 5023 },
  LARZUK: { x: 5144, y: 5037 },
  MALAH: { x: 5082, y: 5030 },
  WAYPOINT: { x: 5114, y: 5069 },
  CAIN: { x: 5078, y: 5088 },
  QUAL_KEHK: { x: 5057, y: 5078 },
  TOWN_GATE: { x: 5026, y: 5094 },
} as const

/** Canonical Act 5 waypoint levels (`WAYPOINT_AREA_IDS_113C[30..38]`). */
const ACT5_WAYPOINT_LEVEL_SET: ReadonlySet<number> = new Set([
  109, 111, 112, 113, 115, 123, 117, 118, 129,
])
const ACT5_WAYPOINT_CANDIDATES: readonly number[] = [109, 111, 112, 113, 115, 123, 117, 118, 129]

const LEFT_HAND_COMBAT_SKILL_IDS: ReadonlySet<number> = new Set([
  0, 96, 97, 106, 111, 112, 116, 144, 152,
])

const PALADIN_AURA_SKILL_IDS: ReadonlySet<number> = new Set([
  98, 99, 100, 102, 103, 104, 105, 108, 109, 110, 113, 114, 115, 118, 119, 120, 122, 123, 124, 125,
])

const HEAL_POTION_CODES: ReadonlySet<string> = new Set([
  'hp1', 'hp2', 'hp3', 'hp4', 'hp5', 'rvs', 'rvl',
])

const MANA_POTION_CODES: ReadonlySet<string> = new Set([
  'mp1', 'mp2', 'mp3', 'mp4', 'mp5', 'rvs', 'rvl',
])

type Act5EdgeKind = 'outdoor' | 'red-portal' | 'warp'

export interface Act5LevelEdge {
  readonly to: number
  readonly kind: Act5EdgeKind
}

/**
 * Act 5 Normal `A5G1` level connectivity graph verified directly from 1.13c `Levels.txt`
 * (`L109 <-> L110 <-> L111 <-> L112`, `L111 <-> L125` red portal, `L112 <-> L126` red portal).
 * Intentionally omits `L112 -> L113` so `A5G1` navigation can never wander into `A5G2`.
 */
const ACT5_LEVEL_GRAPH: ReadonlyMap<number, readonly Act5LevelEdge[]> = new Map([
  [109, [{ to: 110, kind: 'outdoor' }]],
  [
    110,
    [
      { to: 109, kind: 'outdoor' },
      { to: 111, kind: 'outdoor' },
    ],
  ],
  [
    111,
    [
      { to: 110, kind: 'outdoor' },
      { to: 112, kind: 'outdoor' },
      { to: 125, kind: 'red-portal' },
    ],
  ],
  [
    112,
    [
      { to: 111, kind: 'outdoor' },
      { to: 126, kind: 'red-portal' },
    ],
  ],
  [125, [{ to: 111, kind: 'red-portal' }]],
  [126, [{ to: 112, kind: 'red-portal' }]],
])

const FINAL_CHECKPOINT_RESERVE_FRAMES = 6

function budgetLeft(driver: BotDriver, reserve = FINAL_CHECKPOINT_RESERVE_FRAMES): number {
  const usableCeiling = Math.max(0, driver.maxFrames - reserve)
  return Math.max(0, usableCeiling - driver.frame)
}

function capBudget(
  driver: BotDriver,
  want: number,
  reserve = FINAL_CHECKPOINT_RESERVE_FRAMES,
): number {
  return Math.min(Math.max(0, want | 0), budgetLeft(driver, reserve))
}

function safeStepFrames(
  driver: BotDriver,
  frames: number,
  stopWhen?: () => boolean,
  reserve = FINAL_CHECKPOINT_RESERVE_FRAMES,
): number {
  const allowed = capBudget(driver, frames, reserve)
  if (allowed <= 0) return 0
  return driver.stepFrames(allowed, stopWhen)
}

function safeCheckpointQuestLog(driver: BotDriver, state: { questCheckpoints: number }): boolean {
  if (driver.frame + 3 > driver.maxFrames) return false
  driver.checkpointQuestLog()
  state.questCheckpoints += 1
  return true
}

function recordVisitedLevel(visited: number[], areaId: number): void {
  const lvl = areaId | 0
  if (lvl > 0 && !visited.includes(lvl)) {
    visited.push(lvl)
  }
}

function safeSelectSkill(driver: BotDriver, hand: SkillHand, skillId: number): void {
  if (driver.frame + 2 > driver.maxFrames) return
  driver.selectSkill(hand, skillId)
}

function resolveLearnedSkillPlan(
  driver: BotDriver,
  cell: ActCatalogCell,
  primarySkillId?: number,
): {
  readonly primarySkillId: number | undefined
  readonly offensiveSkills: readonly number[]
  readonly auraSkills: readonly number[]
} {
  const plr = driver.observePlayer()
  const learnedSet = new Set<number>()
  for (let i = 0; i < plr.learnedSkills.length; i++) {
    const sk = plr.learnedSkills[i]!
    if (sk.level > 0 && sk.itemGuid === 0xffffffff) {
      learnedSet.add(sk.skillId)
    }
  }

  const auraSkills: number[] = []
  const offensiveSkills: number[] = []

  if (primarySkillId !== undefined && learnedSet.has(primarySkillId)) {
    if (PALADIN_AURA_SKILL_IDS.has(primarySkillId)) {
      auraSkills.push(primarySkillId)
    } else {
      offensiveSkills.push(primarySkillId)
    }
  }

  for (let i = 0; i < cell.expectedSkills.length; i++) {
    const skId = cell.expectedSkills[i]!
    if (!learnedSet.has(skId)) continue
    if (PALADIN_AURA_SKILL_IDS.has(skId)) {
      if (!auraSkills.includes(skId)) auraSkills.push(skId)
    } else if (!offensiveSkills.includes(skId)) {
      offensiveSkills.push(skId)
    }
  }

  const resolvedPrimary =
    primarySkillId !== undefined && learnedSet.has(primarySkillId)
      ? primarySkillId
      : offensiveSkills.length > 0
        ? offensiveSkills[0]
        : undefined

  return { primarySkillId: resolvedPrimary, offensiveSkills, auraSkills }
}

function primeInitialSkills(
  driver: BotDriver,
  plan: ReturnType<typeof resolveLearnedSkillPlan>,
): void {
  if (plan.auraSkills.length > 0) {
    safeSelectSkill(driver, 'right', plan.auraSkills[0]!)
  }
  if (plan.primarySkillId !== undefined) {
    const hand: SkillHand = LEFT_HAND_COMBAT_SKILL_IDS.has(plan.primarySkillId) ? 'left' : 'right'
    if (hand === 'left' || plan.auraSkills.length === 0) {
      safeSelectSkill(driver, hand, plan.primarySkillId)
    }
  }
}

/** Shortest deterministic BFS path across `ACT5_LEVEL_GRAPH` from `fromArea` to `toArea`. */
export function findAct5LevelPath(
  fromArea: number,
  toArea: number,
  forbiddenAreas?: ReadonlySet<number>,
): readonly Act5LevelEdge[] | null {
  const start = fromArea | 0
  const goal = toArea | 0
  if (start === goal) return []

  const queue: number[] = [start]
  const prev = new Map<number, { readonly from: number; readonly edge: Act5LevelEdge }>()
  const visited = new Set<number>([start])
  let head = 0

  while (head < queue.length) {
    const cur = queue[head++]!
    const edges = ACT5_LEVEL_GRAPH.get(cur)
    if (edges === undefined) continue
    for (let i = 0; i < edges.length; i++) {
      const edge = edges[i]!
      if (visited.has(edge.to)) continue
      if (forbiddenAreas !== undefined && edge.to !== goal && forbiddenAreas.has(edge.to)) continue
      visited.add(edge.to)
      prev.set(edge.to, { from: cur, edge })
      if (edge.to === goal) {
        const rev: Act5LevelEdge[] = []
        let node = goal
        while (node !== start) {
          const step = prev.get(node)!
          rev.push(step.edge)
          node = step.from
        }
        rev.reverse()
        return rev
      }
      queue.push(edge.to)
    }
  }

  return null
}

function maintainCombatVitals(driver: BotDriver, levelId: number, endFrame: number): void {
  if (levelId === 109 || driver.frame >= endFrame) return
  driver.drinkPotionIfNeeded({ hpPct: 82, manaPct: 35, maxEndFrame: endFrame })
  if (driver.frame >= endFrame) return

  const plr = driver.observePlayer()
  const needHp = plr.maxHp > 0 && plr.hp * 100 < plr.maxHp * 80
  const needMana = plr.maxMana > 0 && plr.mana * 100 < plr.maxMana * 35
  const items = readPlayerInventoryItems(driver.adapter)

  if (needHp) {
    const invHp = items.find((it) => it.isInventory && HEAL_POTION_CODES.has(it.code))
    if (invHp !== undefined) {
      driver.useInventoryItem(invHp.unitId)
    }
  }
  if (needMana && driver.frame < endFrame) {
    const invMp = items.find((it) => it.isInventory && MANA_POTION_CODES.has(it.code))
    if (invMp !== undefined) {
      driver.useInventoryItem(invMp.unitId)
    }
  }
  if (driver.frame >= endFrame) return

  const beltHp = items.filter((it) => it.isBelt && HEAL_POTION_CODES.has(it.code)).length
  const beltMp = items.filter((it) => it.isBelt && MANA_POTION_CODES.has(it.code)).length
  const wantHpPot = beltHp < 4 || needHp
  const wantMpPot = beltMp < 2 || needMana || plr.mana < 140
  if (wantHpPot || wantMpPot) {
    const pNow = driver.observePlayer()
    const units = readActiveUnits(driver.adapter)
    const immediateDanger = units.monsters.some(
      (m) =>
        m.levelId === levelId &&
        m.isHostile &&
        m.isKillable &&
        !m.isDead &&
        !m.isNpc &&
        !ACT5_STATIONARY_DESTRUCTIBLE_CLASS_SET.has(m.classId) &&
        chebyshevDist(pNow.x, pNow.y, m.x, m.y) <= 7,
    )
    if (!immediateDanger) {
      const nearPot = units.groundItems.find(
        (g) =>
          g.levelId === levelId &&
          ((wantHpPot && HEAL_POTION_CODES.has(g.code)) ||
            (wantMpPot && MANA_POTION_CODES.has(g.code))) &&
          distSq(pNow.x, pNow.y, g.x, g.y) <= 16 * 16,
      )
      if (nearPot !== undefined) {
        driver.pickupGroundItem(nearPot.code, {
          maxFrames: Math.min(40, Math.max(0, endFrame - driver.frame)),
        })
      }
    }
  }
}

function findRoomAt(rooms2: readonly ObservedRoom2[], x: number, y: number): ObservedRoom2 | undefined {
  for (let i = 0; i < rooms2.length; i++) {
    const r = rooms2[i]!
    if (x >= r.subX && y >= r.subY && x < r.subX + r.subW && y < r.subY + r.subH) {
      return r
    }
  }
  return undefined
}

/**
 * Deterministically find a safe walkable kite tile `8..15` subtiles away from mobile hostile
 * monsters while staying strictly inside `levelId`.
 */
function findSafeKiteTile(
  driver: BotDriver,
  levelId: number,
  mobileHostiles: readonly ObservedMonster[],
  anchor?: ObservedPoint,
): ObservedPoint | null {
  const plr = driver.observePlayer()
  const grid = readLoadedCollisionGrid(driver.adapter)
  const rooms2 = readGeneratedLevelRooms(driver.adapter, levelId)

  const dirs: readonly (readonly [number, number])[] = [
    [1, 0], [1, 1], [0, 1], [-1, 1],
    [-1, 0], [-1, -1], [0, -1], [1, -1],
  ]
  const radii = [10, 15] as const
  const cands: Array<{ readonly x: number; readonly y: number; readonly score: number }> = []

  for (let ri = 0; ri < radii.length; ri++) {
    const rad = radii[ri]!
    for (let di = 0; di < dirs.length; di++) {
      const [dx, dy] = dirs[di]!
      const norm = Math.hypot(dx, dy)
      const cx = plr.x + Math.round((dx * rad) / norm)
      const cy = plr.y + Math.round((dy * rad) / norm)
      const mask = grid.getMask(cx, cy)
      if (mask === null || (mask & PLAYER_MOVE_COLLIDE_MASK_113C) !== 0) continue
      if (grid.getLevelIdAt(cx, cy) !== levelId) continue
      const rm = findRoomAt(rooms2, cx, cy)
      if (rm === undefined) continue

      let minHostileDist = 100
      let walksIntoCloseHostile = false
      for (let hi = 0; hi < mobileHostiles.length; hi++) {
        const h = mobileHostiles[hi]!
        const d = Math.hypot(cx - h.x, cy - h.y)
        if (d < minHostileDist) minHostileDist = d
        const dhPlr = Math.hypot(h.x - plr.x, h.y - plr.y)
        if (dhPlr <= 11) {
          const dot = (cx - plr.x) * (h.x - plr.x) + (cy - plr.y) * (h.y - plr.y)
          if (dot > 0) walksIntoCloseHostile = true
        }
      }
      if (minHostileDist < 2) continue

      let score = Math.min(minHostileDist, 24) * 14
      if (minHostileDist < 9) score -= (9 - minHostileDist) * 28
      if (walksIntoCloseHostile) score -= 140
      if (anchor !== undefined) {
        const dAnchor = Math.hypot(cx - anchor.x, cy - anchor.y)
        if (dAnchor > 30) score -= (dAnchor - 30) * 2
        else if (dAnchor < 9) score -= (9 - dAnchor) * 3
      }
      cands.push({ x: cx, y: cy, score })
    }
  }

  cands.sort((a, b) => b.score - a.score || a.y - b.y || a.x - b.x)
  const maxChecks = Math.min(cands.length, 5)
  for (let i = 0; i < maxChecks; i++) {
    const c = cands[i]!
    const path = findPath(grid, { x: plr.x, y: plr.y }, { x: c.x, y: c.y }, {
      arrivalRadius: 2,
      maxNodes: 500,
    })
    if (path.reachedGoal) {
      return { x: c.x, y: c.y }
    }
  }
  return null
}

/**
 * Deterministically find the closest reachable walkable subtile within `minDist..maxDist` of
 * `target` that has unobstructed missile line-of-sight (`MISSILE_LOS_COLLIDE_MASK_113C`) to
 * `target`. Essential for `A5Q2` prison doors (`434:prisondoor`) and Act 5 ridge barricades so the
 * bot walks around to the open gate side rather than stalling behind a fence wall.
 */
function findReachableLosTile(
  driver: BotDriver,
  levelId: number,
  target: ObservedPoint,
  minDist = 3,
  maxDist = 11,
): ObservedPoint | null {
  const plr = driver.observePlayer()
  const grid = readLoadedCollisionGrid(driver.adapter)
  const cands: Array<{ readonly x: number; readonly y: number; readonly dPlr: number; readonly dTgt: number }> = []

  for (let dy = -maxDist; dy <= maxDist; dy += 2) {
    for (let dx = -maxDist; dx <= maxDist; dx += 2) {
      const dTgt = Math.max(Math.abs(dx), Math.abs(dy))
      if (dTgt < minDist || dTgt > maxDist) continue
      const cx = target.x + dx
      const cy = target.y + dy
      const mask = grid.getMask(cx, cy)
      if (mask === null || (mask & PLAYER_MOVE_COLLIDE_MASK_113C) !== 0) continue
      if (grid.getLevelIdAt(cx, cy) !== levelId) continue
      if (!hasClearLine(grid, cx, cy, target.x, target.y, MISSILE_LOS_COLLIDE_MASK_113C)) continue
      cands.push({ x: cx, y: cy, dPlr: distSq(plr.x, plr.y, cx, cy), dTgt })
    }
  }

  cands.sort((a, b) => a.dPlr - b.dPlr || a.dTgt - b.dTgt || a.y - b.y || a.x - b.x)
  const limit = Math.min(cands.length, 24)
  for (let i = 0; i < limit; i++) {
    const c = cands[i]!
    const path = findPath(grid, { x: plr.x, y: plr.y }, { x: c.x, y: c.y }, {
      arrivalRadius: 1,
      maxNodes: 20000,
    })
    if (path.reachedGoal) {
      return { x: c.x, y: c.y }
    }
  }
  return null
}

/**
 * Deterministic Sorceress hit-and-kite combat helper for Act 5 Normal:
 * - Strictly targets `isHostile && isKillable && !isDead && !isNpc` (automatically ignoring
 *   friendly `act5barb1..4`, `act5pow`, and unkillable units).
 * - Uses **Fire Ball (`47`)** first on Act 5 wooden barricades/doors/towers (`432, 433, 434, 435,
 *   524, 525` which have `0%` Fire resist vs `50%` Cold resist) without needlessly kiting away from
 *   stationary structures.
 * - Uses **Frozen Orb (`64`)** + **Fire Ball (`47`)** / **Chain Lightning (`53`)** against mobile
 *   demons and bosses (Shenk `479`, Dac Farren `494`, Thresh Socket `443`, `509:bloodlord4`),
 *   kiting cleanly whenever a mobile enemy closes within `dist <= 8`.
 */
function kiteAndEngageAct5(
  driver: BotDriver,
  levelId: number,
  opts: {
    readonly maxFrames: number
    readonly searchRadius?: number | undefined
    readonly primarySkillId?: number | undefined
    readonly targetClassIds?: readonly number[] | undefined
    readonly priorityClassIds?: readonly number[] | undefined
    readonly anchor?: ObservedPoint | undefined
    readonly stopWhen?: (() => boolean) | undefined
    readonly reserveFrames?: number | undefined
  },
): { readonly killedOrCleared: boolean; readonly framesUsed: number } {
  const startFrame = driver.frame
  const reserve = opts.reserveFrames !== undefined ? opts.reserveFrames : FINAL_CHECKPOINT_RESERVE_FRAMES
  const endFrame = Math.min(driver.maxFrames - reserve, startFrame + Math.max(0, opts.maxFrames | 0))
  const searchRadius = opts.searchRadius !== undefined ? opts.searchRadius : 22
  const searchRadiusSq = searchRadius * searchRadius
  const targetSet =
    opts.targetClassIds !== undefined ? new Set<number>(opts.targetClassIds) : undefined
  const prioritySet =
    opts.priorityClassIds !== undefined ? new Set<number>(opts.priorityClassIds) : undefined

  const plrInit = driver.observePlayer()
  const hasSkill = (id: number): boolean =>
    plrInit.learnedSkills.some((s) => s.skillId === id && s.level > 0 && s.itemGuid === 0xffffffff)
  const hasOrb = hasSkill(64)
  const hasFireBall = hasSkill(47)
  const hasChainLit = hasSkill(53)
  const hasFireBolt = hasSkill(36)

  let lastOrbFrame = -100
  let lastCastFrame = -100

  while (driver.frame < endFrame) {
    if (opts.stopWhen !== undefined && opts.stopWhen()) {
      return { killedOrCleared: true, framesUsed: driver.frame - startFrame }
    }
    const p = driver.observePlayer()
    if (p.areaId !== levelId || p.hp <= 0 || p.animMode === 0 || p.animMode === 17) {
      return { killedOrCleared: false, framesUsed: driver.frame - startFrame }
    }
    maintainCombatVitals(driver, levelId, endFrame)
    if (driver.frame >= endFrame) break

    const pNow = driver.observePlayer()
    const grid = readLoadedCollisionGrid(driver.adapter)
    const allHostiles = readActiveUnits(driver.adapter).monsters.filter(
      (m) =>
        m.levelId === levelId &&
        m.isHostile &&
        m.isKillable &&
        !m.isDead &&
        !m.isNpc &&
        distSq(pNow.x, pNow.y, m.x, m.y) <= searchRadiusSq,
    )
    const hostiles =
      targetSet !== undefined
        ? allHostiles.filter((m) => targetSet.has(m.classId))
        : allHostiles
    if (hostiles.length === 0) {
      return { killedOrCleared: true, framesUsed: driver.frame - startFrame }
    }

    hostiles.sort((a, b) => {
      const aSuic = ACT5_SUICIDE_MINION_CLASS_SET.has(a.classId) && chebyshevDist(pNow.x, pNow.y, a.x, a.y) <= 14 ? 0 : 1
      const bSuic = ACT5_SUICIDE_MINION_CLASS_SET.has(b.classId) && chebyshevDist(pNow.x, pNow.y, b.x, b.y) <= 14 ? 0 : 1
      if (aSuic !== bSuic) return aSuic - bSuic
      const aPrio = prioritySet !== undefined && prioritySet.has(a.classId) ? 0 : 1
      const bPrio = prioritySet !== undefined && prioritySet.has(b.classId) ? 0 : 1
      if (aPrio !== bPrio) return aPrio - bPrio
      return distSq(pNow.x, pNow.y, a.x, a.y) - distSq(pNow.x, pNow.y, b.x, b.y) || a.unitId - b.unitId
    })

    const mobileHostiles = allHostiles.filter(
      (m) => !ACT5_STATIONARY_DESTRUCTIBLE_CLASS_SET.has(m.classId),
    )
    let nearestMobileDist = Number.MAX_SAFE_INTEGER
    for (let i = 0; i < mobileHostiles.length; i++) {
      const d = chebyshevDist(pNow.x, pNow.y, mobileHostiles[i]!.x, mobileHostiles[i]!.y)
      if (d < nearestMobileDist) nearestMobileDist = d
    }

    const target =
      hostiles.find((m) =>
        hasClearLine(grid, pNow.x, pNow.y, m.x, m.y, MISSILE_LOS_COLLIDE_MASK_113C),
      ) ?? hostiles[0]!
    const targetDist = chebyshevDist(pNow.x, pNow.y, target.x, target.y)
    const targetHasLos = hasClearLine(
      grid,
      pNow.x,
      pNow.y,
      target.x,
      target.y,
      MISSILE_LOS_COLLIDE_MASK_113C,
    )
    const isDestructibleTarget = ACT5_STATIONARY_DESTRUCTIBLE_CLASS_SET.has(target.classId)

    const frameAtIterStart = driver.frame
    const ensureFrameProgress = (): boolean => {
      if (driver.frame > frameAtIterStart) return true
      return safeStepFrames(driver, 1, opts.stopWhen, reserve) > 0
    }

    // 1. Kite away if a mobile hostile closes inside melee danger (`<= 7` in tight Hell arenas
    //    `L125/L126` with Frenzytaurs, `<= 5` in wide Act 5 outdoors) or we are out of mana.
    const isHellArena = levelId === 125 || levelId === 126
    const meleeDangerDist = isHellArena ? 7 : 5
    const needKiteForMana = pNow.mana < 14
    if ((nearestMobileDist <= meleeDangerDist && mobileHostiles.length > 0) || needKiteForMana) {
      const kitePt =
        mobileHostiles.length > 0
          ? findSafeKiteTile(driver, levelId, mobileHostiles, opts.anchor ?? { x: target.x, y: target.y })
          : null
      if (kitePt !== null && driver.frame + 4 < endFrame) {
        const fBeforeKite = driver.frame
        driver.walkTo(kitePt.x, kitePt.y, {
          arrivalRadius: 3,
          maxFrames: Math.min(16, Math.max(0, endFrame - driver.frame)),
          engageBlockingMonsters: false,
          allowedLevelIds: new Set<number>([levelId]),
          stopWhen: () => {
            if (opts.stopWhen !== undefined && opts.stopWhen()) return true
            const pk = driver.observePlayer()
            return pk.hp <= 0 || pk.animMode === 0 || pk.animMode === 17
          },
        })
        const pAfterKite = driver.observePlayer()
        if (driver.frame > fBeforeKite && chebyshevDist(pAfterKite.x, pAfterKite.y, pNow.x, pNow.y) >= 2) {
          continue
        }
      }
      if (needKiteForMana) {
        if (safeStepFrames(driver, 10, opts.stopWhen, reserve) <= 0) break
        continue
      }
    }

    // 2. Reposition if target has no LOS or is outside spell range.
    if ((!targetHasLos || targetDist > 18) && driver.frame + 4 < endFrame) {
      const losTile =
        !targetHasLos && isDestructibleTarget
          ? findReachableLosTile(driver, levelId, { x: target.x, y: target.y }, 3, 11)
          : null
      const walkGoal = losTile ?? { x: target.x, y: target.y }
      const fBeforeWalk = driver.frame
      driver.walkTo(walkGoal.x, walkGoal.y, {
        arrivalRadius: losTile !== null ? 1 : isDestructibleTarget ? 5 : 10,
        maxFrames: Math.min(50, Math.max(0, endFrame - driver.frame)),
        engageBlockingMonsters: false,
        allowedLevelIds: new Set<number>([levelId]),
        stopWhen: () => {
          if (opts.stopWhen !== undefined && opts.stopWhen()) return true
          const pw = driver.observePlayer()
          if (pw.hp <= 0 || pw.animMode === 0 || pw.animMode === 17) return true
          const wGrid = readLoadedCollisionGrid(driver.adapter)
          const liveM = readActiveUnits(driver.adapter).monsters.filter(
            (m) => m.levelId === levelId && m.isHostile && m.isKillable && !m.isDead && !m.isNpc,
          )
          if (
            liveM.some(
              (m) =>
                !ACT5_STATIONARY_DESTRUCTIBLE_CLASS_SET.has(m.classId) &&
                chebyshevDist(pw.x, pw.y, m.x, m.y) <= 8,
            )
          ) {
            return true
          }
          const curT = liveM.find((m) => m.unitId === target.unitId)
          return (
            curT !== undefined &&
            chebyshevDist(pw.x, pw.y, curT.x, curT.y) <= 16 &&
            hasClearLine(wGrid, pw.x, pw.y, curT.x, curT.y, MISSILE_LOS_COLLIDE_MASK_113C)
          )
        },
      })
      if (driver.frame > fBeforeWalk) {
        continue
      }
    }

    // 3. Pick optimal spell (Fire Ball 47 melts barricades/doors with 0% fire res; Frozen Orb 64
    //    + Fire Ball 47 / Chain Lightning 53 melts demons & bosses).
    const orbReady = hasOrb && driver.frame - lastOrbFrame >= 27 && pNow.mana >= 30
    let chosenSkill: number | undefined
    if (isDestructibleTarget) {
      if (hasFireBall && pNow.mana >= 14) {
        chosenSkill = 47
      } else if (hasChainLit && pNow.mana >= 24) {
        chosenSkill = 53
      } else if (orbReady) {
        chosenSkill = 64
      } else if (hasFireBolt && pNow.mana >= 4) {
        chosenSkill = 36
      }
    } else if (opts.primarySkillId === 53 && hasChainLit && pNow.mana >= 26 && driver.frame - lastOrbFrame < 27) {
      chosenSkill = 53
    } else if (orbReady) {
      chosenSkill = 64
    } else if (hasFireBall && pNow.mana >= 14) {
      chosenSkill = 47
    } else if (hasChainLit && pNow.mana >= 24) {
      chosenSkill = 53
    } else if (hasFireBolt && pNow.mana >= 4) {
      chosenSkill = 36
    }

    if (chosenSkill === undefined) {
      if (safeStepFrames(driver, 8, opts.stopWhen, reserve) <= 0) break
      continue
    }

    if (driver.frame - lastCastFrame < 12) {
      if (!ensureFrameProgress()) break
      continue
    }

    if (pNow.rightSkillId !== chosenSkill) {
      safeSelectSkill(driver, 'right', chosenSkill)
    }
    if (driver.frame >= endFrame) break

    lastCastFrame = driver.frame
    if (chosenSkill === 64) lastOrbFrame = driver.frame
    driver.sendC2S(encodeRightSkillOnLocation(target.x, target.y))
    safeStepFrames(
      driver,
      2,
      () =>
        (opts.stopWhen !== undefined && opts.stopWhen()) ||
        driver.observePlayer().hp <= 0,
      reserve,
    )
    safeStepFrames(
      driver,
      11,
      () =>
        (opts.stopWhen !== undefined && opts.stopWhen()) ||
        driver.observePlayer().hp <= 0 ||
        driver.observePlayer().animMode !== 10,
      reserve,
    )
    // Post-cast kite step ONLY in outdoor levels when mobile hostiles crowd within 7 subtiles;
    // in tight Hell arenas (`L125`/`L126`), stay put and chain Fire Ball while Frozen Orb chills.
    if (
      !isHellArena &&
      nearestMobileDist <= 7 &&
      mobileHostiles.length > 0 &&
      driver.frame + 6 < endFrame &&
      (opts.stopWhen === undefined || !opts.stopWhen())
    ) {
      const postKite = findSafeKiteTile(
        driver,
        levelId,
        mobileHostiles,
        opts.anchor ?? { x: target.x, y: target.y },
      )
      if (postKite !== null) {
        driver.walkTo(postKite.x, postKite.y, {
          arrivalRadius: 3,
          maxFrames: Math.min(10, Math.max(0, endFrame - driver.frame)),
          engageBlockingMonsters: false,
          allowedLevelIds: new Set<number>([levelId]),
          stopWhen: () =>
            (opts.stopWhen !== undefined && opts.stopWhen()) ||
            driver.observePlayer().hp <= 0,
        })
      }
    }
    if (!ensureFrameProgress()) break
  }

  return { killedOrCleared: false, framesUsed: driver.frame - startFrame }
}

/**
 * Find the closest reachable living Act 5 barricade door (`432`/`433`) or wall (`524`/`525`)
 * sitting between the player and `target` on `L110`/`L111`/`L112`, walk to an open-LOS firing
 * spot in front of it, and breach it with Fire Ball (`47`).
 */
function tryBreachAct5BarricadeToward(
  driver: BotDriver,
  levelId: number,
  target: ObservedPoint,
  endFrame: number,
  stopWhen?: () => boolean,
  primarySkillId?: number,
): boolean {
  if (levelId !== 110 && levelId !== 111 && levelId !== 112) return false
  if (driver.frame + 12 >= endFrame) return false

  const plr = driver.observePlayer()
  const dPlrToTarget = Math.hypot(plr.x - target.x, plr.y - target.y)
  const barricades = readActiveUnits(driver.adapter).monsters.filter((m) => {
    if (m.levelId !== levelId || m.isDead || !m.isHostile || !m.isKillable) return false
    if (!ACT5_BARRICADE_DOOR_CLASS_SET.has(m.classId)) return false
    const dPlr = Math.hypot(m.x - plr.x, m.y - plr.y)
    if (dPlr > 85) return false
    // Must lie generally toward `target` (closer to target than player, or right next to player).
    const dToTgt = Math.hypot(m.x - target.x, m.y - target.y)
    return dToTgt < dPlrToTarget + 20 || dPlr <= 24
  })
  if (barricades.length === 0) return false

  // Prefer barricade doors (`432`/`433`) over solid walls (`524`/`525`), then closest to player + target.
  barricades.sort((a, b) => {
    const aDoor = a.classId === 432 || a.classId === 433 ? 0 : 1
    const bDoor = b.classId === 432 || b.classId === 433 ? 0 : 1
    if (aDoor !== bDoor) return aDoor - bDoor
    const aScore = Math.hypot(a.x - plr.x, a.y - plr.y) + Math.hypot(a.x - target.x, a.y - target.y)
    const bScore = Math.hypot(b.x - plr.x, b.y - plr.y) + Math.hypot(b.x - target.x, b.y - target.y)
    return aScore - bScore || a.unitId - b.unitId
  })

  // Find the first candidate that already has a reachable open-LOS firing position on our side of the wall.
  let chosen: ObservedMonster | undefined
  let firingSpot: ObservedPoint | null = null
  const maxCheck = Math.min(barricades.length, 6)
  for (let i = 0; i < maxCheck; i++) {
    const cand = barricades[i]!
    const spot = findReachableLosTile(driver, levelId, { x: cand.x, y: cand.y }, 3, 14)
    if (spot !== null) {
      chosen = cand
      firingSpot = spot
      break
    }
  }
  if (chosen === undefined || firingSpot === null) return false

  const doorId = chosen.unitId
  const doorClass = chosen.classId
  const doorPos = { x: chosen.x, y: chosen.y }

  // Walk cleanly to `firingSpot` (stopping if mobile threats intercept us).
  if (chebyshevDist(plr.x, plr.y, firingSpot.x, firingSpot.y) > 2 && driver.frame + 8 < endFrame) {
    driver.walkTo(firingSpot.x, firingSpot.y, {
      arrivalRadius: 2,
      maxFrames: Math.min(120, Math.max(0, endFrame - driver.frame)),
      engageBlockingMonsters: false,
      allowedLevelIds: new Set<number>([levelId]),
      stopWhen: () => {
        if (stopWhen !== undefined && stopWhen()) return true
        const pw = driver.observePlayer()
        if (pw.hp <= 0 || pw.animMode === 0 || pw.animMode === 17) return true
        const wGrid = readLoadedCollisionGrid(driver.adapter)
        const mobileThreat = readActiveUnits(driver.adapter).monsters.some(
          (m) =>
            m.levelId === levelId &&
            m.isHostile &&
            m.isKillable &&
            !m.isDead &&
            !m.isNpc &&
            !ACT5_STATIONARY_DESTRUCTIBLE_CLASS_SET.has(m.classId) &&
            chebyshevDist(pw.x, pw.y, m.x, m.y) <= 9,
        )
        if (mobileThreat) return true
        return (
          chebyshevDist(pw.x, pw.y, doorPos.x, doorPos.y) <= 14 &&
          hasClearLine(wGrid, pw.x, pw.y, doorPos.x, doorPos.y, MISSILE_LOS_COLLIDE_MASK_113C)
        )
      },
    })
  }

  // Clear any immediate mobile threats so we can safely blast the doorway open.
  const pBeforeBlast = driver.observePlayer()
  const closeMobile = readActiveUnits(driver.adapter).monsters.some(
    (m) =>
      m.levelId === levelId &&
      m.isHostile &&
      m.isKillable &&
      !m.isDead &&
      !m.isNpc &&
      !ACT5_STATIONARY_DESTRUCTIBLE_CLASS_SET.has(m.classId) &&
      chebyshevDist(pBeforeBlast.x, pBeforeBlast.y, m.x, m.y) <= 12,
  )
  if (closeMobile && driver.frame + 10 < endFrame) {
    kiteAndEngageAct5(driver, levelId, {
      searchRadius: 15,
      primarySkillId,
      anchor: doorPos,
      maxFrames: Math.min(80, Math.max(0, endFrame - driver.frame)),
      stopWhen,
      reserveFrames: 0,
    })
  }

  // Blast the barricade door open with Fire Ball (`47`, 0% fire resist).
  if (driver.frame + 6 < endFrame) {
    kiteAndEngageAct5(driver, levelId, {
      searchRadius: 20,
      targetClassIds: [doorClass],
      priorityClassIds: [doorClass],
      primarySkillId: 47,
      anchor: doorPos,
      maxFrames: Math.min(110, Math.max(0, endFrame - driver.frame)),
      stopWhen: () => {
        if (stopWhen !== undefined && stopWhen()) return true
        return !readActiveUnits(driver.adapter).monsters.some((m) => m.unitId === doorId && !m.isDead)
      },
      reserveFrames: 0,
    })
  }

  const breached = !readActiveUnits(driver.adapter).monsters.some(
    (m) => m.unitId === doorId && !m.isDead,
  )
  // Step briefly into the opened doorway gap so subsequent BFS starts past the wall.
  if (breached && driver.frame + 8 < endFrame) {
    const pDone = driver.observePlayer()
    const stepX = doorPos.x + Math.sign(target.x - pDone.x) * 4
    const stepY = doorPos.y + Math.sign(target.y - pDone.y) * 4
    driver.walkTo(stepX, stepY, {
      arrivalRadius: 3,
      maxFrames: Math.min(35, Math.max(0, endFrame - driver.frame)),
      engageBlockingMonsters: false,
      allowedLevelIds: new Set<number>([levelId]),
      stopWhen,
    })
  }
  return breached
}

/**
 * Deterministic same-level frontier navigator over the loaded walkable collision grid.
 * Automatically clears blocking Act 5 barricade doors (`432, 433`) / walls (`524, 525`) and
 * nearby hostiles while streaming rooms toward `target`.
 */
function navigateSameLevelFrontier(
  driver: BotDriver,
  levelId: number,
  target: ObservedPoint | (() => ObservedPoint),
  opts: {
    readonly stopWhen: () => boolean
    readonly maxFrames: number
    readonly allowRoom?: ((r: ObservedRoom2) => boolean) | undefined
    readonly engageBlockingMonsters?: boolean | undefined
    readonly primarySkillId?: number | undefined
    readonly bucketSize?: number | undefined
    readonly preferNearest?: boolean | undefined
    readonly isUnexploredRoom?: ((r: ObservedRoom2) => boolean) | undefined
  },
): boolean {
  const endFrame = Math.min(driver.maxFrames, driver.frame + Math.max(0, opts.maxFrames | 0))
  const visited = new Set<string>()
  const rooms2 = readGeneratedLevelRooms(driver.adapter, levelId)
  const allowPt = (x: number, y: number): boolean => {
    const r = findRoomAt(rooms2, x, y)
    if (r === undefined) return false
    return opts.allowRoom === undefined || opts.allowRoom(r)
  }
  const bucketSz = opts.bucketSize !== undefined ? opts.bucketSize : 16
  const allowedLevels = new Set<number>([levelId])
  const dirs = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ] as const

  let prevX = -1
  let prevY = -1
  let stalls = 0

  while (driver.frame < endFrame) {
    const iterStartFrame = driver.frame
    if (opts.stopWhen()) return true
    const plr = driver.observePlayer()
    if (plr.areaId !== levelId) return opts.stopWhen()
    if (plr.hp <= 0 || plr.animMode === 0 || plr.animMode === 17) return false
    visited.add(bucketKey(plr.x, plr.y, bucketSz))

    const curTarget = typeof target === 'function' ? target() : target

    if (levelId !== 109) {
      maintainCombatVitals(driver, levelId, endFrame)
      if (opts.engageBlockingMonsters !== false && driver.frame < endFrame) {
        const losGrid = readLoadedCollisionGrid(driver.adapter)
        const engageRadius = levelId === 125 || levelId === 126 ? 16 : 11
        const nearbyHostile = readActiveUnits(driver.adapter).monsters.some(
          (m) =>
            m.levelId === levelId &&
            m.isHostile &&
            m.isKillable &&
            !m.isDead &&
            !m.isNpc &&
            !ACT5_STATIONARY_DESTRUCTIBLE_CLASS_SET.has(m.classId) &&
            distSq(plr.x, plr.y, m.x, m.y) <= engageRadius * engageRadius &&
            (distSq(plr.x, plr.y, m.x, m.y) <= 6 * 6 ||
              hasClearLine(losGrid, plr.x, plr.y, m.x, m.y, MISSILE_LOS_COLLIDE_MASK_113C)),
        )
        if (nearbyHostile && plr.mana >= 20) {
          const fightCap = levelId === 125 || levelId === 126 ? 240 : 120
          kiteAndEngageAct5(driver, levelId, {
            searchRadius: engageRadius + 3,
            primarySkillId: opts.primarySkillId,
            anchor: { x: plr.x, y: plr.y },
            maxFrames: Math.min(fightCap, Math.max(0, endFrame - driver.frame)),
            stopWhen: opts.stopWhen,
            reserveFrames: 0,
          })
          maintainCombatVitals(driver, levelId, endFrame)
          if (opts.stopWhen()) return true
          const pAfterFight = driver.observePlayer()
          if (pAfterFight.areaId !== levelId) return opts.stopWhen()
          if (pAfterFight.hp <= 0 || pAfterFight.animMode === 0 || pAfterFight.animMode === 17) {
            return false
          }
          // After finishing combat, continue from updated position without penalizing walk stalls.
          continue
        }
      }
    }

    const freshRooms2 =
      opts.isUnexploredRoom !== undefined ? readGeneratedLevelRooms(driver.adapter, levelId) : rooms2
    const grid = readLoadedCollisionGrid(driver.adapter)

    // Fast path: if `curTarget` is already directly reachable inside the loaded collision grid,
    // walk toward it directly rather than detouring to a frontier bucket.
    const directPath =
      opts.preferNearest !== true && allowPt(curTarget.x, curTarget.y)
        ? findPath(grid, { x: plr.x, y: plr.y }, { x: curTarget.x, y: curTarget.y }, {
            arrivalRadius: 5,
            maxNodes: 20000,
            allowedLevelIds: allowedLevels,
          })
        : null

    let goal: ObservedPoint | null = directPath !== null && directPath.reachedGoal ? curTarget : null

    if (goal === null) {
      const qx: number[] = [plr.x]
      const qy: number[] = [plr.y]
      const seen = new Set<number>([(plr.x & 0xffff) | ((plr.y & 0xffff) << 16)])
      let head = 0
      let bestFrontier: ObservedPoint | null = null
      let bestFrontierScore = Number.MAX_SAFE_INTEGER
      let bestUnvisited: ObservedPoint | null = null
      let bestUnvisitedScore = Number.MAX_SAFE_INTEGER

      while (head < qx.length && head < 32000) {
        const cx = qx[head]!
        const cy = qy[head]!
        head++
        let touchesUnloaded = false
        for (let d = 0; d < 4; d++) {
          const nx = cx + dirs[d]![0]
          const ny = cy + dirs[d]![1]
          const mask = grid.getMask(nx, ny)
          if (mask === null) {
            if (allowPt(nx, ny) && !visited.has(bucketKey(nx, ny, bucketSz))) {
              if (opts.isUnexploredRoom === undefined) {
                touchesUnloaded = true
              } else {
                const adjR = findRoomAt(freshRooms2, nx, ny)
                if (adjR !== undefined && opts.isUnexploredRoom(adjR)) {
                  touchesUnloaded = true
                }
              }
            }
            continue
          }
          if ((mask & PLAYER_MOVE_COLLIDE_MASK_113C) !== 0) continue
          if (grid.getLevelIdAt(nx, ny) !== levelId) continue
          if (!allowPt(nx, ny)) continue
          const k = (nx & 0xffff) | ((ny & 0xffff) << 16)
          if (seen.has(k)) continue
          seen.add(k)
          qx.push(nx)
          qy.push(ny)
        }
        if (cx === plr.x && cy === plr.y) continue
        const bk = bucketKey(cx, cy, bucketSz)
        if (!visited.has(bk)) {
          const score =
            opts.preferNearest === true
              ? distSq(cx, cy, plr.x, plr.y)
              : distSq(cx, cy, curTarget.x, curTarget.y)
          if (touchesUnloaded) {
            if (
              score < bestFrontierScore ||
              (score === bestFrontierScore &&
                bestFrontier !== null &&
                (cy < bestFrontier.y || (cy === bestFrontier.y && cx < bestFrontier.x)))
            ) {
              bestFrontierScore = score
              bestFrontier = { x: cx, y: cy }
            }
          } else if (
            score < bestUnvisitedScore ||
            (score === bestUnvisitedScore &&
              bestUnvisited !== null &&
              (cy < bestUnvisited.y || (cy === bestUnvisited.y && cx < bestUnvisited.x)))
          ) {
            bestUnvisitedScore = score
            bestUnvisited = { x: cx, y: cy }
          }
        }
      }
      goal = bestFrontier ?? bestUnvisited
    }

    if (goal === null) {
      // On Act 5 ridge maps, a closed wooden barricade door (`432`/`433`) or wall (`524`/`525`)
      // can seal off the only corridor forward; blast it open and retry BFS!
      if (tryBreachAct5BarricadeToward(driver, levelId, curTarget, endFrame, opts.stopWhen, opts.primarySkillId)) {
        visited.clear()
        visited.add(bucketKey(driver.observePlayer().x, driver.observePlayer().y, bucketSz))
        continue
      }
      if (visited.size > 1) {
        visited.clear()
        visited.add(bucketKey(plr.x, plr.y, bucketSz))
        if (driver.stepFrames(1) <= 0) break
        continue
      }
      break
    }

    const walkStop =
      levelId !== 109 && opts.engageBlockingMonsters !== false
        ? () => {
            if (opts.stopWhen()) return true
            const pWalk = driver.observePlayer()
            if (pWalk.hp <= 0 || pWalk.animMode === 0 || pWalk.animMode === 17) return true
            const wGrid = readLoadedCollisionGrid(driver.adapter)
            const stopRad = levelId === 125 || levelId === 126 ? 14 : 10
            return (
              pWalk.mana >= 20 &&
              readActiveUnits(driver.adapter).monsters.some(
                (m) =>
                  m.levelId === levelId &&
                  m.isHostile &&
                  m.isKillable &&
                  !m.isDead &&
                  !m.isNpc &&
                  !ACT5_STATIONARY_DESTRUCTIBLE_CLASS_SET.has(m.classId) &&
                  distSq(pWalk.x, pWalk.y, m.x, m.y) <= stopRad * stopRad &&
                  hasClearLine(wGrid, pWalk.x, pWalk.y, m.x, m.y, MISSILE_LOS_COLLIDE_MASK_113C),
              )
            )
          }
        : opts.stopWhen

    const frameBeforeWalk = driver.frame
    driver.walkTo(goal.x, goal.y, {
      arrivalRadius: 5,
      maxFrames: Math.min(120, Math.max(0, endFrame - driver.frame)),
      engageBlockingMonsters: false,
      primarySkillId: opts.primarySkillId,
      allowedLevelIds: allowedLevels,
      stopWhen: walkStop,
    })

    const pNow = driver.observePlayer()
    visited.add(bucketKey(pNow.x, pNow.y, bucketSz))
    if (chebyshevDist(pNow.x, pNow.y, goal.x, goal.y) <= 5) {
      visited.add(bucketKey(goal.x, goal.y, bucketSz))
    }
    if (pNow.x === prevX && pNow.y === prevY) {
      stalls++
      if (
        stalls >= 2 &&
        tryBreachAct5BarricadeToward(driver, levelId, curTarget, endFrame, opts.stopWhen, opts.primarySkillId)
      ) {
        stalls = 0
        continue
      }
      if (driver.frame > frameBeforeWalk + 2) {
        visited.add(bucketKey(goal.x, goal.y, bucketSz))
        if (stalls >= 8) break
      } else if (stalls >= 10) {
        visited.add(bucketKey(goal.x, goal.y, bucketSz))
        break
      }
    } else {
      stalls = 0
      prevX = pNow.x
      prevY = pNow.y
    }
    if (driver.frame === iterStartFrame) {
      if (driver.stepFrames(1) <= 0) break
    }
  }

  return opts.stopWhen()
}

/** Walk cleanly inside `L109` Harrogath to a fixed landmark (Larzuk, Qual-Kehk, WP, Town Gate). */
function walkToHarrogathLandmark(
  driver: BotDriver,
  landmark: ObservedPoint,
  opts: {
    readonly stopWhen?: (() => boolean) | undefined
    readonly maxFrames?: number | undefined
    readonly reserveFrames?: number | undefined
    readonly arrivalRadius?: number | undefined
  } = {},
): boolean {
  if (driver.currentAreaId !== 109) return false
  const reserve = opts.reserveFrames !== undefined ? opts.reserveFrames : FINAL_CHECKPOINT_RESERVE_FRAMES
  const maxFrames = opts.maxFrames !== undefined ? opts.maxFrames : 320
  const arrRad = opts.arrivalRadius !== undefined ? opts.arrivalRadius : 6
  const reached = (): boolean => {
    if (opts.stopWhen !== undefined && opts.stopWhen()) return true
    const p = driver.observePlayer()
    return p.areaId === 109 && chebyshevDist(p.x, p.y, landmark.x, landmark.y) <= arrRad
  }
  if (reached()) return true
  return navigateSameLevelFrontier(driver, 109, landmark, {
    stopWhen: reached,
    maxFrames: capBudget(driver, maxFrames, reserve),
    engageBlockingMonsters: false,
  })
}

/**
 * Open Harrogath's western town gate (`Obj 449`, `OperateFn=61`) and walk into `L110` Bloody
 * Foothills.
 */
function openHarrogathGateAndExitToL110(
  driver: BotDriver,
  visited: number[],
  opts: {
    readonly primarySkillId?: number | undefined
    readonly reserveFrames?: number | undefined
    readonly maxFrames?: number | undefined
  } = {},
): boolean {
  const reserve = opts.reserveFrames !== undefined ? opts.reserveFrames : FINAL_CHECKPOINT_RESERVE_FRAMES
  const totalBudget = opts.maxFrames !== undefined ? opts.maxFrames : 600
  const endFrame = Math.min(driver.maxFrames - reserve, driver.frame + totalBudget)

  if (driver.currentAreaId !== 109) return driver.currentAreaId === 110

  walkToHarrogathLandmark(driver, L109_LANDMARKS.TOWN_GATE, {
    maxFrames: Math.max(0, Math.min(340, endFrame - driver.frame)),
    reserveFrames: reserve,
    arrivalRadius: 5,
    stopWhen: () => {
      const gate = readActiveUnits(driver.adapter).objects.find(
        (o) => o.levelId === 109 && o.classId === ACT5_QUEST_OBJECT_IDS.HARROGATH_TOWN_GATE,
      )
      if (gate === undefined) return false
      const p = driver.observePlayer()
      return chebyshevDist(p.x, p.y, gate.x, gate.y) <= 6
    },
  })

  const gate = readActiveUnits(driver.adapter).objects.find(
    (o) => o.levelId === 109 && o.classId === ACT5_QUEST_OBJECT_IDS.HARROGATH_TOWN_GATE,
  )
  if (gate !== undefined && gate.animMode === 0 && driver.frame + 6 < endFrame) {
    driver.walkTo(gate.x + 3, gate.y, {
      arrivalRadius: 3,
      maxFrames: Math.min(60, Math.max(0, endFrame - driver.frame)),
      allowedLevelIds: new Set<number>([109]),
    })
    driver.sendC2S(encodeInteractWithEntity(C2S_UNIT_TYPE_OBJECT, gate.unitId))
    safeStepFrames(
      driver,
      14,
      () => {
        const gNow = readActiveUnits(driver.adapter).objects.find((o) => o.unitId === gate.unitId)
        return gNow !== undefined && gNow.animMode !== 0
      },
      reserve,
    )
  }

  const crossed = driver.navigateToAdjacentOutdoorLevel(110, {
    maxFrames: Math.max(0, Math.min(240, endFrame - driver.frame)),
    penetrateSubtiles: 18,
    engageBlockingMonsters: true,
    primarySkillId: opts.primarySkillId,
  })
  recordVisitedLevel(visited, driver.currentAreaId)
  return crossed && driver.observePlayer().areaId === 110
}

/** Find the center of a preset cluster (`LvlPrest` Def IDs) in `levelId`. */
function findPresetClusterCenter(
  driver: BotDriver,
  levelId: number,
  presetDefs: readonly number[],
): ObservedPoint | null {
  const defSet = new Set<number>(presetDefs)
  const rooms = readGeneratedLevelRooms(driver.adapter, levelId).filter(
    (r) => r.levelPresetId !== null && defSet.has(r.levelPresetId),
  )
  if (rooms.length === 0) return null
  let sx = 0
  let sy = 0
  for (let i = 0; i < rooms.length; i++) {
    sx += rooms[i]!.subX + (rooms[i]!.subW >> 1)
    sy += rooms[i]!.subY + (rooms[i]!.subH >> 1)
  }
  return { x: Math.round(sx / rooms.length), y: Math.round(sy / rooms.length) }
}

/**
 * Group connected `LvlPrest 931..938` rooms in `L111` Frigid Highlands into the 3 distinct A5Q2
 * prison pen compound centers, ordered south-to-north (`y` descending, closest to `L111` WP first).
 */
function findL111PrisonPenCenters(driver: BotDriver): readonly ObservedPoint[] {
  const prisonRooms = readGeneratedLevelRooms(driver.adapter, 111).filter(
    (r) =>
      r.levelPresetId !== null &&
      r.levelPresetId >= ACT5_LVL_PREST_IDS.BARRICADE_PRISON_MIN &&
      r.levelPresetId <= ACT5_LVL_PREST_IDS.BARRICADE_PRISON_MAX,
  )
  if (prisonRooms.length === 0) return []

  // Connected-component clustering over adjacent 40x40 Room2s (each 16x16 SharpTooth DS1 = 2x2 Room2s).
  const visited = new Uint8Array(prisonRooms.length)
  const centers: ObservedPoint[] = []

  for (let i = 0; i < prisonRooms.length; i++) {
    if (visited[i] !== 0) continue
    visited[i] = 1
    const comp: ObservedRoom2[] = [prisonRooms[i]!]
    let head = 0
    while (head < comp.length) {
      const a = comp[head++]!
      for (let j = 0; j < prisonRooms.length; j++) {
        if (visited[j] !== 0) continue
        const b = prisonRooms[j]!
        if (Math.abs(a.subX - b.subX) <= 45 && Math.abs(a.subY - b.subY) <= 45) {
          visited[j] = 1
          comp.push(b)
        }
      }
    }
    let sx = 0
    let sy = 0
    for (let k = 0; k < comp.length; k++) {
      sx += comp[k]!.subX + (comp[k]!.subW >> 1)
      sy += comp[k]!.subY + (comp[k]!.subH >> 1)
    }
    centers.push({ x: Math.round(sx / comp.length), y: Math.round(sy / comp.length) })
  }

  // Deterministic order: closest to `L111` WP (highest Y = southernmost) first, then X descending.
  centers.sort((a, b) => b.y - a.y || b.x - a.x)
  return centers
}

/**
 * Navigate inside `L111` or `L112` to the Act 5 Hell Red Portal (`LvlPrest 955/956`, `Obj 60`)
 * and enter `L125` Abaddon or `L126` Pit of Acheron (or return from `L125`/`L126` via `Obj 60`).
 */
function traverseAct5RedPortal(
  driver: BotDriver,
  destAreaId: number,
  visited: number[],
  opts: {
    readonly primarySkillId?: number | undefined
    readonly reserveFrames?: number | undefined
    readonly maxFrames?: number | undefined
  } = {},
): boolean {
  const curLvl = driver.currentAreaId
  const reserve = opts.reserveFrames !== undefined ? opts.reserveFrames : FINAL_CHECKPOINT_RESERVE_FRAMES
  const totalBudget = opts.maxFrames !== undefined ? opts.maxFrames : 1200
  const endFrame = Math.min(driver.maxFrames - reserve, driver.frame + totalBudget)

  const findTargetPortal = (): ObservedObject | undefined => {
    const objs = readActiveUnits(driver.adapter).objects
    return (
      objs.find(
        (o) =>
          o.levelId === curLvl &&
          o.classId === ACT5_QUEST_OBJECT_IDS.RED_PORTAL &&
          o.portalDestLevelId === destAreaId,
      ) ??
      objs.find(
        (o) => o.levelId === curLvl && o.classId === ACT5_QUEST_OBJECT_IDS.RED_PORTAL,
      )
    )
  }

  // Locate the red portal preset room (on L111/L112 it's LvlPrest 955/956; on L125/L126 Obj 60 is
  // right at the entrance room where the player spawned).
  if (findTargetPortal() === undefined && (curLvl === 111 || curLvl === 112)) {
    const portalCenter = findPresetClusterCenter(driver, curLvl, [
      ACT5_LVL_PREST_IDS.BARRICADE_HELL_PORTAL_N,
      ACT5_LVL_PREST_IDS.BARRICADE_HELL_PORTAL_W,
    ])
    if (portalCenter !== null && driver.frame < endFrame) {
      navigateSameLevelFrontier(driver, curLvl, portalCenter, {
        stopWhen: () => {
          const pObj = findTargetPortal()
          if (pObj === undefined) return false
          const p = driver.observePlayer()
          return chebyshevDist(p.x, p.y, pObj.x, pObj.y) <= 14
        },
        maxFrames: Math.max(0, endFrame - driver.frame - 120),
        engageBlockingMonsters: true,
        primarySkillId: opts.primarySkillId,
      })
    }
  }

  const portal = findTargetPortal()
  if (portal === undefined || driver.frame >= endFrame) return false

  // Walk close to portal and clear any adjacent threats so portal click isn't blocked.
  navigateSameLevelFrontier(driver, curLvl, { x: portal.x, y: portal.y }, {
    stopWhen: () => chebyshevDist(driver.observePlayer().x, driver.observePlayer().y, portal.x, portal.y) <= 5,
    maxFrames: Math.min(220, Math.max(0, endFrame - driver.frame - 40)),
    engageBlockingMonsters: true,
    primarySkillId: opts.primarySkillId,
  })

  const entered = useRedOrSpecialPortal(driver, ACT5_QUEST_OBJECT_IDS.RED_PORTAL, destAreaId, {
    maxFrames: Math.max(0, endFrame - driver.frame),
    interactAttempts: 4,
  })
  recordVisitedLevel(visited, driver.currentAreaId)
  return entered.ok && driver.currentAreaId === destAreaId
}

/**
 * Navigate deterministically within Act 5 `A5G1` (`L109, L110, L111, L112, L125, L126`) using
 * unlocked waypoints when shorter and `ACT5_LEVEL_GRAPH` edges otherwise.
 */
function navigateAct5ToLevel(
  driver: BotDriver,
  destAreaId: number,
  visited: number[],
  opts: {
    readonly primarySkillId?: number | undefined
    readonly reserveFrames?: number | undefined
    readonly stepMaxFrames?: number | undefined
    readonly preferDirectWalk?: boolean | undefined
    readonly forbiddenAreas?: ReadonlySet<number> | undefined
  } = {},
): boolean {
  const target = destAreaId | 0
  const reserve = opts.reserveFrames !== undefined ? opts.reserveFrames : FINAL_CHECKPOINT_RESERVE_FRAMES
  const stepCap = opts.stepMaxFrames !== undefined ? opts.stepMaxFrames : 1600
  recordVisitedLevel(visited, driver.currentAreaId)
  if (driver.currentAreaId === target) return true
  if (budgetLeft(driver, reserve) <= 0) return false

  // Direct waypoint jump when currently on an Act 5 waypoint level and destination WP is unlocked.
  if (
    opts.preferDirectWalk !== true &&
    ACT5_WAYPOINT_LEVEL_SET.has(driver.currentAreaId) &&
    ACT5_WAYPOINT_LEVEL_SET.has(target) &&
    isPlayerWaypointUnlocked(driver.adapter, target)
  ) {
    if (driver.currentAreaId === 109) {
      walkToHarrogathLandmark(driver, L109_LANDMARKS.WAYPOINT, {
        maxFrames: capBudget(driver, 240, reserve),
        reserveFrames: reserve,
      })
    }
    const jumped = driver.useWaypoint(target, {
      maxFrames: capBudget(driver, Math.max(stepCap, 400), reserve),
    })
    recordVisitedLevel(visited, driver.currentAreaId)
    if (jumped && driver.currentAreaId === target) return true
  }

  const directPath = findAct5LevelPath(driver.currentAreaId, target, opts.forbiddenAreas)
  let chosenPath = directPath
  if (opts.preferDirectWalk !== true && ACT5_WAYPOINT_LEVEL_SET.has(driver.currentAreaId)) {
    let bestWp: number | null = null
    let bestLen = directPath !== null ? directPath.length : Number.MAX_SAFE_INTEGER
    for (let i = 0; i < ACT5_WAYPOINT_CANDIDATES.length; i++) {
      const wpArea = ACT5_WAYPOINT_CANDIDATES[i]!
      if (wpArea === driver.currentAreaId) continue
      if (opts.forbiddenAreas !== undefined && wpArea !== target && opts.forbiddenAreas.has(wpArea)) {
        continue
      }
      if (!isPlayerWaypointUnlocked(driver.adapter, wpArea)) continue
      const tail = findAct5LevelPath(wpArea, target, opts.forbiddenAreas)
      if (tail !== null && tail.length + 1 < bestLen) {
        bestLen = tail.length + 1
        bestWp = wpArea
        chosenPath = tail
      }
    }
    if (bestWp !== null && budgetLeft(driver, reserve) > 0) {
      if (driver.currentAreaId === 109) {
        walkToHarrogathLandmark(driver, L109_LANDMARKS.WAYPOINT, {
          maxFrames: capBudget(driver, 240, reserve),
          reserveFrames: reserve,
        })
      }
      const jumped = driver.useWaypoint(bestWp, {
        maxFrames: capBudget(driver, Math.max(stepCap, 400), reserve),
      })
      recordVisitedLevel(visited, driver.currentAreaId)
      if (!jumped) {
        chosenPath = findAct5LevelPath(driver.currentAreaId, target, opts.forbiddenAreas)
      }
    }
  }

  if (driver.currentAreaId === target) return true
  if (chosenPath === null) return false

  for (let i = 0; i < chosenPath.length && budgetLeft(driver, reserve) > 0; i++) {
    const edge = chosenPath[i]!
    const edgeBudget = capBudget(driver, stepCap, reserve)
    if (edgeBudget <= 0) break

    let moved = false
    if (edge.kind === 'outdoor') {
      if (driver.currentAreaId === 109 && edge.to === 110) {
        moved = openHarrogathGateAndExitToL110(driver, visited, {
          primarySkillId: opts.primarySkillId,
          reserveFrames: reserve,
          maxFrames: Math.min(edgeBudget, 650),
        })
      } else {
        moved = driver.navigateToAdjacentOutdoorLevel(edge.to, {
          maxFrames: capBudget(driver, Math.min(edgeBudget, 900), reserve),
          penetrateSubtiles: 16,
          engageBlockingMonsters: true,
          primarySkillId: opts.primarySkillId,
        })
        if (!moved && driver.currentAreaId !== edge.to && budgetLeft(driver, reserve) > 60) {
          const destRooms = readGeneratedLevelRooms(driver.adapter, edge.to)
          if (destRooms.length > 0) {
            let sx = 0
            let sy = 0
            for (let j = 0; j < destRooms.length; j++) {
              sx += destRooms[j]!.subX + (destRooms[j]!.subW >> 1)
              sy += destRooms[j]!.subY + (destRooms[j]!.subH >> 1)
            }
            const destCenter: ObservedPoint = {
              x: Math.round(sx / destRooms.length),
              y: Math.round(sy / destRooms.length),
            }
            navigateSameLevelFrontier(driver, driver.currentAreaId, destCenter, {
              stopWhen: () => driver.currentAreaId === edge.to,
              maxFrames: capBudget(driver, Math.min(500, edgeBudget), reserve),
              engageBlockingMonsters: true,
              primarySkillId: opts.primarySkillId,
            })
          }
          if (driver.currentAreaId !== edge.to && budgetLeft(driver, reserve) > 40) {
            moved = driver.navigateToAdjacentOutdoorLevel(edge.to, {
              maxFrames: capBudget(driver, Math.min(500, edgeBudget), reserve),
              penetrateSubtiles: 16,
              engageBlockingMonsters: true,
              primarySkillId: opts.primarySkillId,
            })
          } else {
            moved = driver.currentAreaId === edge.to
          }
        }
      }
    } else if (edge.kind === 'red-portal') {
      moved = traverseAct5RedPortal(driver, edge.to, visited, {
        primarySkillId: opts.primarySkillId,
        reserveFrames: reserve,
        maxFrames: edgeBudget,
      })
    } else {
      moved = driver.enterWarp(
        { destLevelId: edge.to },
        { maxFrames: capBudget(driver, 350, reserve) },
      )
    }

    recordVisitedLevel(visited, driver.currentAreaId)
    if (!moved || driver.currentAreaId !== edge.to) {
      return false
    }
  }

  return driver.currentAreaId === target
}

/**
 * Return cleanly to `L109` Harrogath via existing Town Portal, inventory `tsc`/`tbk`, or nearby
 * waypoint (`L111` / `L112`).
 */
function returnToHarrogath(
  driver: BotDriver,
  visited: number[],
  opts: {
    readonly primarySkillId?: number | undefined
    readonly reserveFrames?: number | undefined
  } = {},
): boolean {
  const reserve = opts.reserveFrames !== undefined ? opts.reserveFrames : FINAL_CHECKPOINT_RESERVE_FRAMES
  recordVisitedLevel(visited, driver.currentAreaId)
  if (driver.currentAreaId === 109) return true
  if (budgetLeft(driver, reserve) <= 0) return false

  // 1. Existing Town Portal in current area.
  const existingTp = readActiveUnits(driver.adapter).objects.find(
    (o) => o.isPortal && o.levelId === driver.currentAreaId && o.portalDestLevelId === 109,
  )
  if (existingTp !== undefined) {
    const ok = driver.enterPortal(existingTp.unitId, {
      maxFrames: capBudget(driver, 220, reserve),
    })
    recordVisitedLevel(visited, driver.currentAreaId)
    if (ok && driver.currentAreaId === 109) return true
  }

  // 2. Inventory Town Portal scroll (`tsc`) or tome (`tbk`).
  if (driver.currentAreaId !== 109 && budgetLeft(driver, reserve) > 30) {
    const inv = readPlayerInventoryItems(driver.adapter)
    const tpItem = inv.find((it) => it.isInventory && (it.code === 'tsc' || it.code === 'tbk'))
    if (tpItem !== undefined) {
      if (driver.useInventoryItem(tpItem.unitId)) {
        safeStepFrames(
          driver,
          14,
          () =>
            readActiveUnits(driver.adapter).objects.some(
              (o) => o.isPortal && o.levelId === driver.currentAreaId && o.portalDestLevelId === 109,
            ),
          reserve,
        )
        const spawnedTp = readActiveUnits(driver.adapter).objects.find(
          (o) => o.isPortal && o.levelId === driver.currentAreaId && o.portalDestLevelId === 109,
        )
        if (spawnedTp !== undefined && budgetLeft(driver, reserve) > 10) {
          const entered = driver.enterPortal(spawnedTp.unitId, {
            maxFrames: capBudget(driver, 220, reserve),
          })
          recordVisitedLevel(visited, driver.currentAreaId)
          if (entered && driver.currentAreaId === 109) return true
        }
      }
    }
  }

  // 3. Fallback: if on L110 near Shenk (west end), step west to L111 WP -> L109.
  if (driver.currentAreaId === 110 && isPlayerWaypointUnlocked(driver.adapter, 111)) {
    const p = driver.observePlayer()
    if (p.x < 4050) {
      const to111 = navigateAct5ToLevel(driver, 111, visited, {
        primarySkillId: opts.primarySkillId,
        reserveFrames: reserve,
        stepMaxFrames: 500,
      })
      if (to111 && driver.observePlayer().areaId === 111 && budgetLeft(driver, reserve) > 40) {
        const wpObj = readActiveUnits(driver.adapter).objects.find(
          (o) => o.levelId === 111 && o.isWaypoint,
        )
        if (wpObj !== undefined) {
          navigateSameLevelFrontier(driver, 111, { x: wpObj.x, y: wpObj.y }, {
            stopWhen: () =>
              chebyshevDist(driver.observePlayer().x, driver.observePlayer().y, wpObj.x, wpObj.y) <= 10,
            maxFrames: capBudget(driver, 250, reserve),
            engageBlockingMonsters: true,
            primarySkillId: opts.primarySkillId,
          })
        }
        const jumped = driver.useWaypoint(109, { maxFrames: capBudget(driver, 250, reserve) })
        recordVisitedLevel(visited, driver.currentAreaId)
        if (jumped && driver.observePlayer().areaId === 109) return true
      }
    }
  }

  // 4. General fallback: navigate back along ACT5_LEVEL_GRAPH.
  return navigateAct5ToLevel(driver, 109, visited, {
    primarySkillId: opts.primarySkillId,
    reserveFrames: reserve,
    stepMaxFrames: 700,
  })
}

/**
 * Deterministically build spatially distributed patrol targets across a level's `Room2`s, inserting
 * special Act 5 boss landmarks (Dac Farren `LvlPrest 871` in `L110`, Thresh Socket `LvlPrest
 * 913/914` in `L112`) first when those boss classes are listed in `expectedMonsters`.
 */
function buildAct5PatrolTargets(
  driver: BotDriver,
  levelId: number,
  targetCount: number,
  expectedMonsters: readonly number[],
): readonly ObservedPoint[] {
  const rooms2 = readGeneratedLevelRooms(driver.adapter, levelId)
  if (rooms2.length === 0) return []

  const priorityTargets: ObservedPoint[] = []

  // In L110 Bloody Foothills: sweep west along the central siege corridor (`y ~ 5110`), hitting
  // Dac Farren (`LvlPrest 871`) and multiple siege strips (`866..878`) to encounter both `MonReg`
  // classes cleanly.
  if (levelId === 110) {
    const plr = driver.observePlayer()
    if (expectedMonsters.includes(ACT5_NPC_AND_BOSS_IDS.DAC_FARREN)) {
      const dacPt = findPresetClusterCenter(driver, 110, [ACT5_LVL_PREST_IDS.SIEGE_DAC_FARREN_STRIP])
      if (dacPt !== null) {
        // Step through intermediate strips east -> west toward Dac Farren so frontier BFS stays smooth.
        if (plr.x > dacPt.x + 160) {
          priorityTargets.push({ x: 4820, y: 5115 }, { x: 4660, y: 5115 })
        }
        priorityTargets.push({ x: dacPt.x, y: 5108 })
      }
    }
    if (plr.x < 4100) {
      // Entered L110 from L111 WP (west end): patrol east from Shenk's platform across western strips.
      priorityTargets.push(
        { x: 3860, y: 5115 },
        { x: 3980, y: 5115 },
        { x: 4100, y: 5115 },
        { x: 4220, y: 5115 },
        { x: 4340, y: 5115 },
      )
    } else {
      // Entered L110 from L109 Harrogath Gate (east end): patrol west across eastern/middle strips.
      priorityTargets.push(
        { x: 4860, y: 5115 },
        { x: 4720, y: 5115 },
        { x: 4580, y: 5115 },
        { x: 4480, y: 5110 },
        { x: 4340, y: 5115 },
        { x: 4200, y: 5115 },
      )
    }
    return priorityTargets.slice(0, Math.max(targetCount, priorityTargets.length))
  }

  // In L112 Arreat Plateau: if Thresh Socket (`443`) is expected, march steadily west across the
  // plateau via intermediate stepping targets to the Crystalline Passage entrance (`LvlPrest
  // 913/914`) — NEVER touching `Warp 71` (`L113`)!
  if (levelId === 112 && expectedMonsters.includes(ACT5_NPC_AND_BOSS_IDS.THRESH_SOCKET)) {
    const cavePt = findPresetClusterCenter(driver, 112, [
      ACT5_LVL_PREST_IDS.BARRICADE_TO_CAVE_N,
      ACT5_LVL_PREST_IDS.BARRICADE_TO_CAVE_W,
    ])
    if (cavePt !== null) {
      const plr = driver.observePlayer()
      const dx = cavePt.x - plr.x
      const dy = cavePt.y - plr.y
      const steps = Math.max(1, Math.min(4, Math.ceil(Math.hypot(dx, dy) / 140)))
      for (let s = 1; s < steps; s++) {
        priorityTargets.push({
          x: Math.round(plr.x + (dx * s) / steps),
          y: Math.round(plr.y + (dy * s) / steps),
        })
      }
      priorityTargets.push(cavePt)
    }
  }

  // Coarse spatial buckets ordered by deterministic greedy nearest-neighbor tour from player.
  const bucketSize = levelId === 125 || levelId === 126 ? 60 : 80
  const buckets = new Map<string, { sx: number; sy: number; n: number; bx: number; by: number }>()
  for (let i = 0; i < rooms2.length; i++) {
    const r = rooms2[i]!
    const cx = r.subX + (r.subW >> 1)
    const cy = r.subY + (r.subH >> 1)
    const bx = Math.floor(cx / bucketSize)
    const by = Math.floor(cy / bucketSize)
    const k = `${String(bx)}:${String(by)}`
    const prev = buckets.get(k)
    if (prev !== undefined) {
      prev.sx += cx
      prev.sy += cy
      prev.n += 1
    } else {
      buckets.set(k, { sx: cx, sy: cy, n: 1, bx, by })
    }
  }

  const cells = [...buckets.values()].map((b) => ({
    x: Math.round(b.sx / b.n),
    y: Math.round(b.sy / b.n),
    bx: b.bx,
    by: b.by,
  }))
  const plr = driver.observePlayer()
  const ordered: ObservedPoint[] = [...priorityTargets]
  const used = new Set<number>()
  let curX = priorityTargets.length > 0 ? priorityTargets[priorityTargets.length - 1]!.x : plr.x
  let curY = priorityTargets.length > 0 ? priorityTargets[priorityTargets.length - 1]!.y : plr.y
  while (used.size < cells.length) {
    let bestIdx = -1
    let bestD = Number.MAX_SAFE_INTEGER
    for (let i = 0; i < cells.length; i++) {
      if (used.has(i)) continue
      const c = cells[i]!
      const d = distSq(curX, curY, c.x, c.y)
      if (
        d < bestD ||
        (d === bestD &&
          bestIdx >= 0 &&
          (c.y < cells[bestIdx]!.y || (c.y === cells[bestIdx]!.y && c.x < cells[bestIdx]!.x)))
      ) {
        bestD = d
        bestIdx = i
      }
    }
    if (bestIdx < 0) break
    used.add(bestIdx)
    const chosen = cells[bestIdx]!
    ordered.push({ x: chosen.x, y: chosen.y })
    curX = chosen.x
    curY = chosen.y
  }

  const limit = Math.max(targetCount, priorityTargets.length + 2)
  if (ordered.length <= limit) return ordered
  const out: ObservedPoint[] = [...priorityTargets]
  const rest = ordered.slice(priorityTargets.length)
  const restSlots = Math.max(1, limit - out.length)
  const stride = rest.length / restSlots
  for (let i = 0; i < restSlots; i++) {
    out.push(rest[Math.min(rest.length - 1, Math.floor(i * stride))]!)
  }
  return out
}

/**
 * Explore and clear an Act 5 combat level (`L110, L111, L112, L125, L126`), rotating expected
 * skills and tracking all `expectedMonsters` observed in `t1`.
 */
function sweepAct5CombatLevel(
  driver: BotDriver,
  levelId: number,
  roomsPerLevel: number,
  skillPlan: ReturnType<typeof resolveLearnedSkillPlan>,
  levelEndFrame: number,
  expectedMonsters: readonly number[],
): void {
  const seenExpected = new Set<number>()
  const expectedSet = new Set<number>(expectedMonsters)
  const recordSeen = (): void => {
    const mons = readActiveUnits(driver.adapter).monsters
    for (let i = 0; i < mons.length; i++) {
      const m = mons[i]!
      if (m.levelId === levelId && expectedSet.has(m.classId)) {
        seenExpected.add(m.classId)
      }
    }
  }
  recordSeen()

  // Dedicated boss-hunt phase for L112 Thresh Socket (`443:siegebeast3`, `LvlPrest 913/914`):
  // march straight west to the Crystalline Passage cave entrance without burning budget on eastern
  // buckets, and NEVER touch `Warp 71` (`L113`).
  if (
    levelId === 112 &&
    expectedMonsters.includes(ACT5_NPC_AND_BOSS_IDS.THRESH_SOCKET) &&
    !seenExpected.has(ACT5_NPC_AND_BOSS_IDS.THRESH_SOCKET) &&
    driver.frame < levelEndFrame
  ) {
    const cavePt = findPresetClusterCenter(driver, 112, [
      ACT5_LVL_PREST_IDS.BARRICADE_TO_CAVE_N,
      ACT5_LVL_PREST_IDS.BARRICADE_TO_CAVE_W,
    ])
    if (cavePt !== null) {
      const huntBudget = Math.min(
        Math.floor((levelEndFrame - driver.frame) * 0.8),
        Math.max(0, levelEndFrame - driver.frame),
      )
      const findThresh = (): ObservedMonster | undefined =>
        readActiveUnits(driver.adapter).monsters.find(
          (m) => m.levelId === 112 && m.classId === ACT5_NPC_AND_BOSS_IDS.THRESH_SOCKET && !m.isDead,
        )
      navigateSameLevelFrontier(
        driver,
        112,
        () => {
          const t = findThresh()
          return t !== undefined ? { x: t.x, y: t.y } : cavePt
        },
        {
          stopWhen: () => {
            recordSeen()
            const t = findThresh()
            const p = driver.observePlayer()
            if (t !== undefined) return chebyshevDist(p.x, p.y, t.x, t.y) <= 18
            return chebyshevDist(p.x, p.y, cavePt.x, cavePt.y) <= 18
          },
          maxFrames: huntBudget,
          engageBlockingMonsters: true,
          primarySkillId: skillPlan.primarySkillId,
        },
      )
      recordSeen()
      const tNow = findThresh()
      if (tNow !== undefined && driver.frame < levelEndFrame) {
        kiteAndEngageAct5(driver, 112, {
          searchRadius: 24,
          priorityClassIds: [ACT5_NPC_AND_BOSS_IDS.THRESH_SOCKET],
          primarySkillId: skillPlan.primarySkillId,
          anchor: { x: tNow.x, y: tNow.y },
          maxFrames: Math.min(180, Math.max(0, levelEndFrame - driver.frame)),
          reserveFrames: 0,
        })
        recordSeen()
      }
    }
  }

  const entranceAnchor: ObservedPoint | undefined =
    levelId === 125 || levelId === 126
      ? { x: driver.observePlayer().x, y: driver.observePlayer().y }
      : undefined
  let skillCursor = 0
  const patrolTargets = buildAct5PatrolTargets(
    driver,
    levelId,
    Math.max(roomsPerLevel, 6),
    expectedMonsters,
  )

  for (let r = 0; r < patrolTargets.length && driver.frame < levelEndFrame; r++) {
    const rem = Math.max(0, levelEndFrame - driver.frame)
    if (rem <= 15) break

    if (skillPlan.auraSkills.length > 1) {
      safeSelectSkill(driver, 'right', skillPlan.auraSkills[r % skillPlan.auraSkills.length]!)
    }
    const chosenSkill =
      skillPlan.offensiveSkills.length > 0
        ? skillPlan.offensiveSkills[skillCursor++ % skillPlan.offensiveSkills.length]!
        : skillPlan.primarySkillId

    const perStepBudget = Math.min(Math.floor(rem / Math.max(1, patrolTargets.length - r)) + 80, rem)
    const pt = patrolTargets[r]!

    const plr = driver.observePlayer()
    if (chebyshevDist(plr.x, plr.y, pt.x, pt.y) > 16) {
      navigateSameLevelFrontier(driver, levelId, pt, {
        stopWhen: () => {
          recordSeen()
          const p = driver.observePlayer()
          return chebyshevDist(p.x, p.y, pt.x, pt.y) <= 20
        },
        maxFrames: Math.min(Math.floor(perStepBudget * 0.7), Math.max(0, levelEndFrame - driver.frame)),
        engageBlockingMonsters: true,
        primarySkillId: chosenSkill,
      })
    }

    recordSeen()
    if (driver.frame < levelEndFrame) {
      const pAfter = driver.observePlayer()
      const hasNearby = readActiveUnits(driver.adapter).monsters.some(
        (m) =>
          m.levelId === levelId &&
          m.isHostile &&
          m.isKillable &&
          !m.isDead &&
          !m.isNpc &&
          distSq(pAfter.x, pAfter.y, m.x, m.y) <= 22 * 22,
      )
      if (hasNearby) {
        kiteAndEngageAct5(driver, levelId, {
          searchRadius: 22,
          primarySkillId: chosenSkill,
          priorityClassIds: expectedMonsters,
          anchor: entranceAnchor,
          maxFrames: Math.min(levelId === 125 || levelId === 126 ? 240 : 130, Math.max(0, levelEndFrame - driver.frame)),
          reserveFrames: 0,
        })
        recordSeen()
      }
    }

    // Early stop once we've rotated through all skills, visited >= roomsPerLevel checkpoints, and
    // observed every expected monster class for this level.
    const allSeen = expectedMonsters.length === 0 || expectedMonsters.every((c) => seenExpected.has(c))
    if (allSeen && r + 1 >= Math.min(roomsPerLevel, 3) && skillCursor >= skillPlan.offensiveSkills.length) {
      break
    }
  }
}

/**
 * Goal runner for `visit-and-clear-levels` across Act 5 `A5G1` (`L109, L110, L111, L112, L125, L126`).
 */
function runAct5VisitAndClearLevels(
  driver: BotDriver,
  cell: ActCatalogCell,
  visited: number[],
  state: { questCheckpoints: number },
  notes: string[],
): void {
  const params: ActGoalParams = cell.params ?? {}
  const roomsPerLevel = params.clearRoomsPerLevel !== undefined ? params.clearRoomsPerLevel : 4
  const skillPlan = resolveLearnedSkillPlan(driver, cell, params.primarySkillId)
  primeInitialSkills(driver, skillPlan)

  const targetLevelSet = new Set<number>(cell.targetLevels)
  const forbiddenAreas = new Set<number>()
  for (const lvl of [109, 110, 111, 112, 125, 126]) {
    if (!targetLevelSet.has(lvl) && lvl !== params.startWaypointAreaId) {
      // Allow transit through intermediate parent levels (`L111` for `L125`, `L112` for `L126`),
      // while avoiding unrelated siblings.
      if (lvl === 111 && targetLevelSet.has(125)) continue
      if (lvl === 112 && targetLevelSet.has(126)) continue
      if (lvl === 110 && targetLevelSet.has(111)) continue
      if (lvl === 109) continue
      forbiddenAreas.add(lvl)
    }
  }

  // Optional initial waypoint jump (e.g., `L111` or `L112`).
  if (
    params.startWaypointAreaId !== undefined &&
    params.startWaypointAreaId !== driver.currentAreaId &&
    budgetLeft(driver) > 30
  ) {
    const wpOk = navigateAct5ToLevel(driver, params.startWaypointAreaId, visited, {
      primarySkillId: skillPlan.primarySkillId,
      stepMaxFrames: 500,
    })
    notes.push(`wp:${String(params.startWaypointAreaId)}:${wpOk ? 'ok' : 'fail'}`)
  }

  const returnReserve = params.returnToTown === true ? 220 : FINAL_CHECKPOINT_RESERVE_FRAMES
  const combatTargets = cell.targetLevels.filter((lvl) => lvl !== 109)
  const needsTown = cell.targetLevels.includes(109)
  if (needsTown) {
    recordVisitedLevel(visited, 109)
  }

  // If targeting ONLY `L110` (with or without `L109`) and `startWaypointAreaId` was NOT set to `L111`,
  // walk cleanly out Harrogath Town Gate (`Obj 449`) into `L110` so `L110` cells stay strictly off `L111`.
  const preferDirectL110Walk =
    combatTargets.length === 1 && combatTargets[0] === 110 && params.startWaypointAreaId === undefined

  for (let i = 0; i < combatTargets.length && budgetLeft(driver, returnReserve) > 20; i++) {
    const targetLvl = combatTargets[i]!
    const remainingTargets = combatTargets.length - i
    const totalAvail = budgetLeft(driver, returnReserve)
    const slice = Math.floor(totalAvail / remainingTargets)
    const levelEndFrame = Math.min(driver.maxFrames - returnReserve, driver.frame + slice)

    if (driver.currentAreaId !== targetLvl) {
      const isRedPortalSublevel = targetLvl === 125 || targetLvl === 126
      const navFraction = isRedPortalSublevel && combatTargets.length === 1 ? 0.72 : 0.55
      const navBudget = Math.min(
        Math.floor(slice * navFraction) + 200,
        Math.max(0, levelEndFrame - driver.frame),
      )
      const arrived = navigateAct5ToLevel(driver, targetLvl, visited, {
        primarySkillId: skillPlan.primarySkillId,
        reserveFrames: returnReserve,
        stepMaxFrames: navBudget,
        preferDirectWalk: preferDirectL110Walk && targetLvl === 110,
        forbiddenAreas,
      })
      if (!arrived || driver.currentAreaId !== targetLvl) {
        notes.push(`nav-failed:L${String(targetLvl)}:at=L${String(driver.currentAreaId)}`)
        continue
      }
    }

    recordVisitedLevel(visited, targetLvl)
    const sweepEnd = Math.min(levelEndFrame, driver.maxFrames - returnReserve)
    if (driver.frame < sweepEnd) {
      sweepAct5CombatLevel(
        driver,
        targetLvl,
        roomsPerLevel,
        skillPlan,
        sweepEnd,
        cell.expectedMonsters,
      )
    }
    safeCheckpointQuestLog(driver, state)
  }

  if (params.returnToTown === true && driver.currentAreaId !== 109 && budgetLeft(driver) > 25) {
    const back = returnToHarrogath(driver, visited, {
      primarySkillId: skillPlan.primarySkillId,
    })
    notes.push(`return-l109:${back ? 'ok' : 'fail'}`)
  }
}

/**
 * Full 2-milestone `A5Q1` Siege on Harrogath (`Woo!` Word 35, `dwQuestId = 31`):
 * 1. `a5q1-kill-shenk`: Warp `L109 -> L111` WP, step east across `L111 -> L110` border directly
 *    onto Shenk's platform (`LvlPrest 879`, `x=3800..3880`), kill Shenk (`479:overseer1`, SU#42)
 *    -> `w35 & 0x2002` + catapult death event.
 * 2. `a5q1-larzuk-socket`: Return to `L109` Harrogath, talk to Larzuk (`511` / `0x1FF`) with
 *    scroll `0x4E7A` (`w35 & 0x0020`), pick white socketable `cap` to cursor (`C2S 0x19`), emit
 *    `C2S 0x38 (menuOption=0, npcGuid, capGuid)`, close (`C2S 0x30`) -> sockets `cap` + `w35 & 0x0001`.
 */
function runQuestA5Q1SiegeOnHarrogath(
  driver: BotDriver,
  cell: ActCatalogCell,
  visited: number[],
  state: { questCheckpoints: number },
  notes: string[],
): void {
  const params: ActGoalParams = cell.params ?? {}
  const skillPlan = resolveLearnedSkillPlan(driver, cell, params.primarySkillId)
  primeInitialSkills(driver, skillPlan)
  const socketItemCode = params.itemCode !== undefined ? params.itemCode : 'cap'
  const reserveForTurnIn = params.claimReward !== false ? 550 : FINAL_CHECKPOINT_RESERVE_FRAMES

  // Step 1: Jump via L111 WP (only ~40 subtiles west of Shenk!) and cross east into L110.
  const wpTarget = params.startWaypointAreaId !== undefined ? params.startWaypointAreaId : 111
  if (driver.currentAreaId !== wpTarget && driver.currentAreaId !== 110) {
    const ok = navigateAct5ToLevel(driver, wpTarget, visited, {
      primarySkillId: skillPlan.primarySkillId,
      reserveFrames: reserveForTurnIn,
      stepMaxFrames: 450,
    })
    if (!ok) {
      notes.push(`a5q1-failed-wp:L${String(wpTarget)}`)
      return
    }
  }

  if (driver.currentAreaId !== 110 && budgetLeft(driver, reserveForTurnIn) > 40) {
    const crossed = navigateAct5ToLevel(driver, 110, visited, {
      primarySkillId: skillPlan.primarySkillId,
      reserveFrames: reserveForTurnIn,
      stepMaxFrames: 500,
    })
    if (!crossed || driver.currentAreaId !== 110) {
      notes.push(`a5q1-failed-enter-l110:at=L${String(driver.currentAreaId)}`)
      return
    }
  }

  // Step 2: Locate and kill Shenk the Overseer (`479:overseer1`, SU#42) on `LvlPrest 879`.
  const shenkCenter =
    findPresetClusterCenter(driver, 110, [ACT5_LVL_PREST_IDS.SIEGE_TO_BARRICADE]) ?? {
      x: 3860,
      y: 5115,
    }
  const isShenkDone = (): boolean => (readPlayerQuestWord(driver.adapter, 35) & 0x2002) === 0x2002
  const findLivingShenk = (): ObservedMonster | undefined =>
    readActiveUnits(driver.adapter).monsters.find(
      (m) =>
        m.levelId === 110 &&
        m.classId === ACT5_NPC_AND_BOSS_IDS.SHENK &&
        m.isHostile &&
        !m.isDead,
    )

  // Sweep Shenk's western ridge (`x=3800..3960, y=5060..5180`) until Shenk spawns & dies.
  const shenkWaypoints: readonly ObservedPoint[] = [
    shenkCenter,
    { x: 3870, y: 5115 },
    { x: 3915, y: 5115 },
    { x: 3870, y: 5075 },
    { x: 3870, y: 5155 },
  ]
  let wpIdx = 0
  while (!isShenkDone() && budgetLeft(driver, reserveForTurnIn) > 40) {
    const iterStartFrame = driver.frame
    const p = driver.observePlayer()
    if (p.hp <= 0 || p.animMode === 0 || p.animMode === 17) {
      notes.push('a5q1-player-died')
      return
    }
    const shenk = findLivingShenk()
    if (shenk === undefined) {
      const targetPt = shenkWaypoints[wpIdx % shenkWaypoints.length]!
      wpIdx++
      navigateSameLevelFrontier(driver, 110, targetPt, {
        stopWhen: () =>
          isShenkDone() ||
          findLivingShenk() !== undefined ||
          chebyshevDist(driver.observePlayer().x, driver.observePlayer().y, targetPt.x, targetPt.y) <= 14,
        maxFrames: capBudget(driver, 260, reserveForTurnIn),
        engageBlockingMonsters: true,
        primarySkillId: skillPlan.primarySkillId,
      })
      if (driver.frame === iterStartFrame) {
        if (safeStepFrames(driver, 2, () => isShenkDone(), reserveForTurnIn) <= 0) break
      }
      continue
    }

    if (chebyshevDist(p.x, p.y, shenk.x, shenk.y) > 16) {
      navigateSameLevelFrontier(driver, 110, { x: shenk.x, y: shenk.y }, {
        stopWhen: () => {
          if (isShenkDone()) return true
          const cur = findLivingShenk()
          if (cur === undefined) return true
          const pw = driver.observePlayer()
          return chebyshevDist(pw.x, pw.y, cur.x, cur.y) <= 14
        },
        maxFrames: capBudget(driver, 220, reserveForTurnIn),
        engageBlockingMonsters: true,
        primarySkillId: skillPlan.primarySkillId,
      })
    }

    if (!isShenkDone() && budgetLeft(driver, reserveForTurnIn) > 20) {
      const curShenk = findLivingShenk()
      if (curShenk !== undefined) {
        kiteAndEngageAct5(driver, 110, {
          searchRadius: 28,
          priorityClassIds: [ACT5_NPC_AND_BOSS_IDS.SHENK],
          primarySkillId: skillPlan.primarySkillId,
          anchor: { x: curShenk.x, y: curShenk.y },
          maxFrames: capBudget(driver, 260, reserveForTurnIn),
          stopWhen: () => isShenkDone(),
          reserveFrames: reserveForTurnIn,
        })
      }
    }
    maintainCombatVitals(driver, 110, driver.maxFrames - reserveForTurnIn)
    if (driver.frame === iterStartFrame) {
      if (safeStepFrames(driver, 2, () => isShenkDone(), reserveForTurnIn) <= 0) break
    }
  }

  // Wait briefly for Shenk's death catapult bombardment & quest flags to settle, then checkpoint.
  if (isShenkDone()) {
    safeStepFrames(driver, 20, undefined, reserveForTurnIn)
    safeCheckpointQuestLog(driver, state)
    notes.push(`a5q1-shenk-killed:w35=0x${readPlayerQuestWord(driver.adapter, 35).toString(16)}`)
  } else {
    notes.push(`a5q1-shenk-incomplete:w35=0x${readPlayerQuestWord(driver.adapter, 35).toString(16)}`)
  }

  // Step 3: Return to L109 Harrogath and claim Larzuk socket reward (`0x4E7A` + `C2S 0x38` on `cap`).
  if (params.claimReward !== false && isShenkDone() && budgetLeft(driver) > 40) {
    const returned = returnToHarrogath(driver, visited, {
      primarySkillId: skillPlan.primarySkillId,
      reserveFrames: 180,
    })
    if (returned && driver.observePlayer().areaId === 109 && budgetLeft(driver) > 25) {
      walkToHarrogathLandmark(driver, L109_LANDMARKS.LARZUK, {
        maxFrames: capBudget(driver, 260),
      })
      const larzukRes = interactWithNpcService(driver, ACT5_NPC_AND_BOSS_IDS.LARZUK, {
        scrollIds: [ACT5_QUEST_SCROLL_IDS.A5Q1_LARZUK_REWARD],
        cursorItemCode: socketItemCode,
        serviceMenuOption: 0,
        closeAfter: true,
        maxFrames: capBudget(driver, 260),
      })
      safeStepFrames(driver, 6)
      safeCheckpointQuestLog(driver, state)
      const w35Final = readPlayerQuestWord(driver.adapter, 35)
      if (larzukRes.ok && (w35Final & 0x0001) !== 0) {
        notes.push(`a5q1-larzuk-socketed:${socketItemCode}:w35=0x${w35Final.toString(16)}`)
      } else {
        notes.push(`a5q1-larzuk-incomplete:ok=${String(larzukRes.ok)}:w35=0x${w35Final.toString(16)}`)
      }
    } else {
      notes.push('a5q1-failed-return-l109')
    }
  }
}

/**
 * Full 2-milestone `A5Q2` Rescue on Mount Arreat (`Woo!` Word 36, `dwQuestId = 32`):
 * 1. `a5q2-free-barbarians`: Warp `L109 -> L111` Frigid Highlands, locate all 3 prison compounds
 *    (`LvlPrest 931..938`), destroy all 3 `434:prisondoor` gates while keeping POWs alive ->
 *    `w36 & 0x2002` + reward tier bit (`0x0020`/`0x0040`/`0x0080`).
 * 2. `a5q2-qualkehk-runes`: Return to `L109` Harrogath, talk to Qual-Kehk (`515` / `0x203`) with
 *    scroll `0x4E8E` -> grants Ral/Ort/Tal (`r08, r09, r07`) + `w36 & 0x0001`.
 */
function runQuestA5Q2RescueOnMtArreat(
  driver: BotDriver,
  cell: ActCatalogCell,
  visited: number[],
  state: { questCheckpoints: number },
  notes: string[],
): void {
  const params: ActGoalParams = cell.params ?? {}
  const skillPlan = resolveLearnedSkillPlan(driver, cell, params.primarySkillId)
  primeInitialSkills(driver, skillPlan)
  const reserveForTurnIn = params.claimReward !== false ? 550 : FINAL_CHECKPOINT_RESERVE_FRAMES

  // Step 1: Warp to L111 Frigid Highlands.
  if (driver.currentAreaId !== 111) {
    const ok = navigateAct5ToLevel(driver, 111, visited, {
      primarySkillId: skillPlan.primarySkillId,
      reserveFrames: reserveForTurnIn,
      stepMaxFrames: 450,
    })
    if (!ok || driver.currentAreaId !== 111) {
      notes.push(`a5q2-failed-enter-l111:at=L${String(driver.currentAreaId)}`)
      return
    }
  }

  const isRescueDone = (): boolean => {
    const w36 = readPlayerQuestWord(driver.adapter, 36)
    return (w36 & 0x2002) === 0x2002 && (w36 & 0x00e0) !== 0
  }

  const findLivingPrisonDoorsNear = (center: ObservedPoint, radius: number): readonly ObservedMonster[] => {
    const rSq = radius * radius
    return readActiveUnits(driver.adapter).monsters.filter(
      (m) =>
        m.levelId === 111 &&
        m.classId === ACT5_NPC_AND_BOSS_IDS.PRISON_DOOR &&
        m.isHostile &&
        m.isKillable &&
        !m.isDead &&
        distSq(center.x, center.y, m.x, m.y) <= rSq,
    )
  }

  // Step 2: Visit all 3 prison compounds (`LvlPrest 931..938`, ordered south-to-north) and break
  // each `434:prisondoor`.
  const penCenters = findL111PrisonPenCenters(driver)
  notes.push(`a5q2-pens-found:${String(penCenters.length)}`)

  let doorsBroken = 0
  for (let pi = 0; pi < penCenters.length && !isRescueDone() && budgetLeft(driver, reserveForTurnIn) > 40; pi++) {
    const pen = penCenters[pi]!
    const pStart = driver.observePlayer()
    if (pStart.hp <= 0 || pStart.animMode === 0 || pStart.animMode === 17) {
      notes.push('a5q2-player-died')
      return
    }

    // Navigate to this prison pen compound until its `434:prisondoor` loads within range.
    navigateSameLevelFrontier(
      driver,
      111,
      () => {
        const doors = findLivingPrisonDoorsNear(pen, 55)
        return doors.length > 0 ? { x: doors[0]!.x, y: doors[0]!.y } : pen
      },
      {
        stopWhen: () => {
          if (isRescueDone()) return true
          const doors = findLivingPrisonDoorsNear(pen, 55)
          if (doors.length > 0) {
            const p = driver.observePlayer()
            return chebyshevDist(p.x, p.y, doors[0]!.x, doors[0]!.y) <= 14
          }
          return chebyshevDist(driver.observePlayer().x, driver.observePlayer().y, pen.x, pen.y) <= 18
        },
        maxFrames: capBudget(driver, 1250, reserveForTurnIn),
        engageBlockingMonsters: true,
        primarySkillId: skillPlan.primarySkillId,
      },
    )

    // Track both living and splash-killed `434:prisondoor` in this pen compound so even if a door
    // dies from Frozen Orb/Fire Ball splash during approach, we still step close enough for the
    // 5 `534:act5pow` soldiers to detect the player and trigger `ACT5Q2_RescueBarbarianSoldierGroup`.
    const findAnyPrisonDoorsNear = (center: ObservedPoint, radius: number): readonly ObservedMonster[] => {
      const rSq = radius * radius
      return readActiveUnits(driver.adapter).monsters.filter(
        (m) =>
          m.levelId === 111 &&
          m.classId === ACT5_NPC_AND_BOSS_IDS.PRISON_DOOR &&
          distSq(center.x, center.y, m.x, m.y) <= rSq,
      )
    }

    const hasRescuePortalNear = (pos: ObservedPoint): boolean =>
      readActiveUnits(driver.adapter).objects.some(
        (o) =>
          o.levelId === 111 &&
          o.classId === ACT5_QUEST_OBJECT_IDS.RESCUE_PORTAL &&
          distSq(o.x, o.y, pos.x, pos.y) <= 30 * 30,
      )

    let penDoorPos: ObservedPoint | null = null
    for (let attempt = 0; attempt < 5 && !isRescueDone() && budgetLeft(driver, reserveForTurnIn) > 25; attempt++) {
      const doors = findLivingPrisonDoorsNear(pen, 55)
      if (doors.length === 0) break
      const door = doors[0]!
      const doorUid = door.unitId
      penDoorPos = { x: door.x, y: door.y }
      const pCur = driver.observePlayer()
      if (pCur.hp <= 0 || pCur.animMode === 0 || pCur.animMode === 17) {
        notes.push('a5q2-player-died')
        return
      }

      // First clear any immediate mobile hostiles near the pen to protect both player and POWs.
      const penMobileThreats = readActiveUnits(driver.adapter).monsters.some(
        (m) =>
          m.levelId === 111 &&
          m.isHostile &&
          m.isKillable &&
          !m.isDead &&
          !m.isNpc &&
          !ACT5_STATIONARY_DESTRUCTIBLE_CLASS_SET.has(m.classId) &&
          distSq(pCur.x, pCur.y, m.x, m.y) <= 16 * 16,
      )
      if (penMobileThreats) {
        kiteAndEngageAct5(driver, 111, {
          searchRadius: 18,
          primarySkillId: skillPlan.primarySkillId,
          anchor: { x: door.x, y: door.y },
          maxFrames: capBudget(driver, 120, reserveForTurnIn),
          stopWhen: () => isRescueDone(),
          reserveFrames: reserveForTurnIn,
        })
      }

      // Walk to an open-LOS tile directly facing `434:prisondoor` if LOS is currently blocked or too far.
      const pLos = driver.observePlayer()
      const curGrid = readLoadedCollisionGrid(driver.adapter)
      const hasDoorLos =
        chebyshevDist(pLos.x, pLos.y, door.x, door.y) <= 14 &&
        hasClearLine(curGrid, pLos.x, pLos.y, door.x, door.y, MISSILE_LOS_COLLIDE_MASK_113C)
      if (!hasDoorLos) {
        const openSpot = findReachableLosTile(driver, 111, { x: door.x, y: door.y }, 3, 11)
        const approachTarget = openSpot ?? { x: door.x, y: door.y }
        navigateSameLevelFrontier(driver, 111, approachTarget, {
          stopWhen: () => {
            if (isRescueDone()) return true
            const pw = driver.observePlayer()
            const gNow = readLoadedCollisionGrid(driver.adapter)
            return (
              chebyshevDist(pw.x, pw.y, door.x, door.y) <= 12 &&
              hasClearLine(gNow, pw.x, pw.y, door.x, door.y, MISSILE_LOS_COLLIDE_MASK_113C)
            )
          },
          maxFrames: capBudget(driver, 220, reserveForTurnIn),
          engageBlockingMonsters: true,
          primarySkillId: skillPlan.primarySkillId,
        })
      }

      kiteAndEngageAct5(driver, 111, {
        searchRadius: 20,
        priorityClassIds: [ACT5_NPC_AND_BOSS_IDS.PRISON_DOOR],
        primarySkillId: 47,
        anchor: { x: door.x, y: door.y },
        maxFrames: capBudget(driver, 200, reserveForTurnIn),
        stopWhen: () =>
          isRescueDone() ||
          !readActiveUnits(driver.adapter).monsters.some((m) => m.unitId === doorUid && !m.isDead),
        reserveFrames: reserveForTurnIn,
      })

      const stillAlive = readActiveUnits(driver.adapter).monsters.some(
        (m) => m.unitId === doorUid && !m.isDead,
      )
      if (!stillAlive) {
        break
      }
    }

    // Even if the pen's `434:prisondoor` was killed by spell splash during approach, walk right
    // up to the broken gate (`<= 3` subtiles) and wait up to 55 frames for `534:act5pow` soldiers
    // to wake from their 25-frame AI stall, detect the player, and fire
    // `ACT5Q2_RescueBarbarianSoldierGroup_6FC7B9B0`.
    const anyDoors = findAnyPrisonDoorsNear(pen, 55)
    const brokenDoor = anyDoors.find((d) => d.isDead)
    const rescuePos = brokenDoor !== undefined ? { x: brokenDoor.x, y: brokenDoor.y } : penDoorPos
    if (rescuePos !== null && !isRescueDone() && !hasRescuePortalNear(rescuePos)) {
      doorsBroken++
      const pChk = driver.observePlayer()
      if (chebyshevDist(pChk.x, pChk.y, rescuePos.x, rescuePos.y) > 4 && budgetLeft(driver, reserveForTurnIn) > 20) {
        driver.walkTo(rescuePos.x, rescuePos.y, {
          arrivalRadius: 3,
          maxFrames: capBudget(driver, 150, reserveForTurnIn),
          engageBlockingMonsters: false,
          allowedLevelIds: new Set<number>([111]),
          stopWhen: () =>
            isRescueDone() ||
            hasRescuePortalNear(rescuePos) ||
            chebyshevDist(driver.observePlayer().x, driver.observePlayer().y, rescuePos.x, rescuePos.y) <= 3,
        })
      }
      safeStepFrames(
        driver,
        55,
        () => isRescueDone() || (pi < penCenters.length - 1 && hasRescuePortalNear(rescuePos)),
        reserveForTurnIn,
      )
    } else if (brokenDoor !== undefined) {
      doorsBroken++
    }
  }

  // Wait up to 35 frames after the 3rd pen breaks for `ACT5Q2_UpdatePrisonDoorObjectTimer` to
  // finalize `w36 & 0x2002` + reward tier bit (`0x0020`/`0x0040`/`0x0080`)!
  if (!isRescueDone() && budgetLeft(driver, reserveForTurnIn) > 10) {
    safeStepFrames(driver, 45, () => isRescueDone(), reserveForTurnIn)
  }
  safeCheckpointQuestLog(driver, state)
  const w36After = readPlayerQuestWord(driver.adapter, 36)
  notes.push(`a5q2-doors-broken:${String(doorsBroken)}:w36=0x${w36After.toString(16)}`)

  // Step 3: Return to L109 Harrogath and claim Qual-Kehk's rune reward (`0x4E8E` -> Ral/Ort/Tal + `w36 & 0x0001`).
  if (params.claimReward !== false && isRescueDone() && budgetLeft(driver) > 40) {
    const returned = returnToHarrogath(driver, visited, {
      primarySkillId: skillPlan.primarySkillId,
      reserveFrames: 180,
    })
    if (returned && driver.observePlayer().areaId === 109 && budgetLeft(driver) > 25) {
      walkToHarrogathLandmark(driver, L109_LANDMARKS.QUAL_KEHK, {
        maxFrames: capBudget(driver, 260),
      })
      const qkRes = interactWithNpcService(driver, ACT5_NPC_AND_BOSS_IDS.QUAL_KEHK, {
        scrollIds: [ACT5_QUEST_SCROLL_IDS.A5Q2_QUAL_KEHK_REWARD],
        closeAfter: true,
        maxFrames: capBudget(driver, 240),
      })
      safeStepFrames(driver, 6)
      safeCheckpointQuestLog(driver, state)
      const w36Final = readPlayerQuestWord(driver.adapter, 36)
      if (qkRes.ok && (w36Final & 0x0001) !== 0) {
        notes.push(`a5q2-qualkehk-completed:w36=0x${w36Final.toString(16)}`)
      } else {
        notes.push(`a5q2-qualkehk-incomplete:ok=${String(qkRes.ok)}:w36=0x${w36Final.toString(16)}`)
      }
    } else {
      notes.push('a5q2-failed-return-l109')
    }
  }
}

/**
 * Execute an Act 5 Normal catalog cell goal deterministically via `BotDriver`.
 * Always emits `C2S 0x40` quest-log checkpoints at start, key quest transitions, and finish so
 * real-DLL traces carry authoritative `S2C 0x28` + `S2C 0x52` quest snapshots.
 */
export function runAct5CatalogGoal(
  driver: BotDriver,
  cell: ActCatalogCell,
): CatalogGoalRunSummary {
  const startFrame = driver.frame
  const visited: number[] = []
  const notes: string[] = []
  const state = { questCheckpoints: 0 }

  safeStepFrames(driver, 1)
  recordVisitedLevel(visited, driver.currentAreaId)
  safeCheckpointQuestLog(driver, state)

  switch (cell.goal) {
    case 'visit-and-clear-levels':
      runAct5VisitAndClearLevels(driver, cell, visited, state, notes)
      break
    case 'quest-a5q1-siege-on-harrogath':
      runQuestA5Q1SiegeOnHarrogath(driver, cell, visited, state, notes)
      break
    case 'quest-a5q2-rescue-on-mt-arreat':
      runQuestA5Q2RescueOnMtArreat(driver, cell, visited, state, notes)
      break
    default:
      throw new Error(`Act 5 goal runner does not support goal "${cell.goal}" (cell "${cell.cellId}")`)
  }

  recordVisitedLevel(visited, driver.currentAreaId)
  safeCheckpointQuestLog(driver, state)

  return {
    cellId: cell.cellId,
    goal: cell.goal,
    framesUsed: driver.frame - startFrame,
    visitedLevels: visited,
    finalAreaId: driver.currentAreaId,
    questCheckpoints: state.questCheckpoints,
    notes,
  }
}

// Register all implemented Act 5 A5G1 goal runners in the multi-Act goal registry.
registerCatalogGoalRunner(5, 'visit-and-clear-levels', runAct5CatalogGoal)
registerCatalogGoalRunner(5, 'quest-a5q1-siege-on-harrogath', runAct5CatalogGoal)
registerCatalogGoalRunner(5, 'quest-a5q2-rescue-on-mt-arreat', runAct5CatalogGoal)
