#!/usr/bin/env npx tsx
/**
 * `#2059`: Automated K7 real-DLL parity metrics reporter and `docs/oracle/coverage.md` updater.
 *
 * Strictly grounds every content coverage metric in real 1.13c DLL execution traces
 * (`*.dll-trace.ndjson.gz`, F3+ lockstep window) from zero-divergence recordings ONLY
 * (`outcome !== 'blocked' && dllFirstDivergence === null && dllFirstStateDivergence === null`).
 * Never derives coverage from recording filenames or catalog expectation lists.
 *
 * 3-Tier Metrics Architecture:
 * - Tier 1: Recording-level zero-divergence rate & frame-level match rate (Manual, Bot, Combined)
 *           plus Act 1 Normal catalog cell status (`zero-divergence` / `diverged` / `blocked` / `unrun`).
 * - Tier 2: Separate 4-dimension content coverage from verified zero-divergence DLL traces (F3+):
 *     1. Levels   — distinct `t0[7]` (`areaId`) -> Act 1 Normal `X / 38` (1..38 excl. L39) & Global `X / 136`.
 *     2. Monsters — distinct `t1[1]` (`classId`/`hcIdx`), strictly excluding `MonStats.txt` `npc === 1`
 *                   -> Act 1 `Levels.txt` `X / 56`, Preset Bosses `X / 5` (combined `X / 61`), Global `X / 644`.
 *     3. Skills   — `in` records (`rc === 0`): `C2S 0x3C` (`rawField = u32LE @+1`, `bLeft = rawField >>> 31`,
 *                   `skillId = rawField & 0x7FFFFFFF`) + cast packets (`C2S 0x05..0x0A` left, `0x0C..0x11` right),
 *                   reporting both `selected` and `cast` against `150` classic / `210` LoD / `357` total.
 *     4. Quests   — Option A (S2C packet evidence, zero `d2oracle.c` hook risk): parses `0x28` (QuestInfo 103B),
 *                   `0x29` (GameQuestLog 97B), `0x5D` (QuestStatus 6B), `0x50` (QuestItemState 15B),
 *                   `0x52` (QuestHistory 42B), `0x61` (CanGoToAct 2B), `0x89` (SpecialQuestEvent 2B),
 *                   and Act 2 arrival (`t0[7] === 40` / `S2C 0x03` `act=1, areaId=40`). Reports full Act 1
 *                   quest chains (`X / 6`, requiring ALL milestones through reward/Act 2) and milestones (`X / 19`).
 * - Tier 3: Real-DLL function coverage floor via `tools/oracle/k6/audit-dll-coverage.py --json`
 *           (fails loudly if combined `D2Common + D2Game` drops below `3,516 / 4,810` / `73.10%`).
 *
 * Usage:
 *   npx tsx tools/oracle/report-parity-metrics.ts
 *     [--json] [--write-docs] [--check]
 *     [--manual-dir <dir>] [--bot-dir <dir>] [--catalog <path>] [--docs <path>] [--mpq-dir <dir>]
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

import { readD2sSave113c } from '../../src/netproto/index.ts'
import {
  ACT1_GROUP_IDS,
  DEFAULT_ACT1_CATALOG_PATH,
  loadAndValidateAct1Catalog,
  type Act1CatalogCell,
  type Act1CatalogDocument,
  type Act1GroupId,
  type Act1QuestMilestoneExpectation,
} from './act1-catalog-schema.ts'
import {
  ACT1_EXCLUDED_COW_LEVEL_ID,
  ACT1_NORMAL_MAX_LEVEL_ID,
  ACT1_NORMAL_MIN_LEVEL_ID,
  extractAct1CatalogData,
  type Act1ExtractedCatalogData,
} from './extract-act1-catalog-data.ts'
import {
  BOT_PLAY_RECORDINGS_DIR,
  MANUAL_PLAY_RECORDINGS_DIR,
  readPlayRecordingManifest,
  writeFileAtomic,
  type PlayRecordingManifest,
  type PlayRecordingManifestEntry,
} from './play-recording-manifest.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '../..')

export const DEFAULT_COVERAGE_DOC_PATH = join(REPO_ROOT, 'docs/oracle/coverage.md')
export const K7_METRICS_START_MARKER = '<!-- K7-METRICS:START -->'
export const K7_METRICS_END_MARKER = '<!-- K7-METRICS:END -->'

/** First DLL frame of the strict lockstep window (matches `PLAY_RECORDING_FIRST_LOCKSTEP_FRAME`). */
export const PARITY_METRICS_FIRST_FRAME = 3

/** Total playable levels in 1.13c `Levels.txt` (`1..136`). */
export const GLOBAL_LEVEL_COUNT_113C = 136

/** Total quests across Acts 1..5 in 1.13c (`6 + 6 + 6 + 3 + 6`). */
export const GLOBAL_QUEST_COUNT_113C = 27

/** Act 2 town area ID (`Lut Gholein`) used for A1Q6 Warriv travel-east evidence. */
export const ACT2_TOWN_LEVEL_ID = 40

/** Hard floor for real-DLL scenario-executed functions (`main` @ `62d02495`). */
export const DLL_COVERAGE_FLOOR_EXECUTED = 3516
export const DLL_COVERAGE_FLOOR_TOTAL = 4810
export const DLL_COVERAGE_FLOOR_PCT = 73.1

/** Classic 5 character class codes in `Skills.txt`. */
const CLASSIC_SKILL_CLASSES: ReadonlySet<string> = new Set(['ama', 'sor', 'nec', 'pal', 'bar'])
/** All 7 LoD character class codes in `Skills.txt`. */
const LOD_SKILL_CLASSES: ReadonlySet<string> = new Set([
  'ama',
  'sor',
  'nec',
  'pal',
  'bar',
  'dru',
  'ass',
])

/**
 * Verified from `D2Game.dll:0x6FD1A078` (`kb/network/d2gs-c2s-dispatch-and-sizes-113c.md`):
 * - `0x05..0x0A` dispatch left-hand skills (`0x0B` is 1-byte noop, NOT a skill cast).
 * - `0x0C..0x11` dispatch right-hand skills (`0x11` is `RepeatShiftRightSkillOnUnit`).
 */
const LEFT_SKILL_CAST_OPCODES: ReadonlySet<number> = new Set([0x05, 0x06, 0x07, 0x08, 0x09, 0x0a])
const RIGHT_SKILL_CAST_OPCODES: ReadonlySet<number> = new Set([0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x11])

// ============================================================================
// S2C Quest & Skill Packet Parsers (1.13c Wire Ground Truth)
// ============================================================================

export interface ParsedQuestWordsSnapshot {
  readonly frame: number
  readonly source: 0x28 | 0x29
  readonly words: readonly number[]
}

export interface ParsedQuestStatus5D {
  readonly frame: number
  readonly questId: number
  readonly alertFlags: number
  readonly filterStatus: number
  readonly extra: number
}

export interface ParsedQuestItemState50 {
  readonly frame: number
  readonly questId: number
  readonly words: readonly number[]
}

export interface ParsedQuestHistory52 {
  readonly frame: number
  readonly statusBytes: readonly number[]
}

export interface ParsedCanGoToAct61 {
  readonly frame: number
  readonly act: number
}

export interface ParsedSpecialQuestEvent89 {
  readonly frame: number
  readonly specialEventId: number
}

export interface ParsedLoadAct03 {
  readonly frame: number
  readonly act: number
  readonly mapSeed: number
  readonly areaId: number
  readonly objectSeed: number
}

export interface ParsedAssignSkill23 {
  readonly unitType: number
  readonly unitId: number
  readonly hand: 'left' | 'right'
  readonly skillId: number
  readonly itemId: number
}

export interface ParsedSelectSkill3C {
  readonly hand: 'left' | 'right'
  readonly skillId: number
  readonly itemGuid: number
}

export interface TraceInitialState {
  /** Normal difficulty `Woo!` 48 × u16LE quest words from `.d2s` before frame 3. */
  readonly initialQuestWords?: readonly number[] | null
  /** Initial active left-hand skill from `.d2s` before frame 3. */
  readonly initialLeftSkill?: number | null
  /** Initial active right-hand skill from `.d2s` before frame 3. */
  readonly initialRightSkill?: number | null
}

export interface TraceQuestEvidence {
  readonly questWords28: readonly ParsedQuestWordsSnapshot[]
  readonly questWords29: readonly ParsedQuestWordsSnapshot[]
  readonly questStatus5D: readonly ParsedQuestStatus5D[]
  readonly questItemState50: readonly ParsedQuestItemState50[]
  readonly questHistory52: readonly ParsedQuestHistory52[]
  readonly canGoToAct61: readonly ParsedCanGoToAct61[]
  readonly specialQuestEvent89: readonly ParsedSpecialQuestEvent89[]
  readonly loadAct03: readonly ParsedLoadAct03[]
  /** True when the player transitioned from an Act 1 level (`1..38`) to L40 Lut Gholein or received `S2C 0x03(act=1, areaId=40)` in F3+. */
  readonly act2ArrivalTransition: boolean
  readonly firstAct2ArrivalFrame: number | null
}

export interface TraceRecordingEvidence {
  readonly recordingName: string
  readonly framesScanned: number
  readonly levelIds: readonly number[]
  readonly rawMonsterClassIds: readonly number[]
  readonly selectedSkillIds: readonly number[]
  readonly castSkillIds: readonly number[]
  readonly totalSelectSkillPackets: number
  readonly totalCastSkillPackets: number
  readonly unattributedCastPackets: number
  readonly initialQuestWords: readonly number[] | null
  readonly quest: TraceQuestEvidence
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || (hex.length & 1) !== 0) return null
  const out = new Uint8Array(hex.length >>> 1)
  for (let i = 0; i < out.length; i++) {
    const byte = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
    if (Number.isNaN(byte)) return null
    out[i] = byte
  }
  return out
}

function readU16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8)) & 0xffff
}

function readI16LE(bytes: Uint8Array, offset: number): number {
  const u = readU16LE(bytes, offset)
  return (u & 0x8000) !== 0 ? u - 0x10000 : u
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  )
}

/**
 * Decode `C2S 0x3C` (`SelectSkill`, 9B) per `D2Game.dll:0x6FCEF480` (`c2s-packet-113c.ts:1935-1938`):
 * `rawField = u32LE @+1`, `bLeft = rawField >>> 31`, `skillId = rawField & 0x7FFFFFFF`, `itemGuid = u32LE @+5`.
 */
export function parseC2S3CSelectSkillHex(hex: string): ParsedSelectSkill3C | null {
  const bytes = hexToBytes(hex)
  if (bytes === null || bytes.length !== 9 || bytes[0] !== 0x3c) return null
  const rawField = readU32LE(bytes, 1)
  const itemGuid = readU32LE(bytes, 5)
  const bLeft = rawField >>> 31
  const skillId = (rawField & 0x7fffffff) >>> 0
  return {
    hand: bLeft !== 0 ? 'left' : 'right',
    skillId,
    itemGuid,
  }
}

/** Decode `S2C 0x23` (`AssignSkill`, 13B, `D2Client.dll:0x6FB5C780`). */
export function parseS2C23AssignSkillHex(hex: string): ParsedAssignSkill23 | null {
  const bytes = hexToBytes(hex)
  if (bytes === null || bytes.length < 13 || bytes[0] !== 0x23) return null
  const unitType = bytes[1]!
  const unitId = readU32LE(bytes, 2)
  const handByte = bytes[6]!
  const skillId = readU16LE(bytes, 7)
  const itemId = readU32LE(bytes, 9)
  return {
    unitType,
    unitId,
    hand: handByte === 0 ? 'right' : 'left',
    skillId,
    itemId,
  }
}

/** Decode `S2C 0x28` (`QuestInfo`, 103B: 48 × u16LE player quest words at bytes `7..102`). */
export function parseS2C28QuestInfoHex(hex: string, frame: number): ParsedQuestWordsSnapshot | null {
  const bytes = hexToBytes(hex)
  if (bytes === null || bytes.length < 103 || bytes[0] !== 0x28) return null
  const words: number[] = []
  for (let w = 0; w < 48; w++) {
    words.push(readU16LE(bytes, 7 + w * 2))
  }
  return { frame, source: 0x28, words }
}

/** Decode `S2C 0x29` (`GameQuestLog`, 97B: 48 × u16LE game quest words at bytes `1..96`). */
export function parseS2C29GameQuestLogHex(hex: string, frame: number): ParsedQuestWordsSnapshot | null {
  const bytes = hexToBytes(hex)
  if (bytes === null || bytes.length < 97 || bytes[0] !== 0x29) return null
  const words: number[] = []
  for (let w = 0; w < 48; w++) {
    words.push(readU16LE(bytes, 1 + w * 2))
  }
  return { frame, source: 0x29, words }
}

/** Decode `S2C 0x5D` (`QuestStatus`, 6B: `(questId, alertFlags, filterStatus, i16LE extra)`). */
export function parseS2C5DQuestStatusHex(hex: string, frame: number): ParsedQuestStatus5D | null {
  const bytes = hexToBytes(hex)
  if (bytes === null || bytes.length < 6 || bytes[0] !== 0x5d) return null
  return {
    frame,
    questId: bytes[1]!,
    alertFlags: bytes[2]!,
    filterStatus: bytes[3]!,
    extra: readI16LE(bytes, 4),
  }
}

