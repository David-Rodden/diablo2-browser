/**
 * `#2037` / `#2053` play-recording fixtures (manual `tests/fixtures/oracle/play/recordings/` and
 * K7 bot `tests/fixtures/oracle/play/bot-recordings/`).
 *
 * Each non-blocked recording is a Single Player session (save + C2S inputs) exported by the
 * `play.html` recorder or the headless K7 bot, together with the trace of the same save + inputs
 * on the real 1.13c `D2Game.dll` / `D2Common.dll`.
 *
 * Manual recordings keep 100% strict `#2037` gates (required unique `issue`, 1-to-1 fixtures on
 * disk, exact frame/match counts, exact first packet & unit-state divergence).
 *
 * Bot recordings support optional `issue`, `outcome` (`'zero-divergence' | 'diverged' | 'blocked'`),
 * `exceptionReason` (which requires a positive integer `issue` per Q2), null-safe non-regression
 * via `hasDivergenceRegressed` on BOTH `dllFirstDivergence` and `dllFirstStateDivergence`, and
 * clean empty-manifest (`recordings: []`) handling.
 */

import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { createMapServiceAreaLevelSource } from '../../../src/client/map/map-service-area-source.ts'
import { parsePlayRecordingBundle113c, replayPlayRecording113c } from '../../../src/server/index.ts'
import { createAreaBootstrapResolver } from '../../../src/server/world/area-bootstrap.ts'
import { loadMapServiceFromDir } from '../../../tools/lib/node-map-loader.ts'
import {
  PLAY_RECORDING_FIRST_LOCKSTEP_FRAME,
  PLAY_RECORDING_JOIN_KERNEL_FRAME,
  compareOracleWithRecording,
} from '../../../tools/oracle/import-play-recording.ts'
import {
  auditPlayRecordingDirectory,
  hasDivergenceRegressed,
  readPlayRecordingManifest,
  resolvePlayRecordingDir,
  upsertPlayRecordingManifestEntry,
  type PlayRecordingDirectoryMode,
  type PlayRecordingManifestEntry,
} from '../../../tools/oracle/play-recording-manifest.ts'
import { createUnitStateProbe } from '../../../tools/oracle/rerecord-play-recordings.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '../../..')
const TILES_PACK_DIR = resolve(REPO_ROOT, 'public/act-packs/tiles')
const PLAY_FIXTURES_ROOT = resolve(REPO_ROOT, 'tests/fixtures/oracle/play')

type AreaBootstrapResolver = ReturnType<typeof createAreaBootstrapResolver>

interface EntryVerificationOutcome {
  readonly actualPktDiv: number | null
  readonly actualStateDiv: number | null
  readonly matchingFrames: number
  readonly framesCompared: number
}

async function loadBootstrapResolver(): Promise<AreaBootstrapResolver> {
  const mapService = await loadMapServiceFromDir(TILES_PACK_DIR)
  expect(mapService.getDrlgBundleData()).not.toBeNull()
  return createAreaBootstrapResolver(createMapServiceAreaLevelSource(mapService))
}

