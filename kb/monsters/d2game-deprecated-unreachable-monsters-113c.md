# Deprecated / Unreachable `MonStats.txt` & `MonAI.txt` Audit (v1.13c)

> Authoritative exclusion ledger for Tier 2 real-DLL coverage reporting (`tools/oracle/report-parity-metrics.ts` → `docs/oracle/coverage.md`).
> Companion proofs: [`d2game-secondary-entities-reachability-113c.md`](./d2game-secondary-entities-reachability-113c.md) (`#2109`, 14 unplaced secondary entities) and [`d2game-expansion-summons-414-429-431-113c.md`](./d2game-expansion-summons-414-429-431-113c.md) (4 unspawnable expansion summon rows).

## 1. Methodology & Exhaustive Verification

Every row listed in Sections 2 and 3 below was verified against the unmodified v1.13c shipped archives (`Patch_D2.mpq` > `d2exp.mpq` > `d2data.mpq`) and native binaries (`D2Game.dll` SHA-1 `b452c203…`, `D2Common.dll`):

1. **MPQ Excel tables** (`0` active references):
   - `Levels.txt`: `mon1..10`, `nmon1..10`, `umon1..10`, `cmon1..4`, `smon1..4` — **0 hits**.
   - `SuperUniques.txt` (`Class`), `Skills.txt` (`summon`), `Hireling.txt` (`Class`, only `{271, 338, 359, 561}`), `UniqueItems.txt` / `Runes.txt` / `SetItems.txt` (`reanimate`, only `1:skeleton2`) — **0 hits**.
   - `MonStats.txt` (`spawn`, `minion1`, `minion2`): **0 references from any reachable row** (only self-references or references from other excluded rows, noted inline with `*`).
2. **Exhaustive DS1 decode** (`LvlPrest.txt` `File1..6` ∪ `LvlSub.txt` `File`):
   - All **`2,077` unique DS1 files** decoded (`2,077` ok, `0` missing, `0` errors).
   - Every excluded row has **`0` placements** across all 2,077 DS1 files (including rows with dangling `MonPreset.txt` slots: `A1[14] 185:camel`, `A1[22] 272:rogue3`, `A2[54] 377:act2guard4`, `A2[55] 378:act2guard5`, `A3[23] 354:trap-melee`, `A5[22] 535:act5barb3`).