/** Decode `S2C 0x50` (`QuestItemState`, 15B: `u16LE questId @+1` + 6 × `u16LE` words `@+3..+14`). */
export function parseS2C50QuestItemStateHex(hex: string, frame: number): ParsedQuestItemState50 | null {
  const bytes = hexToBytes(hex)
  if (bytes === null || bytes.length < 15 || bytes[0] !== 0x50) return null
  const questId = readU16LE(bytes, 1)
  const words: number[] = []
  for (let i = 0; i < 6; i++) {
    words.push(readU16LE(bytes, 3 + i * 2))
  }
  return { frame, questId, words }
}

/** Decode `S2C 0x52` (`QuestHistory`, 42B: 41 × `u8` status bytes `@+1..+41`). */
export function parseS2C52QuestHistoryHex(hex: string, frame: number): ParsedQuestHistory52 | null {
  const bytes = hexToBytes(hex)
  if (bytes === null || bytes.length < 42 || bytes[0] !== 0x52) return null
  const statusBytes: number[] = []
  for (let i = 0; i < 41; i++) {
    statusBytes.push(bytes[1 + i]!)
  }
  return { frame, statusBytes }
}

/** Decode `S2C 0x61` (`CanGoToAct`, 2B: `u8 act @+1`). */
export function parseS2C61CanGoToActHex(hex: string, frame: number): ParsedCanGoToAct61 | null {
  const bytes = hexToBytes(hex)
  if (bytes === null || bytes.length < 2 || bytes[0] !== 0x61) return null
  return { frame, act: bytes[1]! }
}

/** Decode `S2C 0x89` (`SpecialQuestEvent`, 2B: `u8 specialEventId @+1`). */
export function parseS2C89SpecialQuestEventHex(
  hex: string,
  frame: number,
): ParsedSpecialQuestEvent89 | null {
  const bytes = hexToBytes(hex)
  if (bytes === null || bytes.length < 2 || bytes[0] !== 0x89) return null
  return { frame, specialEventId: bytes[1]! }
}

/** Decode `S2C 0x03` (`LoadAct`, 12B: `u8 act @+1, u32LE mapSeed @+2, u16LE areaId @+6, u32LE objectSeed @+8`). */
export function parseS2C03LoadActHex(hex: string, frame: number): ParsedLoadAct03 | null {
  const bytes = hexToBytes(hex)
  if (bytes === null || bytes.length < 12 || bytes[0] !== 0x03) return null
  return {
    frame,
    act: bytes[1]!,
    mapSeed: readU32LE(bytes, 2),
    areaId: readU16LE(bytes, 6),
    objectSeed: readU32LE(bytes, 8),
  }
}

function sortNumsAsc(values: Iterable<number>): number[] {
  return [...values].sort((a, b) => a - b)
}

function extractInEntry(entry: unknown): { readonly rc: number; readonly hex: string } | null {
  if (Array.isArray(entry) && entry.length >= 2) {
    const rc = entry[0]
    const hex = entry[1]
    if (typeof rc === 'number' && typeof hex === 'string') {
      return { rc, hex }
    }
    return null
  }
  if (typeof entry === 'object' && entry !== null) {
    const rec = entry as Record<string, unknown>
    if (typeof rec.rc === 'number' && typeof rec.hex === 'string') {
      return { rc: rec.rc, hex: rec.hex }
    }
  }
  return null
}

/**
 * Extract raw F3+ DLL-trace evidence (levels, monster class IDs, skill selections/casts, and S2C
 * quest packets) from an uncompressed `d2oracle/1` NDJSON trace string.
 */
export function extractTraceEvidence(
  ndjsonText: string,
  recordingName: string,
  initial?: TraceInitialState,
): TraceRecordingEvidence {
  const levelSet = new Set<number>()
  const monsterSet = new Set<number>()
  const selectedSkillSet = new Set<number>()
  const castSkillSet = new Set<number>()

  const questWords28: ParsedQuestWordsSnapshot[] = []
  const questWords29: ParsedQuestWordsSnapshot[] = []
  const questStatus5D: ParsedQuestStatus5D[] = []
  const questItemState50: ParsedQuestItemState50[] = []
  const questHistory52: ParsedQuestHistory52[] = []
  const canGoToAct61: ParsedCanGoToAct61[] = []
  const specialQuestEvent89: ParsedSpecialQuestEvent89[] = []
  const loadAct03: ParsedLoadAct03[] = []

  let activeLeftSkill: number | null =
    initial?.initialLeftSkill !== undefined ? initial.initialLeftSkill : null
  let activeRightSkill: number | null =
    initial?.initialRightSkill !== undefined ? initial.initialRightSkill : null

  let framesScanned = 0
  let totalSelectSkillPackets = 0
  let totalCastSkillPackets = 0
  let unattributedCastPackets = 0
  let sawAct1LevelBeforeAct2 = false
  let act2ArrivalTransition = false
  let firstAct2ArrivalFrame: number | null = null

  const lines = ndjsonText.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim()
    if (line.length === 0) continue
    const row = JSON.parse(line) as {
      readonly schema?: unknown
      readonly frame?: unknown
      readonly t0?: unknown
      readonly t1?: unknown
      readonly in?: unknown
      readonly s2c?: unknown
    }
    if (row.schema !== undefined) continue
    if (typeof row.frame !== 'number' || !Number.isInteger(row.frame)) continue
    const frame = row.frame
    if (frame < PARITY_METRICS_FIRST_FRAME) continue

    framesScanned += 1

    // 1. Levels from player rows (`t0[7]`)
    if (Array.isArray(row.t0)) {
      for (const playerRow of row.t0) {
        if (!Array.isArray(playerRow) || playerRow.length <= 7) continue
        const areaId = playerRow[7]
        if (typeof areaId === 'number' && Number.isInteger(areaId) && areaId >= 1) {
          levelSet.add(areaId)
          if (areaId >= ACT1_NORMAL_MIN_LEVEL_ID && areaId <= ACT1_NORMAL_MAX_LEVEL_ID) {
            sawAct1LevelBeforeAct2 = true
          } else if (areaId === ACT2_TOWN_LEVEL_ID && sawAct1LevelBeforeAct2) {
            act2ArrivalTransition = true
            if (firstAct2ArrivalFrame === null) firstAct2ArrivalFrame = frame
          }
        }
      }
    }

    // 2. Monster class IDs from `t1[1]` (NPC filtering applied at aggregation against MonStats.txt)
    if (Array.isArray(row.t1)) {
      for (const monRow of row.t1) {
        if (!Array.isArray(monRow) || monRow.length <= 1) continue
        const classId = monRow[1]
        if (typeof classId === 'number' && Number.isInteger(classId) && classId >= 0) {
          monsterSet.add(classId)
        }
      }
    }

    // 3. C2S skill selections (`0x3C`) and casts (`0x05..0x0A`, `0x0C..0x11`) with `rc === 0`
    //    `d2oracle.c` dispatches `in` in `on_pre_frame` before S2C packets are logged for this frame.
    if (Array.isArray(row.in)) {
      for (const rawIn of row.in) {
        const parsedIn = extractInEntry(rawIn)
        if (parsedIn === null || parsedIn.rc !== 0) continue
        if (parsedIn.hex.length < 2) continue
        const op = Number.parseInt(parsedIn.hex.slice(0, 2), 16)
        if (Number.isNaN(op)) continue

        if (op === 0x3c) {
          const sel = parseC2S3CSelectSkillHex(parsedIn.hex)
          if (sel !== null) {
            totalSelectSkillPackets += 1
            selectedSkillSet.add(sel.skillId)
            if (sel.hand === 'left') {
              activeLeftSkill = sel.skillId
            } else {
              activeRightSkill = sel.skillId
            }
          }
        } else if (LEFT_SKILL_CAST_OPCODES.has(op)) {
          totalCastSkillPackets += 1
          if (activeLeftSkill !== null) {
            castSkillSet.add(activeLeftSkill)
          } else {
            unattributedCastPackets += 1
          }
        } else if (RIGHT_SKILL_CAST_OPCODES.has(op)) {
          totalCastSkillPackets += 1
          if (activeRightSkill !== null) {
            castSkillSet.add(activeRightSkill)
          } else {
            unattributedCastPackets += 1
          }
        }
      }
    }

    // 4. S2C quest packets + S2C `0x23` (`AssignSkill`) hand tracker + `0x03` (`LoadAct`)
    if (Array.isArray(row.s2c)) {
      for (const rawHex of row.s2c) {
        if (typeof rawHex !== 'string' || rawHex.length < 2) continue
        const op = Number.parseInt(rawHex.slice(0, 2), 16)
        if (Number.isNaN(op)) continue

        if (op === 0x23) {
          const assign = parseS2C23AssignSkillHex(rawHex)
          if (assign !== null && assign.unitType === 0) {
            if (assign.hand === 'left') activeLeftSkill = assign.skillId
            else activeRightSkill = assign.skillId
          }
        } else if (op === 0x28) {
          const snap = parseS2C28QuestInfoHex(rawHex, frame)
          if (snap !== null) questWords28.push(snap)
        } else if (op === 0x29) {
          const snap = parseS2C29GameQuestLogHex(rawHex, frame)
          if (snap !== null) questWords29.push(snap)
        } else if (op === 0x5d) {
          const qs = parseS2C5DQuestStatusHex(rawHex, frame)
          if (qs !== null) questStatus5D.push(qs)
        } else if (op === 0x50) {
          const qi = parseS2C50QuestItemStateHex(rawHex, frame)
          if (qi !== null) questItemState50.push(qi)
        } else if (op === 0x52) {
          const qh = parseS2C52QuestHistoryHex(rawHex, frame)
          if (qh !== null) questHistory52.push(qh)
        } else if (op === 0x61) {
          const cg = parseS2C61CanGoToActHex(rawHex, frame)
          if (cg !== null) canGoToAct61.push(cg)
        } else if (op === 0x89) {
          const se = parseS2C89SpecialQuestEventHex(rawHex, frame)
          if (se !== null) specialQuestEvent89.push(se)
        } else if (op === 0x03) {
          const la = parseS2C03LoadActHex(rawHex, frame)
          if (la !== null) {
            loadAct03.push(la)
            if (la.act === 1 && la.areaId === ACT2_TOWN_LEVEL_ID) {
              act2ArrivalTransition = true
              if (firstAct2ArrivalFrame === null) firstAct2ArrivalFrame = frame
            }
          }
        }
      }
    }
  }

  return {
    recordingName,
    framesScanned,
    levelIds: sortNumsAsc(levelSet),
    rawMonsterClassIds: sortNumsAsc(monsterSet),
    selectedSkillIds: sortNumsAsc(selectedSkillSet),
    castSkillIds: sortNumsAsc(castSkillSet),
    totalSelectSkillPackets,
    totalCastSkillPackets,
    unattributedCastPackets,
    initialQuestWords:
      initial?.initialQuestWords !== undefined && initial.initialQuestWords !== null
        ? [...initial.initialQuestWords]
        : null,
    quest: {
      questWords28,
      questWords29,
      questStatus5D,
      questItemState50,
      questHistory52,
      canGoToAct61,
      specialQuestEvent89,
      loadAct03,
      act2ArrivalTransition,
      firstAct2ArrivalFrame,
    },
  }
}

/**
 * Load initial `.d2s` quest words and active left/right skills from `<dir>/<name>.d2play.json`
 * when present. Fails loudly if a present `.d2play.json` is corrupt.
 */
export function loadInitialStateFromBundle(dir: string, name: string): TraceInitialState {
  const bundlePath = join(dir, `${name}.d2play.json`)
  if (!existsSync(bundlePath)) {
    return {}
  }
  const parsed = JSON.parse(readFileSync(bundlePath, 'utf8')) as {
    readonly d2sBase64?: unknown
    readonly scenario?: { readonly difficulty?: unknown }
  }
  if (typeof parsed.d2sBase64 !== 'string' || parsed.d2sBase64.length === 0) {
    throw new Error(`Recording bundle ${bundlePath} is missing d2sBase64`)
  }
  const d2sBytes = new Uint8Array(Buffer.from(parsed.d2sBase64, 'base64'))
  const save = readD2sSave113c(d2sBytes)
  const diffRaw = parsed.scenario?.difficulty
  const diff = diffRaw === 1 || diffRaw === 2 ? diffRaw : 0
  const questWords = Array.from(save.quests[diff]!)
  const activeWep = save.activeWeapon === 1 ? 1 : 0
  const initialLeftSkill =
    activeWep === 1 ? save.leftRightSkills[2] : save.leftRightSkills[0]
  const initialRightSkill =
    activeWep === 1 ? save.leftRightSkills[3] : save.leftRightSkills[1]
  return {
    initialQuestWords: questWords,
    initialLeftSkill: Number.isInteger(initialLeftSkill) ? initialLeftSkill : null,
    initialRightSkill: Number.isInteger(initialRightSkill) ? initialRightSkill : null,
  }
}

// ============================================================================
// Quest Milestone & Full-Chain Evaluation (Option A — S2C Packet Evidence)
// ============================================================================

export type QuestMilestoneEvidenceKind =
  | 'word-bitmask'
  | 'word-bitmask+decode-proof'
  | 'word-bitmask+act2-arrival'
  | 'act2-arrival'

