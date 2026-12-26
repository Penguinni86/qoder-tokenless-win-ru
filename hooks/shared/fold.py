"""Deterministic hierarchical extractive folding for large tool outputs.

Inspired by billion-context's layered fold idea (tier-1/2/3 summaries,
KEEP/DROP discipline, prefix-cache-friendly determinism), reimplemented for
tool outputs arriving at the PostToolUse hook.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any

from fold_policy import is_fold_output
from plugin_config import DEFAULT_CONFIG, fold_settings
from token_count import count_tokens, counter_name

ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
PROGRESS_CHARS_RE = re.compile(r"^[\s\d.\[\]#=>\-·…]+$")
TQDM_RE = re.compile(r"(\b\d{1,3}%\|)|(\b\d+/\d+\s*\[)|((?<!\d)\d+(?:\.\d+)?\s*(?:it/s|s/it))")
ERROR_RE = re.compile(
    r"(?i)\b(error|exception|fatal|panic|traceback|failed|failure|denied|timeout|timed out|"
    r"refused|unreachable|segmentation fault|warning|warn)\b|错误|失败|异常|警告|超时|拒绝|未找到"
)
FRAME_RE = re.compile(
    r"^\s*(?:at\s+\S+.*\(.*:\d+(?::\d+)?\)|File\s+\".*\",\s+line\s+\d+|#\d+\s+0x[0-9a-fA-F]+)"
)
PATH_LINE_RE = re.compile(r"[\w./\\-]\.\w{1,10}:\d+(?::\d+)?")
EXIT_RE = re.compile(
    r"(?i)(?:\b(?:exit(?:\s*code)?|return\s*code|status)\b\s*[:=]?\s*-?\d+)|returned non-zero"
)
DECISION_RE = re.compile(
    r"(?i)\b(decided|decision|root cause|because|therefore|we chose|resolution|conclusion|summary|"
    r"fixed|fix:|must|should)\b|结论|决定|原因|根因|修复|方案|必须|应该"
)
PLACEHOLDER_RE = re.compile(r"\{\{REDACT_[A-Z0-9_]+_[0-9a-f]{16}\}\}")
URL_RE = re.compile(r"https?://\S+")
SIGNATURE_RE = re.compile(
    r"^\s*(?:def |class |async def |function |export |public |private |impl |interface |type |struct )"
)
KV_NUMBER_RE = re.compile(r"[:=]\s*-?\d+(?:\.\d+)?")
PATH_HINT_RE = re.compile(r"[A-Za-z]:\\|/(?:usr|etc|var|home|src|opt|tmp|app|data)/")
HEADERISH_RE = re.compile(r"^(?:#{1,6}\s|={3,}|-{3,}|[A-Z][A-Za-z0-9 _-]{2,60}:$)")

MAX_LINE_CHARS_DEFAULT = 220
MAX_TIER2_LINES = 24
MAX_TIER3_LINES = 8


def _clip_line(text: str, limit: int = MAX_LINE_CHARS_DEFAULT) -> str:
    line = text.strip()
    if len(line) <= limit:
        return line
    return line[: max(1, limit - 1)].rstrip() + "…"


def _clean_lines(content: str) -> list[str]:
    cleaned: list[str] = []
    for raw in content.splitlines():
        line = ANSI_RE.sub("", raw).replace("\x00", "").rstrip()
        cleaned.append(line)
    return cleaned


def _is_noise(line: str) -> bool:
    stripped = line.strip()
    if not stripped:
        return True
    if TQDM_RE.search(stripped):
        return not (ERROR_RE.search(stripped) or EXIT_RE.search(stripped))
    if len(stripped) >= 6 and PROGRESS_CHARS_RE.match(stripped):
        return True
    return False


def _score_line(line: str, *, keep_error: bool) -> int:
    score = 10
    if PLACEHOLDER_RE.search(line):
        score = max(score, 88)
    if keep_error and ERROR_RE.search(line):
        score = max(score, 100 if not re.search(r'(?i)\bwarn(?:ing)?\b|警告', line) else 85)
    if FRAME_RE.match(line):
        score = max(score, 97)
    if EXIT_RE.search(line):
        score = max(score, 101)
    if PATH_LINE_RE.search(line):
        score = max(score, 82)
    if DECISION_RE.search(line):
        score = max(score, 74)
    if URL_RE.search(line):
        score = max(score, 66)
    if SIGNATURE_RE.match(line):
        score = max(score, 60)
    if KV_NUMBER_RE.search(line):
        score = max(score, 49)
    if PATH_HINT_RE.search(line):
        score = max(score, 50)
    if HEADERISH_RE.match(line.strip()):
        score = max(score, 48)
    return score


def _prepare_entries(lines: list[str], *, dedupe: bool) -> tuple[list[tuple[str, int]], int]:
    """Return (unique entries (text, repeat_count) in order, input_line_count)."""
    if not dedupe:
        entries = [(line.strip(), 1) for line in lines if not _is_noise(line)]
        return entries, len(entries)
    counts: dict[str, int] = {}
    order: list[str] = []
    total = 0
    for line in lines:
        if _is_noise(line):
            continue
        key = line.strip()
        total += 1
        if key in counts:
            counts[key] += 1
        else:
            counts[key] = 1
            order.append(key)
    return [(key, counts[key]) for key in order], total


def _chunk_entries(
    entries: list[tuple[str, int]], chunk_chars: int
) -> list[list[tuple[str, int]]]:
    chunks: list[list[tuple[str, int]]] = []
    current: list[tuple[str, int]] = []
    current_len = 0
    limit = max(256, chunk_chars)
    for text, count in entries:
        suffix_len = len(f"  (x{count})") if count > 1 else 0
        piece = text
        while len(piece) + suffix_len > limit:
            if current:
                chunks.append(current)
                current = []
                current_len = 0
            head, piece = piece[:limit], piece[limit:]
            chunks.append([(head, 1)])
        added = len(piece) + suffix_len + 1
        if current and current_len + added > limit:
            chunks.append(current)
            current = []
            current_len = 0
        current.append((piece, count))
        current_len += added
    if current:
        chunks.append(current)
    return chunks


def _format_entry(text: str, count: int) -> str:
    clipped = _clip_line(text)
    if count > 1:
        clipped += f"  (x{count})"
    return clipped


def _select_chunk_lines(
    chunk: list[tuple[str, int]], *, keep_error: bool, max_lines: int
) -> list[tuple[int, str, str, int]]:
    """Return selected entries as (index, raw_text, formatted_line, score) in order."""
    if not chunk:
        return []
    scored = [
        (_score_line(text, keep_error=keep_error), index, text, count)
        for index, (text, count) in enumerate(chunk)
    ]
    chosen: set[int] = set()
    for score, index, _text, _count in sorted(scored, key=lambda item: (-item[0], item[1])):
        if len(chosen) >= max_lines:
            break
        if score >= 48:
            chosen.add(index)
    # Keep an anchor at each end, even in a chunk full of matches.
    for index in (0, len(chunk) - 1):
        if len(chosen) < max_lines:
            chosen.add(index)
    if len(chosen) < min(3, max_lines) and len(chunk) > 4:
        chosen.add(len(chunk) // 2)
    result: list[tuple[int, str, str, int]] = []
    for index in sorted(chosen):
        score, _idx, text, count = scored[index]
        result.append((index, text, _format_entry(text, count), score))
    return result


def _fit_lines(
    candidates: list[tuple[int, str, int]],
    *,
    max_chars: int,
    max_lines: int,
) -> list[str]:
    """Pick highest-score candidates that fit; return lines in original order.

    candidates: (order_index, formatted_line, score)
    """
    if not candidates:
        return []
    picked: list[tuple[int, str]] = []
    used = 0
    for order, line, _score in sorted(candidates, key=lambda item: (-item[2], item[0])):
        if len(picked) >= max_lines:
            break
        extra = len(line) + (1 if picked else 0)
        if used + extra > max_chars:
            if picked:
                continue
            line = line[: max(1, max_chars - 1)].rstrip() + "…"
            extra = len(line)
        picked.append((order, line))
        used += extra
    picked.sort(key=lambda item: item[0])
    return [line for _order, line in picked]


def _header(block_id: str, *, ccr: bool) -> str:
    # FOLD_REF and old transcripts depend on the bracketed prefix and separator.
    marker = "acp-stored" if ccr else "Tokenless fold"
    return f"[{marker} {block_id} | выдержка, при нехватке: tokenless_expand_memory(memoryId,query)]\n"


def _measure(content: str, summary: str, before: int, cfg: dict, *, token_budget: bool = False) -> dict | None:
    # Include the reference and lookup hint. Even a zero threshold requires a gain.
    ratio = cfg["minSavingsRatio"]
    # A short dense source can cost more tokens than a longer lookup hint.
    # Only the opt-in token planner can dispense with the character gain.
    if len(summary) > cfg["maxDigestChars"] or (
            not token_budget and len(content) - len(summary) < max(1, len(content) * ratio)):
        return None
    after = count_tokens(summary)
    if before - after < max(1, before * ratio):
        return None
    return {"counter": counter_name(), "tokens": before, "summaryTokens": after}


def _preview(lines: list[str], limit: int, keep_error: bool) -> str:
    """Reserve both ends, distinct errors, final exit status and other signals."""
    rows = [(i, line.strip()) for i, line in enumerate(lines) if line.strip() and not _is_noise(line)]
    if not rows:
        return ""
    first, last = rows[0], rows[-1]
    edge = min(96, limit // 4)
    head = _clip_line(first[1], edge)
    tail = last[1] if len(last[1]) <= edge else "…" + last[1][1-edge:]
    chosen = [(first[0], head)]
    if tail != head:
        chosen.append((last[0], tail))
    space = limit - sum(len(line) + 1 for _, line in chosen) + 1
    if len(rows) == 1 and len(first[1]) > 2 * edge:
        # One minified object or long console line: show a diagnostic/key near
        # the middle instead of spending the budget on the same prefix twice.
        text = first[1]
        interior = text[edge:-edge]
        hit = (ERROR_RE.search(interior) if keep_error else None) or EXIT_RE.search(interior)
        if not hit:
            hit = re.search(r'(?i)"(?:[\w.-]*_)?(?:id|code|status|reason|message|path|url)"\s*:', interior)
        width = min(154, space - 3)
        start = max(0, (hit.start() - 20) if hit else (len(interior) - width) // 2)
        middle = interior[start:start + width].strip()
        return "\n".join(filter(None, [head, ("…" + middle + "…") if middle else "", tail]))
    signals: dict[int, tuple[int, str]] = {}
    errors: dict[str, int] = {}
    for index, text in rows:
        if text in (head, tail):
            continue
        # Bound scoring work on single-line JSON. Preserve the diagnostic itself,
        # even when it occurs far beyond the normal prefix clip.
        hit = (ERROR_RE.search(text) if keep_error else None) or EXIT_RE.search(text)
        if hit and hit.start() > 96:
            text = "…" + text[hit.start() - 40:]
        line = _clip_line(text, 158)
        score = _score_line(line, keep_error=keep_error)
        if score == 100:
            if len(errors) < 3:
                errors.setdefault(line, index)
        elif score not in signals or score == 101:
            signals[score] = (index, line)
    seen = {line for _, line in chosen}
    candidates = [(score, index, text) for score, (index, text) in signals.items()]
    candidates.extend((100, index, line) for line, index in errors.items())
    for score, index, line in sorted(candidates, key=lambda row: -row[0]):
        if space < 20 or (score < 48 and len(chosen) >= 3):
            break
        if line in seen:
            continue
        line = _clip_line(line, min(space - 1, 158 if score >= 74 else 88))
        seen.add(line)
        chosen.append((index, line))
        space -= len(line) + 1
    # Stable order also keeps the tail last for a single very long line.
    if len(chosen) > 2 and tail != head:
        chosen.append(chosen.pop(1))
    return "\n".join(line for _, line in sorted(chosen, key=lambda row: row[0]))


def _derive_block_id(tool_name: str, content: str, tier: int, session_id: str, call_id: str, preview: str) -> str:
    # Only an identical projection can reuse a block. Pressure and user settings
    # may change between retries; old references must still restore their source.
    identity = json.dumps([session_id, call_id, tool_name, tier, counter_name(), preview], ensure_ascii=False)
    digest = hashlib.sha256(identity.encode("utf-8", "surrogatepass"))
    digest.update(content.encode("utf-8", "surrogatepass"))
    return "f" + digest.hexdigest()[:16]


def _plan_ccr(content: str, tool: str, command: str, session: str, call: str, cfg: dict, before: int) -> dict | None:
    if not session or not call or before < cfg["ccrMinTokens"]:
        return None
    template = _header("f" + "0" * 16, ccr=True)
    details = _preview(_clean_lines(content), min(cfg["maxDigestChars"] - len(template), 600), cfg["keepErrorLines"])
    if not details:
        return None
    ref = _derive_block_id("ccr:" + tool, content, 1, session, call, template + details)
    request = {"ref": ref, "tool": tool, "call": call, "text": content, "minTokens": cfg["ccrMinTokens"],
               "measuredTokens": before}
    try:
        if os.environ.get("TOKENLESS_CCR_PIPE") == "1":
            # The Node launcher owns this private stream. Only the final JSON goes to Qoder.
            print("ccr:" + json.dumps(request, ensure_ascii=False), flush=True)
            entry = json.loads(sys.stdin.readline())
        else:
            node = os.environ.get("QODER_NODE_RUNTIME") or "node"
            path = Path(__file__).resolve().parents[2] / "mcp" / "ccr.mjs"
            reply = subprocess.run(
                [node, str(path)], input=json.dumps(request, ensure_ascii=False).encode("utf-8"),
                capture_output=True, check=True, timeout=2, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            entry = json.loads(reply.stdout)
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    if not isinstance(entry, dict) or entry.get("hash") != hashlib.sha256(content.encode("utf-8")).hexdigest():
        return None
    summary = _header(ref, ccr=True) + details
    metrics = _measure(content, summary, before, cfg)
    if not metrics or entry.get("tokens") != before:
        return None
    return {
        "block_id": ref, "tier": 1, "topic": (command.strip() or tool)[:120], "summary": summary,
        "chars_before": len(content), "chars_after": len(summary),
        "metadata": {"engine": "acp-kernel", "kind": entry["kind"], "hash": entry["hash"], **metrics},
    }


def plan_fold(
    content: str,
    *,
    tool_name: str = "",
    command: str = "",
    session_id: str = "",
    call_id: str = "",
    ccr_eligible: bool = False,
    config: dict[str, Any] | None = None,
    source_tokens: int | None = None,
    pointer_only: bool = False,
    preview_tokens: int | None = None,
    result_cost: Callable[[str], int] | None = None,
    result_limit: int | None = None,
    source_cost: int | None = None,
) -> dict[str, Any] | None:
    """Return a fold plan when folding is worthwhile, otherwise None."""
    if not isinstance(content, str) or len(content) < 10:
        return None
    cfg = fold_settings(config if isinstance(config, dict) else {})
    if not cfg["enabled"]:
        return None
    if not pointer_only and preview_tokens is None and len(content) < cfg["minChars"]:
        return None
    if is_fold_output(content):
        return None
    if not content.strip():
        return None
    before = count_tokens(content) if source_tokens is None else source_tokens
    over_limit = (result_cost is not None and result_limit is not None and source_cost is not None
                  and source_cost > result_limit)
    if preview_tokens is not None and not pointer_only:
        if not session_id or not call_id or before <= preview_tokens and not over_limit:
            return None
        # Bound scanning even for very large files. Keep useful evidence in
        # view; no reference is returned until the archive has committed.
        sample = content if len(content) <= 16384 else content[:8192] + "\n…\n" + content[-8192:]
        rows = _clean_lines(sample)
        detail = _preview(rows, min(480, preview_tokens * 3), cfg["keepErrorLines"]) if rows else ""
        # Count the actual (variable-token) reference and retrieval hint too.
        # Trim from the middle, never splice source fragments without a mark.
        for width in (len(detail), 96, 48, 24, 12, 0):
            if width > len(detail):
                continue
            body = detail if width == len(detail) else (
                detail[:width // 2] + "…" + detail[-width // 2:] if width else "")
            ref = _derive_block_id(tool_name, content, 1, session_id, call_id, "flow:" + body)
            summary = f"[Tokenless fold {ref} | при необходимости tokenless_expand_memory]"
            if body:
                summary += "\n" + body
            metrics = _measure(content, summary, before, cfg, token_budget=True)
            if (metrics and metrics["summaryTokens"] <= preview_tokens
                    and count_tokens(json.dumps(summary, ensure_ascii=False)[1:-1]) <= preview_tokens
                    and (result_limit is None or result_cost is None or result_cost(summary) <= result_limit)):
                return {"block_id": ref, "tier": 1, "topic": tool_name[:120], "summary": summary,
                        "chars_before": len(content), "chars_after": len(summary),
                        "metadata": {"engine": "native-preview", **metrics}}
        if not over_limit:
            return None
    if pointer_only or over_limit:
        if not session_id or not call_id:
            return None
        # Evaluate the ID and complete returned JSON for each candidate. Prefer
        # a readable hint that fits; if even the shortest is too large, reduce
        # exposure rather than silently returning a much larger original.
        best, least = None, None
        for key, hint in (("native-pointer", "защитная линия, при необходимости tokenless_expand_memory(memoryId,query)"),
                          ("native-lookup", "tokenless_expand_memory"), ("native-ref", "запросить")):
            ref = _derive_block_id(tool_name, content, 1, session_id, call_id, key)
            summary = f"[Tokenless fold {ref} | {hint}]"
            if len(summary) > cfg["maxDigestChars"]:
                continue
            cost = result_cost(summary) if result_cost else count_tokens(summary)
            if source_cost is not None and cost >= source_cost:
                continue
            metrics = _measure(content, summary, before, cfg, token_budget=True)
            if not metrics:
                # Exception only for an over-budget serialized result. Keep the
                # real raw counts (including negative savings), never JSON costs,
                # in the fields used by billing. Ordinary folds are unchanged.
                # A strictly smaller reference that fits rescues an otherwise
                # over-budget result. Don't let a soft ratio veto that rescue.
                if not over_limit:
                    continue
                if cost > result_limit and source_cost - cost < max(1, source_cost * cfg["minSavingsRatio"]):
                    continue
                metrics = {"counter": counter_name(), "tokens": before, "summaryTokens": count_tokens(summary),
                           "admission": "serialized"}
            plan = {"block_id": ref, "tier": 1, "topic": tool_name[:120], "summary": summary,
                    "chars_before": len(content), "chars_after": len(summary),
                    "metadata": {"engine": "native-pointer", **metrics}}
            if (result_limit is None or cost <= result_limit) and "admission" not in metrics:
                return plan
            if least is None or cost < least:
                best, least = plan, cost
        return best
    if ccr_eligible and cfg["ccrEnabled"]:
        plan = _plan_ccr(content, tool_name, command, session_id, call_id, cfg, before)
        if plan:
            return plan

    lines = _clean_lines(content)
    entries, total_lines = _prepare_entries(lines, dedupe=cfg["dedupeRepeatedLines"])
    if not entries:
        return None
    chunks = _chunk_entries(entries, cfg["chunkChars"])
    if not chunks:
        return None

    tier1_lines: list[str] = []
    tier1_candidates: list[tuple[int, str, int]] = []
    order = 0
    for chunk in chunks:
        selected = _select_chunk_lines(
            chunk, keep_error=cfg["keepErrorLines"], max_lines=cfg["maxLinesPerChunk"]
        )
        for _index, raw_text, formatted, score in selected:
            tier1_lines.append(formatted)
            tier1_candidates.append((order, formatted, score))
            order += 1
    if not tier1_lines:
        return None

    max_digest = cfg["maxDigestChars"] - len(_header("f" + "0" * 16, ccr=False))
    joined_tier1 = "\n".join(tier1_lines)
    if len(joined_tier1) <= max_digest:
        tier = 1
        body_lines = tier1_lines
    elif cfg["maxTier"] <= 1:
        tier = 1
        body_lines = _fit_lines(tier1_candidates, max_chars=max_digest, max_lines=MAX_TIER2_LINES)
    elif cfg["maxTier"] >= 3:
        tier = 3
        body_lines = _fit_lines(tier1_candidates, max_chars=max_digest, max_lines=MAX_TIER3_LINES)
    else:
        tier = 2
        body_lines = _fit_lines(tier1_candidates, max_chars=max_digest, max_lines=MAX_TIER2_LINES)

    if len(lines) == 1:
        body_lines = _preview(lines, min(max_digest, 600), cfg["keepErrorLines"]).splitlines()
    kept = len(body_lines)
    body = "\n".join(body_lines)
    if not body:
        return None
    block_id = _derive_block_id(tool_name, content, tier, session_id, call_id, _header("f" + "0" * 16, ccr=False) + body)
    rendered = _header(block_id, ccr=False) + body
    metrics = _measure(content, rendered, before, cfg)
    if not metrics:
        return None
    topic = (command or "").strip() or tool_name.strip() or "tool output"
    return {
        "block_id": block_id,
        "tier": tier,
        "topic": topic[:120],
        "summary": rendered,
        "kept": kept,
        "total_lines": total_lines,
        "chars_before": len(content),
        "chars_after": len(rendered),
        "metadata": {"engine": "extractive", **metrics},
    }


def fold_config_defaults() -> dict[str, Any]:
    return fold_settings(DEFAULT_CONFIG)
