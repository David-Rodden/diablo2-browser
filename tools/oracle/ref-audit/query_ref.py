#!/usr/bin/env python3
"""Read-only dossier query and .cache/-guarded Markdown workpack exporter.

Displays side-by-side local v1.13c native DLL disassembly (sole authoritative
ground truth) and aligned v1.14d external reference C++ slices (secondary
offline reference only; NEVER copy into the repository).

Refuses to write exported workpacks outside <repo_root>/.cache/ unless
--allow-outside-cache is explicitly supplied.

Exit codes:
  0  Success
  2  Output path outside <repo_root>/.cache/ (without --allow-outside-cache),
     missing/ambiguous target VA or S2C opcode, or missing required input file.
"""

from __future__ import annotations

import argparse
import bisect
import json
import os
from pathlib import Path
import re
import sys
from typing import Any, NoReturn

_SCRIPT_DIR = Path(__file__).resolve().parent
if str(_SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPT_DIR))

from pe_util import (  # noqa: E402
    collapse_dup_ns,
    disassemble_dll_once,
    resolve_dll_path,
    slice_function_insns,
)

SECONDARY_REF_NOTICE = (
    "> **1.14d secondary reference — verify against 1.13c objdump above; "
    "DO NOT copy into repo.**"
)
MAX_CALLER_CONTEXT_LINES = 200
MAX_S2C_INSN_LINES = 150

_RET_INSN_RE = re.compile(r"^ret(?:\s|$)", re.IGNORECASE)
_UNCOND_TERM_RE = re.compile(r"^(?:ret|jmp|ud2)(?:\s|$)", re.IGNORECASE)
_PAD_INSN_RE = re.compile(
    r"^(?:int3|nop|xchg\s+ax\s*,\s*ax|data16\s+nop|"
    r"lea\s+(?:e[a-z]{2})\s*,\s*\[(?:e[a-z]{2})(?:\+eiz\*1)?\+0x0\])$",
    re.IGNORECASE,
)


def fail(msg: str) -> NoReturn:
    print(f"ERROR: {msg}", file=sys.stderr)
    sys.exit(2)


def load_json_required(path: Path, label: str) -> Any:
    if not path.is_file():
        fail(f"missing {label}: {path}")
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        fail(f"failed to read {label} ({path}): {exc}")


def check_cache_write_guard(
    out_dir: Path, repo_root: Path, allow_outside_cache: bool
) -> Path:
    """Fail-closed write guard enforcing outputs stay under <repo_root>/.cache/."""
    cache_root = (repo_root.resolve() / ".cache").resolve()
    target = out_dir.resolve()
    if not allow_outside_cache:
        try:
            target.relative_to(cache_root)
        except ValueError:
            fail(f"refusing to write ref workpack outside {cache_root}: {target}")
    return target


def safe_disasm_cache_path(
    artifact_path: Path,
    dll_name: str,
    repo_root: Path,
    no_disasm_cache: bool,
) -> Path | None:
    """Allow disasm disk caching ONLY under <repo_root>/.cache/."""
    if no_disasm_cache:
        return None
    cache_root = (repo_root.resolve() / ".cache").resolve()
    candidate = (
        artifact_path.resolve().parent / "disasm" / f"{dll_name}.asm"
    ).resolve()
    try:
        candidate.relative_to(cache_root)
    except ValueError:
        return None
    return candidate


def parse_va_int(raw: int | str) -> int:
    if isinstance(raw, bool):
        raise ValueError(f"invalid VA: {raw!r}")
    if isinstance(raw, str):
        s = raw.strip()
        if s.lower().startswith("0x"):
            return int(s, 16)
        return int(s, 16)
    return int(raw)


def parse_va_spec(raw: str) -> tuple[str | None, str]:
    """Normalize '[Module:][0x]HEX' -> (module_lower_or_none, '0xXXXXXXXX')."""
    s = raw.strip()
    if not s:
        raise ValueError("empty VA specification")
    if ":" in s:
        mod_part, va_part = s.split(":", 1)
        mod_l = mod_part.strip().lower()
        if not mod_l:
            raise ValueError(f"empty module in VA specification: {raw!r}")
        va_int = parse_va_int(va_part)
        return (mod_l, f"0x{va_int:08X}")
    va_int = parse_va_int(s)
    return (None, f"0x{va_int:08X}")


def parse_opcode_hex(raw: str) -> int:
    s = raw.strip()
    if not s:
        raise ValueError("empty opcode")
    val = int(s, 16)
    if val < 0 or val > 0xFF:
        raise ValueError(f"opcode out of range 0x00..0xFF: {raw!r}")
    return val


def fmt_lines_tag(ref_file: str | None, ref_lines: Any) -> str:
    if not ref_file:
        return "—"
    if (
        isinstance(ref_lines, (list, tuple))
        and len(ref_lines) == 2
        and ref_lines[0] is not None
        and ref_lines[1] is not None
    ):
        return f"`{ref_file}:{int(ref_lines[0])}-{int(ref_lines[1])}`"
    return f"`{ref_file}`"


def valid_ref_lines(ref_lines: Any) -> tuple[int, int] | None:
    if (
        isinstance(ref_lines, (list, tuple))
        and len(ref_lines) == 2
        and ref_lines[0] is not None
        and ref_lines[1] is not None
    ):
        return (int(ref_lines[0]), int(ref_lines[1]))
    return None