export interface QuestMilestoneVerification {
  readonly milestoneId: string
  readonly questCode: string
  readonly questWordIndex: number
  readonly requiredBitsMask: number
  readonly description: string
  readonly verified: boolean
  readonly verifiedByRecordings: readonly string[]
  readonly evidenceKinds: readonly QuestMilestoneEvidenceKind[]
}

export interface QuestChainVerification {
  readonly questCode: string
  readonly goal: string
  readonly title: string
  readonly totalMilestones: number
  readonly verifiedMilestones: number
  readonly fullyVerified: boolean
  readonly milestones: readonly QuestMilestoneVerification[]
}

export interface CatalogQuestChainDef {
  readonly questCode: string
  readonly goal: string
  readonly title: string
  readonly milestones: readonly Act1QuestMilestoneExpectation[]
}

const QUEST_GOAL_TO_CODE: ReadonlyMap<string, string> = new Map([
  ['quest-a1q1-den-of-evil', 'A1Q1'],
  ['quest-a1q2-blood-raven', 'A1Q2'],
  ['quest-a1q3-search-for-cain', 'A1Q3'],
  ['quest-a1q4-forgotten-tower', 'A1Q4'],
  ['quest-a1q5-tools-of-the-trade', 'A1Q5'],
  ['quest-a1q6-andariel-and-act2', 'A1Q6'],
])

/** Session-only quest record bits (bits 13..14) cleared on `.d2s` save by `D2Common:0x6FD7D140`. */
const QUEST_SESSION_BITS_MASK = 0x6000
/** Persistent quest reward-granted / completion bit (`QFLAG_REWARDGRANTED`). */
const QUEST_REWARD_GRANTED_BIT = 0x0001

/**
 * Groups all Act 1 quest cells by `questCode` (`A1Q1`..`A1Q6`) and deduplicates milestones by
 * `milestoneId`, so splitting a quest across multiple catalog cells preserves `act1QuestDenominator === 6`
 * without emitting duplicate quest chain rows.
 */
export function extractCatalogQuestChains(
  catalog: Act1CatalogDocument,
): readonly CatalogQuestChainDef[] {
  const byCode = new Map<
    string,
    {
      readonly questCode: string
      readonly goal: string
      readonly titles: string[]
      readonly seenMilestoneIds: Set<string>
      readonly milestones: Act1QuestMilestoneExpectation[]
    }
  >()
  for (const cell of catalog.cells) {
    const code = QUEST_GOAL_TO_CODE.get(cell.goal)
    if (code === undefined) continue
    let bucket = byCode.get(code)
    if (bucket === undefined) {
      bucket = {
        questCode: code,
        goal: cell.goal,
        titles: [cell.title],
        seenMilestoneIds: new Set<string>(),
        milestones: [],
      }
      byCode.set(code, bucket)
    } else if (!bucket.titles.includes(cell.title)) {
      bucket.titles.push(cell.title)
    }
    for (const ms of cell.expectedQuestMilestones) {
      if (!bucket.seenMilestoneIds.has(ms.milestoneId)) {
        bucket.seenMilestoneIds.add(ms.milestoneId)
        bucket.milestones.push(ms)
      }
    }
  }
  const chains: CatalogQuestChainDef[] = [...byCode.values()].map((b) => ({
    questCode: b.questCode,
    goal: b.goal,
    title: b.titles.join(' + '),
    milestones: b.milestones,
  }))
  chains.sort((a, b) => (a.questCode < b.questCode ? -1 : a.questCode > b.questCode ? 1 : 0))
  return chains
}

/**
 * Returns `true` when `initWords[questWordIndex]` already marks the quest/milestone as completed
 * prior to frame 3, accounting for `D2Common:0x6FD7D140` clearing session bits 13–14 (`0x6000`)
 * when serializing `.d2s` saves (leaving persistent `0x0001` `QFLAG_REWARDGRANTED` or `0x8002`
 * `QFLAG_COMPLETEDBEFORE | QFLAG_REWARDPENDING`, whereas catalog masks include bit 13 e.g.
 * `0x2001` / `0x2002`).
 */
export function isPreCompletedInInitialSave(
  initWords: readonly number[] | null,
  questWordIndex: number,
  requiredBitsMask: number,
): boolean {
  if (initWords === null) return false
  const initVal = initWords[questWordIndex] ?? 0
  if ((initVal & QUEST_REWARD_GRANTED_BIT) !== 0) {
    return true
  }
  const stripped = requiredBitsMask & ~QUEST_SESSION_BITS_MASK
  const persistentMask = stripped !== 0 ? stripped : requiredBitsMask
  return (initVal & persistentMask) === persistentMask
}

function hasBitmaskTransitionInSnapshots(
  snapshots: readonly ParsedQuestWordsSnapshot[],
  questWordIndex: number,
  requiredBitsMask: number,
): boolean {
  let sawUnset = false
  for (const snap of snapshots) {
    const val = snap.words[questWordIndex] ?? 0
    if ((val & requiredBitsMask) === requiredBitsMask) {
      if (sawUnset) return true
    } else {
      sawUnset = true
    }
  }
  return false
}

/**
 * Checks whether a single zero-divergence trace proves a bitmask transition `(word[w] & mask) === mask`
 * from a pre-completion state (either `.d2s` initial quest words lacking `mask` after accounting
 * for `D2Common:0x6FD7D140` session-bit normalization, or an earlier F3+ `0x28` / `0x29` snapshot
 * of the same packet stream lacking `mask` followed by a later snapshot holding `mask` — keeping
 * `0x28` player and `0x29` game streams strictly separate so a fresh game `0x29 = 0` cannot mask a
 * pre-completed save's `0x28`).
 */
function hasQuestWordBitmaskTransition(
  trace: TraceRecordingEvidence,
  questWordIndex: number,
  requiredBitsMask: number,
): boolean {
  const snaps28 = trace.quest.questWords28
  const snaps29 = trace.quest.questWords29
  if (snaps28.length === 0 && snaps29.length === 0) return false

  const initWords = trace.initialQuestWords
  if (initWords !== null) {
    // Pre-completed in save (including D2Common:0x6FD7D140-normalized 0x0001 / 0x8002):
    // merely echoing or re-stamping the quest word in 0x28/0x29 is NOT active verification.
    if (isPreCompletedInInitialSave(initWords, questWordIndex, requiredBitsMask)) {
      return false
    }
    for (const snap of snaps28) {
      if (((snap.words[questWordIndex] ?? 0) & requiredBitsMask) === requiredBitsMask) {
        return true
      }
    }
    for (const snap of snaps29) {
      if (((snap.words[questWordIndex] ?? 0) & requiredBitsMask) === requiredBitsMask) {
        return true
      }
    }
    return false
  }

  // Standalone trace without `.d2s` baseline: require an explicit unset -> set transition within
  // the `0x28` player stream itself or within the `0x29` game stream itself.
  return (
    hasBitmaskTransitionInSnapshots(snaps28, questWordIndex, requiredBitsMask) ||
    hasBitmaskTransitionInSnapshots(snaps29, questWordIndex, requiredBitsMask)
  )
}

/**
 * Reviewer `#2056` distinctness proof for `a1q3-akara-decode-scroll`:
 * Picking up `'bks '` already sets `word[4] bit 3 (0x0008)`. Decoding `'bks '` -> `'bkd '` at
 * Akara (`0x6FC86CE0` scroll `0x70`) advances `pQuest+0x0b` to `3` (`S2C 0x52` byte `1+4` >= 3 or
 * `S2C 0x5D` `questId=4, filterStatus>=3`), enables `S2C 0x50` with `questId=4` (Cairn Stone order),
 * and enables Cairn Stones activation (`word[4] & 0x0010`).
 */
function hasA1Q3ScrollDecodeDistinctProof(trace: TraceRecordingEvidence): boolean {
  for (const p50 of trace.quest.questItemState50) {
    if (p50.questId === 4) return true
  }
  for (const p52 of trace.quest.questHistory52) {
    const st = p52.statusBytes[4] ?? 0
    if (st >= 3 && st !== 0x0c) return true
  }
  for (const p5d of trace.quest.questStatus5D) {
    if (p5d.questId === 4 && p5d.filterStatus >= 3 && p5d.filterStatus !== 0x0c) {
      return true
    }
  }
  if (hasQuestWordBitmaskTransition(trace, 4, 0x0010)) {
    return true
  }
  return false
}

/**
 * Evaluate whether a single zero-divergence trace satisfies a catalog quest milestone.
 * Returns the evidence kind when verified, or `null` when not proven.
 */
export function evaluateMilestoneOnTrace(
  trace: TraceRecordingEvidence,
  milestone: Act1QuestMilestoneExpectation,
): QuestMilestoneEvidenceKind | null {
  const { milestoneId, questWordIndex, requiredBitsMask } = milestone

  // Special case 1: A1Q3 milestone 2 (`a1q3-akara-decode-scroll`) shares bit 3 (0x0008) with
  // milestone 1 (`a1q3-inifuss-scroll`), so require distinct post-decode DLL-trace proof.
  if (milestoneId === 'a1q3-akara-decode-scroll') {
    const hasWordBit = hasQuestWordBitmaskTransition(trace, questWordIndex, requiredBitsMask)
    if (hasWordBit && hasA1Q3ScrollDecodeDistinctProof(trace)) {
      return 'word-bitmask+decode-proof'
    }
    return null
  }

  // Special case 2: A1Q6 Act 2 arrival (`questWordIndex === 7`, `a1q6-warriv-travel-act2`)
  // recognizes both `word[7] & requiredBitsMask` transition and Act 2 arrival (`t0[7] === 40` / `0x03`),
  // while still rejecting pre-completed `.d2s` saves (including `D2Common:0x6FD7D140`-normalized
  // `word[7] = 0x0001`) and standalone traces whose initial `0x28` already has bit 0 set prior to arrival.
  if (questWordIndex === 7) {
    if (isPreCompletedInInitialSave(trace.initialQuestWords, questWordIndex, requiredBitsMask)) {
      return null
    }
    if (trace.initialQuestWords === null && trace.quest.questWords28.length > 0) {
      const first28 = trace.quest.questWords28[0]!
      const firstWord7 = first28.words[questWordIndex] ?? 0
      if ((firstWord7 & QUEST_REWARD_GRANTED_BIT) !== 0) {
        const arrivalFrame = trace.quest.firstAct2ArrivalFrame
        const emittedBeforeArrival = arrivalFrame === null || first28.frame < arrivalFrame
        const missingSessionBit13 = (firstWord7 & 0x2000) === 0
        if (emittedBeforeArrival || missingSessionBit13) {
          return null
        }
      }
    }
    const hasWordBit = hasQuestWordBitmaskTransition(trace, questWordIndex, requiredBitsMask)
    const hasAct2Arrival = trace.quest.act2ArrivalTransition
    if (hasWordBit && hasAct2Arrival) return 'word-bitmask+act2-arrival'
    if (hasWordBit) return 'word-bitmask'
    if (hasAct2Arrival) return 'act2-arrival'
    return null
  }

  if (hasQuestWordBitmaskTransition(trace, questWordIndex, requiredBitsMask)) {
    return 'word-bitmask'
  }
  return null
}

// ============================================================================
// Tier 1 / Tier 2 / Tier 3 Aggregated Metrics Types
// ============================================================================

export interface RecordingParityTier {
  readonly totalRecordings: number
  readonly zeroDivergenceCount: number
  readonly divergedCount: number
  readonly blockedCount: number
  readonly recordingZeroDivergencePct: number | null
  readonly framesCompared: number
  readonly matchingFrames: number
  readonly frameMatchPct: number | null
}

export interface GroupCatalogStatus {
  readonly group: Act1GroupId
  readonly totalCells: number
  readonly zeroDivergenceCells: number
  readonly divergedCells: number
  readonly blockedCells: number
  readonly unrunCells: number
}

export interface BotCatalogProgress {
  readonly totalCells: number
  readonly zeroDivergenceCells: number
  readonly divergedCells: number
  readonly blockedCells: number
  readonly unrunCells: number
  readonly catalogZeroDivergencePct: number
  readonly byGroup: readonly GroupCatalogStatus[]
  readonly extraBotRecordingsOutsideCatalog: readonly string[]
}

export interface LevelCoverageMetrics {
  readonly observedAllIds: readonly number[]
  readonly act1NormalCoveredIds: readonly number[]
  readonly act1NormalCoveredCount: number
  readonly act1NormalDenominator: number
  readonly act1NormalPct: number
  readonly act1NormalMissingIds: readonly number[]
  readonly globalCoveredIds: readonly number[]
  readonly globalCoveredCount: number
  readonly globalDenominator: number
  readonly globalPct: number
  readonly excludedCowLevelObserved: boolean
  readonly act2TownObserved: boolean
}

