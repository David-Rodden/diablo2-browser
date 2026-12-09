# D2Game.dll Stat-List `fpRemove` Callbacks — Full Registration Sweep And Kernel Dispatch Map (v1.13c)

## Summary

`D2Common.dll` `0x6FD8A3B0` (`STATLIST_UnlinkSubListInternal`) ends by calling the removed
sub-list's `fpRemove (+0x38)` for **any** non-null pointer, with no allow-list:

```asm
6fd8a59d: mov    eax, DWORD PTR [esp+0x14]     ; saved pSubList->pUnit
6fd8a5a1: test   eax, eax
6fd8a5a5: je     0x6fd8a5b8
6fd8a5a7: mov    eax, DWORD PTR [ebp+0x38]     ; pSubList->fpRemove
6fd8a5aa: test   eax, eax
6fd8a5ac: je     0x6fd8a5b8
6fd8a5ae: mov    edx, DWORD PTR [ebp+0x14]     ; dwStateNo
6fd8a5b1: mov    ecx, DWORD PTR [esp+0xc]      ; pUnit
6fd8a5b5: push   ebp                           ; pSubList
6fd8a5b6: call   eax                           ; __fastcall(ecx = pUnit, edx = nState, [esp+4] = pSubList)
```

`fpRemove` is written only by `D2Common.#10911` (`0x6FD87D70`: `mov [eax+0x38], ecx`). `D2Game.dll`
imports it through IAT `0x6FD184D0` / thunk `0x6FC2A75A`.

## Registration Sweep (`samples/d2/D2Game.dll`)

### Direct `#10911` callers (thunk `0x6FC2A75A`, 34 call sites)

| `fpRemove` VA | Call site(s) |
| --- | --- |
| `0x6FC58E60` | `0x6FC5E64D` |
| `0x6FC62290` | `0x6FC644CB` |
| `0x6FC64A60` | `0x6FC66305` |
| `0x6FCB0F00` | `0x6FCB5412` |
| `0x6FCB0F10` | `0x6FCB5CA0` |
| `0x6FCB14F0` | `0x6FCB51B3` |
| `0x6FCB8950` | `0x6FCB999D` |
| `0x6FCBF7A0` | 23 sites (`0x6FC475CA`, `0x6FC48B79`, `0x6FC48F57`, `0x6FC49319`, `0x6FC5E9E1`, `0x6FC5ED4A`, `0x6FC65E0C`, `0x6FC65F9C`, `0x6FC6612E`, `0x6FC8D605`, `0x6FCBFFC1`, `0x6FCC0347`, …) |
| `0x6FCEB1A0` | `0x6FCEFEFF` |
| `0x6FCFB4C0` | `0x6FCFC86A` |
| `0x6FCFBD90` | `0x6FCFDBEE` |
| register operand | `0x6FCC0358` (inside `0x6FCC00B0`, see below) |

### Through `STATES_CreateOrUpdateAuraStatList` (`0x6FCC00B0`)

`0x6FCC00B0` takes a `0x24`-byte setup struct and forwards `pSetup->fpRemove (+0x20)`, defaulting to
`0x6FCBF7A0` when it is null:

```asm
6fcc033a: mov    edi, DWORD PTR [edi+0x20]     ; pSetup->fpRemove
6fcc033d: test   edi, edi
6fcc033f: jne    0x6fcc0356
6fcc0341: push   0x6fcbf7a0                    ; default: STATES_OnTimedStateRemoved
6fcc0346: push   esi
6fcc0347: call   0x6fc2a75a
...
6fcc0356: push   edi
6fcc0357: push   esi
6fcc0358: call   0x6fc2a75a
```

Its 24 callers store these immediates into `+0x20` of the setup struct:

| `fpRemove` VA | Caller (`call 0x6fcc00b0` at) | Store |
| --- | --- | --- |
| `0x6FC2C000` | `0x6FC2C690` (`SrvDo 131` Impregnate) | `0x6FC2C688: mov [esp+0x2c], 0x6fc2c000` |
| `0x6FC47190` | `0x6FC48531` | `0x6FC48529` |
| `0x6FC622B0` | `0x6FC629D8` | `0x6FC629D0` |
| `0x6FC6EB90` | `0x6FC70C47` | — |
| `0x6FC6EBE0` | `0x6FC71E44` | — |
| `0x6FC70130` | `0x6FCB3910` | — |
| `0x6FCB8450` | `0x6FCBA22C` | — |
| `0x6FCBF7A0` | `0x6FCB4C07` | — |
| `0x6FC8A900` / `0x6FC8A930` | `0x6FC8A9C2` (shrine helper `0x6FC8A960`, fifth stack argument copied to `+0x20`) | `0x6FC8ACA3: push 0x6fc8a900` (stamina shrine), `0x6FC8AB69: push 0x6fc8a930` (timed shrines) |

