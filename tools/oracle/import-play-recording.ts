#!/usr/bin/env npx tsx
/**
 * `#2037`: import a `play.html` Single-Player play recording bundle (`*.d2play.json`).
 *
 * 1. Splits the bundle into `<name>.d2s`, `<name>.json` (Oracle scenario) and `<name>.d2cap`.
 * 2. `--verify-ts`: replays the recording on a fresh TS kernel (`LocalKernelD2gsAdapter113c` with
 *    the packed DRLG bundle) and requires a zero-divergence S2C stream.
 * 3. `--oracle`: runs the scenario on the real 1.13c DLLs under Wine
 *    (`tools/oracle/run-headless-oracle.sh`), stores `<name>.dll-trace.ndjson.gz` (deliberately not
 *    `*.oracle.ndjson.gz`, which is reserved for the K0-K6 golden scenario inventory) and requires the
 *    recorded S2C stream to be in exact per-frame lockstep with the DLL from frame 3 on.
 *
 * Usage:
 *   npx tsx tools/oracle/import-play-recording.ts <bundle.d2play.json>
 *     [--out-dir <dir>] [--name <name>] [--tiles <public/act-packs/tiles>] [--verify-ts] [--oracle]
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

import { parseD2CapJsonl } from '../../src/netproto/index.ts'

import { createMapServiceAreaLevelSource } from '../../src/client/map/map-service-area-source.ts'
import {
  parsePlayRecordingBundle113c,
  playRecordingBase64ToBytes,
  replayPlayRecording113c,
  sanitizePlayRecordingName113c,
  type PlayRecordingBundle113c,
} from '../../src/server/index.ts'
import { createAreaBootstrapResolver } from '../../src/server/world/area-bootstrap.ts'
import { loadMapServiceFromDir } from '../lib/node-map-loader.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '../..')
const LOG = '[import-play-recording]'

export interface ImportPlayRecordingOptions {
  readonly bundlePath: string
  readonly outDir?: string | undefined
  readonly name?: string | undefined
  readonly tilesDir?: string | undefined
  readonly verifyTs?: boolean | undefined
  readonly oracle?: boolean | undefined
}

export interface ImportedPlayRecording {
  readonly name: string
  readonly outDir: string
  readonly d2sPath: string
  readonly scenarioPath: string
  readonly d2capPath: string
  readonly oracleTracePath: string | null
  readonly frames: number
  readonly inputs: number
}

/** Oracle scenario JSON consumed by `tools/oracle/run-headless-oracle.sh`. */
export function buildOracleScenarioJson(
  bundle: PlayRecordingBundle113c,
  name: string,
  savePath: string,
): Record<string, unknown> {
  const sc = bundle.scenario
  return {
    name,
    description: sc.description,
    source: 'play-recording',
    seed: sc.seed,
    save: savePath,
    difficulty: sc.difficulty,
    playersX: sc.playersX,
    areaId: sc.areaId,
    charClass: sc.charClass,
    charName: sc.charName,
    frames: sc.frames,
    // The headless host needs the frame-2 snapshot for `ReplayKernel113c`-style replays.
    oracleSnapshot: [2],
    inputs: sc.inputs.map((i) => ({
      frame: i.frame + PLAY_RECORDING_INPUT_FRAME_OFFSET,
      c2s: i.c2s,
      ...(i.paused === true ? { paused: true } : {}),
    })),
  }
}

/**
 * Frame mapping between a recording and the real 1.13c DLL host (`d2host-113c.exe`).
 *
 * A full-DRLG Single Player game follows the `Game.exe` logon order and joins at kernel frame `2`,
 * the frame the DLL host logs the join in; from then on the kernel frame equals the DLL's
 * `dwGameFrame`. The bridge dispatches a C2S enqueued at frame `n` at the start of step
 * `n -> n + 1`, which is how the DLL host applies a scenario input labelled `n + 1`. Hence, for a
 * recording that joined at frame `2`:
 * - an input recorded at kernel frame `n` is fed to the DLL as scenario frame `n + 1`;
 * - a `.d2cap` S2C record stamped `t = 1000 + 40 * k` belongs to DLL frame `k`;
 * - a recording exported at kernel frame `N` needs `N` DLL frames.
 */