export interface MonsterCoverageMetrics {
  readonly act1LevelsTxtCoveredIds: readonly number[]
  readonly act1LevelsTxtCoveredCount: number
  readonly act1LevelsTxtDenominator: number
  readonly act1LevelsTxtPct: number
  readonly act1LevelsTxtMissingIds: readonly number[]
  readonly act1PresetBossCoveredIds: readonly number[]
  readonly act1PresetBossCoveredCount: number
  readonly act1PresetBossDenominator: number
  readonly act1PresetBossPct: number
  readonly act1PresetBossMissingIds: readonly number[]
  readonly act1CombinedHostileCoveredIds: readonly number[]
  readonly act1CombinedHostileCoveredCount: number
  readonly act1CombinedHostileDenominator: number
  readonly act1CombinedHostilePct: number
  readonly globalEnabledNonNpcCoveredIds: readonly number[]
  readonly globalEnabledNonNpcCoveredCount: number
  readonly globalEnabledNonNpcDenominator: number
  readonly globalEnabledNonNpcPct: number
  readonly globalEnabledTotalRows: number
  readonly globalNpcRowsExcluded: number
  readonly globalMonStatsTotalRows: number
  readonly excludedNpcIdsObserved: readonly number[]
}

export interface SkillCoverageMetrics {
  readonly selectedAllIds: readonly number[]
  readonly selectedClassicIds: readonly number[]
  readonly selectedLodIds: readonly number[]
  readonly selectedClassicCount: number
  readonly classicDenominator: number
  readonly selectedClassicPct: number
  readonly selectedLodCount: number
  readonly lodDenominator: number
  readonly selectedLodPct: number
  readonly selectedAllCount: number
  readonly totalSkillsTxtDenominator: number
  readonly castAllIds: readonly number[]
  readonly castClassicIds: readonly number[]
  readonly castLodIds: readonly number[]
  readonly castClassicCount: number
  readonly castClassicPct: number
  readonly castLodCount: number
  readonly castLodPct: number
  readonly castAllCount: number
  readonly totalSelectPackets: number
  readonly totalCastPackets: number
  readonly unattributedCastPackets: number
  readonly selectedByClass: Readonly<Record<string, number>>
  readonly castByClass: Readonly<Record<string, number>>
}

export interface QuestS2CPacketCounts {
  readonly pkt28QuestInfo: number
  readonly pkt29GameQuestLog: number
  readonly pkt5DQuestStatus: number
  readonly pkt50QuestItemState: number
  readonly pkt52QuestHistory: number
  readonly pkt61CanGoToAct: number
  readonly pkt89SpecialQuestEvent: number
  readonly pkt03LoadAct: number
}

export interface QuestCoverageMetrics {
  readonly verifiedFullQuestsCount: number
  readonly act1QuestDenominator: number
  readonly act1QuestPct: number
  readonly globalQuestDenominator: number
  readonly globalQuestPct: number
  readonly verifiedMilestonesCount: number
  readonly act1MilestoneDenominator: number
  readonly act1MilestonePct: number
  readonly chains: readonly QuestChainVerification[]
  readonly s2cPacketCounts: QuestS2CPacketCounts
}

export interface ContentCoverageSlice {
  readonly verifiedRecordingCount: number
  readonly verifiedRecordingNames: readonly string[]
  readonly levels: LevelCoverageMetrics
  readonly monsters: MonsterCoverageMetrics
  readonly skills: SkillCoverageMetrics
  readonly quests: QuestCoverageMetrics
}

export interface DivergedSupplementalSlice {
  readonly divergedRecordingCount: number
  readonly divergedRecordingNames: readonly string[]
  readonly act1LevelIdsObserved: readonly number[]
  readonly act1HostileMonsterIdsObserved: readonly number[]
  readonly selectedSkillIdsObserved: readonly number[]
  readonly castSkillIdsObserved: readonly number[]
}

export interface DllFunctionCoverageTier {
  readonly d2CommonExecuted: number
  readonly d2CommonTotal: number
  readonly d2CommonPct: number
  readonly d2CommonRegisteredUnreached: number
  readonly d2GameExecuted: number
  readonly d2GameTotal: number
  readonly d2GamePct: number
  readonly d2GameRegisteredUnreached: number
  readonly combinedExecuted: number
  readonly combinedTotal: number
  readonly combinedPct: number
  readonly floorExecuted: number
  readonly floorPct: number
  readonly floorPassed: boolean
}

export interface ParityMetricsReport {
  readonly schemaVersion: 1
  readonly tier1: {
    readonly manual: RecordingParityTier
    readonly bot: RecordingParityTier
    readonly combined: RecordingParityTier
    readonly botCatalog: BotCatalogProgress
  }
  readonly tier2: {
    readonly manual: ContentCoverageSlice
    readonly bot: ContentCoverageSlice
    readonly combined: ContentCoverageSlice
    readonly divergedSupplemental: DivergedSupplementalSlice
  }
  readonly tier3: DllFunctionCoverageTier
}

export interface ComputeParityMetricsOptions {
  readonly manualDir?: string
  readonly botDir?: string
  readonly catalogPath?: string
  readonly mpqDir?: string
  readonly extractedData?: Act1ExtractedCatalogData
  readonly catalog?: Act1CatalogDocument
  /** Optional override for Tier 3 DLL function coverage (used by unit tests). */
  readonly dllCoverageOverride?: DllFunctionCoverageTier
}

function roundPct(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0
  return Math.round((numerator * 10000) / denominator) / 100
}

export function isVerifiedZeroDivergenceEntry(entry: PlayRecordingManifestEntry): boolean {
  return (
    entry.outcome !== 'blocked' &&
    entry.dllFirstDivergence === null &&
    entry.dllFirstStateDivergence === null
  )
}

function computeRecordingParityTier(
  recordings: readonly PlayRecordingManifestEntry[],
): RecordingParityTier {
  let zeroDivergenceCount = 0
  let divergedCount = 0
  let blockedCount = 0
  let framesCompared = 0
  let matchingFrames = 0

  for (const entry of recordings) {
    if (entry.outcome === 'blocked') {
      blockedCount += 1
      continue
    }
    framesCompared += entry.dllFramesCompared
    matchingFrames += entry.dllMatchingFrames
    if (isVerifiedZeroDivergenceEntry(entry)) {
      zeroDivergenceCount += 1
    } else {
      divergedCount += 1
    }
  }

  const totalRecordings = recordings.length
  return {
    totalRecordings,
    zeroDivergenceCount,
    divergedCount,
    blockedCount,
    recordingZeroDivergencePct:
      totalRecordings > 0 ? roundPct(zeroDivergenceCount, totalRecordings) : null,
    framesCompared,
    matchingFrames,
    frameMatchPct: framesCompared > 0 ? roundPct(matchingFrames, framesCompared) : null,
  }
}

function computeBotCatalogProgress(
  botManifest: PlayRecordingManifest,
  catalog: Act1CatalogDocument,
): BotCatalogProgress {
  const byCellId = new Map<string, PlayRecordingManifestEntry>()
  const catalogCellIds = new Set<string>(catalog.cells.map((c) => c.cellId))
  const extraBotRecordingsOutsideCatalog: string[] = []

  for (const entry of botManifest.recordings) {
    const key = entry.cellId ?? entry.name
    byCellId.set(key, entry)
    if (!catalogCellIds.has(key)) {
      extraBotRecordingsOutsideCatalog.push(entry.name)
    }
  }
  extraBotRecordingsOutsideCatalog.sort()

  const groupBuckets = new Map<Act1GroupId, Act1CatalogCell[]>()
  for (const g of ACT1_GROUP_IDS) {
    groupBuckets.set(g, [])
  }
  for (const cell of catalog.cells) {
    groupBuckets.get(cell.group)!.push(cell)
  }

  let zeroDivergenceCells = 0
  let divergedCells = 0
  let blockedCells = 0
  let unrunCells = 0
  const byGroup: GroupCatalogStatus[] = []

  for (const group of ACT1_GROUP_IDS) {
    const cells = groupBuckets.get(group)!
    let gZero = 0
    let gDiv = 0
    let gBlocked = 0
    let gUnrun = 0
    for (const cell of cells) {
      const entry = byCellId.get(cell.cellId)
      if (entry === undefined) {
        gUnrun += 1
      } else if (entry.outcome === 'blocked') {
        gBlocked += 1
      } else if (isVerifiedZeroDivergenceEntry(entry)) {
        gZero += 1
      } else {
        gDiv += 1
      }
    }
    zeroDivergenceCells += gZero
    divergedCells += gDiv
    blockedCells += gBlocked
    unrunCells += gUnrun
    byGroup.push({
      group,
      totalCells: cells.length,
      zeroDivergenceCells: gZero,
      divergedCells: gDiv,
      blockedCells: gBlocked,
      unrunCells: gUnrun,
    })
  }

  return {
    totalCells: catalog.cells.length,
    zeroDivergenceCells,
    divergedCells,
    blockedCells,
    unrunCells,
    catalogZeroDivergencePct: roundPct(zeroDivergenceCells, catalog.cells.length),
    byGroup,
    extraBotRecordingsOutsideCatalog,
  }
}

function loadTraceEvidenceForEntry(
  dir: string,
  entry: PlayRecordingManifestEntry,
): TraceRecordingEvidence {
  const tracePath = join(dir, `${entry.name}.dll-trace.ndjson.gz`)
  if (!existsSync(tracePath)) {
    throw new Error(`Missing real-DLL trace for non-blocked recording "${entry.name}": ${tracePath}`)
  }
  const ndjsonText = gunzipSync(readFileSync(tracePath)).toString('utf8')
  const initial = loadInitialStateFromBundle(dir, entry.name)
  return extractTraceEvidence(ndjsonText, entry.name, initial)
}

