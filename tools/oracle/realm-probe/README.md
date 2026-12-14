# Realm probe

A reverse-engineering oracle for the **closed-realm host path** of the unmodified 1.13c game DLLs.
It replaces the original game-server shell with a small executable that hosts `D2Game.dll` through
the realm host library (`d2server.dll`), so the realm-only code paths can be observed on the real
binaries: token check, host-supplied character save, and the save / leave / close callbacks.

Findings produced with it are written up in:

- [`kb/network/d2game-realm-host-interface-113c.md`](../../../kb/network/d2game-realm-host-interface-113c.md)
- [`kb/network/d2server-dll-host-and-patches-113c.md`](../../../kb/network/d2server-dll-host-and-patches-113c.md)

## Requirements

- The rootless oracle toolchain (`tools/oracle/setup-wine.sh`): Wine, the i686 MinGW compiler and
  the prefix template with the 1.13c install in `C:\D2`.
- `d2gs/d2server.dll` inside the 1.13c data directory (`D2_DATA_DIR`, default `~/d2-data`). It is
  not part of the retail install and is never committed to this repository.

## Files

| File | Role |
|---|---|
| `d2gsprobe.c` | The stand-in shell. Snapshots the game DLL images, starts the host library, diffs the images, creates a realm game, optionally serves clients. Logs every callback twice: `ENG` (arguments as the engine passes them) and `CB` (arguments as the shell receives them). |
| `run-realm-probe.sh` | Builds the probe when needed and runs it in a dedicated Wine prefix. |
| `gsclient.py` | Minimal raw D2GS client (`C2S 0x68` → `0x6B` → optional actions → `0x69`), records the compressed S2C stream. |
| `decode-s2c.ts` | Decodes such a recording into one line per packet. |

## Typical runs

```bash
# Which bytes does the host library patch? What does a realm game look like?
tools/oracle/realm-probe/run-realm-probe.sh patch

# Full join / save / leave / close trace for one client
REALM_PROBE_SAVES=tests/fixtures/oracle/saves/k9 \
  tools/oracle/realm-probe/run-realm-probe.sh serve 20 0x00100004 endall &
sleep 8   # start-up
python3 tools/oracle/realm-probe/gsclient.py <CharName> <classId> 1 0x1234 5 /tmp/c.s2c.bin leave noping,gold
npx tsx tools/oracle/realm-probe/decode-s2c.ts /tmp/c.s2c.bin
```

The save offered to a client is `<CharName>.d2s` from `REALM_PROBE_SAVES`, where `CharName` is the
name sent in `C2S 0x68` and must equal the name stored in the save header (the fixture file names
in `tests/fixtures/oracle/saves/` do not, so copy them to matching names first).

Game flags: `0x00000004` base, `| 0x00100000` expansion, `| 0x00200000` ladder,
`| 0x00000800` hardcore, `| difficulty << 12`.

## Notes

- The probe listens on TCP 4000 inside Wine; only one instance can run at a time on a machine.
- The probe links against `d2server.dll` on purpose. Loading it (and therefore `Storm.dll`) with
  `LoadLibrary` breaks every MPQ lookup; see the host library document.
- Markers used to trace values through the engine: `dwGameData` = `'GDAT'`, `dwPlayerData` =
  `'PROB'`, player-info first dword = `'MARK'`.