async function assertPlayRecordingEntry(
  dir: string,
  mode: PlayRecordingDirectoryMode,
  entry: PlayRecordingManifestEntry,
  preloadedResolver?: AreaBootstrapResolver,
): Promise<EntryVerificationOutcome | null> {
  if (mode === 'bot' && entry.outcome === 'blocked') {
    expect(typeof entry.blockedError === 'string' && entry.blockedError.trim().length > 0).toBe(
      true,
    )
    expect(typeof entry.cellId === 'string' && entry.cellId.trim().length > 0).toBe(true)
    expect(existsSync(resolve(dir, `${entry.name}.d2play.json`))).toBe(false)
    expect(existsSync(resolve(dir, `${entry.name}.dll-trace.ndjson.gz`))).toBe(false)
    if (entry.issue !== undefined) {
      expect(Number.isInteger(entry.issue) && entry.issue > 0).toBe(true)
    }
    if (entry.exceptionReason !== undefined) {
      expect(entry.exceptionReason.trim().length).toBeGreaterThan(0)
      expect(typeof entry.issue === 'number' && Number.isInteger(entry.issue) && entry.issue > 0).toBe(
        true,
      )
    }
    return null
  }

  const bundle = parsePlayRecordingBundle113c(
    JSON.parse(readFileSync(resolve(dir, `${entry.name}.d2play.json`), 'utf8')),
  )
  const sc = bundle.scenario
  expect(sc.frames).toBe(entry.frames)
  expect(sc.inputs.length).toBe(entry.inputs)
  expect(sc.handshakeInputs[0]?.frame).toBe(PLAY_RECORDING_JOIN_KERNEL_FRAME)

  // Real DLL comparison of the recorded stream.
  const oracleText = gunzipSync(
    readFileSync(resolve(dir, `${entry.name}.dll-trace.ndjson.gz`)),
  ).toString('utf8')
  const cmp = compareOracleWithRecording(oracleText, bundle.d2cap, sc.frames)
  expect(cmp.framesCompared).toBe(entry.dllFramesCompared)
  const actualPktDiv = cmp.firstDivergence === null ? null : cmp.firstDivergence.frame

  // Stage 1: today's kernel reproduces the recording byte-for-byte + frame-by-frame unit state.
  const resolveAreaBootstrap = preloadedResolver ?? (await loadBootstrapResolver())
  const probe = createUnitStateProbe(oracleText)
  const replay = replayPlayRecording113c(bundle, {
    resolveAreaBootstrap,
    onFrame: probe.onFrame,
  })
  expect(replay.firstMismatch).toBeNull()
  const stateDiv = probe.first()
  const actualStateDiv = stateDiv === null ? null : stateDiv.frame
  expect(replay.framesStepped).toBe(sc.frames - PLAY_RECORDING_JOIN_KERNEL_FRAME)
  expect(replay.inputsFed).toBe(sc.inputs.length)
  expect(replay.s2cPacketsActual).toBe(replay.s2cPacketsExpected)

  if (mode === 'manual') {
    expect(cmp.matchingFrames).toBe(entry.dllMatchingFrames)
    expect(actualPktDiv).toBe(entry.dllFirstDivergence)
    expect(hasDivergenceRegressed(entry.dllFirstDivergence, actualPktDiv)).toBe(false)
    if (entry.dllFirstDivergence === null) {
      expect(cmp.matchingFrames).toBe(cmp.framesCompared)
    }
    expect(actualStateDiv).toBe(entry.dllFirstStateDivergence)
    expect(hasDivergenceRegressed(entry.dllFirstStateDivergence, actualStateDiv)).toBe(false)
    if (entry.dllFirstDivergence === null) {
      expect(stateDiv).toBeNull()
    }
  } else {
    if (entry.issue !== undefined) {
      expect(Number.isInteger(entry.issue) && entry.issue > 0).toBe(true)
    }
    if (entry.exceptionReason !== undefined) {
      expect(entry.exceptionReason.trim().length).toBeGreaterThan(0)
      expect(typeof entry.issue === 'number' && Number.isInteger(entry.issue) && entry.issue > 0).toBe(
        true,
      )
    }
    const isZeroDivergence =
      entry.outcome === 'zero-divergence' ||
      (entry.outcome === undefined &&
        entry.dllFirstDivergence === null &&
        entry.dllFirstStateDivergence === null)
    if (isZeroDivergence) {
      expect(actualPktDiv).toBeNull()
      expect(actualStateDiv).toBeNull()
      expect(cmp.matchingFrames).toBe(cmp.framesCompared)
    } else {
      // Null-safe non-regression gate on BOTH S2C packets and unit state.
      expect(hasDivergenceRegressed(entry.dllFirstDivergence, actualPktDiv)).toBe(false)
      expect(hasDivergenceRegressed(entry.dllFirstStateDivergence, actualStateDiv)).toBe(false)
      if (actualPktDiv === null) {
        expect(cmp.matchingFrames).toBe(cmp.framesCompared)
      }
    }
  }

  return {
    actualPktDiv,
    actualStateDiv,
    matchingFrames: cmp.matchingFrames,
    framesCompared: cmp.framesCompared,
  }
}