function aggregateContentCoverage(
  traces: readonly TraceRecordingEvidence[],
  extracted: Act1ExtractedCatalogData,
  questChains: readonly CatalogQuestChainDef[],
): ContentCoverageSlice {
  const allLevels = new Set<number>()
  const allRawMonsters = new Set<number>()
  const selectedAllSkills = new Set<number>()
  const castAllSkills = new Set<number>()

  let totalSelectPackets = 0
  let totalCastPackets = 0
  let unattributedCastPackets = 0

  let pkt28QuestInfo = 0
  let pkt29GameQuestLog = 0
  let pkt5DQuestStatus = 0
  let pkt50QuestItemState = 0
  let pkt52QuestHistory = 0
  let pkt61CanGoToAct = 0
  let pkt89SpecialQuestEvent = 0
  let pkt03LoadAct = 0

  for (const t of traces) {
    for (const lvl of t.levelIds) allLevels.add(lvl)
    for (const mon of t.rawMonsterClassIds) allRawMonsters.add(mon)
    for (const sk of t.selectedSkillIds) selectedAllSkills.add(sk)
    for (const sk of t.castSkillIds) castAllSkills.add(sk)
    totalSelectPackets += t.totalSelectSkillPackets
    totalCastPackets += t.totalCastSkillPackets
    unattributedCastPackets += t.unattributedCastPackets
    pkt28QuestInfo += t.quest.questWords28.length
    pkt29GameQuestLog += t.quest.questWords29.length
    pkt5DQuestStatus += t.quest.questStatus5D.length
    pkt50QuestItemState += t.quest.questItemState50.length
    pkt52QuestHistory += t.quest.questHistory52.length
    pkt61CanGoToAct += t.quest.canGoToAct61.length
    pkt89SpecialQuestEvent += t.quest.specialQuestEvent89.length
    pkt03LoadAct += t.quest.loadAct03.length
  }

  // Dimension 1: Levels
  const act1LevelSet = new Set<number>(extracted.levelIds)
  const act1NormalCoveredIds = sortNumsAsc(
    [...allLevels].filter((id) => act1LevelSet.has(id)),
  )
  const act1CoveredSet = new Set<number>(act1NormalCoveredIds)
  const act1NormalMissingIds = extracted.levelIds.filter((id) => !act1CoveredSet.has(id))
  const globalCoveredIds = sortNumsAsc(
    [...allLevels].filter((id) => id >= 1 && id <= GLOBAL_LEVEL_COUNT_113C),
  )

  const levels: LevelCoverageMetrics = {
    observedAllIds: sortNumsAsc(allLevels),
    act1NormalCoveredIds,
    act1NormalCoveredCount: act1NormalCoveredIds.length,
    act1NormalDenominator: extracted.levelIds.length,
    act1NormalPct: roundPct(act1NormalCoveredIds.length, extracted.levelIds.length),
    act1NormalMissingIds,
    globalCoveredIds,
    globalCoveredCount: globalCoveredIds.length,
    globalDenominator: GLOBAL_LEVEL_COUNT_113C,
    globalPct: roundPct(globalCoveredIds.length, GLOBAL_LEVEL_COUNT_113C),
    excludedCowLevelObserved: allLevels.has(ACT1_EXCLUDED_COW_LEVEL_ID),
    act2TownObserved: allLevels.has(ACT2_TOWN_LEVEL_ID),
  }

  // Dimension 2: Monsters (strictly excluding MonStats.txt npc === 1)
  const excludedNpcIdsObserved = sortNumsAsc(
    [...allRawMonsters].filter((id) => extracted.townNpcClassIdSet.has(id)),
  )
  const nonNpcMonsters = new Set<number>(
    [...allRawMonsters].filter((id) => !extracted.townNpcClassIdSet.has(id)),
  )
  const act1LevelsTxtSet = new Set<number>(extracted.act1LevelsTxtMonsterIds)
  const act1PresetBossSet = new Set<number>(extracted.act1PresetBossIds)
  const act1AllHostileSet = new Set<number>(extracted.act1AllHostileMonsterIds)

  const act1LevelsTxtCoveredIds = sortNumsAsc(
    [...nonNpcMonsters].filter((id) => act1LevelsTxtSet.has(id)),
  )
  const act1LevelsTxtCoveredSet = new Set<number>(act1LevelsTxtCoveredIds)
  const act1LevelsTxtMissingIds = extracted.act1LevelsTxtMonsterIds.filter(
    (id) => !act1LevelsTxtCoveredSet.has(id),
  )

  const act1PresetBossCoveredIds = sortNumsAsc(
    [...nonNpcMonsters].filter((id) => act1PresetBossSet.has(id)),
  )
  const act1PresetBossCoveredSet = new Set<number>(act1PresetBossCoveredIds)
  const act1PresetBossMissingIds = extracted.act1PresetBossIds.filter(
    (id) => !act1PresetBossCoveredSet.has(id),
  )

  const act1CombinedHostileCoveredIds = sortNumsAsc(
    [...nonNpcMonsters].filter((id) => act1AllHostileSet.has(id)),
  )

  const globalEnabledNonNpcCoveredIds = sortNumsAsc(
    [...nonNpcMonsters].filter((id) => extracted.globalEnabledNonNpcMonsterIdSet.has(id)),
  )

  const monsters: MonsterCoverageMetrics = {
    act1LevelsTxtCoveredIds,
    act1LevelsTxtCoveredCount: act1LevelsTxtCoveredIds.length,
    act1LevelsTxtDenominator: extracted.act1LevelsTxtMonsterIds.length,
    act1LevelsTxtPct: roundPct(
      act1LevelsTxtCoveredIds.length,
      extracted.act1LevelsTxtMonsterIds.length,
    ),
    act1LevelsTxtMissingIds,
    act1PresetBossCoveredIds,
    act1PresetBossCoveredCount: act1PresetBossCoveredIds.length,
    act1PresetBossDenominator: extracted.act1PresetBossIds.length,
    act1PresetBossPct: roundPct(
      act1PresetBossCoveredIds.length,
      extracted.act1PresetBossIds.length,
    ),
    act1PresetBossMissingIds,
    act1CombinedHostileCoveredIds,
    act1CombinedHostileCoveredCount: act1CombinedHostileCoveredIds.length,
    act1CombinedHostileDenominator: extracted.act1AllHostileMonsterIds.length,
    act1CombinedHostilePct: roundPct(
      act1CombinedHostileCoveredIds.length,
      extracted.act1AllHostileMonsterIds.length,
    ),
    globalEnabledNonNpcCoveredIds,
    globalEnabledNonNpcCoveredCount: globalEnabledNonNpcCoveredIds.length,
    globalEnabledNonNpcDenominator: extracted.globalMonStatsSummary.enabledNonNpcRows,
    globalEnabledNonNpcPct: roundPct(
      globalEnabledNonNpcCoveredIds.length,
      extracted.globalMonStatsSummary.enabledNonNpcRows,
    ),
    globalEnabledTotalRows: extracted.globalMonStatsSummary.enabledRows,
    globalNpcRowsExcluded: extracted.globalMonStatsSummary.npcRows,
    globalMonStatsTotalRows: extracted.globalMonStatsSummary.totalRows,
    excludedNpcIdsObserved,
  }

  // Dimension 3: Skills (filtered against valid Skills.txt rows; classic / LoD / all)
  const validSelectedAll = sortNumsAsc(
    [...selectedAllSkills].filter((id) => extracted.validSkillIdSet.has(id)),
  )
  const validCastAll = sortNumsAsc(
    [...castAllSkills].filter((id) => extracted.validSkillIdSet.has(id)),
  )

  const classifySkillIds = (
    ids: readonly number[],
  ): {
    readonly classic: number[]
    readonly lod: number[]
    readonly byClass: Record<string, number>
  } => {
    const classic: number[] = []
    const lod: number[] = []
    const byClass: Record<string, number> = {
      ama: 0,
      sor: 0,
      nec: 0,
      pal: 0,
      bar: 0,
      dru: 0,
      ass: 0,
      generic: 0,
    }
    for (const id of ids) {
      const rec = extracted.skillById.get(id)
      const cc = rec !== undefined && rec.charClass.length > 0 ? rec.charClass : 'generic'
      if (CLASSIC_SKILL_CLASSES.has(cc)) classic.push(id)
      if (LOD_SKILL_CLASSES.has(cc)) lod.push(id)
      byClass[cc] = (byClass[cc] ?? 0) + 1
    }
    return { classic, lod, byClass }
  }

  const selGrouped = classifySkillIds(validSelectedAll)
  const castGrouped = classifySkillIds(validCastAll)

  const skills: SkillCoverageMetrics = {
    selectedAllIds: validSelectedAll,
    selectedClassicIds: selGrouped.classic,
    selectedLodIds: selGrouped.lod,
    selectedClassicCount: selGrouped.classic.length,
    classicDenominator: extracted.skillsSummary.classicPlayerSkills,
    selectedClassicPct: roundPct(
      selGrouped.classic.length,
      extracted.skillsSummary.classicPlayerSkills,
    ),
    selectedLodCount: selGrouped.lod.length,
    lodDenominator: extracted.skillsSummary.allPlayerSkills,
    selectedLodPct: roundPct(selGrouped.lod.length, extracted.skillsSummary.allPlayerSkills),
    selectedAllCount: validSelectedAll.length,
    totalSkillsTxtDenominator: extracted.skillsSummary.totalRows,
    castAllIds: validCastAll,
    castClassicIds: castGrouped.classic,
    castLodIds: castGrouped.lod,
    castClassicCount: castGrouped.classic.length,
    castClassicPct: roundPct(
      castGrouped.classic.length,
      extracted.skillsSummary.classicPlayerSkills,
    ),
    castLodCount: castGrouped.lod.length,
    castLodPct: roundPct(castGrouped.lod.length, extracted.skillsSummary.allPlayerSkills),
    castAllCount: validCastAll.length,
    totalSelectPackets,
    totalCastPackets,
    unattributedCastPackets,
    selectedByClass: selGrouped.byClass,
    castByClass: castGrouped.byClass,
  }

  // Dimension 4: Quests (full Act 1 chains X/6 & milestones X/19)
  const chainResults: QuestChainVerification[] = []
  let verifiedFullQuestsCount = 0
  let verifiedMilestonesCount = 0
  let totalMilestonesCount = 0

  for (const chain of questChains) {
    const milestoneResults: QuestMilestoneVerification[] = []
    let chainVerifiedMilestones = 0

    for (const ms of chain.milestones) {
      totalMilestonesCount += 1
      const verifiedBy: string[] = []
      const evidenceKindSet = new Set<QuestMilestoneEvidenceKind>()
      for (const t of traces) {
        const kind = evaluateMilestoneOnTrace(t, ms)
        if (kind !== null) {
          verifiedBy.push(t.recordingName)
          evidenceKindSet.add(kind)
        }
      }
      verifiedBy.sort()
      const verified = verifiedBy.length > 0
      if (verified) {
        chainVerifiedMilestones += 1
        verifiedMilestonesCount += 1
      }
      milestoneResults.push({
        milestoneId: ms.milestoneId,
        questCode: chain.questCode,
        questWordIndex: ms.questWordIndex,
        requiredBitsMask: ms.requiredBitsMask,
        description: ms.description,
        verified,
        verifiedByRecordings: verifiedBy,
        evidenceKinds: [...evidenceKindSet].sort() as QuestMilestoneEvidenceKind[],
      })
    }

    const fullyVerified =
      chain.milestones.length > 0 && chainVerifiedMilestones === chain.milestones.length
    if (fullyVerified) {
      verifiedFullQuestsCount += 1
    }

    chainResults.push({
      questCode: chain.questCode,
      goal: chain.goal,
      title: chain.title,
      totalMilestones: chain.milestones.length,
      verifiedMilestones: chainVerifiedMilestones,
      fullyVerified,
      milestones: milestoneResults,
    })
  }

  const quests: QuestCoverageMetrics = {
    verifiedFullQuestsCount,
    act1QuestDenominator: questChains.length,
    act1QuestPct: roundPct(verifiedFullQuestsCount, questChains.length),
    globalQuestDenominator: GLOBAL_QUEST_COUNT_113C,
    globalQuestPct: roundPct(verifiedFullQuestsCount, GLOBAL_QUEST_COUNT_113C),
    verifiedMilestonesCount,
    act1MilestoneDenominator: totalMilestonesCount,
    act1MilestonePct: roundPct(verifiedMilestonesCount, totalMilestonesCount),
    chains: chainResults,
    s2cPacketCounts: {
      pkt28QuestInfo,
      pkt29GameQuestLog,
      pkt5DQuestStatus,
      pkt50QuestItemState,
      pkt52QuestHistory,
      pkt61CanGoToAct,
      pkt89SpecialQuestEvent,
      pkt03LoadAct,
    },
  }

  return {
    verifiedRecordingCount: traces.length,
    verifiedRecordingNames: traces.map((t) => t.recordingName).sort(),
    levels,
    monsters,
    skills,
    quests,
  }
}

function aggregateDivergedSupplemental(
  divergedTraces: readonly TraceRecordingEvidence[],
  extracted: Act1ExtractedCatalogData,
): DivergedSupplementalSlice {
  const act1LevelSet = new Set<number>(extracted.levelIds)
  const act1HostileSet = new Set<number>(extracted.act1AllHostileMonsterIds)
  const lvlSet = new Set<number>()
  const monSet = new Set<number>()
  const selSkillSet = new Set<number>()
  const castSkillSet = new Set<number>()

  for (const t of divergedTraces) {
    for (const id of t.levelIds) {
      if (act1LevelSet.has(id)) lvlSet.add(id)
    }
    for (const id of t.rawMonsterClassIds) {
      if (!extracted.townNpcClassIdSet.has(id) && act1HostileSet.has(id)) monSet.add(id)
    }
    for (const id of t.selectedSkillIds) {
      if (extracted.validSkillIdSet.has(id)) selSkillSet.add(id)
    }
    for (const id of t.castSkillIds) {
      if (extracted.validSkillIdSet.has(id)) castSkillSet.add(id)
    }
  }

  return {
    divergedRecordingCount: divergedTraces.length,
    divergedRecordingNames: divergedTraces.map((t) => t.recordingName).sort(),
    act1LevelIdsObserved: sortNumsAsc(lvlSet),
    act1HostileMonsterIdsObserved: sortNumsAsc(monSet),
    selectedSkillIdsObserved: sortNumsAsc(selSkillSet),
    castSkillIdsObserved: sortNumsAsc(castSkillSet),
  }
}

// ============================================================================
// Tier 3 — Real-DLL Function Coverage Audit Runner
// ============================================================================

