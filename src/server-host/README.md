# `src/server-host/`

Pure 1.13c kernel host and transport boundary (17 TypeScript files: 9 top-level + 8 under `realm/`). This module adapts the
hermetically sealed deterministic 1.13c simulation kernel (`src/server/**`) to the protocol-neutral
`src/netproto/index.ts` contracts (`GameServerAdapter`, `LobbyProvider`, `LocalServerSessionHandle`)
with zero dependencies on retired legacy server subpaths.

## Files

| File | Role | Allowed deps |
| --- | --- | --- |
| `d2gs-kernel-bridge-113c.ts` | Authoritative D2GS C2S/S2C ByteStream bridge around `src/server/` (including empty closed-realm `#10044` game creation, kernel-driven realm callbacks, `#10003` kick, `#10006` end-game, `#10024` empty-game lifetime, `0x6FC4C830` save-all, and `S2C 0x26` system chat) | `server`, `netproto` only (0 legacy) |
| `local-kernel-d2gs-adapter-113c.ts` | In-memory `GameServerAdapter` over `D2gsKernelBridge113c` + `D2gsAdapter` | `server`, `netproto`, `./d2gs-kernel-bridge-113c.ts` (0 legacy) |
| `realm-join-113c.ts` | Closed-realm (`bGameType = 0`) join & lifecycle rules used by the bridge's `realmHost` mode: full host callback types, character name validation (`0x6FC4A110`), character status validation (`0x6FD0BAF0`), join error wire-code table (`0x6FD19F68`), empty-game lifetime rule (`#10024`) | none |
| `play-recorder-113c.ts` | Passive frame-by-frame Single-Player session recorder (`.d2cap` / Oracle) | `server`, `netproto` |
| `play-recording-replay-113c.ts` | Deterministic replay driver over `LocalKernelD2gsAdapter113c` | `netproto`, `./local-kernel-d2gs-adapter-113c.ts`, `./play-recorder-113c.ts` |
| `pandemonium-world-event-113c.ts` | Barrel re-export of opt-in Pandemonium & World Event ruleset from `src/server/` | `server` |
| `area-bootstrap.ts` | Thinned level-geometry -> `LocalAreaBootstrap` bridge (`drlgBundleData` passthrough + synthetic-room preset/spawn resolution; native DRLG/ObjGroup/Pandemonium run inside `src/server/`) | `common`, `netproto` |
| `loopback-adapter.ts` | Single-Player `LocalLobbyProvider` & session factory (`d2kern-113c` backend mode only; rejects any other backend) + default hook auto-registration loaded by `play.html` | `common`, `netproto`, sibling host files |
| `index.ts` | Public barrel combining the host files, `realm/` domain services, and direct `.d2s` v96 codec re-exports from `src/netproto/index.ts` | sibling host files, `netproto` |
| `realm/storage-types.ts` | Pure closed-realm record types, storage store interfaces, injected `RealmClock`/`RealmRandom`/`RealmPasswordHasher` ports, `RealmDomainError`, `%xx` safe key encoding, and Unix→Windows `FILETIME` helper | `netproto`, `../realm-join-113c.ts` |
| `realm/account-service.ts` | Account register/login/logout/list/search/ban/unban/resetPassword with transparent one-time PvPGN `xsha1-v1` → `scrypt-v1` (`caseInsensitiveLegacy`) upgrade | sibling `realm/*` |
| `realm/character-service.ts` | Character CRUD, Classic→Expansion upgrade (`0x20` + `jf`/`kf` sections), `.d2s` validation/import/export, maintenance locking, and Level-1 1.13c starter `.d2s` builder (all 56 class×mode combos) | `common`, `netproto`, `../realm-join-113c.ts`, sibling `realm/*` |
| `realm/session-service.ts` | Opaque 256-bit base64url session tokens, TTL/revocation, and single-use UUIDv4 game join tickets | sibling `realm/*` |
| `realm/game-directory-service.ts` | Active game registry, filtering, roster updates, password/cap/levelDiff & 1.13c `0x6FD0BAF0` mode eligibility checks | `netproto`, `../realm-join-113c.ts`, sibling `realm/*` |
| `realm/ladder-service.ts` | 4-mode ladder (`sc_exp`, `hc_exp`, `sc_classic`, `hc_classic`) updated from kernel `UpdateCharacterLadder` / `.d2s` saves with deterministic `(level desc, exp desc, updatedAt asc, name asc)` sort | `netproto`, `../realm-join-113c.ts`, sibling `realm/*` |
| `realm/chat-channel-service.ts` | Lobby chat channel roster, whispers, emotes, broadcasts, and slash-command parser emitting pure `ChatEvent` dispatches | `netproto`, sibling `realm/*` |
| `realm/index.ts` | Public barrel for pure closed-realm domain services and storage interfaces | sibling `realm/*` |

## Invariants

- **Strict one-way boundary into pure `src/server/`**: `src/server/` is hermetically sealed (`server -> {server}` only) and all retired legacy server subpaths remain permanently deleted; enforced by `tests/arch/boundaries.test.ts` (Rules 2 & 11–12),
  `tsconfig.server-host.json`, and `tests/oracle/k5/bridge-import-gate.test.ts`.
- **Zero-legacy kernel bridge & adapter**: `d2gs-kernel-bridge-113c.ts` and
  `local-kernel-d2gs-adapter-113c.ts` remain `0/0/0` against `src/common/**`, retired legacy `src/server/*` subpaths,
  `src/server-host/area-bootstrap.ts`, and `src/server-host/loopback-adapter.ts`.
- **Strictly isomorphic & deterministic**: zero `node:*` imports, zero DOM globals, and zero
  `Math.random()` / `Date.now()` / `performance.now()` calls (`boundaries.test.ts` Rules 3 & 4).
- **Single authoritative backend**: `d2kern-113c` is the only accepted Single-Player backend mode.