export const PLAY_RECORDING_JOIN_KERNEL_FRAME = 2
export const PLAY_RECORDING_INPUT_FRAME_OFFSET = 1
export const PLAY_RECORDING_JOIN_DLL_FRAME = 2

/**
 * S2C opcodes `d2oracle` cannot observe: its `CLIENTS_QueuePacket` hook is only armed between
 * `on_pre_frame` and `on_frame`, while `0x8F Pong` and the `0x6FC4D500 -> 0x6FC4BE20` client-sync
 * cadence (`0x95`/`0x96`/`0x18..0x1C`) are queued outside the frame update. None of these opcodes
 * occurs in any real-DLL golden trace in the repository.
 */
export const ORACLE_INVISIBLE_S2C_OPCODES: ReadonlySet<number> = new Set([
  0x8f, 0x95, 0x96, 0x18, 0x19, 0x1a, 0x1b, 0x1c,
])

/** First DLL frame of the strict lockstep window (the frame after the join burst, as in K5/K6). */
export const PLAY_RECORDING_FIRST_LOCKSTEP_FRAME = 3

export interface OracleLockstepDivergence {
  readonly frame: number
  readonly oracle: readonly string[]
  readonly recording: readonly string[]
}

export interface OracleLockstepReport {
  readonly firstFrame: number
  readonly lastFrame: number
  readonly framesCompared: number
  readonly matchingFrames: number
  readonly oraclePackets: number
  readonly recordingPackets: number
  /** First frame in `[firstFrame, lastFrame]` whose S2C packets differ, or `null` on full lockstep. */
  readonly firstDivergence: OracleLockstepDivergence | null
  /** Join burst (DLL frame `2`): packets the DLL emitted that the recording lacks, as a multiset. */
  readonly joinOraclePackets: number
  readonly joinOraclePacketsMissingFromRecording: number
}

/**
 * Compare the real 1.13c DLL S2C stream against the recorded browser session frame by frame.
 * Frames `>= PLAY_RECORDING_FIRST_LOCKSTEP_FRAME` are compared strictly (exact packets, exact
 * order, after dropping `ORACLE_INVISIBLE_S2C_OPCODES` from the recording); the join burst is only
 * summarized because `d2oracle` cannot see the handshake-phase packets.
 */
export function compareOracleWithRecording(
  oracleNdjson: string,
  d2capText: string,
  lastFrame: number,
): OracleLockstepReport {
  const oracle = new Map<number, string[]>()
  const lines = oracleNdjson.split('\n')
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!.trim()
    if (line.length === 0) continue
    const row = JSON.parse(line) as { frame: number; s2c?: unknown }
    oracle.set(row.frame, Array.isArray(row.s2c) ? (row.s2c as string[]) : [])
  }
  const recording = new Map<number, string[]>()
  const cap = parseD2CapJsonl(d2capText)
  for (const r of cap.records) {
    if (r.conn !== 'game' || r.dir !== 's2c') continue
    const opcode = Number.parseInt(r.hex.slice(0, 2), 16)
    if (ORACLE_INVISIBLE_S2C_OPCODES.has(opcode)) continue
    const k = (r.t - 1000) / 40
    if (!Number.isInteger(k) || k < 0) {
      throw new Error(`.d2cap S2C record has a non-frame timestamp t=${r.t}`)
    }
    const frame = k
    const list = recording.get(frame)
    if (list === undefined) recording.set(frame, [r.hex])
    else list.push(r.hex)
  }

  const firstFrame = PLAY_RECORDING_FIRST_LOCKSTEP_FRAME
  let matchingFrames = 0
  let oraclePackets = 0
  let recordingPackets = 0
  let firstDivergence: OracleLockstepDivergence | null = null
  for (let f = firstFrame; f <= lastFrame; f++) {
    const o = oracle.get(f)
    if (o === undefined) {
      throw new Error(`Real DLL trace has no frame ${f} (trace ends early)`)
    }
    const c = recording.get(f) ?? []
    oraclePackets += o.length
    recordingPackets += c.length
    if (o.length === c.length && o.every((hex, i) => hex === c[i])) matchingFrames++
    else if (firstDivergence === null) firstDivergence = { frame: f, oracle: o, recording: c }
  }

  const joinOracle = oracle.get(PLAY_RECORDING_JOIN_DLL_FRAME) ?? []
  const joinPool = new Map<string, number>()
  for (const hex of recording.get(PLAY_RECORDING_JOIN_DLL_FRAME) ?? []) joinPool.set(hex, (joinPool.get(hex) ?? 0) + 1)
  let joinMissing = 0
  for (const hex of joinOracle) {
    const left = joinPool.get(hex) ?? 0
    if (left > 0) joinPool.set(hex, left - 1)
    else joinMissing++
  }

  return {
    firstFrame,
    lastFrame,
    framesCompared: Math.max(0, lastFrame - firstFrame + 1),
    matchingFrames,
    oraclePackets,
    recordingPackets,
    firstDivergence,
    joinOraclePackets: joinOracle.length,
    joinOraclePacketsMissingFromRecording: joinMissing,
  }
}