export function runDllFunctionCoverageAudit(repoRoot = REPO_ROOT): DllFunctionCoverageTier {
  const auditScript = join(repoRoot, 'tools/oracle/k6/audit-dll-coverage.py')
  const run = spawnSync('python3', ['-B', auditScript, '--json'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  if (run.status !== 0) {
    throw new Error(
      `audit-dll-coverage.py failed (rc=${String(run.status)}): ${(run.stderr || run.stdout).slice(-2000)}`,
    )
  }
  const parsed = JSON.parse(run.stdout) as {
    readonly d2Common?: {
      readonly total?: unknown
      readonly scenarioExecuted?: unknown
      readonly scenarioPct?: unknown
      readonly registeredUnreached?: unknown
    }
    readonly d2Game?: {
      readonly total?: unknown
      readonly scenarioExecuted?: unknown
      readonly scenarioPct?: unknown
      readonly registeredUnreached?: unknown
    }
  }
  const c = parsed.d2Common
  const g = parsed.d2Game
  if (
    c === undefined ||
    g === undefined ||
    typeof c.total !== 'number' ||
    typeof c.scenarioExecuted !== 'number' ||
    typeof c.registeredUnreached !== 'number' ||
    typeof g.total !== 'number' ||
    typeof g.scenarioExecuted !== 'number' ||
    typeof g.registeredUnreached !== 'number'
  ) {
    throw new Error('Malformed JSON output from tools/oracle/k6/audit-dll-coverage.py --json')
  }

  const combinedExecuted = c.scenarioExecuted + g.scenarioExecuted
  const combinedTotal = c.total + g.total
  const combinedPct = roundPct(combinedExecuted, combinedTotal)
  const d2CommonPct = roundPct(c.scenarioExecuted, c.total)
  const d2GamePct = roundPct(g.scenarioExecuted, g.total)
  const floorPassed =
    combinedExecuted >= DLL_COVERAGE_FLOOR_EXECUTED && combinedPct >= DLL_COVERAGE_FLOOR_PCT

  return {
    d2CommonExecuted: c.scenarioExecuted,
    d2CommonTotal: c.total,
    d2CommonPct,
    d2CommonRegisteredUnreached: c.registeredUnreached,
    d2GameExecuted: g.scenarioExecuted,
    d2GameTotal: g.total,
    d2GamePct,
    d2GameRegisteredUnreached: g.registeredUnreached,
    combinedExecuted,
    combinedTotal,
    combinedPct,
    floorExecuted: DLL_COVERAGE_FLOOR_EXECUTED,
    floorPct: DLL_COVERAGE_FLOOR_PCT,
    floorPassed,
  }
}

export function assertDllCoverageFloor(tier3: DllFunctionCoverageTier): void {
  if (!tier3.floorPassed) {
    throw new Error(
      `Real-DLL function coverage floor violated: ${String(tier3.combinedExecuted)} / ${String(tier3.combinedTotal)} (${tier3.combinedPct.toFixed(2)}%) is below required floor >= ${String(tier3.floorExecuted)} (${tier3.floorPct.toFixed(2)}%)`,
    )
  }
}

// ============================================================================
// Full Parity Metrics Computation
// ============================================================================

export function computeParityMetrics(options?: ComputeParityMetricsOptions): ParityMetricsReport {
  const manualDir = resolve(options?.manualDir ?? MANUAL_PLAY_RECORDINGS_DIR)
  const botDir = resolve(options?.botDir ?? BOT_PLAY_RECORDINGS_DIR)
  const catalogPath = resolve(options?.catalogPath ?? DEFAULT_ACT1_CATALOG_PATH)

  const extracted = options?.extractedData ?? extractAct1CatalogData(options?.mpqDir)
  const catalog =
    options?.catalog ?? loadAndValidateAct1Catalog(catalogPath, { extractedData: extracted })
  const questChains = extractCatalogQuestChains(catalog)

  const manualManifest = readPlayRecordingManifest(manualDir)
  const botManifest = readPlayRecordingManifest(botDir)

  const manualTier1 = computeRecordingParityTier(manualManifest.recordings)
  const botTier1 = computeRecordingParityTier(botManifest.recordings)
  const combinedTier1 = computeRecordingParityTier([
    ...manualManifest.recordings,
    ...botManifest.recordings,
  ])
  const botCatalog = computeBotCatalogProgress(botManifest, catalog)

  const manualVerifiedTraces: TraceRecordingEvidence[] = []
  const botVerifiedTraces: TraceRecordingEvidence[] = []
  const divergedTraces: TraceRecordingEvidence[] = []

  for (const entry of manualManifest.recordings) {
    if (entry.outcome === 'blocked') continue
    const trace = loadTraceEvidenceForEntry(manualDir, entry)
    if (isVerifiedZeroDivergenceEntry(entry)) {
      manualVerifiedTraces.push(trace)
    } else {
      divergedTraces.push(trace)
    }
  }

  for (const entry of botManifest.recordings) {
    if (entry.outcome === 'blocked') continue
    const trace = loadTraceEvidenceForEntry(botDir, entry)
    if (isVerifiedZeroDivergenceEntry(entry)) {
      botVerifiedTraces.push(trace)
    } else {
      divergedTraces.push(trace)
    }
  }

  const manualCoverage = aggregateContentCoverage(manualVerifiedTraces, extracted, questChains)
  const botCoverage = aggregateContentCoverage(botVerifiedTraces, extracted, questChains)
  const combinedCoverage = aggregateContentCoverage(
    [...manualVerifiedTraces, ...botVerifiedTraces],
    extracted,
    questChains,
  )
  const divergedSupplemental = aggregateDivergedSupplemental(divergedTraces, extracted)

  const tier3 = options?.dllCoverageOverride ?? runDllFunctionCoverageAudit()

  return {
    schemaVersion: 1,
    tier1: {
      manual: manualTier1,
      bot: botTier1,
      combined: combinedTier1,
      botCatalog,
    },
    tier2: {
      manual: manualCoverage,
      bot: botCoverage,
      combined: combinedCoverage,
      divergedSupplemental,
    },
    tier3,
  }
}

// ============================================================================
// Formatting (Console + Deterministic Markdown Block for `docs/oracle/coverage.md`)
// ============================================================================

function fmtInt(n: number): string {
  return n.toLocaleString('en-US')
}

function fmtPct(pct: number | null): string {
  return pct === null ? '—' : `${pct.toFixed(2)}%`
}

function fmtRatio(num: number, den: number, pct: number): string {
  return `${fmtInt(num)} / ${fmtInt(den)} (${pct.toFixed(2)}%)`
}

export function formatParityMetricsConsole(report: ParityMetricsReport): string {
  const lines: string[] = []
  const { tier1, tier2, tier3 } = report

  lines.push('=== K7 Real-DLL Parity Metrics Report (#2059) ===')
  lines.push('')
  lines.push('--- Tier 1: Recording-Level & Frame-Level Real-DLL Parity ---')
  lines.push(
    `  Manual   : ${fmtInt(tier1.manual.zeroDivergenceCount)} / ${fmtInt(tier1.manual.totalRecordings)} zero-divergence (${fmtPct(tier1.manual.recordingZeroDivergencePct)}) | frames ${fmtInt(tier1.manual.matchingFrames)} / ${fmtInt(tier1.manual.framesCompared)} (${fmtPct(tier1.manual.frameMatchPct)}) | diverged=${String(tier1.manual.divergedCount)} blocked=${String(tier1.manual.blockedCount)}`,
  )
  lines.push(
    `  Bot      : ${fmtInt(tier1.bot.zeroDivergenceCount)} / ${fmtInt(tier1.bot.totalRecordings)} zero-divergence (${fmtPct(tier1.bot.recordingZeroDivergencePct)}) | frames ${fmtInt(tier1.bot.matchingFrames)} / ${fmtInt(tier1.bot.framesCompared)} (${fmtPct(tier1.bot.frameMatchPct)}) | diverged=${String(tier1.bot.divergedCount)} blocked=${String(tier1.bot.blockedCount)}`,
  )
  lines.push(
    `  Combined : ${fmtInt(tier1.combined.zeroDivergenceCount)} / ${fmtInt(tier1.combined.totalRecordings)} zero-divergence (${fmtPct(tier1.combined.recordingZeroDivergencePct)}) | frames ${fmtInt(tier1.combined.matchingFrames)} / ${fmtInt(tier1.combined.framesCompared)} (${fmtPct(tier1.combined.frameMatchPct)})`,
  )
  lines.push(
    `  Catalog  : ${fmtInt(tier1.botCatalog.zeroDivergenceCells)} / ${fmtInt(tier1.botCatalog.totalCells)} zero-divergence (${tier1.botCatalog.catalogZeroDivergencePct.toFixed(2)}%) | diverged=${String(tier1.botCatalog.divergedCells)} blocked=${String(tier1.botCatalog.blockedCells)} unrun=${String(tier1.botCatalog.unrunCells)}`,
  )

  lines.push('')
  lines.push('--- Tier 2: 4-Dimension Content Coverage (Zero-Divergence DLL Traces F3+ ONLY) ---')
  const c = tier2.combined
  const m = tier2.manual
  const b = tier2.bot
  lines.push(
    `  Levels   (Act 1 Normal 1..38)    : combined ${fmtRatio(c.levels.act1NormalCoveredCount, c.levels.act1NormalDenominator, c.levels.act1NormalPct)} | manual ${fmtRatio(m.levels.act1NormalCoveredCount, m.levels.act1NormalDenominator, m.levels.act1NormalPct)} | bot ${fmtRatio(b.levels.act1NormalCoveredCount, b.levels.act1NormalDenominator, b.levels.act1NormalPct)}`,
  )
  lines.push(
    `  Levels   (Global 1..136)         : combined ${fmtRatio(c.levels.globalCoveredCount, c.levels.globalDenominator, c.levels.globalPct)}`,
  )
  lines.push(
    `  Monsters (Act 1 Levels.txt)      : combined ${fmtRatio(c.monsters.act1LevelsTxtCoveredCount, c.monsters.act1LevelsTxtDenominator, c.monsters.act1LevelsTxtPct)} | manual ${fmtRatio(m.monsters.act1LevelsTxtCoveredCount, m.monsters.act1LevelsTxtDenominator, m.monsters.act1LevelsTxtPct)} | bot ${fmtRatio(b.monsters.act1LevelsTxtCoveredCount, b.monsters.act1LevelsTxtDenominator, b.monsters.act1LevelsTxtPct)}`,
  )
  lines.push(
    `  Monsters (Act 1 Preset Bosses)   : combined ${fmtRatio(c.monsters.act1PresetBossCoveredCount, c.monsters.act1PresetBossDenominator, c.monsters.act1PresetBossPct)} | combined hostile ${fmtRatio(c.monsters.act1CombinedHostileCoveredCount, c.monsters.act1CombinedHostileDenominator, c.monsters.act1CombinedHostilePct)}`,
  )
  lines.push(
    `  Monsters (Global Non-NPC)        : combined ${fmtRatio(c.monsters.globalEnabledNonNpcCoveredCount, c.monsters.globalEnabledNonNpcDenominator, c.monsters.globalEnabledNonNpcPct)} (excluded ${String(c.monsters.excludedNpcIdsObserved.length)} observed town NPC classes; ${String(c.monsters.globalNpcRowsExcluded)} NPC rows excluded from ${String(c.monsters.globalEnabledTotalRows)} enabled)`,
  )
  lines.push(
    `  Skills   (Classic 5-Class / 150) : selected ${fmtRatio(c.skills.selectedClassicCount, c.skills.classicDenominator, c.skills.selectedClassicPct)} | cast ${fmtRatio(c.skills.castClassicCount, c.skills.classicDenominator, c.skills.castClassicPct)}`,
  )
  lines.push(
    `  Skills   (LoD 7-Class / 210)     : selected ${fmtRatio(c.skills.selectedLodCount, c.skills.lodDenominator, c.skills.selectedLodPct)} | cast ${fmtRatio(c.skills.castLodCount, c.skills.lodDenominator, c.skills.castLodPct)} | all Skills.txt: selected=${String(c.skills.selectedAllCount)} cast=${String(c.skills.castAllCount)}`,
  )
  lines.push(
    `  Quests   (Act 1 Full Chains)     : combined ${fmtRatio(c.quests.verifiedFullQuestsCount, c.quests.act1QuestDenominator, c.quests.act1QuestPct)} | milestones ${fmtRatio(c.quests.verifiedMilestonesCount, c.quests.act1MilestoneDenominator, c.quests.act1MilestonePct)} | global ${fmtRatio(c.quests.verifiedFullQuestsCount, c.quests.globalQuestDenominator, c.quests.globalQuestPct)}`,
  )
  if (tier2.divergedSupplemental.divergedRecordingCount > 0) {
    lines.push(
      `  Diverged (supplemental, NOT verified): ${String(tier2.divergedSupplemental.divergedRecordingCount)} recordings, ${String(tier2.divergedSupplemental.act1LevelIdsObserved.length)} Act 1 levels, ${String(tier2.divergedSupplemental.act1HostileMonsterIdsObserved.length)} Act 1 hostile monsters`,
    )
  }

  lines.push('')
  lines.push('--- Tier 3: Real-DLL Function Coverage Floor (audit-dll-coverage.py) ---')
  lines.push(
    `  D2Common : ${fmtRatio(tier3.d2CommonExecuted, tier3.d2CommonTotal, tier3.d2CommonPct)} (registered unreached: ${fmtInt(tier3.d2CommonRegisteredUnreached)})`,
  )
  lines.push(
    `  D2Game   : ${fmtRatio(tier3.d2GameExecuted, tier3.d2GameTotal, tier3.d2GamePct)} (registered unreached: ${fmtInt(tier3.d2GameRegisteredUnreached)})`,
  )
  lines.push(
    `  Combined : ${fmtRatio(tier3.combinedExecuted, tier3.combinedTotal, tier3.combinedPct)} | floor >= ${fmtInt(tier3.floorExecuted)} (${tier3.floorPct.toFixed(2)}%) -> ${tier3.floorPassed ? 'PASS' : 'FAIL'}`,
  )

  return lines.join('\n')
}

/**
 * Render the deterministic Markdown block placed between `K7_METRICS_START_MARKER` and
 * `K7_METRICS_END_MARKER` in `docs/oracle/coverage.md`. Contains zero wall-clock timestamps so
 * `--check` is strictly reproducible across runs.
 */
export function renderCoverageMarkdownSection(report: ParityMetricsReport): string {
  const { tier1, tier2, tier3 } = report
  const m = tier2.manual
  const b = tier2.bot
  const c = tier2.combined
  const lines: string[] = []

  lines.push(K7_METRICS_START_MARKER)
  lines.push('## 10. K7 自动化真 DLL 对拍度量（`#2059`）')
  lines.push('')
  lines.push(
    '> 本节由 `npx tsx tools/oracle/report-parity-metrics.ts --write-docs` 从真实 1.13c DLL trace（`*.dll-trace.ndjson.gz`，F3+ 锁步窗口）自动计算生成；一致性校验命令：`npx tsx tools/oracle/report-parity-metrics.ts --check`。',
  )
  lines.push(
    '> **历史档案区分**：上文 §1–§8 为 **2026-11-05 历史档案基线**（M23 收尾 `cb807325`，14 个 K0/P5 `.oracle.ndjson.gz` 场景，当时尚无 13 份 `#2037` 手动录制）。下表按 K7 严格 DLL trace 口径重算了 **K7 试点前基线（`main` @ `62d02495` 13 份手动录制：13/13 零分歧、20,596/20,596 帧、关卡 3/38、第一幕怪物 3/56 + 0/5、全局非 NPC 16/644、经典技能 106/150 选用 / 86/150 施法、任务 0/6 [0/19]、真 DLL 函数覆盖 3,516/4,810 = 73.10%）**，并与当前机器人录制与合并结果并列展示。',
  )
  lines.push(
    '> **任务证据采集决策（Option A — 零 Hook 风险）**：任务里程碑证据直接解析真实 DLL 在 `s2c[]` 中发出的原版任务封包（`0x28` 玩家任务字 `bytes 7..102`、`0x29` 局内任务字 `bytes 1..96`、`0x5D` 状态、`0x50` 任务物品状态、`0x52` 任务历史、`0x61` 切幕许可、`0x89` 特殊事件，及 A1Q6 `t0[7] === 40` / `S2C 0x03(act=1, areaId=40)` 抵达鲁·高因），配合机器人合法 `C2S 0x40`（RequestQuestLog）检查点，不修改 `d2oracle.c` 钩子格式，同时在 S2C 锁步中验证原版 `D2QuestRecordStrc` 线协议序列化。其中 A1Q3 里程碑 2（`a1q3-akara-decode-scroll`）与里程碑 1 共享 `word[4] bit 3 (0x0008)`，额外要求同 trace 内出现译码后独立证据（`S2C 0x50 questId=4`、`S2C 0x52[4] >= 3`、`S2C 0x5D(4)` 或 Cairn Stones `word[4] & 0x0010`）。',
  )
  lines.push('')
  lines.push('### 10.1 Tier 1 — 录制级与帧级真 DLL 对拍率')
  lines.push('')
  lines.push('| 录制集 | 零分歧 / 总录制 | 录制零分歧率 | 分歧 | 阻塞 | 帧级完全一致 / 对比帧（F3+） | 帧级一致率 |')
  lines.push('|---|---:|---:|---:|---:|---:|---:|')
  lines.push(
    `| 手动录制（\`recordings/\`，试点前基线） | ${fmtInt(tier1.manual.zeroDivergenceCount)} / ${fmtInt(tier1.manual.totalRecordings)} | ${fmtPct(tier1.manual.recordingZeroDivergencePct)} | ${fmtInt(tier1.manual.divergedCount)} | ${fmtInt(tier1.manual.blockedCount)} | ${fmtInt(tier1.manual.matchingFrames)} / ${fmtInt(tier1.manual.framesCompared)} | ${fmtPct(tier1.manual.frameMatchPct)} |`,
  )
  lines.push(
    `| 机器人录制（\`bot-recordings/\`） | ${fmtInt(tier1.bot.zeroDivergenceCount)} / ${fmtInt(tier1.bot.totalRecordings)} | ${fmtPct(tier1.bot.recordingZeroDivergencePct)} | ${fmtInt(tier1.bot.divergedCount)} | ${fmtInt(tier1.bot.blockedCount)} | ${fmtInt(tier1.bot.matchingFrames)} / ${fmtInt(tier1.bot.framesCompared)} | ${fmtPct(tier1.bot.frameMatchPct)} |`,
  )
  lines.push(
    `| **合计（Manual + Bot）** | **${fmtInt(tier1.combined.zeroDivergenceCount)} / ${fmtInt(tier1.combined.totalRecordings)}** | **${fmtPct(tier1.combined.recordingZeroDivergencePct)}** | ${fmtInt(tier1.combined.divergedCount)} | ${fmtInt(tier1.combined.blockedCount)} | **${fmtInt(tier1.combined.matchingFrames)} / ${fmtInt(tier1.combined.framesCompared)}** | **${fmtPct(tier1.combined.frameMatchPct)}** |`,
  )
  lines.push('')
  lines.push(
    `**Act 1 普通难度目录执行进度（` +
      `${fmtInt(tier1.botCatalog.zeroDivergenceCells)} / ${fmtInt(tier1.botCatalog.totalCells)} = ${tier1.botCatalog.catalogZeroDivergencePct.toFixed(2)}%` +
      `）**：零分歧 ${fmtInt(tier1.botCatalog.zeroDivergenceCells)}、分歧 ${fmtInt(tier1.botCatalog.divergedCells)}、阻塞 ${fmtInt(tier1.botCatalog.blockedCells)}、未运行 ${fmtInt(tier1.botCatalog.unrunCells)}。`,
  )
  lines.push('')
  lines.push('| 分组 | 目录单元数 | 零分歧 | 分歧 | 阻塞 | 未运行 |')
  lines.push('|---|---:|---:|---:|---:|---:|')
  for (const g of tier1.botCatalog.byGroup) {
    lines.push(
      `| ${g.group} | ${fmtInt(g.totalCells)} | ${fmtInt(g.zeroDivergenceCells)} | ${fmtInt(g.divergedCells)} | ${fmtInt(g.blockedCells)} | ${fmtInt(g.unrunCells)} |`,
    )
  }
  lines.push('')
  lines.push('### 10.2 Tier 2 — 四维内容覆盖率（仅计入零分歧真 DLL Trace F3+ 证据）')
  lines.push('')
  lines.push(
    '> 严格校验门禁：仅当 `outcome !== "blocked" && dllFirstDivergence === null && dllFirstStateDivergence === null` 时才计入已验证覆盖率；绝不以录制文件名或目录预期字段推断覆盖。',
  )
  lines.push('')
  lines.push(
    `| 维度 | 2026-11-05 历史档案（K0/P5） | 手动录制（${fmtInt(tier1.manual.totalRecordings)} 份，试点前基线） | 机器人录制（Bot） | **当前合并（Manual ∪ Bot）** | 分母与口径 |`,
  )
  lines.push('|---|---|---|---|---|---|')
  lines.push(
    `| 关卡 — 第一幕普通（` +
      '`L1..L38`' +
      `） | 2 / 39（含 L39 口径） | ${fmtRatio(m.levels.act1NormalCoveredCount, m.levels.act1NormalDenominator, m.levels.act1NormalPct)} | ${fmtRatio(b.levels.act1NormalCoveredCount, b.levels.act1NormalDenominator, b.levels.act1NormalPct)} | **${fmtRatio(c.levels.act1NormalCoveredCount, c.levels.act1NormalDenominator, c.levels.act1NormalPct)}** | 38（\`t0[7]\`，排除 L39 奶牛关） |`,
  )
  lines.push(
    `| 关卡 — 全局（\`1..136\`） | 2 / 136 (1.47%) | ${fmtRatio(m.levels.globalCoveredCount, m.levels.globalDenominator, m.levels.globalPct)} | ${fmtRatio(b.levels.globalCoveredCount, b.levels.globalDenominator, b.levels.globalPct)} | **${fmtRatio(c.levels.globalCoveredCount, c.levels.globalDenominator, c.levels.globalPct)}** | 136（全五幕 \`Levels.txt\`） |`,
  )
  lines.push(
    `| 怪物类 — 第一幕 \`Levels.txt\`（非 NPC） | 3 / 57（旧口径含奶牛） | ${fmtRatio(m.monsters.act1LevelsTxtCoveredCount, m.monsters.act1LevelsTxtDenominator, m.monsters.act1LevelsTxtPct)} | ${fmtRatio(b.monsters.act1LevelsTxtCoveredCount, b.monsters.act1LevelsTxtDenominator, b.monsters.act1LevelsTxtPct)} | **${fmtRatio(c.monsters.act1LevelsTxtCoveredCount, c.monsters.act1LevelsTxtDenominator, c.monsters.act1LevelsTxtPct)}** | 56（\`t1[1]\` 排除 \`npc=1\`） |`,
  )
  lines.push(
    `| 怪物类 — 第一幕预设 Boss（非 NPC） | 0 / 5 (0.00%) | ${fmtRatio(m.monsters.act1PresetBossCoveredCount, m.monsters.act1PresetBossDenominator, m.monsters.act1PresetBossPct)} | ${fmtRatio(b.monsters.act1PresetBossCoveredCount, b.monsters.act1PresetBossDenominator, b.monsters.act1PresetBossPct)} | **${fmtRatio(c.monsters.act1PresetBossCoveredCount, c.monsters.act1PresetBossDenominator, c.monsters.act1PresetBossPct)}** | 5（血鸟/铁匠/格里斯沃德/骨灰/安达利尔） |`,
  )
  lines.push(
    `| 怪物类 — 第一幕敌对合计（56 + 5） | 3 / 62（旧口径） | ${fmtRatio(m.monsters.act1CombinedHostileCoveredCount, m.monsters.act1CombinedHostileDenominator, m.monsters.act1CombinedHostilePct)} | ${fmtRatio(b.monsters.act1CombinedHostileCoveredCount, b.monsters.act1CombinedHostileDenominator, b.monsters.act1CombinedHostilePct)} | **${fmtRatio(c.monsters.act1CombinedHostileCoveredCount, c.monsters.act1CombinedHostileDenominator, c.monsters.act1CombinedHostilePct)}** | 61（零城镇 NPC） |`,
  )
  lines.push(
    `| 怪物类 — 全局启用非 NPC | 14 / 703（旧口径含 6 NPC） | ${fmtRatio(m.monsters.globalEnabledNonNpcCoveredCount, m.monsters.globalEnabledNonNpcDenominator, m.monsters.globalEnabledNonNpcPct)} | ${fmtRatio(b.monsters.globalEnabledNonNpcCoveredCount, b.monsters.globalEnabledNonNpcDenominator, b.monsters.globalEnabledNonNpcPct)} | **${fmtRatio(c.monsters.globalEnabledNonNpcCoveredCount, c.monsters.globalEnabledNonNpcDenominator, c.monsters.globalEnabledNonNpcPct)}** | 644（\`MonStats.txt\` 703 启用 − 59 NPC） |`,
  )
  lines.push(
    `| 技能 — 经典 5 职业（\`0x3C\` 选用 / 实发施法） | 21 / 150 (14.00%) | ${fmtRatio(m.skills.selectedClassicCount, m.skills.classicDenominator, m.skills.selectedClassicPct)} / ${fmtRatio(m.skills.castClassicCount, m.skills.classicDenominator, m.skills.castClassicPct)} | ${fmtRatio(b.skills.selectedClassicCount, b.skills.classicDenominator, b.skills.selectedClassicPct)} / ${fmtRatio(b.skills.castClassicCount, b.skills.classicDenominator, b.skills.castClassicPct)} | **${fmtRatio(c.skills.selectedClassicCount, c.skills.classicDenominator, c.skills.selectedClassicPct)}** / **${fmtRatio(c.skills.castClassicCount, c.skills.classicDenominator, c.skills.castClassicPct)}** | 150（5 职业 × 30；\`rc=0\`） |`,
  )
  lines.push(
    `| 技能 — LoD 7 职业（\`0x3C\` 选用 / 实发施法） | 21 / 210 (10.00%) | ${fmtRatio(m.skills.selectedLodCount, m.skills.lodDenominator, m.skills.selectedLodPct)} / ${fmtRatio(m.skills.castLodCount, m.skills.lodDenominator, m.skills.castLodPct)} | ${fmtRatio(b.skills.selectedLodCount, b.skills.lodDenominator, b.skills.selectedLodPct)} / ${fmtRatio(b.skills.castLodCount, b.skills.lodDenominator, b.skills.castLodPct)} | **${fmtRatio(c.skills.selectedLodCount, c.skills.lodDenominator, c.skills.selectedLodPct)}** / **${fmtRatio(c.skills.castLodCount, c.skills.lodDenominator, c.skills.castLodPct)}** | 210（7 职业 × 30；全表含通用共选用 ${fmtInt(c.skills.selectedAllCount)} / 施法 ${fmtInt(c.skills.castAllCount)}） |`,
  )
  lines.push(
    `| 任务 — 第一幕全任务链（含奖励/切幕） | 0 / 6 (0.00%) | ${fmtRatio(m.quests.verifiedFullQuestsCount, m.quests.act1QuestDenominator, m.quests.act1QuestPct)} | ${fmtRatio(b.quests.verifiedFullQuestsCount, b.quests.act1QuestDenominator, b.quests.act1QuestPct)} | **${fmtRatio(c.quests.verifiedFullQuestsCount, c.quests.act1QuestDenominator, c.quests.act1QuestPct)}** | 6（全局 27；须全部里程碑通过） |`,
  )
  lines.push(
    `| 任务 — 第一幕关键里程碑（\`0x28\`/\`0x29\`） | 0 / 19 (0.00%) | ${fmtRatio(m.quests.verifiedMilestonesCount, m.quests.act1MilestoneDenominator, m.quests.act1MilestonePct)} | ${fmtRatio(b.quests.verifiedMilestonesCount, b.quests.act1MilestoneDenominator, b.quests.act1MilestonePct)} | **${fmtRatio(c.quests.verifiedMilestonesCount, c.quests.act1MilestoneDenominator, c.quests.act1MilestonePct)}** | 19（见下表任务链明细） |`,
  )
  lines.push('')
  lines.push(
    `- **已验证关卡 ID（第一幕普通）**：${c.levels.act1NormalCoveredIds.length > 0 ? c.levels.act1NormalCoveredIds.map((id) => `L${String(id)}`).join(', ') : '无'}（尚缺 ${String(c.levels.act1NormalMissingIds.length)} 关）。`,
  )
  lines.push(
    `- **已排除城镇 NPC 观测审计**：F3+ trace 共观测到 ${String(c.monsters.excludedNpcIdsObserved.length)} 类 \`npc=1\` 城镇 NPC（${c.monsters.excludedNpcIdsObserved.length > 0 ? c.monsters.excludedNpcIdsObserved.map((id) => String(id)).join(', ') : '无'}），已全部从怪物覆盖率排除。`,
  )
  lines.push(
    `- **已验证技能分职业统计（选用 / 施法）**：ama ${String(c.skills.selectedByClass.ama ?? 0)}/${String(c.skills.castByClass.ama ?? 0)}、sor ${String(c.skills.selectedByClass.sor ?? 0)}/${String(c.skills.castByClass.sor ?? 0)}、nec ${String(c.skills.selectedByClass.nec ?? 0)}/${String(c.skills.castByClass.nec ?? 0)}、pal ${String(c.skills.selectedByClass.pal ?? 0)}/${String(c.skills.castByClass.pal ?? 0)}（含被动光环）、bar ${String(c.skills.selectedByClass.bar ?? 0)}/${String(c.skills.castByClass.bar ?? 0)}、dru ${String(c.skills.selectedByClass.dru ?? 0)}/${String(c.skills.castByClass.dru ?? 0)}、ass ${String(c.skills.selectedByClass.ass ?? 0)}/${String(c.skills.castByClass.ass ?? 0)}、generic ${String(c.skills.selectedByClass.generic ?? 0)}/${String(c.skills.castByClass.generic ?? 0)}（未归属施法封包：${String(c.skills.unattributedCastPackets)}）。`,
  )
  lines.push(
    `- **任务 S2C 封包观测计数（零分歧 F3+）**：\`0x28\`=${fmtInt(c.quests.s2cPacketCounts.pkt28QuestInfo)}、\`0x29\`=${fmtInt(c.quests.s2cPacketCounts.pkt29GameQuestLog)}、\`0x5D\`=${fmtInt(c.quests.s2cPacketCounts.pkt5DQuestStatus)}、\`0x50\`=${fmtInt(c.quests.s2cPacketCounts.pkt50QuestItemState)}、\`0x52\`=${fmtInt(c.quests.s2cPacketCounts.pkt52QuestHistory)}、\`0x61\`=${fmtInt(c.quests.s2cPacketCounts.pkt61CanGoToAct)}、\`0x89\`=${fmtInt(c.quests.s2cPacketCounts.pkt89SpecialQuestEvent)}、\`0x03\`=${fmtInt(c.quests.s2cPacketCounts.pkt03LoadAct)}。`,
  )
  lines.push('')
  lines.push('#### 第一幕 6 条全任务链验证明细')
  lines.push('')
  lines.push('| 任务 | 全任务链验证 | 已验证里程碑 | 里程碑状态 |')
  lines.push('|---|---|---:|---|')
  for (const chain of c.quests.chains) {
    const msSummary = chain.milestones
      .map((ms) => `${ms.verified ? 'PASS' : 'PENDING'} \`${ms.milestoneId}\``)
      .join('；')
    lines.push(
      `| ${chain.questCode} | ${chain.fullyVerified ? '**PASS**' : 'PENDING'} | ${fmtInt(chain.verifiedMilestones)} / ${fmtInt(chain.totalMilestones)} | ${msSummary} |`,
    )
  }

  if (tier2.divergedSupplemental.divergedRecordingCount > 0) {
    lines.push('')
    lines.push(
      `> **补充观测（来自 ${fmtInt(tier2.divergedSupplemental.divergedRecordingCount)} 份分歧录制，不计入上方已验证覆盖率）**：观测到第一幕关卡 ${fmtInt(tier2.divergedSupplemental.act1LevelIdsObserved.length)} 个、第一幕敌对怪物 ${fmtInt(tier2.divergedSupplemental.act1HostileMonsterIdsObserved.length)} 类、技能选用 ${fmtInt(tier2.divergedSupplemental.selectedSkillIdsObserved.length)} 个。`,
    )
  }

  lines.push('')
  lines.push('### 10.3 Tier 3 — 真 DLL 函数覆盖率底线（`tools/oracle/k6/audit-dll-coverage.py`）')
  lines.push('')
  lines.push('| 模块 | 真实 DLL 场景执行函数 | Manifest 总计 | 覆盖率 | 已登记未达 | 底线要求 |')
  lines.push('|---|---:|---:|---:|---:|---|')
  lines.push(
    `| ` +
      '`D2Common.dll`' +
      ` | ${fmtInt(tier3.d2CommonExecuted)} | ${fmtInt(tier3.d2CommonTotal)} | ${tier3.d2CommonPct.toFixed(2)}% | ${fmtInt(tier3.d2CommonRegisteredUnreached)} | — |`,
  )
  lines.push(
    `| ` +
      '`D2Game.dll`' +
      ` | ${fmtInt(tier3.d2GameExecuted)} | ${fmtInt(tier3.d2GameTotal)} | ${tier3.d2GamePct.toFixed(2)}% | ${fmtInt(tier3.d2GameRegisteredUnreached)} | — |`,
  )
  lines.push(
    `| **合计（D2Common + D2Game）** | **${fmtInt(tier3.combinedExecuted)}** | **${fmtInt(tier3.combinedTotal)}** | **${tier3.combinedPct.toFixed(2)}%** | ${fmtInt(tier3.d2CommonRegisteredUnreached + tier3.d2GameRegisteredUnreached)} | **>= ${fmtInt(tier3.floorExecuted)} (${tier3.floorPct.toFixed(2)}%) — ${tier3.floorPassed ? 'PASS' : 'FAIL'}** |`,
  )
  lines.push(K7_METRICS_END_MARKER)

  return lines.join('\n')
}

/**
 * Pure helper to splice or append the `<!-- K7-METRICS:START --> .. <!-- K7-METRICS:END -->`
 * section into a Markdown document idempotently. Rejects malformed/partial markers loudly.
 */
export function applyK7MetricsSectionToMarkdown(docText: string, renderedSection: string): string {
  const startIdx = docText.indexOf(K7_METRICS_START_MARKER)
  const endIdx = docText.indexOf(K7_METRICS_END_MARKER)
  if ((startIdx === -1) !== (endIdx === -1)) {
    throw new Error(
      `Malformed K7 metrics markers in coverage doc: found start=${String(startIdx)}, end=${String(endIdx)}`,
    )
  }
  if (startIdx !== -1 && endIdx < startIdx) {
    throw new Error(
      `Malformed K7 metrics markers in coverage doc: end marker precedes start marker`,
    )
  }
  if (startIdx !== -1) {
    const secondStart = docText.indexOf(K7_METRICS_START_MARKER, startIdx + 1)
    const secondEnd = docText.indexOf(K7_METRICS_END_MARKER, endIdx + 1)
    if (secondStart !== -1 || secondEnd !== -1) {
      throw new Error('Duplicate K7 metrics markers found in coverage doc')
    }
    const before = docText.slice(0, startIdx)
    const after = docText.slice(endIdx + K7_METRICS_END_MARKER.length)
    return `${before}${renderedSection}${after}`
  }
  return `${docText.trimEnd()}\n\n${renderedSection}\n`
}

export interface CoverageDocCheckResult {
  readonly upToDate: boolean
  readonly hasMarkers: boolean
  readonly expectedSection: string
  readonly actualSection: string | null
  readonly reason: string | null
}

export function checkCoverageDocSync(
  docText: string,
  report: ParityMetricsReport,
): CoverageDocCheckResult {
  const expectedSection = renderCoverageMarkdownSection(report)
  const startIdx = docText.indexOf(K7_METRICS_START_MARKER)
  const endIdx = docText.indexOf(K7_METRICS_END_MARKER)
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    return {
      upToDate: false,
      hasMarkers: false,
      expectedSection,
      actualSection: null,
      reason: `Missing or malformed ${K7_METRICS_START_MARKER} .. ${K7_METRICS_END_MARKER} markers`,
    }
  }
  const secondStart = docText.indexOf(K7_METRICS_START_MARKER, startIdx + 1)
  const secondEnd = docText.indexOf(K7_METRICS_END_MARKER, endIdx + 1)
  if (secondStart !== -1 || secondEnd !== -1) {
    return {
      upToDate: false,
      hasMarkers: false,
      expectedSection,
      actualSection: null,
      reason: 'Duplicate K7 metrics markers detected',
    }
  }
  const actualSection = docText.slice(startIdx, endIdx + K7_METRICS_END_MARKER.length)
  if (actualSection !== expectedSection) {
    return {
      upToDate: false,
      hasMarkers: true,
      expectedSection,
      actualSection,
      reason: 'K7 metrics section in docs/oracle/coverage.md is stale (run with --write-docs to refresh)',
    }
  }
  return {
    upToDate: true,
    hasMarkers: true,
    expectedSection,
    actualSection,
    reason: null,
  }
}

export function writeCoverageDocMetrics(
  docsPath: string,
  report: ParityMetricsReport,
): { readonly changed: boolean; readonly docsPath: string } {
  const absPath = resolve(docsPath)
  const current = readFileSync(absPath, 'utf8')
  const rendered = renderCoverageMarkdownSection(report)
  const updated = applyK7MetricsSectionToMarkdown(current, rendered)
  const changed = updated !== current
  if (changed) {
    writeFileAtomic(absPath, updated)
  }
  return { changed, docsPath: absPath }
}

// ============================================================================
// CLI Entry Point
// ============================================================================

export interface ReportParityMetricsCliOptions {
  readonly asJson: boolean
  readonly writeDocs: boolean
  readonly check: boolean
  readonly manualDir: string
  readonly botDir: string
  readonly catalogPath: string
  readonly docsPath: string
  readonly mpqDir?: string
}

export function parseReportParityMetricsCli(argv: readonly string[]): ReportParityMetricsCliOptions {
  let asJson = false
  let writeDocs = false
  let check = false
  let manualDir = MANUAL_PLAY_RECORDINGS_DIR
  let botDir = BOT_PLAY_RECORDINGS_DIR
  let catalogPath = DEFAULT_ACT1_CATALOG_PATH
  let docsPath = DEFAULT_COVERAGE_DOC_PATH
  let mpqDir: string | undefined

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    const requireValue = (flag: string): string => {
      const next = argv[++i]
      if (next === undefined || next.length === 0) {
        throw new Error(`${flag} requires a value`)
      }
      return next
    }
    if (arg === '--json') asJson = true
    else if (arg === '--write-docs') writeDocs = true
    else if (arg === '--check') check = true
    else if (arg === '--manual-dir') manualDir = resolve(requireValue(arg))
    else if (arg === '--bot-dir') botDir = resolve(requireValue(arg))
    else if (arg === '--catalog') catalogPath = resolve(requireValue(arg))
    else if (arg === '--docs') docsPath = resolve(requireValue(arg))
    else if (arg === '--mpq-dir') mpqDir = resolve(requireValue(arg))
    else throw new Error(`Unknown CLI flag: ${arg}`)
  }

  if (writeDocs && check) {
    throw new Error('Cannot specify both --write-docs and --check')
  }

  return {
    asJson,
    writeDocs,
    check,
    manualDir,
    botDir,
    catalogPath,
    docsPath,
    ...(mpqDir !== undefined ? { mpqDir } : {}),
  }
}