function registerPlayRecordingSuite(options: {
  readonly title: string
  readonly dir: string
  readonly mode: PlayRecordingDirectoryMode
}): void {
  const { title, dir, mode } = options
  const manifest = readPlayRecordingManifest(dir)

  describe(title, () => {
    it(
      mode === 'manual'
        ? 'manifest lists exactly the fixtures on disk, one tracking issue each'
        : 'bot manifest lists non-blocked fixtures on disk and satisfies K7 schema invariants',
      () => {
        const audit = auditPlayRecordingDirectory(dir, mode)
        expect(audit.errors).toEqual([])
        if (mode === 'manual') {
          const names = manifest.recordings.map((r) => r.name)
          expect([...names].sort()).toEqual([...audit.bundleNames])
          expect([...names].sort()).toEqual([...audit.traceNames])
          expect(new Set(manifest.recordings.map((r) => r.issue)).size).toBe(names.length)
          for (const r of manifest.recordings) {
            expect(r.dllFramesCompared).toBe(r.frames - PLAY_RECORDING_FIRST_LOCKSTEP_FRAME + 1)
            expect(r.dllMatchingFrames).toBeGreaterThan(0)
            expect(r.dllMatchingFrames).toBeLessThanOrEqual(r.dllFramesCompared)
          }
        }
      },
    )

    for (const entry of manifest.recordings) {
      const issueLabel = entry.issue !== undefined ? ` (#${entry.issue})` : ''
      const statusLabel =
        mode === 'bot' && entry.outcome === 'blocked'
          ? `blocked (${entry.cellId ?? entry.name})`
          : entry.dllFirstDivergence === null && entry.dllFirstStateDivergence === null
            ? 'full lockstep'
            : `first divergence pkt=${entry.dllFirstDivergence === null ? 'none' : `F${entry.dllFirstDivergence}`} state=${entry.dllFirstStateDivergence === null ? 'none' : `F${entry.dllFirstStateDivergence}`}`
      it(
        `${entry.name}${issueLabel}: ${mode === 'bot' && entry.outcome === 'blocked' ? statusLabel : `kernel replay is byte-identical; real DLL ${statusLabel}`}`,
        async () => {
          await assertPlayRecordingEntry(dir, mode, entry)
        },
        120_000,
      )
    }
  })
}

registerPlayRecordingSuite({
  title: '[#2037] play-recording fixtures vs TS kernel and real 1.13c DLL',
  dir: resolvePlayRecordingDir('manual'),
  mode: 'manual',
})

registerPlayRecordingSuite({
  title: '[#2053] bot play-recording fixtures vs TS kernel and real 1.13c DLL',
  dir: resolvePlayRecordingDir('bot'),
  mode: 'bot',
})