3. **`D2Game.dll` & `D2Common.dll` spawn-path audit**:
   - Direct-constant scan across all calls to `MONSTER_Create` (`0x6FD0EF10`), `MONSTER_SpawnAtCoords` (`0x6FD0F450`), `MONSTER_SpawnSubClassMinionInRing` (`0x6FD0DF20`), `MONSTER_SpawnPresetOrEvilUrn` (`0x6FC66F70`), `ROOM_SpawnMonsterPreset` (`0x6FC67CF0`), `OBJ_SpawnMonsterFromObjectInRings` (`0x6FC8A050`), and chest trap spawner (`0x6FC8B7A0`): **`0` hits**.
   - `ROOM_SpawnMonsterPreset` (`0x6FC67CF0`): `MonPlace` `14:place_talkingrogue`, `15:place_talkingguard`, `16:place_dumbguard` all return `0`; `31:place_deadbarb` spawns only `522:act5barb1` (empty `NextInClass`); `0x1f2→0x1f3` and `0x205→0x206` remap only `catapult2→3` / `catapultspotter2→3` (never `500/519`).
   - `REGPOP_RemapDirectionalMonsterClassId` (`0x6FC66E80`): remaps only `0x13` (`19→20/21`) and `0x3A` (`58→59/60`).
   - `OBJRGN_ResolveMonsterShrineBaseClassId` (`0x6FC2B510`) + `DRLG_ResolveMonsterSubClassIdForRoom` (`D2Common:0x6FD6A770`): simulated across all 136 levels. Although `0x112` (`274:skmage_pois1`) and `0x17B` (`379:skmage_cold1`) are base entries in `0x6FC2B510`, they are only selected when `pMonReg` contains a class in `[274..277]` or `[379..382]` (`L51/L53/L59` in `Levels.txt`, where `0x6FD6A770` returns the level's own `skmage_cold4/pois4/pois3`; `L33 Cathedral` has only `bighead2/wraith2/fallenshaman4` in `Levels.txt` so `276:Bone Ash` does not populate `pMonReg`). Thus `274, 275, 379, 380` are never resolved.
   - `MonPlace` (`place_fallen`, `place_fallenshaman`, `place_fetish`, `place_fetishshaman`, `place_minion`, `place_imp`, `place_bloodlord`, `place_reanimateddead`) + `0x6FD6A770`: simulated across all matching-Act combat levels (`MonLvl1 > 0`); produces `0` hits in the excluded set.
   - `D2Game.dll` `push 0x110` occurrences (e.g. `0x6FC377B4`) are `FogAssert` line numbers (`272`), not `272:rogue3` spawns.

---

## 2. Excluded Non-NPC `MonStats.txt` Rows (`93` of `644`)

Effective Tier 2 non-NPC monster denominator: **`644 − 93 = 551`** (current verified coverage: **`522 / 551 = 94.74%`**).

| Group | Count | `hcIdx:Id` List | Proof Summary |
|---|---:|---|---|
| **D1. Unplaced Secondary Entities** | 14 | `321:evilhole1`, `354:trap-melee`, `358:act2guard3`, `484:minionspawner1`, `485:minionspawner2`, `486:minionspawner3`, `487:minionspawner4`, `488:minionspawner5`, `489:minionspawner6`, `490:minionspawner7`, `491:minionspawner8`, `523:act5barb2`, `535:act5barb3`, `536:act5barb4` | Line-by-line disassembly + 2,077 DS1 proof in [`d2game-secondary-entities-reachability-113c.md`](./d2game-secondary-entities-reachability-113c.md) (`321`/`484` kept only as `BaseId` for Uber `711`/`710`). |
| **D2. Unspawnable Expansion Summons** | 4 | `414:invisopet`, `429:eagle`, `430:wolf`, `431:bear` | Line-by-line disassembly proof in [`d2game-expansion-summons-414-429-431-113c.md`](./d2game-expansion-summons-414-429-431-113c.md). |
| **E. Cut / Unused Special Families** | 23 | `34:gorgon1`, `35:gorgon2`, `36:gorgon3`, `37:gorgon4`, `285:maggotqueen2`, `286:maggotqueen3`, `287:maggotqueen4`, `288:maggotqueen5`, `313:quillbear1`, `314:quillbear2`, `315:quillbear3`, `316:quillbear4`, `317:quillbear5`, `332:invisospawner`, `348:turret1`, `349:turret2`, `350:turret3`, `355:seventombs`, `500:catapult4`, `519:catapultspotter4`, `560:act5hire1`, `572:baalminion2`, `573:baalminion3` | `0` MPQ table refs, `0` DS1, `0` `D2Game` spawn (`34..37` have `NameStr=unused`; only `284:maggotqueen1`, `372:firetower`, `497..499`, `516..518`, `561:act5hire2`, `571:baalminion1` are used). |
| **F. Unpooled Classic & LoD Variants** | 37 | Classic (27): `33:sandraider5`, `49:baboon2`, `67:quillrat5`, `73:clawviper1`, `76:clawviper4`, `89:swarm3`, `116:mosquito3`, `119:willowisp2`, `121:willowisp4`, `123:arach2`, `130:thornhulk4`, `145:fetish5`\*, `168:cr_lancer4`, `169:cr_lancer5`, `209:crownest4`, `212:bonefetish1`, `213:bonefetish2`, `241:cantor4`, `274:skmage_pois1`, `275:skmage_pois2`, `278:fetishshaman1`, `282:fetishshaman5`, `375:slinger3`, `379:skmage_cold1`, `380:skmage_cold2`, `396:fetishblow1`\*, `400:fetishblow5`\*<br>LoD A5 (10): `444:siegebeast4`, `445:siegebeast5`, `448:snowyeti3`, `460:minion8`\*, `468:suicideminion8`\*, `474:succubuswitch1`, `477:succubuswitch4`, `504:frozenhorror4`, `505:frozenhorror5`, `550:putriddefiler5` | `0` `Levels.txt` / `SuperUniques.txt` / `MonPreset.txt` / DS1 / `D2Game` spawn refs. \*`145/396/400` are referenced solely as minions of excluded `278/282`; `460` is referenced solely as `spawn` of excluded `491:minionspawner8`, and `468` is its corresponding whip-transformed class. |
| **G. Unpooled Act 5 Guest Variants** | 15 | `577:sk_archer8`, `581:bighead7`, `582:bighead8`, `583:bighead9`, `584:bighead10`, `585:goatman6`, `591:foulcrow6`, `592:foulcrow7`, `593:foulcrow8`, `599:sandraider6`, `601:sandraider8`, `604:deathmauler6`, `627:pantherwoman5`, `657:fetish7`\*, `663:fetishshaman7` | `0` `Levels.txt` `nmon1..10` / DS1 / `D2Game` spawn refs. \*`657` is referenced solely as minion of excluded `663`. |
| **Total Excluded Non-NPC** | **93** | `33..663` (sorted unique) | Fail-closed: if any ID ever appears in a real-DLL trace, `report-parity-metrics.ts --check` fails loudly. |

---

## 3. Excluded NPC Rows (`5`) & Derived Deprecated `MonAI.txt` Rows (`7` of `144`)

Five `enabled=1, npc=1` rows also have `0` placements across all 2,077 DS1 files and `0` `D2Game.dll` spawn sites:
- `185:camel` (`MonPreset:A1[14]`, `AI=Idle`, 0 DS1)
- `270:rogue2` (not in `MonPreset.txt`, `AI=GoodNpcRanged`, 0 DS1)
- `272:rogue3` (`MonPreset:A1[22]`, `AI=TownRogue`, 0 DS1; `MonPlace 14:place_talkingrogue` returns `0`)
- `377:act2guard4` (`MonPreset:A2[54]`, `AI=Idle`, 0 DS1)
- `378:act2guard5` (`MonPreset:A2[55]`, `AI=Idle`, 0 DS1)

Excluding the `93` deprecated non-NPC + `5` deprecated NPC rows automatically removes **`7` deprecated `MonAI.txt` entries** (every `enabled=1` referencing row is deprecated):

| `MonAI` Index | Name | Scope | `D2Game` `pfnAiThink` | Sole Referencing `MonStats` Rows (All Excluded) |
|---:|---|---|---|---|
| `60` | `GoodNpcRanged` | NPC-only | `0x6FC39740` | `270:rogue2` |
| `62` | `TownRogue` | NPC-only | `0x6FCC8350` | `272:rogue3` |
| `75` | `QuillMother` | Non-NPC | `0x6FC9D910` | `313..317:quillbear1..5` |
| `82` | `InvisoSpawner` | Non-NPC | `0x6FC3BCA0` | `332:invisospawner` |
| `87` | `Trap-Melee` | Non-NPC | `0x6FC9BF50` | `354:trap-melee` |
| `88` | `7TIllusion` | Non-NPC | `0x6FCC4B90` | `355:seventombs` |
| `103` | `InvisoPet` | Non-NPC | `0x6FCC5350` | `414:invisopet` |

- **Non-NPC `MonAI` denominator note**: `32:Npc` is **already covered** by 32 town NPCs in the full `MonAI` count (`135 / 137 = 98.54%`). Its only `npc=0` referencers were unplaced `535:act5barb3` and `536:act5barb4`, so excluding them changes the non-NPC `MonAI` denominator from `134` to **`134 − 5 − 1 = 128`** (**`127 / 128 = 99.22%`**).
- **Unreferenced `MonAI.txt` rows (4 of 148, already outside 144)**: `0:None`, `46:ElementalBeast`, `83:MosquitoNest`, `143:ShadowMasterNoInit`.

---

## 4. Exact Closure with Open Tracking Issues

- **Non-NPC Monsters (`644`)**: `522` covered + **`29` active uncovered** (`11` Group A in `#2122` + `4` Group B in `#2123` + `14` Group C critters in `#2124`) + **`93` deprecated excluded** = **`644`**.
  - *Note*: Several items currently retained in `#2122` (`467`, `551`, `553`, `566`) and `#2124` (client-only `cmon` critters / `MonStats2` `bit 0x0D` skipped at `0x6FC66F70` / zero-DS1 `157/158/227/320`) remain in the active denominator `551` pending dedicated Wine + `D2Client`/`D2Game` sign-off under those issues.
- **`MonAI` (`144` used / `134` non-NPC)**: `135` covered + **`2` active uncovered** (`47:FlyingScimitar` [non-NPC] + `132:AncientStatue` [NPC, 3 DS1 placements in `MtnTop.ds1`], tracked in `#2125`) + **`7` deprecated excluded** = **`144`** (non-NPC: `127` covered + `1` [`47:FlyingScimitar`] + `5` deprecated + `1` [`32:Npc` NPC-only] = `134`).
- **Tier 3 INT3 SP-Reachable (`436`)**: Tracked in `#2126` (includes the 7 deprecated `MonAI` thinkers above + `C2S 0x22` `0x6FCED4F0` always-reject stub as candidates for future structural reclassification).
