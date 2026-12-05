# 单机新开局与首次进房的种子/帧/单位初始化顺序（1.13c）

> 证据来源：真 1.13c `D2Game.dll` / `D2Common.dll` 在 `tools/oracle/headless/d2host-113c.c` 宿主下的逐帧轨迹
> （`gs` 全局种子、`t0`/`t1`/`t4` 单位行、`s2c` 包）与第 2 帧内存快照（`oracleSnapshot: [2]`）。
> 复现：`npx tsx tools/oracle/import-play-recording.ts <bundle> --oracle`。
> 回归：`tests/oracle/play/play-town-walk-lockstep.test.ts`。

## 1. 全局种子 `pGame->pGameSeed (+0xD0)` 的消耗顺序

种子流：`SEED_InitLowSeed(initSeed)` 后按 `lo * 0x6AC690C5 + hi` 逐次滚动，下面的"第 n 次"指第 n 次滚动的低 32 位。

| 第 n 次 | 去向 | 证据 |
|---|---|---|
| 1 | `MONREG_InitGameMonsterRegionsFromGameSeed` (`0x6FCEACC0`)，原值写入 `pGame+0xEC` | 快照 `pGame+0xEC` = 第 1 次 |
| 2 | `OBJRGN_AllocObjectControl` (`0x6FC2B9A0`) 的对象控制种子；`pGame+0x80` 为同一值 | 快照 `pObjectControl+0x00`、`pGame+0x80` = 第 2 次 |
| 3 | `NPCS_InitGameNpcControl` (`0x6FCAFBE0`)，`pNpcControl+0x08` | 快照该种子 = (第 3 次, `0x29A`) |
| 4 | `QUESTS_AllocAndInitGameQuests` (`0x6FC548A0`)，`pQuestControl+0x18` | 快照该种子 = (第 4 次, `0x29A`) |
| 5 | 玩家单位种子（`SUNIT_InitUnitSeed` `0x6FD00110`） | 轨迹 `t0` 行 `seedLo` = 第 5 次，`seedHi = 0x29A` |
| 6..5+2k | 存档里 k 件物品，每件 2 次（单位种子 + 物品种子） | 轨迹 `t4` 行 `itemSeedLo` = 第 7、9、11… 次 |
| 之后 | 出生房间激活后的预设单位（物件、NPC、怪物），按创建顺序各 1 次 | 城镇 11 个 NPC 的种子位置与创建顺序一致 |

建房后、玩家进房前的空帧不消耗种子（轨迹第 1 帧 `gs` 仍在第 4 次）。

## 2. 帧号

- 宿主顺序与 `Game.exe` 单机登录一致：建房 → 第 1 帧 → 发送 `0x6B EnterGame` → 第 2 帧…
- 轨迹第 1 帧无任何单位；第 2 帧行已包含玩家与出生房间单位，且新单位在该帧未被 AI 驱动
  （各 NPC 的单位种子自初始化起只滚动了创建时的固定次数）。
- 因此等价状态为：进房完成时 `dwGameFrame == 2`，进房后的第一次更新产生第 3 帧。
- 场景输入标注为 `F` 的 C2S，与"在内核帧 `F-1` 入队、在 `F-1 -> F` 这一步开头分发"等价。

## 3. 玩家单位初始状态（第 2 帧快照）

- `D2DynamicPathStrc` 由 `D2Common.#11003 PATH_AllocDynamicPath` (`0x6FD86030`) 建立：`dwPathType = 7`、
  `dwVelocity = 0x800`、`nDistMax = 0x49`、`nIDAStarInitFScore = 0x46`、`nSavedStepsCount = 1`、
  `wSavedSteps[0] = (x, y)`；占位印记由 `PATH_AddUnitCollisionFootprint` (`0x6FD859D0`) 写入。
- 玩家脚下碰撞值（size 2 图样）为 `0x1080`：`0x80` 为玩家占位，`0x1000` 也来自玩家自身印记。
- 城镇内站立的 `dwAnimMode = 5`（`PLRMODE_TNEUTRAL`）。
- 玩家 GUID 取自按类型计数器 `pGame+0x90`；物品计数器 `pGame+0xA0` 不受玩家影响
  （8 件初始物品后为 `8`，物品 GUID 为 `1..8`）。

## 4. 聊天回显 `0x26`

`0x15` 普通聊天的回显为 `26 01 00 02 00000000 00 01 <name>\0 <text>\0`：`+0x03 = 2`、`+0x09 = 1`
（真 DLL 轨迹与实机 D2GS 抓包 `tests/fixtures/netproto/02-d2gs-town-walk-chat.d2cap` 一致）。

## 5. `d2oracle` 的 S2C 观测范围

`CLIENTS_QueuePacket` (`0x6FCAA3E0`) 钩子只在 `on_pre_frame .. on_frame` 之间生效，因此看不到握手期的包，也看不到帧更新之外
入队的 `0x8F`、`0x95`、`0x96`、`0x18..0x1C`（仓库全部真 DLL 黄金轨迹中这 8 个 opcode 均未出现）。

## 6. 尚未对齐的已知差异

- 进房帧（第 2 帧）的包序列：真 DLL 可观测的包中仍有 `1D`×3（紧随 `A8`）、`48`×2、`5B`、`65`、`8D`、`5A` 未由单机桥接层按同样方式发出；
  物品 `9C`/`9D` 的下发位置也与实机（早于 `03`/`07`）不同。
- 玩家单位字段 `dwFrameCountPrecise (+0x48) = 0x1000`、`wAnimSpeed (+0x4C) = 0x80`、`dwFlags2 (+0xC8) = 0x06000002` 尚未对齐。
- 以上结论只在罗格营地（走位、聊天）验证过；出城战斗、拾取、NPC 交互、切换区域未验证。