Distinct `fpRemove` callbacks: **20** (`0x6FC2C000`, `0x6FC47190`, `0x6FC58E60`, `0x6FC62290`,
`0x6FC622B0`, `0x6FC64A60`, `0x6FC6EB90`, `0x6FC6EBE0`, `0x6FC70130`, `0x6FC8A900`, `0x6FC8A930`,
`0x6FCB0F00`, `0x6FCB0F10`, `0x6FCB14F0`, `0x6FCB8450`, `0x6FCB8950`, `0x6FCBF7A0`, `0x6FCEB1A0`,
`0x6FCFB4C0`, `0x6FCFBD90`).

## Callback Bodies Verified For `#2083`

- `0x6FC2C000` (`STATES_OnRemoveImpregnatedSpawn`): clears gfx state `nState`
  (`D2Common.#10945(pUnit, nState, 0)` at `0x6FC2C00A`); reads the removed sub-list's skill record
  (`0x6FC2AE62(pSubList)` -> `SkillsTxt` stride `0x23C`) for a monster class at `+0xBC` (used when
  `> 0` and `< MonStats` count, default `0x227` = `551`) and a byte at `+0xBF` (used when `0..0xF`,
  default `1`); returns unless `pUnit->dwFlags` byte `+0xC6` bit `0` is set or the carrier is dead
  (player mode `0`/`0x11`, monster mode `0`/`0xC`, `0x6FC2C082..0x6FC2C0ED`); then, if
  `0x6FC2B204(pRoom)` accepts, calls `0x6FC2ADFC(pRoom, classId)` and `0x6FD0DDB0` to spawn. This
  is what turns a `546/547:putriddefiler` "Impregnate" (`STATE 0x6E`) into a `painworm` when the
  carrier dies.
- `0x6FC8A900`: `call 0x6fcbf7a0`, then `STAT_STAMINA (0x0A) = max stamina`.
- `0x6FC8A930`: `call 0x6fcbf7a0`, `call 0x6fc2aeb6` (refresh passive/aura skills), and for players
  `0x6FCB6FA0(pUnit->pGame, pUnit)` (pet count clamp).
- `0x6FCEB1A0`: `D2Common.#10945(pUnit, nState, 0)` only.

## Kernel Dispatch Map After `#2083`

The kernel dispatches `fpRemove` in three places; every one of the 20 callbacks has exactly one
owner layer except `0x6FCBF7A0`, which is listed in two (pre-existing, unchanged by `#2083`):

| Layer | Callbacks |
| --- | --- |
| D2Common-level hook `dispatchKernelCustomStatListRemoveProc113c` (`replay-kernel-113c.ts`, runs inside `STATLIST_RemoveSubList113c`) | `0x6FC2C000`\*, `0x6FC47190`, `0x6FC62290`, `0x6FC622B0`, `0x6FC64A60`, `0x6FC8A900`\*, `0x6FC8A930`\*, `0x6FCB0F00`, `0x6FCB0F10`, `0x6FCBF7A0`, `0x6FCEB1A0`\* |
| `dispatchUnlinkedCurseRemoveProc113c` (`k2-gap-melee-dot-113c.ts`, explicit call after unlink) | `0x6FC58E60`, `0x6FCBF7A0`, `0x6FC70130`, `0x6FC6EB90`, `0x6FC6EBE0`, `0x6FCB8450` |
| `hooks.onStatRemoveProc` (`k2-real-s2c-combat-113c.ts` + `replay-kernel-113c.ts`) | `0x6FCFB4C0`, `0x6FCFBD90`, `0x6FCB14F0`, `0x6FCB8950` |

\* Added by `#2083`. Before it these four callbacks had **no** dispatcher in any layer, so the hook
silently dropped them. A5G3 exercises `0x6FC2C000` (`STATE 0x6E` removal in
`a5g3-halls-of-pain-seed2`, which spawns `552:painworm2`); `0x6FC8A900`, `0x6FC8A930` and
`0x6FCEB1A0` were added from the sweep and are not reached by any A5G3 recording.

Known limitation (not changed here): the hook keeps an allow-list rather than dispatching every
pointer like the DLL does, because the second and third layers dispatch their callbacks explicitly
after the unlink and would otherwise run twice. Removal paths other than the timed-expiry event for
the second/third-layer callbacks were not audited in `#2083`.

## Regression Test

`tests/oracle/k8b/a5g3-kernel-parity-113c.test.ts` covers two things only:
- a source-level check that the hook's allow-list is exactly the 11 first-layer VAs and that each
  has a dispatch branch;
- a behavioural check for `0x6FC2C000`: replaying `a5g3-halls-of-pain-seed2` produces the Pain
  Worm (`552`) on the same frame and with the same unit row as the real DLL.

Not covered by any test: the 20-VA union across the three layers (the dispatch map above was
established by reading the three dispatchers, not by a test), and behavioural checks for
`0x6FC8A900`, `0x6FC8A930` and `0x6FCEB1A0`, which no recording reaches. These gaps and the
allow-list limitation above are tracked in Gitea `#2094`.