function repoRelativeOrAbsolute(path: string): string {
  const rel = relative(REPO_ROOT, path)
  return rel.startsWith('..') || isAbsolute(rel) ? path : rel.split('\\').join('/')
}

export async function importPlayRecording(
  options: ImportPlayRecordingOptions,
): Promise<ImportedPlayRecording> {
  const bundle = parsePlayRecordingBundle113c(
    JSON.parse(readFileSync(resolve(options.bundlePath), 'utf8')),
  )
  const name =
    options.name !== undefined ? sanitizePlayRecordingName113c(options.name) : bundle.name
  const outDir = resolve(
    options.outDir !== undefined
      ? options.outDir
      : join(REPO_ROOT, 'tests/fixtures/oracle/play', name),
  )
  mkdirSync(outDir, { recursive: true })

  const d2sPath = join(outDir, `${name}.d2s`)
  const scenarioPath = join(outDir, `${name}.json`)
  const d2capPath = join(outDir, `${name}.d2cap`)
  writeFileSync(d2sPath, playRecordingBase64ToBytes(bundle.d2sBase64))
  writeFileSync(
    scenarioPath,
    JSON.stringify(buildOracleScenarioJson(bundle, name, repoRelativeOrAbsolute(d2sPath)), null, 2) +
      '\n',
  )
  writeFileSync(d2capPath, bundle.d2cap)
  console.log(
    `${LOG} ${name}: ${bundle.scenario.frames} frames, ${bundle.scenario.inputs.length} inputs -> ${repoRelativeOrAbsolute(outDir)}`,
  )

  if (options.verifyTs === true) {
    const tilesDir = resolve(
      options.tilesDir !== undefined ? options.tilesDir : join(REPO_ROOT, 'public/act-packs/tiles'),
    )
    if (!existsSync(join(tilesDir, 'index.json'))) {
      throw new Error(`Missing packed tiles at ${tilesDir} (pass --tiles <public/act-packs/tiles>)`)
    }
    const mapService = await loadMapServiceFromDir(tilesDir)
    if (mapService.getDrlgBundleData() === null) {
      throw new Error(`Packed tiles at ${tilesDir} carry no DRLG bundle`)
    }
    const res = replayPlayRecording113c(bundle, {
      resolveAreaBootstrap: createAreaBootstrapResolver(createMapServiceAreaLevelSource(mapService)),
    })
    if (res.firstMismatch !== null) {
      throw new Error(`TS kernel replay diverged: ${JSON.stringify(res.firstMismatch)}`)
    }
    console.log(
      `${LOG} TS kernel replay: ${res.framesStepped} frames, ${res.s2cPacketsActual} S2C packets, ${res.s2cBytesCompared} bytes, zero divergence`,
    )
  }

  let oracleTracePath: string | null = null
  if (options.oracle === true) {
    const rawTrace = join(outDir, `${name}.dll-trace.ndjson`)
    const run = spawnSync(
      join(REPO_ROOT, 'tools/oracle/run-headless-oracle.sh'),
      [scenarioPath, rawTrace],
      { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    )
    if (run.status !== 0 || !existsSync(rawTrace)) {
      throw new Error(
        `Real 1.13c DLL run failed (rc=${String(run.status)}):\n${run.stderr.slice(-4000)}`,
      )
    }
    oracleTracePath = `${rawTrace}.gz`
    const rawTraceBytes = readFileSync(rawTrace)
    writeFileSync(oracleTracePath, gzipSync(rawTraceBytes, { level: 9 }))
    const joinFrame = bundle.scenario.handshakeInputs[0]?.frame
    if (joinFrame !== PLAY_RECORDING_JOIN_KERNEL_FRAME) {
      throw new Error(
        `Recording joined at kernel frame ${String(joinFrame)}; real-DLL lockstep needs a full-DRLG Single Player recording that joins at frame ${PLAY_RECORDING_JOIN_KERNEL_FRAME}`,
      )
    }
    const cmp = compareOracleWithRecording(
      rawTraceBytes.toString('utf8'),
      bundle.d2cap,
      bundle.scenario.frames,
    )
    console.log(
      `${LOG} real DLL lockstep F${cmp.firstFrame}..F${cmp.lastFrame}: ${cmp.matchingFrames}/${cmp.framesCompared} frames identical (${cmp.oraclePackets} DLL / ${cmp.recordingPackets} recorded S2C packets)`,
    )
    console.log(
      `${LOG} join burst (F2, informational): ${cmp.joinOraclePackets - cmp.joinOraclePacketsMissingFromRecording}/${cmp.joinOraclePackets} DLL packets present in the recording`,
    )
    if (cmp.firstDivergence !== null) {
      const d = cmp.firstDivergence
      throw new Error(
        `Real DLL lockstep diverged at F${d.frame}:\n  DLL:       ${d.oracle.join(' | ') || '<none>'}\n  recording: ${d.recording.join(' | ') || '<none>'}`,
      )
    }
    rmSync(rawTrace)
    rmSync(`${rawTrace}.d`, { recursive: true, force: true })
    console.log(`${LOG} real 1.13c DLL trace: ${repoRelativeOrAbsolute(oracleTracePath)}`)
  }

  return {
    name,
    outDir,
    d2sPath,
    scenarioPath,
    d2capPath,
    oracleTracePath,
    frames: bundle.scenario.frames,
    inputs: bundle.scenario.inputs.length,
  }
}

function parseCli(argv: readonly string[]): ImportPlayRecordingOptions {
  let bundlePath: string | undefined
  let outDir: string | undefined
  let name: string | undefined
  let tilesDir: string | undefined
  let verifyTs = false
  let oracle = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    const value = (flag: string): string => {
      const v = argv[++i]
      if (v === undefined) throw new Error(`${flag} requires a value`)
      return v
    }
    if (arg === '--out-dir') outDir = value(arg)
    else if (arg === '--name') name = value(arg)
    else if (arg === '--tiles') tilesDir = value(arg)
    else if (arg === '--verify-ts') verifyTs = true
    else if (arg === '--oracle') oracle = true
    else if (arg.startsWith('--')) throw new Error(`Unknown option ${arg}`)
    else if (bundlePath === undefined) bundlePath = arg
    else throw new Error(`Unexpected argument ${arg}`)
  }
  if (bundlePath === undefined) {
    throw new Error(
      'Usage: import-play-recording.ts <bundle.d2play.json> [--out-dir <dir>] [--name <name>] [--tiles <dir>] [--verify-ts] [--oracle]',
    )
  }
  return { bundlePath, outDir, name, tilesDir, verifyTs, oracle }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  importPlayRecording(parseCli(process.argv.slice(2))).then(
    () => process.exit(0),
    (err) => {
      console.error(`${LOG} FAIL:`, err instanceof Error ? err.message : err)
      process.exit(1)
    },
  )
}
