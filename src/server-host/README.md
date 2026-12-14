# `src/server-host/`

Pure 1.13c kernel host and transport boundary (9 TypeScript files). This module adapts the
hermetically sealed deterministic 1.13c simulation kernel (`src/server/**`) to the protocol-neutral
`src/netproto/index.ts` contracts (`GameServerAdapter`, `LobbyProvider`, `LocalServerSessionHandle`)
with zero dependencies on retired legacy server subpaths.

## Files

| File | Role | Allowed deps |
| --- | --- | --- |
| `d2gs-kernel-bridge-113c.ts` | Authoritative D2GS C2S/S2C ByteStream bridge around `src/server/` | `server`, `netproto` only (0 legacy) |
| `local-kernel-d2gs-adapter-113c.ts` | In-memory `GameServerAdapter` over `D2gsKernelBridge113c` + `D2gsAdapter` | `server`, `netproto`, `./d2gs-kernel-bridge-113c.ts` (0 legacy) |
| `realm-join-113c.ts` | Closed-realm (`bGameType = 0`) join rules used by the bridge's `realmHost` mode: host callback types, character status validation (`0x6FD0BAF0`), join error wire-code table (`0x6FD19F68`) | none |
| `play-recorder-113c.ts` | Passive frame-by-frame Single-Player session recorder (`.d2cap` / Oracle) | `server`, `netproto` |
| `play-recording-replay-113c.ts` | Deterministic replay driver over `LocalKernelD2gsAdapter113c` | `netproto`, `./local-kernel-d2gs-adapter-113c.ts`, `./play-recorder-113c.ts` |
| `pandemonium-world-event-113c.ts` | Barrel re-export of opt-in Pandemonium & World Event ruleset from `src/server/` | `server` |
| `area-bootstrap.ts` | Thinned level-geometry -> `LocalAreaBootstrap` bridge (`drlgBundleData` passthrough + synthetic-room preset/spawn resolution; native DRLG/ObjGroup/Pandemonium run inside `src/server/`) | `common`, `netproto` |
| `loopback-adapter.ts` | Single-Player `LocalLobbyProvider` & session factory (`d2kern-113c` backend mode only; rejects any other backend) + default hook auto-registration loaded by `play.html` | `common`, `netproto`, sibling host files |
| `index.ts` | Public barrel combining the host files and direct `.d2s` v96 codec re-exports from `src/netproto/index.ts` | sibling host files, `netproto` |

## Invariants

- **Strict one-way boundary into pure `src/server/`**: `src/server/` is hermetically sealed (`server -> {server}` only) and all retired legacy server subpaths remain permanently deleted; enforced by `tests/arch/boundaries.test.ts` (Rules 2 & 11–12),
  `tsconfig.server-host.json`, and `tests/oracle/k5/bridge-import-gate.test.ts`.
- **Zero-legacy kernel bridge & adapter**: `d2gs-kernel-bridge-113c.ts` and
  `local-kernel-d2gs-adapter-113c.ts` remain `0/0/0` against `src/common/**`, retired legacy `src/server/*` subpaths,
  `src/server-host/area-bootstrap.ts`, and `src/server-host/loopback-adapter.ts`.
- **Strictly isomorphic & deterministic**: zero `node:*` imports, zero DOM globals, and zero
  `Math.random()` / `Date.now()` / `performance.now()` calls (`boundaries.test.ts` Rules 3 & 4).
- **Single authoritative backend**: `d2kern-113c` is the only accepted Single-Player backend mode.