class LazyRefIndex:
    """Loads ref-index-114d.json strictly on demand if embedded metadata is incomplete."""

    def __init__(self, index_path: Path) -> None:
        self._path = index_path
        self._loaded = False
        self._funcs: dict[str, dict[str, Any]] = {}
        self._qname_by_mod: dict[str, dict[str, str]] = {}
        self._qname_global: dict[str, str] = {}

    def _ensure(self) -> None:
        if self._loaded:
            return
        self._loaded = True
        if not self._path.is_file():
            return
        try:
            data = json.loads(self._path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return
        funcs = data.get("functions")
        if not isinstance(funcs, dict):
            return
        self._funcs = funcs
        for key in sorted(funcs.keys()):
            fn = funcs[key]
            mod = str(fn.get("module") or "").lower()
            raw_q = str(fn.get("qualifiedName") or "").lstrip(":")
            nq = collapse_dup_ns(raw_q) if raw_q else ""
            if nq:
                self._qname_by_mod.setdefault(mod, {}).setdefault(nq, key)
                self._qname_global.setdefault(nq, key)

    def lookup_key(self, ref_key: str) -> tuple[str | None, tuple[int, int] | None]:
        self._ensure()
        fn = self._funcs.get(ref_key)
        if fn is None:
            return (None, None)
        return (fn.get("file"), valid_ref_lines([fn.get("startLine"), fn.get("endLine")]))

    def lookup_symbol(
        self, sym: str, module: str = ""
    ) -> tuple[str | None, tuple[int, int] | None]:
        self._ensure()
        if sym in self._funcs:
            return self.lookup_key(sym)
        nq = collapse_dup_ns(sym.strip().lstrip(":"))
        key = self._qname_by_mod.get(module.lower(), {}).get(nq)
        if key is None:
            key = self._qname_global.get(nq)
        if key is None:
            return (None, None)
        return self.lookup_key(key)


class LazyRefSource:
    """Reads and caches external reference C++ slices strictly on demand."""

    def __init__(self, ref_dir: Path) -> None:
        self._ref_dir = ref_dir
        self._lines_cache: dict[str, list[str] | None] = {}

    def _get_file_lines(self, rel_path: str) -> list[str] | None:
        if rel_path in self._lines_cache:
            return self._lines_cache[rel_path]
        full = self._ref_dir / rel_path
        if not full.is_file():
            self._lines_cache[rel_path] = None
            return None
        try:
            lines = full.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            self._lines_cache[rel_path] = None
            return None
        self._lines_cache[rel_path] = lines
        return lines

    def read_slice(
        self,
        rel_path: str,
        start_line: int,
        end_line: int,
        max_lines: int | None = None,
    ) -> str:
        lines = self._get_file_lines(rel_path)
        if lines is None:
            return f"_(reference source file unavailable: `{rel_path}`)_"
        lo = max(1, start_line)
        hi = min(len(lines), end_line)
        if lo > hi:
            return f"_(empty line range {start_line}-{end_line} in `{rel_path}`)_"
        total = hi - lo + 1
        truncated = False
        if max_lines is not None and total > max_lines:
            hi = lo + max_lines - 1
            truncated = True
        numbered = [f"{ln:5d} | {lines[ln - 1]}" for ln in range(lo, hi + 1)]
        if truncated:
            numbered.append(
                f"      | ... (truncated cleanly at {max_lines} of {total} lines)"
            )
        return "```cpp\n" + "\n".join(numbered) + "\n```"


class LazyDisasm:
    """Disassembles only queried DLLs, caching only under <repo_root>/.cache/."""

    def __init__(
        self,
        d2_data_dir: Path,
        dll_filenames: dict[str, str],
        artifact_path: Path,
        repo_root: Path,
        no_disasm_cache: bool,
    ) -> None:
        self._d2_data_dir = d2_data_dir
        self._dll_filenames = dll_filenames
        self._artifact_path = artifact_path
        self._repo_root = repo_root
        self._no_disasm_cache = no_disasm_cache
        self._cache: dict[str, tuple[str, list[tuple[int, str]], list[int]]] = {}

    def dll_name_for(self, module: str) -> str:
        for k, v in self._dll_filenames.items():
            if k.lower() == module.lower():
                return v
        return f"{module}.dll"

    def _ensure(self, module: str) -> tuple[str, list[tuple[int, str]], list[int]]:
        key = module.lower()
        if key in self._cache:
            return self._cache[key]
        dll_name = self.dll_name_for(module)
        if not self._d2_data_dir.is_dir():
            fail(f"missing --d2-data directory: {self._d2_data_dir}")
        try:
            dll_path = resolve_dll_path(self._d2_data_dir, dll_name)
        except FileNotFoundError as exc:
            fail(f"missing DLL for module {module} ({dll_name}): {exc}")
        cpath = safe_disasm_cache_path(
            self._artifact_path, dll_name, self._repo_root, self._no_disasm_cache
        )
        try:
            insns = disassemble_dll_once(dll_path, cache_path=cpath)
        except (OSError, RuntimeError) as exc:
            fail(f"disassembly failed for {dll_path}: {exc}")
        addrs = [a for a, _ in insns]
        item = (dll_name, insns, addrs)
        self._cache[key] = item
        return item

    def slice_fixed(
        self, module: str, va_int: int, size: int
    ) -> tuple[str, list[tuple[int, str]]]:
        dll_name, insns, addrs = self._ensure(module)
        return (dll_name, slice_function_insns(insns, va_int, size, addrs=addrs))

    def slice_handler(
        self,
        module: str,
        va_int: int,
        known_starts: set[int] | None = None,
        max_lines: int = MAX_S2C_INSN_LINES,
    ) -> tuple[str, list[tuple[int, str]], bool]:
        """Slice an unsized handler from va_int up to max_lines or next int3/padding/handler."""
        dll_name, insns, addrs = self._ensure(module)
        idx = bisect.bisect_left(addrs, va_int)
        if idx >= len(addrs) or addrs[idx] != va_int:
            # Start at nearest instruction >= va_int if misaligned/empty
            if idx >= len(addrs) or addrs[idx] > va_int + 16:
                return (dll_name, [], False)
        out: list[tuple[int, str]] = []
        truncated = False
        n = len(insns)
        saw_term = False
        i = idx
        while i < n:
            addr, text = insns[i]
            if out:
                if known_starts and addr in known_starts and addr != va_int:
                    break
                if text.lower().startswith("int3"):
                    break
                if saw_term and _PAD_INSN_RE.match(text):
                    break
            if len(out) >= max_lines:
                truncated = True
                break
            out.append((addr, text))
            if len(out) == 1 and _RET_INSN_RE.match(text):
                break
            saw_term = bool(_UNCOND_TERM_RE.match(text))
            i += 1
        return (dll_name, out, truncated)


def format_insns_block(
    insns: list[tuple[int, str]], truncated: bool = False, max_lines: int = 0
) -> str:
    if not insns:
        return "_(no disassembly instructions found at target VA)_"
    lines = [f"{addr:08x}: {text}" for addr, text in insns]
    if truncated:
        lines.append(f"; ... (truncated at {max_lines} instructions)")
    return "```asm\n" + "\n".join(lines) + "\n```"


def load_pin_dll_filenames(pin_file: Path) -> dict[str, str]:
    data = load_json_required(pin_file, "PINNED_REF.json")
    return {str(k): str(v) for k, v in (data.get("dllFilenames") or {}).items()}


# ---------------------------------------------------------------------------
# Server (--va, --export-pilot-server)
# ---------------------------------------------------------------------------


class MatchLookup:
    """Normalized (module_lower, '0xXXXXXXXX') index over match-113c-114d.json."""

    def __init__(self, entries: list[dict[str, Any]]) -> None:
        self.entries = entries
        self._by_mod_va: dict[tuple[str, str], dict[str, Any]] = {}
        self._by_va: dict[str, list[dict[str, Any]]] = {}
        for e in entries:
            mod_l = str(e.get("module") or "").lower()
            try:
                va_norm = f"0x{parse_va_int(e['va']):08X}"
            except (KeyError, ValueError):
                continue
            self._by_mod_va[(mod_l, va_norm)] = e
            self._by_va.setdefault(va_norm, []).append(e)

    def resolve(self, raw: str, *, strict: bool = False) -> dict[str, Any] | None:
        try:
            mod_l, va_norm = parse_va_spec(raw)
        except ValueError as exc:
            if strict:
                fail(str(exc))
            return None
        if mod_l is not None:
            found = self._by_mod_va.get((mod_l, va_norm))
            if found is None and strict:
                fail(f"VA not found in match JSON: {raw}")
            return found
        hits = self._by_va.get(va_norm, [])
        if len(hits) == 1:
            return hits[0]
        if strict:
            if not hits:
                fail(f"VA not found in match JSON: {raw}")
            mods = ", ".join(f"{h['module']}:{h['va']}" for h in hits)
            fail(f"ambiguous VA {raw} (specify module prefix): {mods}")
        return None


def _resolve_server_ref_loc(
    entry: dict[str, Any], ref_index: LazyRefIndex
) -> tuple[str | None, tuple[int, int] | None]:
    rf = entry.get("refFile")
    rl = valid_ref_lines(entry.get("refLines"))
    if rf and rl is not None:
        return (str(rf), rl)
    mk = entry.get("matchKey")
    if mk:
        rf2, rl2 = ref_index.lookup_key(str(mk))
        return (rf or rf2, rl or rl2)
    return (str(rf) if rf else None, rl)


def render_va_dossier(
    entry: dict[str, Any],
    lookup: MatchLookup,
    disasm: LazyDisasm,
    ref_src: LazyRefSource,
    ref_index: LazyRefIndex,
    *,
    include_callees: bool = False,
    heading_level: int = 2,
) -> str:
    h = "#" * heading_level
    sub_h = "#" * (heading_level + 1)
    mod = str(entry["module"])
    va_str = f"0x{parse_va_int(entry['va']):08X}"
    va_int = parse_va_int(va_str)
    size = int(entry.get("size") or 0)
    name113c = str(entry.get("name113c") or "")
    ts_sym = entry.get("tsSymbol") or "—"
    kern_file = entry.get("kernFile") or "—"
    subsys = entry.get("subsystem") or "—"
    structural = bool(entry.get("structural", False))
    conf = str(entry.get("confidence") or "unmatched")
    score = int(entry.get("score") or 0)
    signals = entry.get("signals") or []
    flags = entry.get("flags") or []
    match_key = entry.get("matchKey")
    ref_qname = entry.get("refQualifiedName")
    ref_file, ref_lines = _resolve_server_ref_loc(entry, ref_index)
    callers = entry.get("callers") or []
    callees = entry.get("callees") or []

    out: list[str] = []
    tags: list[str] = []
    if entry.get("isCanary"):
        tags.append("CANARY")
    if entry.get("isCalleeOfCanary"):
        tags.append("CANARY-CALLEE")
    if structural:
        tags.append("STRUCTURAL")
    tag_suffix = f" [{' | '.join(tags)}]" if tags else ""
    out.append(f"{h} {mod}:{va_str} — `{name113c}`{tag_suffix}")
    out.append("")
    out.append("| Field | Value |")
    out.append("|---|---|")
    out.append(f"| **Module / VA / Size** | `{mod}` / `{va_str}` / `{size}` B |")
    out.append(f"| **kernFile** | `{kern_file}` |")
    out.append(f"| **tsSymbol** | `{ts_sym}` |")
    out.append(
        f"| **Subsystem / Structural / Unreached** | `{subsys}` / `{structural}` / `{bool(entry.get('isUnreached', False))}` |"
    )
    out.append(f"| **Confidence / Score** | `{conf}` ({score}) |")
    sig_str = ", ".join(f"`{s}`" for s in signals) if signals else "—"
    flag_str = ", ".join(f"`{f}`" for f in flags) if flags else "—"
    out.append(f"| **Signals** | {sig_str} |")
    out.append(f"| **Flags** | {flag_str} |")
    out.append(
        f"| **Ref Match (1.14d)** | `{ref_qname}` (`{match_key}`) |"
        if ref_qname
        else "| **Ref Match (1.14d)** | — |"
    )
    out.append(f"| **Ref Location** | {fmt_lines_tag(ref_file, ref_lines)} |")
    out.append(
        f"| **Callers ({len(callers)})** | "
        + (", ".join(f"`{c}`" for c in callers) if callers else "—")
        + " |"
    )
    out.append(
        f"| **Callees ({len(callees)})** | "
        + (", ".join(f"`{c}`" for c in callees) if callees else "—")
        + " |"
    )
    out.append("")

    # 1.13c authoritative objdump slice
    dll_name, insns = disasm.slice_fixed(mod, va_int, size)
    out.append(f"{sub_h} 1.13c Disassembly (`{dll_name}` @ `{va_str}`, {size}B)")
    out.append("")
    out.append(format_insns_block(insns))
    out.append("")

    # 1.14d secondary reference C++ slice
    if ref_file and ref_lines is not None:
        out.append(
            f"{sub_h} Reference C++ — `{ref_qname or match_key}` "
            f"(`{ref_file}:{ref_lines[0]}-{ref_lines[1]}`)"
        )
        out.append("")
        out.append(SECONDARY_REF_NOTICE)
        out.append("")
        out.append(ref_src.read_slice(ref_file, ref_lines[0], ref_lines[1]))
        out.append("")
    elif match_key:
        out.append(f"{sub_h} Reference C++ — `{ref_qname or match_key}`")
        out.append("")
        out.append(SECONDARY_REF_NOTICE)
        out.append("")
        out.append(
            f"_(source line bounds unavailable; file: `{ref_file or 'unknown'}`)_"
        )
        out.append("")

    # Top-3 candidates for non-exact/high matches
    candidates = entry.get("candidates") or []
    if conf not in ("exact", "high") and candidates:
        out.append(f"{sub_h} Top Candidates")
        out.append("")
        out.append("| # | Score | Ref Qualified Name | Location | Signals |")
        out.append("|---|---:|---|---|---|")
        for idx, cand in enumerate(candidates[:3], 1):
            cq = cand.get("refQualifiedName") or cand.get("refKey") or "—"
            cloc = fmt_lines_tag(cand.get("refFile"), cand.get("refLines"))
            csigs = ", ".join(f"`{s}`" for s in (cand.get("signals") or [])) or "—"
            out.append(f"| {idx} | {cand.get('score', 0)} | `{cq}` | {cloc} | {csigs} |")
        out.append("")

    # Aligned caller context when inlined_candidate is flagged
    if "inlined_candidate" in flags:
        out.append(f"{sub_h} Aligned Caller Context (`inlined_candidate`)")
        out.append("")
        emitted_any = False
        for raw_caller in callers:
            c_entry = lookup.resolve(str(raw_caller))
            if c_entry is None or not c_entry.get("matchKey"):
                continue
            crf, crl = _resolve_server_ref_loc(c_entry, ref_index)
            c_qname = c_entry.get("refQualifiedName") or c_entry.get("matchKey")
            c_va = f"{c_entry['module']}:{c_entry['va']}"
            out.append(
                f"#### Caller `{c_va}` (`{c_entry.get('name113c', '')}`) -> "
                f"`{c_qname}` ({fmt_lines_tag(crf, crl)}, `{c_entry.get('confidence')}`)"
            )
            out.append("")
            out.append(SECONDARY_REF_NOTICE)
            out.append("")
            if crf and crl is not None:
                out.append(
                    ref_src.read_slice(
                        crf, crl[0], crl[1], max_lines=MAX_CALLER_CONTEXT_LINES
                    )
                )
            else:
                out.append("_(caller reference source line bounds unavailable)_")
            out.append("")
            emitted_any = True
        if not emitted_any:
            out.append("_(no aligned caller entries present in match JSON)_")
            out.append("")

    # Depth-1 direct callee expansion (never recurse past Depth-1)
    if include_callees and callees:
        out.append(f"{sub_h} Direct Callees (Depth-1)")
        out.append("")
        for raw_callee in callees:
            ce = lookup.resolve(str(raw_callee))
            if ce is None:
                out.append(f"- `{raw_callee}`: _(not present in match JSON)_")
                out.append("")
                continue
            out.append(
                render_va_dossier(
                    ce,
                    lookup,
                    disasm,
                    ref_src,
                    ref_index,
                    include_callees=False,
                    heading_level=min(heading_level + 2, 4),
                )
            )

    return "\n".join(out).rstrip() + "\n"


def export_pilot_server(
    out_dir: Path,
    lookup: MatchLookup,
    disasm: LazyDisasm,
    ref_src: LazyRefSource,
    ref_index: LazyRefIndex,
    include_callees: bool,
) -> None:
    entries = lookup.entries
    canaries = sorted(
        [e for e in entries if e.get("isCanary")], key=lambda e: (e["module"], e["va"])
    )
    canary_callees = sorted(
        [e for e in entries if e.get("isCalleeOfCanary")],
        key=lambda e: (e["module"], e["va"]),
    )
    monai = sorted(
        [
            e
            for e in entries
            if e.get("inPilot")
            and not e.get("isCanary")
            and e.get("subsystem") == "MonAI"
        ],
        key=lambda e: (e["module"], e["va"]),
    )
    combat = sorted(
        [
            e
            for e in entries
            if e.get("inPilot")
            and not e.get("isCanary")
            and e.get("subsystem") == "Combat/SUnitDmg"
        ],
        key=lambda e: (e["module"], e["va"]),
    )
    other_pilot = sorted(
        [
            e
            for e in entries
            if e.get("inPilot")
            and not e.get("isCanary")
            and e.get("subsystem") not in ("MonAI", "Combat/SUnitDmg")
        ],
        key=lambda e: (e["module"], e["va"]),
    )

    monai_all = monai + other_pilot
    monai_mid = (len(monai_all) + 1) // 2
    monai_p1, monai_p2 = monai_all[:monai_mid], monai_all[monai_mid:]

    combat_mid = (len(combat) + 1) // 2
    combat_p1, combat_p2 = combat[:combat_mid], combat[combat_mid:]

    out_dir.mkdir(parents=True, exist_ok=True)

    def _write_batch(
        filename: str,
        title: str,
        batch: list[dict[str, Any]],
        expand_callees: bool,
    ) -> None:
        parts = [f"# {title}", "", SECONDARY_REF_NOTICE, ""]
        if not batch:
            parts.append("_(no entries in this batch)_")
            parts.append("")
        else:
            for e in batch:
                parts.append(
                    render_va_dossier(
                        e,
                        lookup,
                        disasm,
                        ref_src,
                        ref_index,
                        include_callees=expand_callees,
                        heading_level=2,
                    )
                )
                parts.append("---")
                parts.append("")
        (out_dir / filename).write_text("\n".join(parts), encoding="utf-8")

    # 01-flavie-canary-and-callees.md always includes canary's direct callees
    _write_batch(
        "01-flavie-canary-and-callees.md",
        "Server Pilot — Flavie Canary & Depth-1 Direct Callees",
        canaries,
        expand_callees=True,
    )
    _write_batch(
        "02-monai-part1.md",
        f"Server Pilot — MonAI Unreached Part 1 ({len(monai_p1)} VAs)",
        monai_p1,
        expand_callees=include_callees,
    )
    _write_batch(
        "03-monai-part2.md",
        f"Server Pilot — MonAI Unreached Part 2 ({len(monai_p2)} VAs)",
        monai_p2,
        expand_callees=include_callees,
    )
    _write_batch(
        "04-combat-sunitdmg-part1.md",
        f"Server Pilot — Combat/SUnitDmg Unreached Part 1 ({len(combat_p1)} VAs)",
        combat_p1,
        expand_callees=include_callees,
    )
    _write_batch(
        "05-combat-sunitdmg-part2.md",
        f"Server Pilot — Combat/SUnitDmg Unreached Part 2 ({len(combat_p2)} VAs)",
        combat_p2,
        expand_callees=include_callees,
    )

    # 00-index.md
    file_of: dict[tuple[str, str], str] = {}
    for fname, grp in (
        ("01-flavie-canary-and-callees.md", canaries + canary_callees),
        ("02-monai-part1.md", monai_p1),
        ("03-monai-part2.md", monai_p2),
        ("04-combat-sunitdmg-part1.md", combat_p1),
        ("05-combat-sunitdmg-part2.md", combat_p2),
    ):
        for e in grp:
            file_of[(e["module"], e["va"])] = fname

    core_all = canaries + monai_all + combat
    idx_lines = [
        "# Server Pilot Workpack Index",
        "",
        SECONDARY_REF_NOTICE,
        "",
        f"- **Core pilot VAs**: {len(core_all)} (Canary: {len(canaries)}, MonAI: {len(monai)}, Combat/SUnitDmg: {len(combat)})",
        f"- **Canary Depth-1 callees**: {len(canary_callees)}",
        "",
        "## Core Pilot Targets",
        "",
        "| # | Module | VA | Size | Subsystem | Confidence | Score | Ref Qualified Name | Flags | Workpack |",
        "|---:|---|---|---:|---|---|---:|---|---|---|",
    ]
    for i, e in enumerate(core_all, 1):
        sub = "Canary(MonAI)" if e.get("isCanary") else (e.get("subsystem") or "—")
        rq = f"`{e['refQualifiedName']}`" if e.get("refQualifiedName") else "—"
        fl = ", ".join(f"`{f}`" for f in (e.get("flags") or [])) or "—"
        wf = file_of.get((e["module"], e["va"]), "—")
        idx_lines.append(
            f"| {i} | `{e['module']}` | `{e['va']}` | {e.get('size', 0)} | `{sub}` | "
            f"`{e.get('confidence')}` | {e.get('score', 0)} | {rq} | {fl} | [{wf}]({wf}) |"
        )
    idx_lines.append("")
    if canary_callees:
        idx_lines.extend(
            [
                "## Canary Depth-1 Callees",
                "",
                "| # | Module | VA | Size | Confidence | Score | Ref Qualified Name | Flags | Workpack |",
                "|---:|---|---|---:|---|---:|---|---|---|",
            ]
        )
        for i, e in enumerate(canary_callees, 1):
            rq = f"`{e['refQualifiedName']}`" if e.get("refQualifiedName") else "—"
            fl = ", ".join(f"`{f}`" for f in (e.get("flags") or [])) or "—"
            idx_lines.append(
                f"| {i} | `{e['module']}` | `{e['va']}` | {e.get('size', 0)} | "
                f"`{e.get('confidence')}` | {e.get('score', 0)} | {rq} | {fl} | "
                "[01-flavie-canary-and-callees.md](01-flavie-canary-and-callees.md) |"
            )
        idx_lines.append("")

    (out_dir / "00-index.md").write_text("\n".join(idx_lines), encoding="utf-8")


# ---------------------------------------------------------------------------
# Client (--s2c, --export-pilot-client)
# ---------------------------------------------------------------------------


def _collect_known_s2c_starts(entries: list[dict[str, Any]]) -> set[int]:
    starts: set[int] = set()
    for e in entries:
        for field in ("handlerVa", "unitHandlerVa"):
            raw = e.get(field)
            if raw:
                try:
                    v = parse_va_int(raw)
                    if v:
                        starts.add(v)
                except ValueError:
                    pass
    return starts


def _resolve_s2c_ref_loc(
    entry: dict[str, Any], ref_index: LazyRefIndex
) -> tuple[str | None, str | None, tuple[int, int] | None]:
    """Return (active_ref_symbol, ref_file, (start, end) | None).

    For handlerKind == 'unit', ALWAYS targets refUnitHandler (never the shared
    ReceiveIgnoreShared3 outer stub).
    """
    is_unit = entry.get("handlerKind") == "unit"
    active_sym = entry.get("refUnitHandler") if is_unit else entry.get("refHandler")
    rf = entry.get("refFile")
    rl = valid_ref_lines(entry.get("refLines"))
    if active_sym:
        # Prefer explicit index resolution for active_sym if embedded loc is missing
        if not rf or rl is None:
            rf2, rl2 = ref_index.lookup_symbol(str(active_sym), module="D2Client")
            rf = rf or rf2
            rl = rl or rl2
    return (str(active_sym) if active_sym else None, str(rf) if rf else None, rl)


def render_s2c_dossier(
    entry: dict[str, Any],
    known_starts: set[int],
    disasm: LazyDisasm,
    ref_src: LazyRefSource,
    ref_index: LazyRefIndex,
    *,
    heading_level: int = 2,
) -> str:
    h = "#" * heading_level
    sub_h = "#" * (heading_level + 1)
    op = int(entry["opcode"])
    op_hex = str(entry.get("opcodeHex") or f"0x{op:02X}")
    kind = str(entry.get("handlerKind") or "unknown")
    is_noop = bool(entry.get("isNoop113c", False))
    h_va = entry.get("handlerVa")
    uh_va = entry.get("unitHandlerVa")
    reg_name = entry.get("registryName")
    tsv_name = entry.get("refTsvName")
    title_label = reg_name or tsv_name or "unused"
    dec_file = entry.get("decoderFile")
    dec_fn = entry.get("decoderFn")
    dec_str = f"`{dec_file}:{dec_fn}`" if dec_file and dec_fn else (f"`{dec_fn}`" if dec_fn else "—")
    ev_types = entry.get("eventTypes") or []
    consumers = entry.get("clientConsumers") or []

    active_sym, ref_file, ref_lines = _resolve_s2c_ref_loc(entry, ref_index)
    active_va_field = "unitHandlerVa" if kind == "unit" else "handlerVa"
    active_va = uh_va if kind == "unit" else h_va

    out = [
        f"{h} S2C {op_hex} — `{title_label}` (`{kind}`)",
        "",
        "| Field | Value |",
        "|---|---|",
        f"| **Opcode** | `{op_hex}` ({op}) |",
        f"| **D2Net / D2Client / Ref Sizes** | `{entry.get('d2netSize')}` / `{entry.get('d2clientExpectedSize')}` / `{entry.get('refExpectedSize')}` |",
        f"| **sizeConflict / refConflict** | `{bool(entry.get('sizeConflict', False))}` / `{bool(entry.get('refConflict', False))}` |",
        f"| **handlerKind / isNoop113c** | `{kind}` / `{is_noop}` |",
        f"| **handlerVa / unitHandlerVa** | `{h_va or 'null'}` / `{uh_va or 'null'}` |",
        f"| **Active 1.13c Handler** | `{active_va_field}` = `{active_va or 'null'}` |",
        f"| **refHandler / refUnitHandler** | `{entry.get('refHandler') or 'null'}` / `{entry.get('refUnitHandler') or 'null'}` |",
        f"| **refTsvName** | `{tsv_name or '—'}` |",
        f"| **Ref Location (active)** | {fmt_lines_tag(ref_file, ref_lines)} |",
        f"| **inRegistry / registryName** | `{bool(entry.get('inRegistry', False))}` / `{reg_name or '—'}` |",
        f"| **Decoder** | {dec_str} (viaRareSwitch: `{bool(entry.get('viaRareSwitch', False))}`) |",
        f"| **eventTypes** | "
        + (", ".join(f"`{t}`" for t in ev_types) if ev_types else "—")
        + f" (sharedEventType: `{bool(entry.get('sharedEventType', False))}`) |",
        f"| **clientConsumers ({len(consumers)})** | "
        + (", ".join(f"`{c}`" for c in consumers) if consumers else "—")
        + " |",
        "",
    ]

    # 1.13c active handler disassembly
    if active_va:
        va_int = parse_va_int(active_va)
        dll_name, insns, trunc = disasm.slice_handler(
            "D2Client", va_int, known_starts=known_starts, max_lines=MAX_S2C_INSN_LINES
        )
        out.append(
            f"{sub_h} 1.13c Disassembly (`{dll_name}` `{active_va_field}` @ `{active_va}`)"
        )
        out.append("")
        out.append(
            format_insns_block(insns, truncated=trunc, max_lines=MAX_S2C_INSN_LINES)
        )
        out.append("")
    else:
        out.append(f"{sub_h} 1.13c Disassembly")
        out.append("")
        out.append("_(null handler slot — no 1.13c handler VA)_")
        out.append("")

    # 1.14d secondary reference C++ slice (active handler only!)
    if active_sym:
        loc_part = (
            f" (`{ref_file}:{ref_lines[0]}-{ref_lines[1]}`)"
            if ref_file and ref_lines is not None
            else ""
        )
        out.append(f"{sub_h} Reference C++ — `{active_sym}`{loc_part}")
        out.append("")
        out.append(SECONDARY_REF_NOTICE)
        out.append("")
        if ref_file and ref_lines is not None:
            out.append(ref_src.read_slice(ref_file, ref_lines[0], ref_lines[1]))
        else:
            out.append(
                f"_(source line bounds unavailable for `{active_sym}`; file: `{ref_file or 'unknown'}`)_"
            )
        out.append("")
    else:
        out.append(f"{sub_h} Reference C++")
        out.append("")
        out.append("_(no active reference handler symbol)_")
        out.append("")

    return "\n".join(out).rstrip() + "\n"


def _format_s2c_summary_row(entry: dict[str, Any], block_file: str | None = None) -> str:
    op_hex = str(entry.get("opcodeHex") or f"0x{int(entry['opcode']):02X}")
    kind = str(entry.get("handlerKind") or "?")
    is_noop = bool(entry.get("isNoop113c", False))
    active_va = (
        entry.get("unitHandlerVa") if kind == "unit" else entry.get("handlerVa")
    ) or "null"
    active_ref = (
        entry.get("refUnitHandler") if kind == "unit" else entry.get("refHandler")
    )
    ref_short = f"`{active_ref.rsplit('::', 1)[-1]}`" if active_ref else "—"
    sizes = f"{entry.get('d2netSize')}/{entry.get('d2clientExpectedSize')}/{entry.get('refExpectedSize')}"
    conflicts: list[str] = []
    if entry.get("sizeConflict"):
        conflicts.append("size")
    if entry.get("refConflict"):
        conflicts.append("ref")
    conf_str = ",".join(conflicts) if conflicts else "—"
    reg = f"`{entry['registryName']}`" if entry.get("registryName") else "—"
    evs = ", ".join(f"`{t}`" for t in (entry.get("eventTypes") or [])) or "—"
    ncons = len(entry.get("clientConsumers") or [])
    row = (
        f"| `{op_hex}` | `{sizes}` | `{conf_str}` | `{kind}` | `{is_noop}` | "
        f"`{active_va}` | {ref_short} | {reg} | {evs} | {ncons} |"
    )
    if block_file is not None:
        row += f" [{block_file}]({block_file}) |"
    return row


def export_pilot_client(
    out_dir: Path,
    scmd_data: dict[str, Any],
    disasm: LazyDisasm,
    ref_src: LazyRefSource,
    ref_index: LazyRefIndex,
) -> None:
    entries = sorted(scmd_data.get("entries") or [], key=lambda e: int(e["opcode"]))
    known_starts = _collect_known_s2c_starts(entries)
    out_dir.mkdir(parents=True, exist_ok=True)

    max_op = max((int(e["opcode"]) for e in entries), default=0)
    by_block: dict[int, list[dict[str, Any]]] = {}
    for e in entries:
        blk = (int(e["opcode"]) // 16) * 16
        by_block.setdefault(blk, []).append(e)

    block_file_of: dict[int, str] = {}
    for blk_start in sorted(by_block.keys()):
        blk_entries = by_block[blk_start]
        blk_end = min(blk_start + 15, max_op)
        fname = f"0x{blk_start:02X}-0x{blk_end:02X}.md"
        for e in blk_entries:
            block_file_of[int(e["opcode"])] = fname

        active = [
            e
            for e in blk_entries
            if not e.get("isNoop113c") and e.get("handlerKind") != "null"
        ]
        compact = [
            e
            for e in blk_entries
            if e.get("isNoop113c") or e.get("handlerKind") == "null"
        ]

        lines = [
            f"# Client S2C Workpack — `0x{blk_start:02X}..0x{blk_end:02X}` (Depth-1)",
            "",
            SECONDARY_REF_NOTICE,
            "",
            f"- **Slots in block**: {len(blk_entries)} (active expanded: {len(active)}, compact no-op/null: {len(compact)})",
            "",
            "## Block Summary (Compact Rows — No-Op / Null Slots Not Expanded Below)",
            "",
            "| Opcode | Net/Cli/Ref Size | Conflict | Kind | NoOp | Active VA | Active Ref | Registry Name | Event Types | Consumers |",
            "|---|---|---|---|---|---|---|---|---|---:|",
        ]
        for e in blk_entries:
            lines.append(_format_s2c_summary_row(e))
        lines.append("")

        if active:
            lines.append("## Active Handler Dossiers (Depth-1)")
            lines.append("")
            for e in active:
                lines.append(
                    render_s2c_dossier(
                        e,
                        known_starts,
                        disasm,
                        ref_src,
                        ref_index,
                        heading_level=3,
                    )
                )
                lines.append("---")
                lines.append("")

        (out_dir / fname).write_text("\n".join(lines), encoding="utf-8")

    # 00-index.md
    summary = scmd_data.get("summary") or {}
    idx_lines = [
        "# Client S2C Workpack Index (Depth-1)",
        "",
        SECONDARY_REF_NOTICE,
        "",
        f"- **Total slots**: {summary.get('total', len(entries))}",
        f"- **byHandlerKind**: `{json.dumps(summary.get('byHandlerKind', {}), sort_keys=True)}`",
        f"- **inRegistry**: {summary.get('inRegistry', 0)} (viaRareSwitch: {summary.get('viaRareSwitch', 0)})",
        f"- **sizeConflicts**: `{summary.get('sizeConflicts', [])}`",
        f"- **refConflicts**: `{summary.get('refConflicts', [])}`",
        "",
        "| Opcode | Net/Cli/Ref Size | Conflict | Kind | NoOp | Active VA | Active Ref | Registry Name | Event Types | Consumers | Workpack |",
        "|---|---|---|---|---|---|---|---|---|---:|---|",
    ]
    for e in entries:
        idx_lines.append(
            _format_s2c_summary_row(e, block_file=block_file_of[int(e["opcode"])])
        )
    idx_lines.append("")
    (out_dir / "00-index.md").write_text("\n".join(idx_lines), encoding="utf-8")


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def build_arg_parser() -> argparse.ArgumentParser:
    default_ref_dir = os.environ.get("REDIVIVUS_DIR") or os.path.expanduser(
        "~/redivivus-ref"
    )
    default_d2_data = os.environ.get("D2_DATA_DIR") or os.path.expanduser("~/d2-data")
    default_repo_root = _SCRIPT_DIR.parents[2]

    p = argparse.ArgumentParser(
        description="Read-only ref-audit dossier query and .cache/-guarded workpack exporter."
    )
    p.add_argument(
        "--match",
        type=Path,
        default=Path(".cache/ref-audit/match-113c-114d.json"),
        help="Path to match-113c-114d.json",
    )
    p.add_argument(
        "--scmd",
        type=Path,
        default=Path(".cache/ref-audit/scmd-0x00-0xb4.json"),
        help="Path to scmd-0x00-0xb4.json",
    )
    p.add_argument(
        "--index",
        type=Path,
        default=Path(".cache/ref-audit/ref-index-114d.json"),
        help="Path to ref-index-114d.json (lazily loaded only if needed)",
    )
    p.add_argument(
        "--ref-dir",
        type=Path,
        default=Path(default_ref_dir),
        help="External read-only reference root (default: $REDIVIVUS_DIR or ~/redivivus-ref)",
    )
    p.add_argument(
        "--d2-data",
        type=Path,
        default=Path(default_d2_data),
        help="Local v1.13c DLL directory (default: $D2_DATA_DIR or ~/d2-data)",
    )
    p.add_argument(
        "--repo-root",
        type=Path,
        default=default_repo_root,
        help="Repository root directory (default: auto-detected 3 levels up from script)",
    )
    p.add_argument(
        "--pin-file",
        type=Path,
        default=_SCRIPT_DIR / "PINNED_REF.json",
        help="Path to PINNED_REF.json",
    )

    mode = p.add_mutually_exclusive_group(required=True)
    mode.add_argument(
        "--va",
        type=str,
        help="Print Markdown dossier for single VA (e.g. 0x6FCC80C0 or D2Common:0x6FD803E0)",
    )
    mode.add_argument(
        "--s2c",
        type=str,
        help="Print Markdown dossier for single S2C opcode (e.g. 0x62 or 0x0C)",
    )
    mode.add_argument(
        "--export-pilot-server",
        type=Path,
        metavar="DIR",
        help="Write batched server pilot Markdown workpacks under DIR (guarded under .cache/)",
    )
    mode.add_argument(
        "--export-pilot-client",
        type=Path,
        metavar="DIR",
        help="Write batched client S2C Markdown workpacks under DIR (guarded under .cache/)",
    )

    p.add_argument(
        "--include-callees",
        action="store_true",
        help="With --va or --export-pilot-server: expand Depth-1 direct callees",
    )
    p.add_argument(
        "--no-disasm-cache",
        action="store_true",
        help="Always disassemble in memory (never read/write disasm cache files)",
    )
    p.add_argument(
        "--allow-outside-cache",
        action="store_true",
        help="Explicitly bypass <repo_root>/.cache/ write guard",
    )
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_arg_parser().parse_args(argv)

    # Enforce .cache/ write guard FIRST before loading inputs or creating dirs
    if args.export_pilot_server is not None:
        check_cache_write_guard(
            args.export_pilot_server, args.repo_root, args.allow_outside_cache
        )
    if args.export_pilot_client is not None:
        check_cache_write_guard(
            args.export_pilot_client, args.repo_root, args.allow_outside_cache
        )

    dll_filenames = load_pin_dll_filenames(args.pin_file)
    ref_src = LazyRefSource(args.ref_dir)
    ref_index = LazyRefIndex(args.index)

    if args.va is not None or args.export_pilot_server is not None:
        match_data = load_json_required(args.match, "match JSON")
        entries = match_data.get("entries")
        if not isinstance(entries, list):
            fail(f"match JSON missing 'entries' list: {args.match}")
        lookup = MatchLookup(entries)
        disasm = LazyDisasm(
            d2_data_dir=args.d2_data,
            dll_filenames=dll_filenames,
            artifact_path=args.match,
            repo_root=args.repo_root,
            no_disasm_cache=args.no_disasm_cache,
        )
        if args.va is not None:
            entry = lookup.resolve(args.va, strict=True)
            assert entry is not None
            md = render_va_dossier(
                entry,
                lookup,
                disasm,
                ref_src,
                ref_index,
                include_callees=args.include_callees,
            )
            sys.stdout.write(md)
        else:
            assert args.export_pilot_server is not None
            export_pilot_server(
                args.export_pilot_server,
                lookup,
                disasm,
                ref_src,
                ref_index,
                include_callees=args.include_callees,
            )
        return 0

    # Client modes (--s2c, --export-pilot-client): never require --match or D2Game.dll
    scmd_data = load_json_required(args.scmd, "scmd JSON")
    entries = scmd_data.get("entries")
    if not isinstance(entries, list):
        fail(f"scmd JSON missing 'entries' list: {args.scmd}")
    disasm = LazyDisasm(
        d2_data_dir=args.d2_data,
        dll_filenames=dll_filenames,
        artifact_path=args.scmd,
        repo_root=args.repo_root,
        no_disasm_cache=args.no_disasm_cache,
    )
    if args.s2c is not None:
        try:
            op = parse_opcode_hex(args.s2c)
        except ValueError as exc:
            fail(str(exc))
        found = next((e for e in entries if int(e.get("opcode", -1)) == op), None)
        if found is None:
            fail(f"S2C opcode 0x{op:02X} not found in scmd JSON: {args.scmd}")
        known_starts = _collect_known_s2c_starts(entries)
        md = render_s2c_dossier(found, known_starts, disasm, ref_src, ref_index)
        sys.stdout.write(md)
    else:
        assert args.export_pilot_client is not None
        export_pilot_client(
            args.export_pilot_client, scmd_data, disasm, ref_src, ref_index
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