describe('[#2053] parameterized bot suite verification with sample bot recordings', () => {
  it('passes with zero-divergence, non-regressed diverged, and blocked bot entries and catches both packet and state regressions', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'd2w-bot-suite-sample-'))
    try {
      const sampleBundlePath = join(PLAY_FIXTURES_ROOT, 'play-town-walk.d2play.json')
      const sampleTracePath = join(PLAY_FIXTURES_ROOT, 'play-town-walk.dll-trace.ndjson.gz')
      const sampleBundle = parsePlayRecordingBundle113c(
        JSON.parse(readFileSync(sampleBundlePath, 'utf8')),
      )
      const resolver = await loadBootstrapResolver()

      // 1. Sample zero-divergence bot recording (no issue required)
      const zeroName = 'g1-sample-town-walk'
      writeFileSync(
        join(tmpDir, `${zeroName}.d2play.json`),
        JSON.stringify({ ...sampleBundle, name: zeroName }),
      )
      copyFileSync(sampleTracePath, join(tmpDir, `${zeroName}.dll-trace.ndjson.gz`))
      const zeroEntry: PlayRecordingManifestEntry = {
        name: zeroName,
        frames: sampleBundle.scenario.frames,
        inputs: sampleBundle.scenario.inputs.length,
        dllFramesCompared: sampleBundle.scenario.frames - PLAY_RECORDING_FIRST_LOCKSTEP_FRAME + 1,
        dllMatchingFrames: sampleBundle.scenario.frames - PLAY_RECORDING_FIRST_LOCKSTEP_FRAME + 1,
        dllFirstDivergence: null,
        dllFirstStateDivergence: null,
        outcome: 'zero-divergence',
        cellId: zeroName,
        group: 'G1',
        frozenAt: '2026-12-06T00:00:00Z',
      }
      upsertPlayRecordingManifestEntry(tmpDir, zeroEntry)

      // 2. Sample diverged bot recording whose trace has a synthetic unit-state-only mismatch at F20
      //    (packets stay 100% lockstep -> dllFirstDivergence: null, dllFirstStateDivergence: 20).
      const divName = 'g1-sample-state-diverged'
      writeFileSync(
        join(tmpDir, `${divName}.d2play.json`),
        JSON.stringify({ ...sampleBundle, name: divName }),
      )
      const traceLines = gunzipSync(readFileSync(sampleTracePath)).toString('utf8').split('\n')
      const stateTamperedLines = traceLines.map((line) => {
        if (line.startsWith('{"frame":20,')) {
          const row = JSON.parse(line) as { frame: number; t0: number[][] }
          const mutatedT0 = row.t0.map((u, idx) =>
            idx === 0 ? [u[0]!, u[1]!, u[2]!, u[3]! + 1, u[4]!, u[5]!, u[6]!, ...u.slice(7)] : u,
          )
          return JSON.stringify({ ...row, t0: mutatedT0 })
        }
        return line
      })
      writeFileSync(
        join(tmpDir, `${divName}.dll-trace.ndjson.gz`),
        gzipSync(Buffer.from(stateTamperedLines.join('\n'), 'utf8')),
      )
      const divergedEntry: PlayRecordingManifestEntry = {
        name: divName,
        issue: 2060,
        frames: sampleBundle.scenario.frames,
        inputs: sampleBundle.scenario.inputs.length,
        dllFramesCompared: sampleBundle.scenario.frames - PLAY_RECORDING_FIRST_LOCKSTEP_FRAME + 1,
        dllMatchingFrames: sampleBundle.scenario.frames - PLAY_RECORDING_FIRST_LOCKSTEP_FRAME + 1,
        dllFirstDivergence: null,
        dllFirstStateDivergence: 20,
        outcome: 'diverged',
        cellId: divName,
        group: 'G1',
        exceptionReason: 'Synthetic sample state divergence for parameterized bot harness check',
      }
      upsertPlayRecordingManifestEntry(tmpDir, divergedEntry)

      // 3. Sample packet-diverged bot recording whose trace has a synthetic S2C mismatch at F15
      //    (unit state stays 100% lockstep -> dllFirstDivergence: 15, dllFirstStateDivergence: null).
      const pktDivName = 'g1-sample-packet-diverged'
      writeFileSync(
        join(tmpDir, `${pktDivName}.d2play.json`),
        JSON.stringify({ ...sampleBundle, name: pktDivName }),
      )
      const packetTamperedLines = traceLines.map((line) => {
        if (line.startsWith('{"frame":15,')) {
          const row = JSON.parse(line) as { frame: number; s2c?: string[] }
          return JSON.stringify({ ...row, s2c: [...(row.s2c ?? []), '8a010203'] })
        }
        return line
      })
      writeFileSync(
        join(tmpDir, `${pktDivName}.dll-trace.ndjson.gz`),
        gzipSync(Buffer.from(packetTamperedLines.join('\n'), 'utf8')),
      )
      const framesCompared = sampleBundle.scenario.frames - PLAY_RECORDING_FIRST_LOCKSTEP_FRAME + 1
      const packetDivergedEntry: PlayRecordingManifestEntry = {
        name: pktDivName,
        issue: 2060,
        frames: sampleBundle.scenario.frames,
        inputs: sampleBundle.scenario.inputs.length,
        dllFramesCompared: framesCompared,
        dllMatchingFrames: framesCompared - 1,
        dllFirstDivergence: 15,
        dllFirstStateDivergence: null,
        outcome: 'diverged',
        cellId: pktDivName,
        group: 'G1',
        exceptionReason: 'Synthetic sample packet divergence for parameterized bot harness check',
      }
      upsertPlayRecordingManifestEntry(tmpDir, packetDivergedEntry)

      // 4. Sample blocked bot entry (no .d2play.json or .dll-trace.ndjson.gz on disk)
      const blockedEntry: PlayRecordingManifestEntry = {
        name: 'g2-sample-blocked',
        issue: 2061,
        frames: 0,
        inputs: 0,
        dllFramesCompared: 0,
        dllMatchingFrames: 0,
        dllFirstDivergence: null,
        dllFirstStateDivergence: null,
        outcome: 'blocked',
        cellId: 'g2-sample-blocked',
        group: 'G2',
        blockedFunction: '0x6FC81234',
        blockedError: 'Unsupported opcode in synthetic test',
        exceptionReason: 'Documented synthetic blocked cell',
      }
      upsertPlayRecordingManifestEntry(tmpDir, blockedEntry)

      // Directory audit passes cleanly with all 3 outcome types.
      const audit = auditPlayRecordingDirectory(tmpDir, 'bot')
      expect(audit.errors).toEqual([])
      expect(audit.manifest.recordings.map((r) => r.name)).toEqual([
        pktDivName,
        divName,
        zeroName,
        'g2-sample-blocked',
      ])

      // All 4 entries verify cleanly through the exact parameterized entry verifier.
      const zeroRes = await assertPlayRecordingEntry(tmpDir, 'bot', zeroEntry, resolver)
      expect(zeroRes?.actualPktDiv).toBeNull()
      expect(zeroRes?.actualStateDiv).toBeNull()

      const divRes = await assertPlayRecordingEntry(tmpDir, 'bot', divergedEntry, resolver)
      expect(divRes?.actualPktDiv).toBeNull()
      expect(divRes?.actualStateDiv).toBe(20)

      const pktDivRes = await assertPlayRecordingEntry(tmpDir, 'bot', packetDivergedEntry, resolver)
      expect(pktDivRes?.actualPktDiv).toBe(15)
      expect(pktDivRes?.actualStateDiv).toBeNull()

      // Improved packet divergence (previous F10 -> actual F15, state still null) also passes.
      const improvedPktEntry: PlayRecordingManifestEntry = {
        ...packetDivergedEntry,
        dllFirstDivergence: 10,
      }
      const improvedPktRes = await assertPlayRecordingEntry(
        tmpDir,
        'bot',
        improvedPktEntry,
        resolver,
      )
      expect(improvedPktRes?.actualPktDiv).toBe(15)
      expect(improvedPktRes?.actualStateDiv).toBeNull()

      const blockedRes = await assertPlayRecordingEntry(tmpDir, 'bot', blockedEntry, resolver)
      expect(blockedRes).toBeNull()

      // Negative controls for unit-state regressions (later -> earlier and null -> F).
      const stricterStateEntry: PlayRecordingManifestEntry = {
        ...divergedEntry,
        dllFirstStateDivergence: 30,
      }
      await expect(
        assertPlayRecordingEntry(tmpDir, 'bot', stricterStateEntry, resolver),
      ).rejects.toThrow()

      const zeroClaimOnStateDiverged: PlayRecordingManifestEntry = {
        ...divergedEntry,
        dllFirstStateDivergence: null,
        outcome: 'zero-divergence',
      }
      await expect(
        assertPlayRecordingEntry(tmpDir, 'bot', zeroClaimOnStateDiverged, resolver),
      ).rejects.toThrow()

      // Negative controls for S2C packet regressions (null -> F and later -> earlier,
      // including when unit state stays lockstep or improves from F25 -> null).
      const zeroClaimOnPacketDiverged: PlayRecordingManifestEntry = {
        ...packetDivergedEntry,
        dllMatchingFrames: framesCompared,
        dllFirstDivergence: null,
        dllFirstStateDivergence: null,
        outcome: 'zero-divergence',
      }
      await expect(
        assertPlayRecordingEntry(tmpDir, 'bot', zeroClaimOnPacketDiverged, resolver),
      ).rejects.toThrow()

      const nullPktToDivergedWithStateImproved: PlayRecordingManifestEntry = {
        ...packetDivergedEntry,
        dllMatchingFrames: framesCompared,
        dllFirstDivergence: null,
        dllFirstStateDivergence: 25,
        outcome: 'diverged',
      }
      await expect(
        assertPlayRecordingEntry(tmpDir, 'bot', nullPktToDivergedWithStateImproved, resolver),
      ).rejects.toThrow()

      const stricterPacketEntry: PlayRecordingManifestEntry = {
        ...packetDivergedEntry,
        dllFirstDivergence: 30,
        dllFirstStateDivergence: null,
      }
      await expect(
        assertPlayRecordingEntry(tmpDir, 'bot', stricterPacketEntry, resolver),
      ).rejects.toThrow()

      const stricterPacketWithStateImproved: PlayRecordingManifestEntry = {
        ...packetDivergedEntry,
        dllFirstDivergence: 30,
        dllFirstStateDivergence: 25,
      }
      await expect(
        assertPlayRecordingEntry(tmpDir, 'bot', stricterPacketWithStateImproved, resolver),
      ).rejects.toThrow()
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  }, 120_000)
})