function displayPath(absPath: string): string {
  const rel = relative(REPO_ROOT, absPath)
  return rel.startsWith('..') || isAbsolute(rel) ? absPath : rel.split('\\').join('/')
}

export function runReportParityMetricsCli(argv: readonly string[]): number {
  const opts = parseReportParityMetricsCli(argv)
  const report = computeParityMetrics({
    manualDir: opts.manualDir,
    botDir: opts.botDir,
    catalogPath: opts.catalogPath,
    ...(opts.mpqDir !== undefined ? { mpqDir: opts.mpqDir } : {}),
  })

  assertDllCoverageFloor(report.tier3)

  if (opts.writeDocs) {
    const res = writeCoverageDocMetrics(opts.docsPath, report)
    if (opts.asJson) {
      console.log(JSON.stringify({ ...report, docsUpdated: res.changed }, null, 2))
    } else {
      console.log(formatParityMetricsConsole(report))
      console.log('')
      console.log(
        `[report-parity-metrics] ${res.changed ? 'updated' : 'unchanged'}: ${displayPath(res.docsPath)}`,
      )
    }
    return 0
  }

  if (opts.check) {
    if (!existsSync(opts.docsPath)) {
      throw new Error(`Coverage doc does not exist: ${opts.docsPath}`)
    }
    const docText = readFileSync(opts.docsPath, 'utf8')
    const sync = checkCoverageDocSync(docText, report)
    if (opts.asJson) {
      console.log(
        JSON.stringify(
          {
            ...report,
            docsCheck: {
              upToDate: sync.upToDate,
              hasMarkers: sync.hasMarkers,
              reason: sync.reason,
            },
          },
          null,
          2,
        ),
      )
    } else {
      console.log(formatParityMetricsConsole(report))
      console.log('')
      console.log(
        `[report-parity-metrics] --check ${sync.upToDate ? 'PASS' : 'FAIL'}: ${sync.reason ?? 'docs/oracle/coverage.md matches live metrics'}`,
      )
    }
    return sync.upToDate ? 0 : 1
  }

  if (opts.asJson) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(formatParityMetricsConsole(report))
  }
  return 0
}

const isDirectRun =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isDirectRun) {
  try {
    process.exitCode = runReportParityMetricsCli(process.argv.slice(2))
  } catch (err: unknown) {
    console.error(
      '[report-parity-metrics] FAIL:',
      err instanceof Error ? err.message : String(err),
    )
    process.exitCode = 1
  }
}
