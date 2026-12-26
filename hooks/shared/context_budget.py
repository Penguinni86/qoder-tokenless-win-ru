"""Per-session active context budget and compaction checkpoints.

Reads the host transcript incrementally to estimate active context tokens,
applies a growth-gated efficiency nudge (never reveals fill percentages, gives
real candidate sizes, lets the model decline), prepares PreCompact checkpoints
and publishes references only after SessionStart confirms compaction.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from hook_utils import resolve_data_directory
from plugin_config import compression_enabled, context_settings, fold_settings, load_config, memory_settings
import native_context
from token_count import count_tokens as _estimate_tokens

MAX_READ_BYTES = 2 * 1024 * 1024
MAX_NUDGES_KEPT = 20
SESSION_FILE_RE = re.compile(r"[^A-Za-z0-9_-]")


KEEP_GUIDANCE = "Сохраняйте точные ошибки, пути с номерами строк, сигнатуры, ключевой код, основания решений и числовые значения; сокращайте повторяющиеся логи и повторное чтение."


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _state_dir(data_dir: Path | None = None) -> Path:
    base = data_dir if data_dir else Path(resolve_data_directory())
    return base / "hook-state" / "context"


def _session_key(session_id: str) -> str:
    cleaned = SESSION_FILE_RE.sub("_", session_id)[:120]
    if cleaned and cleaned == session_id and cleaned.isascii() and cleaned == cleaned.lower():
        if not re.fullmatch(r"con|prn|aux|nul|com[1-9]|lpt[1-9]", cleaned):
            return cleaned
    # Windows filenames are case-insensitive. Keep the original ID in the JSON.
    suffix = hashlib.sha256(session_id.encode("utf-8")).hexdigest()[:20]
    return f"{cleaned[:96]}.{suffix}"


def _state_path(state_dir: Path, session_id: str) -> Path:
    return state_dir / f"{_session_key(session_id)}.json"


def _read_state(path: Path) -> dict[str, Any]:
    try:
        loaded = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return {}
    if not isinstance(loaded, dict) or not isinstance(loaded.get("sessionId"), str):
        return {}
    if not isinstance(loaded.get("nudges"), list):
        loaded["nudges"] = []
    # Legacy builds counted PreCompact immediately. Undo only the outstanding
    # attempt so a paired SessionStart can confirm it exactly once after upgrade.
    if loaded.get("checkpointPending") is True:
        loaded["compactionCount"] = max(0, int(loaded.get("compactionCount") or 0) - 1)
        loaded.pop("compactedAt", None)
        loaded.pop("compactedUsageSeq", None)
        loaded["checkpointPending"] = {"trigger": loaded.pop("lastCompactTrigger", "")}
    return loaded


def _load_state(path: Path, session_id: str) -> dict[str, Any]:
    state = _read_state(path)
    if not state:
        legacy = SESSION_FILE_RE.sub("_", session_id)[:120] or "unknown"
        if legacy != path.stem:
            state = _read_state(path.with_name(f"{legacy}.json"))
    if state.get("sessionId") != session_id:
        state = {}
    state.setdefault("sessionId", session_id)
    state.setdefault("offset", 0)
    state.setdefault("turnCount", 0)
    state.setdefault("nudgeCount", 0)
    state.setdefault("nudges", [])
    state.setdefault("compactionCount", 0)
    state.setdefault("usageSeq", 0)
    state.setdefault("createdAt", _now_iso())
    return state


def _recent_states(state_dir: Path) -> list[Path]:
    files = []
    try:
        for item in state_dir.glob("*.json"):
            try:
                files.append((item.stat().st_mtime_ns, item))
            except OSError:
                continue
    except OSError:
        return []
    return [path for _, path in sorted(files, reverse=True)]


def _archive_usage(stale: Path) -> None:
    # Context retention is independent from metering. Keep only the fields
    # needed to reread the receipt stream, never prompts or tool output.
    state = _read_state(stale)
    if not (state.get("transcriptPath") or state.get("handoffPath")):
        return
    keys = ("sessionId", "updatedAt", "transcriptPath", "handoffPath", "contextWindow", "usageModel", "autoSamples")
    index = {k: state[k] for k in keys if k in state}
    handoff = state.get("handoff")
    if isinstance(handoff, dict):
        fields = ("id", "session", "created", "createdMs", "sha256", "toolRefs", "cardTokens", "sourceTokens",
                  "volume", "promptDigest", "cardDigest", "cardChars", "chars", "partialBranch", "clipped",
                  "sourceModel", "sourceWindow", "sourceRoute")
        index["handoff"] = {k: handoff[k] for k in fields if k in handoff}
    target = stale.parent.parent / "usage-index" / stale.name
    target.parent.mkdir(parents=True, exist_ok=True)
    # On a second eviction retain the original card for the same stream.
    if target.is_file():
        previous = _read_state(target)
        if (previous.get("sessionId") == state["sessionId"] and
                (previous.get("transcriptPath") or previous.get("handoffPath")) ==
                (index.get("transcriptPath") or index.get("handoffPath"))):
            for key in ("handoff", "autoSamples", "contextWindow", "usageModel"):
                if key in previous and key not in index:
                    index[key] = previous[key]
    tmp = target.with_suffix(f".{os.getpid()}.tmp")
    tmp.write_text(json.dumps(index, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, target)


def _prune_states(state_dir: Path, max_sessions: int) -> None:
    for stale in _recent_states(state_dir)[max(1, max_sessions) :]:
        try:
            before = stale.stat()
            # A running child or a pending continuation must survive unrelated
            # activity, even when the ordinary recent-session limit is one.
            held = _read_state(stale)
            if (held.get("nativeWork") or (held.get("nativeContext") or {}).get("confirming")
                    or native_context.work_in_flight(stale)):
                continue
            _archive_usage(stale)
            after = stale.stat()
            if before.st_mtime_ns == after.st_mtime_ns and before.st_ino == after.st_ino:
                stale.unlink()
        except OSError:
            pass


def handoff_states(directory: Path):
    for item in _recent_states(_state_dir(directory)):
        yield _read_state(item)


def _save_state(path: Path, state: dict[str, Any], cfg: dict[str, Any]) -> bool:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        created = not path.exists()
        state["updatedAt"] = _now_iso()
        tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
        tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, path)
        if created or state.get("turnCount", 0) % 20 == 0:
            _prune_states(path.parent, cfg["stateMaxSessions"])
        return True
    except OSError:
        return False


def _maybe_window(obj: Any, depth: int = 2) -> int | None:
    if not isinstance(obj, dict) or depth < 0:
        return None
    for key in ("contextWindow", "context_window", "contextLimit", "context_limit"):
        value = obj.get(key)
        if type(value) in (int, float) and 1000 <= value <= 10**15:
            return int(value)
    if depth > 0:
        for key in ("config", "data", "runtimeConfig", "runtime_config", "value", "meta", "metadata", "message", "usage"):
            nested = obj.get(key)
            if isinstance(nested, dict):
                value = _maybe_window(nested, depth - 1)
                if value:
                    return value
    return None


def _apply_hook_window(state: dict, payload: dict) -> bool:
    """A window supplied outside JSONL belongs to its measured model/route."""
    window = _maybe_window(payload)
    if not window:
        return False
    # A repeated value at a different node is a new confirmation. Keep the
    # earlier boundary too: it may have protected a tool before this event.
    hint = {"size": window, "model": state.get("usageModel"), "route": state.get("usageChannel"),
            "at": state.get("offset", 0), "node": state.get("latestNode")}
    windows = state.setdefault("hookWindows", [])
    if windows and windows[-1] == hint and state.get("contextWindow") == window:
        return False
    windows.append(hint)
    del windows[:-32]
    _set_hook_window(state, window)
    return True


def _set_hook_window(state: dict, window: int) -> None:
    if state.get("contextWindow") and state["contextWindow"] != window:
        state.pop("pendingPressure", None)
        state.pop("planningFloor", None)
        state.pop("planningCarry", None)
    state["contextWindow"] = window


def _channel(*sources: object) -> str | None:
    external = False
    for obj in sources:
        if not isinstance(obj, dict):
            continue
        for key in ("byok", "is_byok", "isByok", "isBYOK"):
            if obj.get(key) is False:
                return "official"
            if obj.get(key) is True:
                external = True
        for key in ("billing_mode", "billingMode", "provider_type", "providerType", "channel", "provider"):
            value = obj.get(key)
            if not isinstance(value, str):
                continue
            mode = value.strip().lower()
            if mode in ("qoder", "official", "builtin", "built-in", "subscription"):
                return "official"
            if mode == "byok":
                external = True
    return "byok" if external else None


def _receipt(record: dict, message: dict) -> dict:
    """Normalize same-request snapshots; don't import counters from a conflicting ID."""
    inner = message.get("usage") if isinstance(message.get("usage"), dict) else {}
    outer = record.get("usage") if isinstance(record.get("usage"), dict) else {}
    data = record.get("data") if isinstance(record.get("data"), dict) else {}
    nested = data.get("usage") if isinstance(data.get("usage"), dict) else {}
    names = ("input_tokens", "prompt_tokens", "output_tokens", "completion_tokens", "total_tokens",
             "cache_read_input_tokens", "cache_creation_input_tokens")

    def fields(src: dict, obj: dict) -> dict:
        result = {}
        request = next((v.strip() for v in (src.get("request_id"), src.get("requestId"),
                        obj.get("request_id"), obj.get("requestId")) if isinstance(v, str) and v.strip()), None)
        if request:
            result["request_id"] = request
        for name in names:
            first, *tail = name.split("_")
            camel = first + "".join(part.title() for part in tail)
            values = [v for v in (src.get(name), src.get(camel)) if type(v) in (int, float)
                      and 0 <= v <= 10**15 and v == int(v)]
            if values:
                result[name] = max(values)
        for key in ("context_usage_ratio", "contextUsageRatio", "context_usage", "usageRatio"):
            value = src.get(key)
            if type(value) in (int, float) and 0 <= value <= 1:
                result["context_usage_ratio"] = value
                if value:
                    break
        if any(isinstance(src.get(k), dict) and type(src[k].get("cached_tokens")) is int and
               0 <= src[k]["cached_tokens"] <= 10**15 for k in ("input_tokens_details", "prompt_tokens_details")):
            result["inclusiveCache"] = True
        route = _channel(record, data, message, src)
        if route:
            result["billing_mode"] = route
        return result

    def strength(values: dict, source: dict) -> int:
        if any(values.get(k) for k in names if not k.startswith("cache_") or values.get("billing_mode") == "byok"):
            return 3
        if type(source.get("billable")) is bool or (type(source.get("credits")) in (int, float) and source["credits"] >= 0):
            return 2
        return int(bool(values.get("context_usage_ratio")))

    layers = [(fields(src, obj), src) for src, obj in ((inner, message), (nested, data), (outer, record))]
    identified = [(part, src) for part, src in layers if part.get("request_id")]
    winner = max(identified, key=lambda pair: strength(*pair))[0]["request_id"] if identified else None
    matched = [part for part, _ in layers if part.get("request_id", winner) == winner]
    result = {}
    for part in matched:
        for name, value in part.items():
            if name in names:
                result[name] = max(value, result.get(name, 0))
            elif name not in result or not result[name]:
                result[name] = value
    route = _channel(*matched)
    if route:
        result["billing_mode"] = route
    return result


def _extract_usage(obj: dict[str, Any]) -> tuple[float | None, int | None]:
    containers: list[Any] = [obj]
    if isinstance(obj.get("message"), dict):
        containers.append(obj["message"])
    if isinstance(obj.get("data"), dict):
        containers.append(obj["data"])
        if isinstance(obj["data"].get("message"), dict):
            containers.append(obj["data"]["message"])
    for container in containers:
        if not isinstance(container, dict):
            continue
        usage = container.get("usage")
        if not isinstance(usage, dict):
            continue
        def number(key: str) -> float | None:
            value = usage.get(key)
            if type(value) in (int, float) and 0 <= value <= 10**15:
                if key.endswith("_tokens") and int(value) != value:
                    return None
                return value
            return None

        ratio = None
        for key in ("context_usage_ratio", "contextUsageRatio", "context_usage", "usageRatio"):
            value = number(key)
            if value is not None and value <= 1:
                ratio = value
                break
        external = _channel(obj, container, usage) == "byok"
        tokens = number("prompt_tokens")
        if not tokens:
            input_tokens = number("input_tokens")
            read = number("cache_read_input_tokens") if external else None
            created = number("cache_creation_input_tokens") if external else None
            if usage.get("inclusiveCache") or any(isinstance(usage.get(k), dict) and
                    type(usage[k].get("cached_tokens")) is int and usage[k]["cached_tokens"] >= 0
                    for k in ("input_tokens_details", "prompt_tokens_details")):
                read = created = None
            cache = (read or 0) + (created or 0)
            if input_tokens is not None:
                # A utilization ratio does not define a provider's cache schema.
                tokens = input_tokens + cache
            elif read is not None or created is not None:
                tokens = cache
        if ratio is not None or tokens is not None:
            return ratio, int(tokens) if tokens is not None else None
    return None, None


def _visible_tokens(record: dict) -> int:
    """The same prompt may also occur in humanInput and last-prompt metadata."""
    if native_context.sidechain(record):
        return 0
    kind = record.get("type")
    if kind == "attachment":
        from session_handoff import attachment_text
        return _estimate_tokens(attachment_text(record))
    if record.get("isMeta"):
        return 0
    message = record.get("message")
    if kind not in ("user", "assistant") or not isinstance(message, dict):
        return 0
    content = message.get("content")
    if isinstance(content, str):
        return _estimate_tokens(content)
    if not isinstance(content, list):
        return 0
    total = 0
    for part in content:
        if isinstance(part, str):
            total += _estimate_tokens(part)
            continue
        if not isinstance(part, dict):
            continue
        text = part.get("text") if part.get("type") == "text" else part.get("content")
        if part.get("type") == "tool_use":
            text = part.get("input")
        if part.get("type") in ("image", "image_url", "redacted_thinking"):
            continue
        if isinstance(text, list) and part.get("type") != "tool_use":
            text = "\n".join(value for item in text if isinstance(item, (str, dict))
                             for value in [item if isinstance(item, str) else item.get("text")]
                             if isinstance(value, str) and value)
        if isinstance(text, (dict, list)):
            text = json.dumps(text, ensure_ascii=False, separators=(",", ":"))
        if isinstance(text, str):
            total += _estimate_tokens(text)
    return total


def _fingerprint(*values: object) -> str:
    data = json.dumps(values, ensure_ascii=True, separators=(",", ":"))
    return hashlib.sha256(data.encode("ascii")).hexdigest()[:32]


def _replayed_batch(active: dict, parts: list, kind: str) -> bool:
    """Recognize full snapshots even when the per-call cache is saturated."""
    if len(parts) <= 128:
        return False
    tools = [p for p in parts if isinstance(p, dict) and p.get("type") == kind]
    ids = [p.get("id") if kind == "tool_use" else p.get("tool_use_id", p.get("toolUseId")) for p in tools]
    if (not tools or not active.get("request") or any(not isinstance(i, str) or not i.strip() for i in ids)
            or len(set(ids)) != len(ids)):
        return False
    key = _fingerprint(tools)
    snapshots = active.setdefault("snapshots", {})
    previous = snapshots.get(kind)
    snapshots[kind] = key
    return previous == key


def _serialized_tokens(part: dict) -> int:
    """Local compact JSON estimate, not the host prompt or a billable count."""
    return _estimate_tokens(json.dumps(part, ensure_ascii=False, separators=(",", ":")))


def result_tokens(call: str, content: Any, extra: str = "") -> int:
    """Measure a complete candidate as delivered, not its private archive key."""
    return (_serialized_tokens({"type": "tool_result", "tool_use_id": call, "content": content})
            + _estimate_tokens(extra))


def _new_tool_parts(state: dict, record: dict, guard: bool = False) -> dict:
    """Deduplicate exact tool replays only. Distinct calls may return identical text."""
    message = record.get("message")
    parts = message.get("content") if isinstance(message, dict) else None
    if record.get("type") != "user" or not isinstance(parts, list):
        return record
    active = state.get("activeAnswer") if guard else None
    repeated = active and _replayed_batch(active, parts, "tool_result")
    accepted = []
    for part in parts:
        if isinstance(part, dict) and part.get("type") == "tool_result":
            if repeated:
                continue
            call = part.get("tool_use_id") or part.get("toolUseId") or part.get("id")
            if isinstance(call, str) and call:
                # Tool IDs can recur on a later request. Do not lose that new
                # result just because it has the same body as an earlier one.
                key = (_fingerprint(active.get("request") or active.get("message"), call, part)
                       if active else _fingerprint(call, part.get("content")))
                seen = state.setdefault("toolReplayKeys", [])
                batch = active.setdefault("batchResults", {}) if active else {}
                if key in seen or key in batch:
                    continue
                seen.append(key)
                del seen[:-128]
                if active and len(batch) < 1024:
                    batch[key] = True
            if guard and not record.get("isMeta"):
                # Count the actual serialized result, including escaped text and
                # structured parts. The visible body is already charged once by
                # _apply_visible; only the difference belongs to planning.
                body = _visible_tokens({"type": "user", "message": {"content": [part]}})
                extra = max(0, _serialized_tokens(part) - body)
                if active:
                    active["batchFraming"] = active.get("batchFraming", 0) + extra
                else:
                    state["planningCarry"] = state.get("planningCarry", 0) + extra
        accepted.append(part)
    if len(accepted) == len(parts):
        return record
    return {**record, "message": {**message, "content": accepted}}


def _retire_answer(state: dict) -> None:
    answer = state.pop("activeAnswer", None)
    if not answer:
        return
    # A missing receipt must not make earlier envelopes disappear. A fresh
    # input measurement supersedes retired frames, never those of its own turn.
    if answer.get("batchFraming"):
        state["planningCarry"] = state.get("planningCarry", 0) + answer["batchFraming"]
    for key in ("batchCalls", "batchResults", "snapshots", "batchWidth", "batchFraming"):
        answer.pop(key, None)
    previous = state.setdefault("pastAnswers", [])
    previous.append(answer)
    del previous[:-32]


def _answer_anchor(state: dict, request: str | None, local: str | None,
                   route: str | None, has_body: bool, receipt: dict, *, fragment_only: bool = False) -> int | None:
    """Track the first visible position, not the time a delayed receipt arrived.

    A request ID supersedes a provisional message ID. Retired responses
    can arrive with their first real input measurement after a newer turn.
    No response bodies are stored in the replay window.
    """
    visible = int(state.get("visibleTokens") or 0)
    rid = _fingerprint(request) if request else None
    mid = _fingerprint(local) if local else None
    if not (rid or mid):
        return None if fragment_only else visible

    def matches(item: dict) -> bool:
        prior = item.get("route")
        if route and prior and prior != route:
            return False
        # Only fragments of the same message can inherit a missing channel.
        # A different message with no marker belongs to the default channel,
        # even when a BYOK provider reused the same request number.
        if mid and item.get("message") and mid != item["message"]:
            if (route == "byok") != (prior == "byok"):
                return False
        if rid and item.get("request"):
            return item["request"] == rid
        return bool(mid and mid == item.get("message"))

    active = state.get("activeAnswer")
    if active and matches(active):
        active.update(request=rid or active.get("request"), message=mid or active.get("message"),
                      route=route or active.get("route"))
        return active["start"]
    if fragment_only:
        return None  # a row with no graph links cannot start a new branch
    for item in state.get("pastAnswers", []):
        if not matches(item):
            continue
        if not has_body:
            return None
        if rid and item.get("request") == rid:
            # The first snapshot may have contained only a zero placeholder.
            # Never rewind a newer answer, or revive a measured pre-compact
            # request. After a reset, unmeasured text can still be visible.
            if active or item.get("measured") or any(_extract_usage({"usage": receipt})):
                return None
    _retire_answer(state)
    state["activeAnswer"] = {"start": visible, "request": rid, "message": mid, "route": route}
    return visible


def _batch_parts(state: dict, record: dict, message: dict) -> dict:
    """Meter tool inputs separately so both chunks and cumulative snapshots work."""
    active = state.get("activeAnswer")
    content = message.get("content")
    if not active or not isinstance(content, list):
        return record
    repeated = _replayed_batch(active, content, "tool_use")
    other = []
    for part in content:
        if not isinstance(part, dict) or part.get("type") != "tool_use":
            other.append(part)
            continue
        if repeated:
            continue
        # No raw names, IDs, paths or arguments in the state file. Retain the
        # largest observed partial input for each call until this answer retires.
        call = part.get("id")
        costs = active.setdefault("batchCalls", {})
        key = _fingerprint(call) if isinstance(call, str) and call else None
        old = costs.get(key)
        amount = _visible_tokens({"type": "assistant", "message": {"content": [part]}})
        framing = max(0, _serialized_tokens(part) - amount)
        prior_frame, prior_amount = old or (0, 0)
        if old is None:
            active["batchWidth"] = active.get("batchWidth", 0) + 1
        active["batchFraming"] = active.get("batchFraming", 0) + max(0, framing - prior_frame)
        state["visibleTokens"] = state.get("visibleTokens", 0) + max(0, amount - prior_amount)
        # Bound fragmented state; beyond this only a proven cumulative
        # snapshot can be skipped, never an unidentified new fragment.
        if key and (old is not None or len(costs) < 1024):
            costs[key] = [max(framing, prior_frame), max(amount, prior_amount)]
    if len(other) == len(content):
        return record
    return {**record, "message": {**message, "content": other}}


def _apply_visible(state: dict, record: dict, request: str | None, local_id: str | None) -> bool:
    amount = _visible_tokens(record)
    if not amount:
        return False
    change = amount
    # A stream can emit the whole response so far, or genuinely disjoint
    # fragments. Only subtract a previous snapshot when its prefix is proven.
    if record.get("type") == "assistant" and (local_id or request):
        value = record["message"].get("content")
        # The same cumulative message can start as text and then append
        # tool_use blocks. Preserve a comparable text prefix, and frame
        # structured parts separately so they never match plain text.
        structured = False
        leading = ""
        if isinstance(value, list):
            split = 0
            for part in value:
                if not isinstance(part, dict) or part.get("type") != "text":
                    break
                split += 1
            leading = "\n".join(str(p.get("text") or "") for p in value[:split])
            structured = split != len(value)
            if not structured:
                value = leading
        if not isinstance(value, str):
            value = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
            if structured:
                value = value[:-1]  # matching list prefix before the closing bracket
        previous = state.get("lastVisible") or {}
        same = (request and request == previous.get("request")) or (
            local_id and local_id == previous.get("message") and not (request and previous.get("request")))
        length = previous.get("length", 0)
        comparable = value if structured == bool(previous.get("structured")) else leading
        if same and length and length <= len(comparable) and hashlib.sha256(
                comparable[:length].encode("utf-8", "surrogatepass")).hexdigest() == previous.get("hash"):
            change -= previous["tokens"]
        state["lastVisible"] = {"request": request, "message": local_id, "structured": structured,
                                "length": len(value), "tokens": amount,
                                "hash": hashlib.sha256(value.encode("utf-8", "surrogatepass")).hexdigest()}
    state["visibleTokens"] = max(0, state.get("visibleTokens", 0) + change)
    return True


def _reset_occupancy(state: dict, visible: int = 0) -> None:
    """Start a new active context without changing the cumulative receipt history."""
    _retire_answer(state)
    state.pop("nativeContext", None)
    state.pop("nativePrompt", None)
    state.pop("toolReplayKeys", None)
    state.pop("latestNode", None)
    state.pop("branchDirty", None)
    state.pop("pendingPressure", None)
    state.pop("planningFloor", None)
    state.pop("planningCarry", None)
    state["branchFloor"] = state.get("offset", 0)
    state["visibleTokens"] = visible
    state["estimatedPrefix"] = 0
    for key in ("usageRatio", "usageTokens", "lastUsageAt", "usageRequest", "usageFields",
                "usageMessage", "lastVisible", "usageAnchor", "baselineTokens", "lastLevel",
                "lastNudgeTurn", "gateSkipUsageSeq"):
        state.pop(key, None)


def _apply_transcript_record(state: dict[str, Any], record: Any, cfg: dict | None = None,
                             *, fragment_only: bool = False) -> bool:
    if not isinstance(record, dict) or native_context.sidechain(record):
        return False
    sid = record.get("sessionId") or record.get("session_id")
    if sid and state.get("sessionId") not in (None, "unknown", sid):
        return False
    boundary = (record.get("isCompactSummary") or record.get("subtype") in ("compact_boundary", "compact")
                or record.get("type") in ("compact_boundary", "compact"))
    if record.get("type") == "attachment" and not boundary:
        # Attachments contribute text, never a model switch or a usage receipt.
        amount = _visible_tokens(record)
        if not amount:
            return False
        uid = record.get("uuid")
        if isinstance(uid, str) and uid:
            seen = state.setdefault("toolReplayKeys", [])
            key = _fingerprint("attachment", uid, "visible")
            if key in seen:
                return False
            seen.append(key)
            del seen[:-128]
        state["visibleTokens"] = int(state.get("visibleTokens") or 0) + amount
        return True
    if record.get("isMeta") and not boundary:
        return False
    data = record.get("data")
    if isinstance(data, dict):
        nested_session = data.get("sessionId") or data.get("session_id")
        if ((nested_session and state.get("sessionId") not in (None, "unknown", nested_session))
                or native_context.sidechain(data) or data.get("isMeta") or data.get("type") == "result"):
            if not record.get("message") and data.get("message"):
                return False
            record = {**record, "data": None}
        elif not record.get("message") and isinstance(data.get("message"), dict):
            record = {**record, "message": data["message"]}
    changed = bool(boundary)
    if record.get("isCompactSummary"):
        state["summarySerial"] = int(state.get("summarySerial", 0)) + 1
        state["summarySize"] = _visible_tokens({**record, "isMeta": False})
    if boundary:
        state["boundarySerial"] = int(state.get("boundarySerial", 0)) + 1
        # A summary can be marked isMeta. Count it exactly once, and do not
        # import usage from the old model request that produced the summary.
        _reset_occupancy(state, state["summarySize"] if record.get("isCompactSummary") else 0)
        window = _maybe_window(record)
        if window:
            state.pop("_borrowedWindow", None)
            state["contextWindow"] = window
        return True
    if record.get("type") == "result":
        return changed  # never reuse cumulative result fields as a new receipt
    message = record.get("message")
    if not isinstance(message, dict):
        message = {}
    raw = _receipt(record, message)
    anchor = record.get("requestTokenAnchor")
    request = next((v for v in (raw.get("request_id") if isinstance(raw, dict) else None,
                                anchor.get("requestId") if isinstance(anchor, dict) else None)
                    if isinstance(v, str) and v.strip()), None)
    local_id = message.get("id") or record.get("uuid")
    if not isinstance(local_id, str) or record.get("type") != "assistant":
        local_id = None
    explicit = _channel(record, message, raw)
    visible_before = int(state.get("visibleTokens") or 0)
    if record.get("type") == "assistant":
        has_body = bool(message.get("content"))
        if has_body or raw or request or fragment_only:
            if fragment_only and message.get("model") and state.get("usageModel") not in (None, message["model"]):
                return False
            visible_before = _answer_anchor(state, request, local_id, explicit, has_body, raw,
                                            fragment_only=fragment_only)
            if visible_before is None:
                return changed
            # The active answer outlives the last measured input. Only a
            # matched fragment may inherit its channel while awaiting usage.
            if not explicit and (request or local_id):
                explicit = state["activeAnswer"].get("route")
    window = _maybe_window(record)
    model = message.get("model")
    if isinstance(model, str) and model and model != state.get("usageModel"):
        if state.get("usageModel"):
            # A percentage from another model cannot be converted with the old window.
            for key in ("contextWindow", "usageRatio", "usageTokens", "lastUsageAt", "usageRequest", "usageFields",
                        "usageMessage", "lastVisible", "usageAnchor", "pendingPressure", "planningFloor", "planningCarry"):
                state.pop(key, None)
        state["usageModel"] = model
        changed = True
    if window:
        # Even an equal value now has direct evidence on this branch.
        state.pop("_borrowedWindow", None)
    window_changed = bool(window and state.get("contextWindow") != window)
    if window_changed:
        state.pop("pendingPressure", None)
        state.pop("planningFloor", None)
        state["contextWindow"] = window
        changed = True
    # Some streams split input, cache and occupancy between receipts. Keep only
    # numeric counters for the last request, never message text or billing data.
    old_id = state.get("usageRequest")
    same_message = local_id and local_id == state.get("usageMessage")
    same = bool((request and request == old_id) or (same_message and not (request and old_id)))
    prior = state.get("usageChannel")
    if same and prior and ((explicit and explicit != prior and (not same_message or
            (state.get("usageFields") or {}).get("billing_mode"))) or
            (not explicit and prior == "byok" and local_id and state.get("usageMessage") and not same_message)):
        same = False
        state.pop("lastVisible", None)
    if same:
        request = request or old_id
    # Unmarked fragments of the same request inherit its route. A distinct
    # unmarked answer uses the default route, not a previous BYOK window.
    route_changed = bool(record.get("type") == "assistant" and prior and
                         (explicit or (prior if same else "official")) != prior and
                         (request or local_id or raw))
    if route_changed:
        state.pop("pendingPressure", None)
        state.pop("planningFloor", None)
        if not window:
            state.pop("contextWindow", None)
        state["usageChannel"] = explicit or "official"
    # A receipt describes input, not the assistant body or later tool results.
    # Preserve its original anchor across cumulative fragments and replays.
    # Parallel hooks may all see the same last assistant row. Keep the batch
    # shape on that answer, not a writable shared pot per PostToolUse. Replays
    # can tighten this estimate but cannot spend the same budget twice.
    guard = bool(cfg and cfg.get("autoClearContext"))
    if not guard or route_changed or window_changed:
        state.pop("planningCarry", None)
    visible = _new_tool_parts(state, record, guard)
    if (guard and record.get("type") == "assistant"
            and (request or local_id)):
        visible = _batch_parts(state, record, message)
        changed = visible is not record or changed
    changed = _apply_visible(state, visible, request, local_id) or changed
    if record.get("type") != "assistant":
        return changed
    fields = dict(state.get("usageFields") or {}) if same else {}
    mode = _channel(record, message, raw, fields) or explicit
    if mode:
        fields["billing_mode"] = mode
    if mode != "byok":
        for key in ("cache_read_input_tokens", "cache_creation_input_tokens", "inclusiveCache"):
            fields.pop(key, None)
    elif raw.get("inclusiveCache"):
        fields["inclusiveCache"] = True
    if isinstance(raw, dict):
        for key in ("input_tokens", "prompt_tokens", "cache_read_input_tokens", "cache_creation_input_tokens",
                    "context_usage_ratio", "contextUsageRatio", "context_usage", "usageRatio"):
            if key.startswith("cache_") and mode != "byok":
                continue
            value = raw.get(key)
            is_count = key.endswith("_tokens")
            if type(value) not in (int, float) or not 0 <= value <= (10**15 if is_count else 1):
                continue
            if is_count and value != int(value):
                continue
            if value or key not in fields:
                fields[key] = max(fields.get(key, 0), value) if is_count else value
    ratio, usage_tokens = _extract_usage({"usage": fields})
    # An in-flight answer may contain a tool call before its input receipt.
    # Retain a planning-only anchor. Never feed it into the receipt, usage
    # sequence, cost accounting or the confirmation of a context reset.
    if ratio or usage_tokens or window_changed or route_changed:
        state.pop("pendingPressure", None)
        state.pop("planningFloor", None)
        state.pop("planningCarry", None)
    elif not same and (request or local_id) and (state.get("usageTokens") or state.get("usageRatio")):
        # Evaluate the *projected* previous input, including tools after the
        # receipt. Do not rely on a stale refresh from the previous Stop.
        settings = cfg if cfg is not None else context_settings({})
        prior_view = state.copy()
        _refresh_tokens(prior_view, None, settings)
        if settings.get("autoClearContext"):
            state["planningFloor"] = {"tokens": state.get("usageTokens") or 0,
                                      "ratio": state.get("usageRatio") or 0,
                                      "anchor": state.get("usageAnchor", visible_before)}
        if load_level(prior_view, settings) in ("pressure", "emergency"):
            state["pendingPressure"] = True
    if ratio is not None or usage_tokens is not None:
        if not same or "usageAnchor" not in state:
            state["usageAnchor"] = visible_before
        if (request or local_id) and (usage_tokens or ratio) and state.get("activeAnswer"):
            state["activeAnswer"]["measured"] = True
        state["usageRatio"] = ratio
        state["usageTokens"] = usage_tokens
        state["usageChannel"] = mode or "official"
        state["usageRequest"] = request
        state["usageMessage"] = local_id or (state.get("usageMessage") if same else None)
        state["usageFields"] = fields
        state["usageSeq"] = int(state.get("usageSeq") or 0) + int(not same)
        state["lastUsageAt"] = _now_iso()
        changed = True
    elif not same and (request or local_id) and ((isinstance(message, dict) and message.get("content"))
                                               or raw.get("output_tokens") or raw.get("total_tokens")):
        # A subsequent answer without a measured input must not inherit the
        # last request's budget. Retain the active visible branch as fallback.
        for key in ("usageTokens", "usageRatio", "lastUsageAt", "usageFields", "usageRequest", "usageMessage", "usageAnchor"):
            state.pop(key, None)
        changed = True
    return changed


_BRANCH_KEYS = ("visibleTokens", "estimatedPrefix", "usageAnchor", "usageFields", "usageRequest",
                "usageMessage", "usageModel", "usageChannel", "usageTokens", "usageRatio", "contextWindow",
                "lastVisible", "toolReplayKeys", "activeAnswer", "pendingPressure", "planningFloor", "planningCarry", "lastUsageAt")


def _select_leaf(state: dict, path: Path, end: int, leaf: str, cfg: dict | None,
                 skipped_receipts: set[int]) -> None:
    """Rebuild only on an explicit rewind, never on the usual latest-node marker.

    Require a complete, same-session chain in the bounded tail after the
    last confirmed compact. Do not rewind lifetime counters or file cursors.
    """
    start = max(state.get("branchFloor", 0), end - MAX_READ_BYTES)
    if start >= end:
        return
    with path.open("rb") as stream:
        stat = os.fstat(stream.fileno())
        if (f"{stat.st_dev}:{stat.st_ino}" != state.get("transcriptFile") or stat.st_size < end
                or stat.st_mtime_ns != state.get("transcriptMtime")):
            return
        stream.seek(start)
        if start > state.get("branchFloor", 0):
            stream.readline(end - start)
        pos = stream.tell()
        raw = stream.read(end - pos)
    nodes = {}
    fragments = []
    for line in raw.splitlines(keepends=True):
        pos += len(line)
        row = _session_row(line, state)
        if not row:
            continue
        uid = row.get("uuid")
        if isinstance(uid, str) and uid:
            if uid in nodes:
                return
            nodes[uid] = (pos, row)
        elif (not uid and row.get("type") == "assistant" and not row.get("parentUuid") and not row.get("isMeta")
              and not row.get("isCompactSummary") and row.get("subtype") not in ("compact_boundary", "compact")):
            fragments.append((pos, row))
    branch = []
    cursor = leaf
    while isinstance(cursor, str) and cursor:
        node = nodes.pop(cursor, None)
        if not node or (branch and node[0] >= branch[-1][0]):
            return  # clipped ancestry, missing parent, or a cycle
        branch.append(node)
        cursor = node[1].get("parentUuid")
    if cursor not in (None, "") or not branch:
        return
    selected = {"sessionId": state.get("sessionId"), "visibleTokens": 0, "estimatedPrefix": 0}
    # Merge the two ordered streams once. A delayed measurement without a
    # uuid must match the active answer on this path, never a sibling.
    from heapq import merge
    turn_start = state.get("pressureFloor", 0)
    recovered = 0
    latest = None
    pending = None
    windows = [(h["at"], None, h) for h in state.get("hookWindows", [])
               if h.get("model") and h.get("route") and h["at"] <= end]

    # Equal offsets put the Hook *after* the row it observed. A sibling's
    # confirmation before the selected model is known can fill a missing
    # window, but must never override an explicit window on another branch.
    for event in merge(reversed(branch), fragments, windows, key=lambda item: item[0]):
        pos, row = event[:2]
        if row is None:
            pending = event[2]
        else:
            fragment = not row.get("uuid")
            if not fragment and windows:
                latest = _fingerprint(row["uuid"])
            seq = selected.get("usageSeq", 0)
            _apply_transcript_record(selected, row, cfg, fragment_only=fragment)
        if pending and selected.get("usageModel") and selected.get("usageChannel"):
            confirmed = latest is not None and pending["node"] == latest
            if (pending["model"] == selected["usageModel"] and pending["route"] == selected["usageChannel"]
                    and (confirmed or not selected.get("contextWindow") or selected.get("_borrowedWindow"))):
                _set_hook_window(selected, pending["size"])
                # Local to this replay, never copied back via _BRANCH_KEYS.
                # A newer fallback may correct a prior fallback, not a fact.
                selected["_borrowedWindow"] = not confirmed
            pending = None
        if row is None:
            continue
        if fragment and pos in skipped_receipts and selected.get("usageSeq", 0) > seq:
            recovered += 1
        if pos <= turn_start:
            selected.pop("pendingPressure", None)
    if recovered:
        state["usageSeq"] = state.get("usageSeq", 0) + recovered
    # Selection changes occupancy, not the set of replies already seen. A
    # late measurement from a discarded sibling must not take over again.
    _retire_answer(state)
    active = selected.get("activeAnswer", {})

    def identity(item):
        return item.get("route"), item.get("request"), item.get("message")

    previous = {}
    for item in [*selected.get("pastAnswers", []), *state.get("pastAnswers", [])]:
        key = identity(item)
        if key != identity(active):
            previous.pop(key, None)
            previous[key] = item
    state["pastAnswers"] = list(previous.values())[-32:]
    state.pop("branchDirty", None)
    for key in _BRANCH_KEYS:
        if key in selected:
            state[key] = selected[key]
        else:
            state.pop(key, None)
    state["latestNode"] = _fingerprint(leaf)


def _session_row(raw: bytes, state: dict) -> dict | None:
    try:
        row = json.loads(raw)
    except (ValueError, RecursionError):
        return None
    if not isinstance(row, dict) or native_context.sidechain(row):
        return None
    sid = row.get("sessionId") or row.get("session_id")
    if sid and state.get("sessionId") not in (None, "unknown", sid):
        return None
    return row


def _update_from_transcript(state: dict[str, Any], transcript_path: Any, cfg: dict | None = None) -> bool:
    if not isinstance(transcript_path, str) or not transcript_path.strip():
        return False
    path = Path(transcript_path)
    try:
        with path.open("rb") as handle:
            stat = os.fstat(handle.fileno())
            size = stat.st_size
            identity = f"{stat.st_dev}:{stat.st_ino}"
            offset = state.get("offset", 0)
            rotated = (
                Path(state.get("transcriptPath") or transcript_path) != path
                or state.get("transcriptFile", identity) != identity
                or not isinstance(offset, int) or not 0 <= offset <= size
                or size < (state.get("transcriptSize") or 0)
                or (size == offset and state.get("transcriptMtime", stat.st_mtime_ns) != stat.st_mtime_ns)
            )
            if rotated:
                state.pop("nativePrompt", None)
                state.pop("nativeContext", None)
                state["boundarySerial"] = int(state.get("boundarySerial", 0)) + 1
                offset = 0
                for key in ("pastAnswers", "activeAnswer", "toolReplayKeys", "latestNode", "branchFloor",
                            "branchDirty", "pendingPressure", "planningFloor", "planningCarry", "pressureFloor", "hookWindows",
                            "usageChannel", "nativeClosed", "nativeEnded", "nativeProofGap"):
                    state.pop(key, None)
                for key in ("usageRatio", "usageTokens", "lastUsageAt", "usageModel", "contextWindow", "baselineTokens",
                            "estimatedPrefix", "visibleTokens", "usageRequest", "usageFields", "usageMessage", "lastVisible", "usageAnchor"):
                    state.pop(key, None)
            if (state.get("usageTokens") or state.get("usageRatio")) and "usageAnchor" not in state:
                # 0.0.9 saved the cursor but not the receipt's visible position.
                # Recover only projection metadata for a matching, bounded log.
                # Never replay charges, notifications or a compact confirmation.
                state["usageAnchor"] = int(state.get("visibleTokens") or 0)
                if (0 < offset <= MAX_READ_BYTES and "visibleTokens" in state
                        and (state.get("usageRequest") or state.get("usageMessage"))):
                    prior = {"sessionId": state.get("sessionId")}
                    for raw in handle.read(offset).splitlines():
                        try:
                            _apply_transcript_record(prior, json.loads(raw), cfg)
                        except (ValueError, RecursionError):
                            continue
                    keys = ("usageRequest", "usageMessage", "usageTokens", "usageRatio", "usageChannel")
                    if "usageAnchor" in prior and all(prior.get(k) == state.get(k) for k in keys):
                        for k in ("usageAnchor", "visibleTokens", "activeAnswer", "pastAnswers", "toolReplayKeys"):
                            if k in prior:
                                state[k] = prior[k]
            if offset and "visibleTokens" not in state and size <= MAX_READ_BYTES:
                # Recover a legacy estimate without replaying old usage events.
                state["visibleTokens"] = 0
                for raw in handle.read(offset).splitlines():
                    try:
                        record = json.loads(raw)
                    except (ValueError, RecursionError):
                        continue
                    if isinstance(record, dict):
                        state["visibleTokens"] += _visible_tokens(record)
                rotated = True
            state.setdefault("estimatedPrefix", offset // 4 if "visibleTokens" not in state else 0)
            state.setdefault("visibleTokens", 0)
            state.update(transcriptPath=transcript_path, transcriptSize=size, transcriptFile=identity,
                         transcriptMtime=stat.st_mtime_ns, offset=offset)
            if offset == size:
                return rotated
            start = max(offset, size - MAX_READ_BYTES)
            handle.seek(start)
            if start > offset:
                # Skip the clipped first record, retain the last incomplete one for the next event.
                handle.readline(size - start)
                start = handle.tell()
            data = handle.read(size - start)
    except (OSError, ValueError):
        return False
    end = data.rfind(b"\n") + 1
    if not end:
        return rotated
    if start > offset:
        # Skipped text may contain a new input or a compact boundary. Never
        # let an old anchor suppress the fallback estimate for this gap.
        _retire_answer(state)
        for key in ("usageTokens", "usageRatio", "lastUsageAt", "usageFields", "usageRequest",
                    "usageMessage", "usageAnchor", "lastVisible", "toolReplayKeys", "pendingPressure", "planningFloor", "planningCarry"):
            state.pop(key, None)
        state["estimatedPrefix"] += (start - offset) // 4
    # Choose once per bounded batch. Replaying the tail for every marker
    # makes an initial load quadratic. Apply later rows after the selection.
    rows = data[:end].splitlines(keepends=True)
    last_marker = -1
    for i in range(len(rows) - 1, -1, -1):
        if b'active-leaf' not in rows[i] and b'\\u' not in rows[i]:
            continue
        marker = _session_row(rows[i], state)
        if (marker and marker.get("type") == "active-leaf" and not marker.get("isMeta")
                and isinstance(marker.get("leafUuid"), str) and marker["leafUuid"]):
            last_marker = i
            break
    cursor = start
    skipped_receipts = set()
    for i, raw in enumerate(rows):
        cursor += len(raw)
        record = _session_row(raw, state)
        if not record:
            continue
        if record.get("type") == "active-leaf":
            if i == last_marker:
                leaf = record["leafUuid"]
                if state.get("branchDirty") or state.get("latestNode") != _fingerprint(leaf):
                    try:
                        _select_leaf(state, path, cursor - len(raw), leaf, cfg, skipped_receipts)
                    except OSError:
                        pass  # retain the chronological estimate on a concurrent rotation
            continue
        serial = state.get("boundarySerial", 0)
        applied = _apply_transcript_record(state, record, cfg)
        if not applied and i < last_marker and record.get("type") == "assistant" and not record.get("uuid"):
            skipped_receipts.add(cursor)
        if serial != state.get("boundarySerial", 0):
            state["branchFloor"] = cursor - len(raw)
        uid = record.get("uuid")
        if isinstance(uid, str) and uid:
            # A fresh child can point back to an older parent even when
            # the last active-leaf marker names this very child.
            parent = record.get("parentUuid")
            if ("parentUuid" in record and state.get("latestNode") is not None
                    and state["latestNode"] != _fingerprint(parent)):
                state["branchDirty"] = True
            state["latestNode"] = _fingerprint(uid)
    state["offset"] = start + end
    return True


def _refresh_tokens(state: dict[str, Any], transcript_path: Any, cfg: dict[str, Any]) -> None:
    window = state.get("contextWindow")
    window_int = int(window) if type(window) in (int, float) and 0 < window <= 10**15 else 0
    ratio = state.get("usageRatio")
    # A model switch can leave the previous model's window in the transcript.
    # DeepSeek-Flash can also report zero input with positive utilization.
    if type(state.get("usageTokens")) is int and state["usageTokens"] > 0:
        tokens = int(state["usageTokens"])
        source = "usage"
    elif type(ratio) in (int, float) and 0 < ratio <= 1 and window_int:
        tokens = math.floor(float(ratio) * window_int + 0.5)
        source = "transcript"
    else:
        size = 0
        if isinstance(transcript_path, str) and transcript_path:
            try:
                size = Path(transcript_path).stat().st_size
            except OSError:
                size = int(state.get("transcriptSize") or 0)
        else:
            size = int(state.get("transcriptSize") or 0)
        cap = window_int or cfg["budgetTokens"] * 4
        visible = state.get("visibleTokens", 0)
        # A parsed empty branch (e.g. after a compact boundary) is not the
        # entire JSONL file. Only use bytes when no parse was possible.
        estimate = visible + state.get("estimatedPrefix", 0) if visible or state.get("offset") else size // 4
        tokens = min(cap, max(0, estimate))
        source = "estimate"
    state["contextTokens"] = tokens
    state["tokensSource"] = source
    state["tokensUpdatedAt"] = _now_iso()


def effective_budget(cfg: dict) -> int:
    if cfg["enabled"] and cfg["adaptiveFold"]:
        return min(200000, cfg["budgetTokens"])
    return cfg["budgetTokens"]


def projected_tokens(state: dict, incoming: int = 0) -> int:
    """Local pressure estimate. Never replace the host receipt used by billing."""
    base = int(state.get("contextTokens") or 0)
    anchor = state.get("usageAnchor")
    if state.get("tokensSource") in ("usage", "transcript") and type(anchor) is int and anchor >= 0:
        base += max(0, int(state.get("visibleTokens") or 0) - anchor)
    return base + incoming


def projected_ratio(state: dict, incoming: int) -> float:
    """Prefer the earlier pressure signal when input and window ratios differ."""
    ratio = state.get("usageRatio") or 0
    occupied = state.get("contextTokens") or 0
    projected = projected_tokens(state, incoming)
    window = state.get("contextWindow")
    if type(window) in (int, float) and window > 0:
        return round(max(projected / window, ratio + (projected - occupied) / window), 12)
    if ratio and state.get("tokensSource") == "usage" and occupied > 0:
        return round(ratio * projected / occupied, 12)
    return ratio


def load_level(state: dict, cfg: dict, incoming: int = 0) -> str:
    local = projected_tokens(state, incoming) / effective_budget(cfg)
    ratio = projected_ratio(state, incoming) if cfg["adaptiveFold"] and cfg["enabled"] else 0
    if local >= cfg["emergencyRatio"] or ratio >= 0.75:
        return "emergency"
    if local >= cfg["pressureRatio"] or ratio >= 0.60:
        return "pressure"
    if local >= cfg["lowerBoundRatio"] or ratio >= 0.40:
        return "warm"
    return "normal"


def planning_projection(state: dict, incoming: int = 0) -> tuple[int, float]:
    """Local guard only: missing usage does not mean the prefix disappeared."""
    incoming += state.get("planningCarry", 0) + (state.get("activeAnswer") or {}).get("batchFraming", 0)
    tokens, ratio = projected_tokens(state, incoming), projected_ratio(state, incoming)
    floor = state.get("planningFloor")
    if not floor:
        return tokens, ratio
    delta = max(0, int(state.get("visibleTokens") or 0) - floor["anchor"]) + incoming
    window = state.get("contextWindow")
    base, load = floor["tokens"], floor["ratio"]
    if window:
        base = max(base, math.ceil(load * window))
        load = (base + delta) / window
    elif base:
        load *= (base + delta) / base
    return max(tokens, base + delta), max(ratio, load)


def _result_allowance(state: dict, cfg: dict, incoming: int) -> int | None:
    """Reserve room for later tool calls, their envelopes and the final answer.

    Sizing advice only: do not write local projections into the receipt or
    assume a particular model window from a utilization-only receipt.
    """
    used, ratio = planning_projection(state)
    width = max(1, (state.get("activeAnswer") or {}).get("batchWidth", 1))
    room = native_context.planning_room(state, cfg)
    # A burst may approach the guard although each result by itself looks
    # small. Every participant can independently compute the same share.
    burst = width * (incoming + 48)
    if (planning_projection(state, incoming)[1] < 0.40
            and used + incoming < effective_budget(cfg) * cfg["lowerBoundRatio"]
            and not state.get("pendingPressure") and burst < room):
        return None
    if ratio and not state.get("contextWindow"):
        room = min(room, 32 * (128 if ratio < 0.60 else 104))
    share = int((room - 64) / width) - 32
    if share < 48:
        return 0  # only a short, committed reference is worth attempting
    if state.get("pendingPressure"):
        return 48
    return min(share, max(48, min(256, int(room / 32) - 48)))


def _child_projection(payload: dict, session: str, transcript: str, cfg: dict) -> dict:
    """Use only explicitly tagged child rows from the supplied local session log.

    This is a private, bounded view. Neither the parent state nor a path from
    a tool result is ever opened. No child receipt is committed to accounting.
    """
    scope = native_context.child_scope(payload)
    path = Path(transcript)
    if (not scope or payload.get("session_id") != session or payload.get("sessionId", session) != session
            or not path.is_absolute() or path.name != session + ".jsonl"
            or transcript.startswith(("\\\\", "//")) or ".." in path.parts):
        return {}
    state = {"sessionId": session, "visibleTokens": 0}
    try:
        if path.is_symlink() or not path.is_file():
            return {}
        with path.open("rb") as handle:
            end = os.fstat(handle.fileno()).st_size
            start = max(0, end - MAX_READ_BYTES)
            handle.seek(start)
            raw = handle.read(end - start)
        if start:
            raw = raw.partition(b"\n")[2]
        for line in raw.splitlines(keepends=True):
            if not line.endswith(b"\n"):
                break
            row = json.loads(line)
            if (not isinstance(row, dict) or row.get("isSidechain", row.get("is_sidechain")) is not True
                    or row.get("is_sidechain", True) is not True or native_context.child_scope(row) != scope
                    or row.get("sessionId", row.get("session_id")) != session or row.get("session_id", session) != session):
                continue
            _apply_transcript_record(state, native_context.child_record(row), cfg)
    except (OSError, ValueError, RecursionError):
        return {}
    _refresh_tokens(state, None, cfg)
    return state


def _native_result_policy(state: dict, cfg: dict, config: dict, body: int, wire: int,
                          repeated: bool, *, child: bool = False) -> dict | None:
    added = max(body, wire)
    allowance = _result_allowance(state, cfg, added) if state else None
    limit = None
    pointer = False
    if state:
        # Siblings can see the same transcript. Split *strict* headroom before
        # admitting even a pointer; the softer preview target is not that cap.
        width = max(1, (state.get("activeAnswer") or {}).get("batchWidth", 1))
        limit = max(0, math.ceil(native_context.planning_room(state, cfg) / width) - 1)
        burst_risk = width > 1 and native_context.high(state, cfg, width * added + 64)
        pointer = (native_context.high(state, cfg, added) or allowance == 0
                   or (burst_risk and (repeated or body <= (allowance or 0))))
    if child:
        allowance = min(128, allowance or 128)
    if not pointer and not child and (allowance is None or added <= allowance):
        return None
    return {**config, "_nativePointer": pointer, "_nativePreview": None if pointer else allowance,
            "_resultLimit": limit, "_sourceCost": wire}


def adaptive_fold_config(payload: dict, directory: Path, config: dict, chars: int, *, text: str = "",
                         incoming: int | None = None, repeated: bool = False, wire: int | None = None) -> dict:
    """Read this turn's newest usage without racing parallel tool calls for the state file."""
    cfg = context_settings(config)
    guard = native_context.enabled(config)
    if (chars < 500 and not guard) or not cfg["enabled"] or not (cfg["adaptiveFold"] or guard):
        return config
    session, transcript, _ = _base_context(payload)
    if session == "unknown":
        return config
    added = incoming if incoming is not None else (_estimate_tokens(text) if text else (chars + 3) // 4)
    if wire is None:
        wire = result_tokens(payload.get("tool_use_id") or payload.get("toolCallId", ""), text) if guard else added
    if native_context.sidechain(payload):
        if not guard or not native_context.child_scope(payload):
            return config
        child = _child_projection(payload, session, transcript, cfg)
        return _native_result_policy(child, cfg, config, added, wire, repeated, child=True) or config
    state = _load_state(_state_path(_state_dir(directory), session), session)
    if not transcript:
        transcript = state.get("transcriptPath", "")
    _update_from_transcript(state, transcript, cfg)
    _apply_hook_window(state, payload)
    _refresh_tokens(state, transcript, cfg)
    limits = {"warm": (1200, 700), "pressure": (800, 440), "emergency": (500, 300)}
    if guard and native_context.context_ready(payload, session, transcript, config):
        policy = _native_result_policy(state, cfg, config, added, wire, repeated)
        if policy is not None:
            return policy
    if chars < 500 or not cfg["adaptiveFold"]:
        return config
    level = load_level(state, cfg, added)
    if state.get("pendingPressure"):
        level = "emergency"
    if level not in limits:
        return config
    minimum, digest = limits[level]
    # Ratio-only models can leave a large hidden prefix outside the local
    # estimate. Use the tightest output limit already at host pressure,
    # without fabricating an input count or borrowing the previous window.
    if (state.get("tokensSource") == "estimate" and not state.get("contextWindow")
            and (state.get("usageRatio") or 0) >= 0.60):
        minimum, digest = limits["emergency"]
    fold = fold_settings(config)
    fold["minChars"] = min(fold["minChars"], minimum)
    fold["maxDigestChars"] = min(fold["maxDigestChars"], digest)
    fold["ccrMinTokens"] = min(fold["ccrMinTokens"], 500)
    return {**config, "fold": fold, "_nativePreview": None, "_nativePointer": False}


def _safe_text(text: Any) -> str:
    return str(text or "").replace("%", "％")


def _candidate_line(candidate: dict[str, Any]) -> str:
    tool = _safe_text(candidate.get("toolName") or "tool")
    command = _safe_text(candidate.get("command") or candidate.get("title") or "")
    command = command.replace("\n", " ").strip()
    if len(command) > 70:
        command = command[:69] + "…"
    return (
        f"- {candidate['id']} · ≈ {int(candidate.get('tokens') or 0)} tokens · "
        f"{int(candidate.get('chars') or 0)} символов · {tool}: {command}"
    )


def _build_nudge(
    level: str, candidates: list[dict[str, Any]], cfg: dict[str, Any]
) -> str:
    budget = effective_budget(cfg)
    message = {
        "emergency": "достигнута аварийная линия напоминания",
        "pressure": "достигнута линия давления",
        "nudge": "заметный рост",
    }[level]
    head = f"【Tokenless】активный контекст{message}, целевой бюджет {budget} tokens."
    philosophy = "Рассматривайте свёртку только если на текущем шаге оригинал не нужен." + KEEP_GUIDANCE
    if candidates:
        lines = ["Кандидаты на сжатие (реальный размер):"]
        lines.extend(_candidate_line(item) for item in candidates[:5])
        lines.append(
            "Можно создать сводные блоки через tokenless_compress_memory(memoryIds, summary) или посмотреть детали через tokenless_context_status."
        )
    else:
        lines = [
            "Сейчас нет кандидатов для свёртки."
        ]
    return _safe_text(head + philosophy + "\n" + "\n".join(lines))


def _checkpoint_blocks(directory: Path, session_id: str) -> list[dict[str, Any]]:
    if not session_id or session_id == "unknown":
        return []
    from memory_store import list_fold_blocks

    return list_fold_blocks(session_id=session_id, limit=3, data_dir=directory)


def _confirm_checkpoint(state: dict, pending: dict, directory: Path, payload: dict,
                        transcript: str, config: dict) -> dict[str, Any]:
    state["compactionCount"] = int(state.get("compactionCount") or 0) + 1
    state["compactedAt"] = _now_iso()
    state["compactedUsageSeq"] = int(state.get("usageSeq") or 0)
    state["lastCompactTrigger"] = pending.get("trigger", "")
    # A PreCompact notification is cancellable. Only a confirmed automatic
    # boundary with a new, attributable summary can calibrate future estimates.
    if (pending.get("trigger") == "auto" and pending.get("before") and pending.get("model")
            and pending.get("window") and state.get("summarySerial", 0) > pending.get("summarySerial", 0)
            and 0 < state.get("summarySize", 0) < pending["before"] <= pending["window"]):
        sample = {k: pending[k] for k in ("before", "model", "window")}
        sample.update(at=int(datetime.now(timezone.utc).timestamp() * 1000), summary=state["summarySize"],
                      route=pending.get("route", "official"))
        state["autoSamples"] = [*state.get("autoSamples", [])[-7:], sample]
    state["baselineTokens"] = projected_tokens(state)
    state["lastNudgeTurn"] = None
    state.pop("gateSkipUsageSeq", None)
    settings = memory_settings(config)
    if not settings["enabled"]:
        return {}
    text = ""
    if isinstance(pending.get("source"), dict) and context_settings(config)["sessionFoldEnabled"]:
        from session_handoff import confirm_compact_reference

        text = confirm_compact_reference(pending["source"], payload, state, transcript, settings)
    blocks = _checkpoint_blocks(directory, state["sessionId"])
    if blocks:
        refs = ", ".join(block["blockId"] for block in blocks)
        text += f'Недавние блоки свёртки этой сессии {refs}. Если не хватает деталей, используйте tokenless_expand_memory по номеру и query.'
    if not text:
        return {}
    state["checkpointInjectedAt"] = _now_iso()
    return {"hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": text}}


def _evaluate_level(
    state: dict[str, Any], candidates: list[dict[str, Any]], cfg: dict[str, Any]
) -> tuple[str | None, int, int]:
    tokens = projected_tokens(state)
    level = load_level(state, cfg)
    baseline = state.get("baselineTokens")
    baseline_value = int(baseline) if isinstance(baseline, (int, float)) else 0
    growth = tokens - baseline_value
    benefit = sum(int(item.get("tokens") or 0) for item in candidates[:5])
    turn = int(state.get("turnCount") or 0)
    last_turn = state.get("lastNudgeTurn")
    cooldown_ok = not isinstance(last_turn, int) or (turn - last_turn) >= cfg["cooldownTurns"]
    if level == "emergency" and (growth > 0 or state.get("lastLevel") != level):
        return "emergency", growth, benefit
    if level == "pressure" and cfg["adaptiveFold"] and state.get("lastLevel") != level:
        return "pressure", growth, benefit
    if level == "pressure" and growth >= cfg["minBenefitTokens"] and benefit >= cfg["minBenefitTokens"]:
        return "pressure", growth, benefit
    if (
        level == "warm"
        and growth >= cfg["nudgeGrowthTokens"]
        and cooldown_ok
        and benefit >= cfg["minBenefitTokens"]
    ):
        return "nudge", growth, benefit
    return None, growth, benefit


def _base_context(payload: dict[str, Any]) -> tuple[str, str, dict[str, Any]]:
    session_id = payload.get("session_id") or os.environ.get("QODER_SESSION_ID") or ""
    transcript_path = payload.get("transcript_path") or os.environ.get("QODER_TRANSCRIPT_PATH") or ""
    if not isinstance(session_id, str) or not session_id.strip():
        if isinstance(transcript_path, str) and transcript_path.strip():
            session_id = Path(transcript_path).stem
        else:
            session_id = "unknown"
    # Use the same separators as record_source on Windows. Leave the absent
    # path empty rather than converting it to the current directory.
    transcript = str(Path(transcript_path)) if isinstance(transcript_path, str) and transcript_path else ""
    return session_id.strip(), transcript, {}


def status_view(session_id: str | None = None, data_dir: Path | str | None = None) -> dict[str, Any]:
    directory = Path(data_dir) if data_dir else Path(resolve_data_directory())
    config = load_config(directory)
    cfg = context_settings(config)
    fold_cfg = fold_settings(config)
    view_settings = {
        **cfg,
        "foldEnabled": fold_cfg["enabled"],
        "minChars": fold_cfg["minChars"],
        "chunkChars": fold_cfg["chunkChars"],
        "maxDigestChars": fold_cfg["maxDigestChars"],
        "maxTier": fold_cfg["maxTier"],
        "minSavingsRatio": fold_cfg["minSavingsRatio"],
    }
    state_dir = _state_dir(directory)
    states: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in _recent_states(state_dir):
        entry = _read_state(item)
        if not entry or entry["sessionId"] in seen:
            continue
        seen.add(entry["sessionId"])
        states.append(entry)
        if len(states) == 10:
            break
    requested = session_id.strip() if isinstance(session_id, str) else ""
    if requested:
        selected = next((item for item in states if item["sessionId"] == requested), None)
        if not selected:
            older = _load_state(_state_path(state_dir, requested), requested)
            selected = older if "updatedAt" in older else None
    else:
        selected = states[0] if states else None
    active = requested or (selected["sessionId"] if selected else "")
    # PostToolUse computes pressure on a private snapshot. Refresh only the
    # selected registered transcript here, without advancing a writer's cursor.
    if selected and cfg["enabled"]:
        stored = selected.get("transcriptPath")
        if isinstance(stored, str) and stored:
            path = Path(stored)
            try:
                if (path.is_absolute() and not stored.startswith(("\\\\", "//"))
                        and ".." not in path.parts and path.name == active + ".jsonl"
                        and not path.is_symlink() and path.is_file()):
                    _update_from_transcript(selected, stored, cfg)
                    _refresh_tokens(selected, stored, cfg)
                    if native_context.enabled(config):
                        native_context.observe_receipt(selected)
            except (OSError, ValueError):
                pass

    from memory_store import context_candidates, list_fold_blocks

    blocks = list_fold_blocks(session_id=active, limit=20, data_dir=directory)
    candidates = context_candidates(active, limit=5, data_dir=directory)
    return {
        "ok": True,
        "dataDir": str(directory),
        "settings": view_settings,
        "state": _trim_state(selected) if selected else None,
        "sessions": [
            {
                "sessionId": entry.get("sessionId"),
                "contextTokens": entry.get("contextTokens", 0),
                "contextWindow": entry.get("contextWindow"),
                "usageRatio": entry.get("usageRatio"),
                "tokensSource": entry.get("tokensSource"),
                "turnCount": entry.get("turnCount", 0),
                "nudgeCount": entry.get("nudgeCount", 0),
                "compactionCount": entry.get("compactionCount", 0),
                "updatedAt": entry.get("updatedAt"),
                "nudges": entry.get("nudges", [])[-5:],
            }
            for entry in states
        ],
        "blocks": blocks,
        "candidates": candidates,
    }


def _trim_state(state: dict[str, Any]) -> dict[str, Any]:
    native = native_context.safe_status(state)
    return {
        **({"nativeContext": native} if native else {}),
        **({"nativeWork": native_context.work_status(state)} if state.get("nativeWork") else {}),
        "sessionId": state.get("sessionId"),
        "transcriptPath": state.get("transcriptPath"),
        "projectedTokens": projected_tokens(state),
        "projectedRatio": projected_ratio(state, 0),
        "contextWindow": state.get("contextWindow"),
        "usageRatio": state.get("usageRatio"),
        "contextTokens": state.get("contextTokens", 0),
        "tokensSource": state.get("tokensSource"),
        "turnCount": state.get("turnCount", 0),
        "baselineTokens": state.get("baselineTokens"),
        "lastNudgeTurn": state.get("lastNudgeTurn"),
        "nudgeCount": state.get("nudgeCount", 0),
        "nudges": state.get("nudges", [])[-10:],
        "compactionCount": state.get("compactionCount", 0),
        "compactedAt": state.get("compactedAt"),
        "checkpointPending": bool(state.get("checkpointPending")),
        "usageSeq": state.get("usageSeq", 0),
        "updatedAt": state.get("updatedAt"),
    }


def _recall_prompt(prompt: str, session: str, transcript: str, directory: Path, config: dict) -> str:
    if (not isinstance(prompt, str) or not prompt or len(prompt) > 2000 or not transcript
            or not context_settings(config)["autoRecall"] or not compression_enabled(config)
            or not fold_settings(config)["enabled"] or not memory_settings(config)["enabled"]
            or not memory_settings(config)["archiveCompressedOutput"]
            or not (directory / "memory.db").is_file()):
        return ""
    if re.search(r"(?:禁止|不要|无需|不许|不必|不)(?:自动)?(?:回查|查找|补回|检索|取回)|仅(?:使用|根据)可见|"
                 r"(?:do not|don't|without) (?:look up|retriev|search)|tokenless_expand_memory", prompt, re.I):
        return ""
    # Prefer explicit literals and identifiers. Generic prose should cost no history scan.
    terms = re.findall(r'[“「"\x60]([^”」"\x60\r\n]{3,80})[”」"\x60]', prompt)
    for value in re.findall(r"(?<![A-Za-z0-9_])[A-Za-z][A-Za-z0-9_.-]{3,79}(?![A-Za-z0-9_])", prompt):
        name = value.rstrip(".-")
        if len(name) < 4 or re.fullmatch(r"[ftm][0-9a-f]{8,}", name):
            continue
        if name.isupper() or re.search(r"[._0-9-]|[a-z][A-Z]", name):
            terms.append(name)
    if not terms:
        return ""
    from memory_store import recall_fold_excerpt
    from session_handoff import active_tool_refs

    refs, seen = active_tool_refs(session, transcript)
    excerpt = recall_fold_excerpt(directory, session, refs, list(dict.fromkeys(terms))[:4])
    return "" if excerpt.partition("【Конец выдержки】")[0] in seen else excerpt


def _prompt_result(text: str) -> dict:
    if not text:
        return {}
    return {"hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "additionalContext": text}}


def handle_user_prompt(payload: dict[str, Any], data_dir: Path | str | None = None) -> dict[str, Any]:
    directory = Path(data_dir) if data_dir else Path(resolve_data_directory())
    config = load_config(directory)
    cfg = context_settings(config)
    if not cfg["enabled"] or native_context.sidechain(payload):
        return {}
    session_id, transcript_path, _ = _base_context(payload)
    path = _state_path(_state_dir(directory), session_id)
    native_active = native_context.context_ready(payload, session_id, transcript_path, config)
    if native_active and native_context.recovery(payload.get("prompt")):
        return {}
    try:
        with native_context.session_lock(directory, session_id):
            state = _load_state(path, session_id)
            _update_from_transcript(state, transcript_path, cfg)
            _apply_hook_window(state, payload)
            _refresh_tokens(state, transcript_path, cfg)
            continuation = ""
            if native_active:
                # A host may discard an empty placeholder before the first prompt.
                # No record was consumed, so bind identity on the first actual row.
                # Never relax rotation checks once any history has been observed.
                if (not state.get("turnCount") and not state.get("usageSeq") and not state.get("offset")
                        and not state.get("transcriptSize") and not state.get("boundarySerial")
                        and not Path(transcript_path).exists()):
                    state.pop("transcriptFile", None)
                    state.pop("transcriptMtime", None)
                decision, incoming = native_context.begin_prompt(state, cfg, transcript_path, payload.get("prompt"))
                native_context.observe_receipt(state, current_prompt=None if decision else state.get("nativePrompt"))
                if decision:
                    if not _save_state(path, state, cfg):
                        return {"decision": "block", "reason": "Не удалось сохранить состояние контекста. Сообщение не отправлено; выполните /compact и повторите."}
                    return decision
                continuation = native_context.continuation_context(
                    state, payload, transcript_path, directory, config, incoming)
            else:
                state.pop("nativePrompt", None)
                state.pop("nativeContext", None)
            state["turnCount"] = int(state.get("turnCount") or 0) + 1
            state.pop("pendingPressure", None)
            state["pressureFloor"] = state.get("offset", 0)
            state.pop("checkpointPending", None)
            if native_active and continuation:
                if not _save_state(path, state, cfg):
                    return {"decision": "block", "reason": "Не удалось сохранить состояние продолжения. Сообщение не отправлено; повторите."}
                return _prompt_result(continuation)
            if cfg["sessionFoldEnabled"] and memory_settings(config)["enabled"]:
                from session_handoff import prepare_handoff, record_source
                record_source(state, payload, transcript_path)
                card = prepare_handoff(payload, state, handoff_states(directory), directory, config)
                if card:
                    if native_active and native_context.high(state, cfg, incoming + _estimate_tokens(card)):
                        return {"decision": "block", "reason": "Выдержка продолжения превысит защитную линию. Сообщение не отправлено; сначала выполните /compact."}
                    if _save_state(path, state, cfg):
                        return _prompt_result(card)
                    if native_active:
                        return {"decision": "block", "reason": "Не удалось сохранить состояние продолжения. Сообщение не отправлено; повторите."}
                    return {}
            state.pop("gateSkipUsageSeq", None)
            excerpt = _recall_prompt(payload.get("prompt"), session_id, transcript_path, directory, config)
            if native_active:
                # Native mode has an actual gate. Do not count advisory nudges
                # that were not emitted or inject a recall over the guard line.
                from token_count import count_tokens
                if excerpt and native_context.high(state, cfg, incoming + count_tokens(excerpt)):
                    excerpt = ""
                if not _save_state(path, state, cfg):
                    return {"decision": "block", "reason": "Не удалось сохранить состояние контекста. Сообщение не отправлено; повторите."}
                return _prompt_result(excerpt)
            if load_level(state, cfg) == "normal":
                state.pop("lastLevel", None)
                _save_state(path, state, cfg)
                return _prompt_result("\n".join(part for part in (continuation, excerpt) if part))
            from memory_store import context_candidates
            candidates = context_candidates(session_id, limit=5, data_dir=directory)
            level, growth, benefit = _evaluate_level(state, candidates, cfg)
            state["lastLevel"] = load_level(state, cfg)
            if not level:
                _save_state(path, state, cfg)
                return _prompt_result("\n".join(part for part in (continuation, excerpt) if part))
            tokens = projected_tokens(state)
            state["nudgeCount"] = int(state.get("nudgeCount") or 0) + 1
            state["lastNudgeTurn"] = state["turnCount"]
            state["baselineTokens"] = tokens
            nudges = state.get("nudges")
            if not isinstance(nudges, list):
                nudges = []
            nudges.append({"at": _now_iso(), "level": level, "tokens": tokens, "growth": growth,
                           "benefit": benefit, "candidateIds": [item.get("id") for item in candidates[:5]],
                           "budgetTokens": effective_budget(cfg)})
            state["nudges"] = nudges[-MAX_NUDGES_KEPT:]
            if not _save_state(path, state, cfg):
                return {}
            nudge = _build_nudge(level, candidates, cfg)
            if (level in ("pressure", "emergency") and state.get("handoffPath") and cfg["sessionFoldEnabled"]
                    and memory_settings(config)["enabled"]):
                nudge += " Чтобы сократить дальнейший контекст, введите первым сообщением в новой сессии того же проекта «продолжить прошлую»."
            return _prompt_result("\n".join(part for part in (continuation, excerpt, nudge) if part))
    except (OSError, TimeoutError, ValueError):
        if native_active:
            return {"decision": "block", "reason": "Состояние контекста не читается. Сообщение не отправлено; выполните /compact и повторите."}
        return {}


def handle_session_start(payload: dict[str, Any], data_dir: Path | str | None = None) -> dict[str, Any]:
    directory = Path(data_dir) if data_dir else Path(resolve_data_directory())
    config = load_config(directory)
    cfg = context_settings(config)
    if native_context.sidechain(payload):
        return {}
    session_id, transcript_path, _ = _base_context(payload)
    state_dir = _state_dir(directory)
    path = _state_path(state_dir, session_id)
    try:
        with native_context.session_lock(directory, session_id):
            state = _load_state(path, session_id)
            pending = state.pop("checkpointPending", None)
            if not cfg["enabled"]:
                if pending:
                    _save_state(path, state, cfg)
                return {}
            _update_from_transcript(state, transcript_path, cfg)
            _apply_hook_window(state, payload)
            _refresh_tokens(state, transcript_path, cfg)
            if (payload.get("source") or payload.get("type")) == "compact":
                if not isinstance(pending, dict):
                    # Persist a late transcript boundary but do not count a duplicate
                    # SessionStart as another confirmed compression.
                    if state.get("boundarySerial"):
                        _save_state(path, state, cfg)
                    return {}
                if (pending.get("boundarySerial") == state.get("boundarySerial", 0)
                        and pending.get("usageSeq") == state.get("usageSeq", 0)):
                    # The confirmation can arrive before a marker, or with none at all.
                    # Keep only text appended after PreCompact. A new receipt or an
                    # observed boundary has already re-anchored the active window.
                    tail = max(0, int(state.get("visibleTokens") or 0) - pending.get("visibleBefore", 0))
                    _reset_occupancy(state, tail)
                    _refresh_tokens(state, transcript_path, cfg)
                result = _confirm_checkpoint(state, pending, directory, payload, transcript_path, config)
                return result if _save_state(path, state, cfg) else {}
            if not cfg["injectPhilosophyOnStart"] or state.get("philosophyInjected"):
                _save_state(path, state, cfg)
                return {}
            state["philosophyInjected"] = True
            state["philosophyInjectedAt"] = _now_iso()
            _save_state(path, state, cfg)
            text = f"【Tokenless】целевой бюджет активного контекста {effective_budget(cfg)} tokens."
            if memory_settings(config)["enabled"]:
                text += (
                    "Читайте строки по мере необходимости. Если выдержки достаточно, не разворачивайте; при нехватке используйте tokenless_expand_memory(memoryId=id блока,query=ключевое слово,maxChars=400) и продолжайте по nextOffset."
                )
            text = (text + KEEP_GUIDANCE)[:cfg["philosophyMaxChars"]]
            return {
                "hookSpecificOutput": {
                    "hookEventName": "SessionStart",
                    "additionalContext": text,
                }
            }
    except (OSError, TimeoutError):
        return {}


def handle_pre_compact(payload: dict[str, Any], data_dir: Path | str | None = None) -> dict[str, Any]:
    directory = Path(data_dir) if data_dir else Path(resolve_data_directory())
    config = load_config(directory)
    cfg = context_settings(config)
    if not cfg["enabled"] or native_context.sidechain(payload):
        return {}
    session_id, transcript_path, _ = _base_context(payload)
    state_dir = _state_dir(directory)
    path = _state_path(state_dir, session_id)
    try:
        with native_context.session_lock(directory, session_id):
            state = _load_state(path, session_id)
            _update_from_transcript(state, transcript_path, cfg)
            _apply_hook_window(state, payload)
            _refresh_tokens(state, transcript_path, cfg)
            pending = {"trigger": str(payload.get("trigger") or ""), "route": state.get("usageChannel", "official"),
                       "boundarySerial": state.get("boundarySerial", 0), "usageSeq": state.get("usageSeq", 0),
                       "visibleBefore": int(state.get("visibleTokens") or 0),
                       "summarySerial": state.get("summarySerial", 0),
                       "model": state.get("usageModel"), "window": state.get("contextWindow"),
                       "before": state.get("contextTokens") if state.get("tokensSource") in ("usage", "transcript") else None}
            if cfg["sessionFoldEnabled"] and memory_settings(config)["enabled"]:
                from session_handoff import prepare_compact_reference

                pending["source"] = prepare_compact_reference(payload, state, transcript_path)
            state["checkpointPending"] = pending
            if not _save_state(path, state, cfg):
                return {}
            blocks = _checkpoint_blocks(directory, session_id)
            if not blocks:
                return {}
            refs = ", ".join(block["blockId"] for block in blocks)
            return {"hookSpecificOutput": {
                "hookEventName": "PreCompact",
                "additionalContext": f"Сохраняйте незавершённые цели, решения, ключевые пути и номера выводов инструментов, которые ещё нужно получить {refs}.",
            }}
    except (OSError, TimeoutError):
        return {}


def observe_stop(payload: dict, data_dir: Path | str | None) -> dict[str, Any]:
    session, transcript, _ = _base_context(payload)
    if session == "unknown" or not transcript or native_context.sidechain(payload):
        return {}
    directory = Path(data_dir) if data_dir else Path(resolve_data_directory())
    config = load_config(directory)
    cfg = context_settings(config)
    if not cfg["enabled"]:
        return {}
    path = _state_path(_state_dir(directory), session)
    try:
        with native_context.session_lock(directory, session):
            state = _load_state(path, session)
            if not native_context.enabled(config):
                disabled = state.pop("nativeContext", None) or state.get("nativePrompt")
                state.pop("nativePrompt", None)
                changed = _update_from_transcript(state, transcript, cfg)
                if _apply_hook_window(state, payload) or changed or disabled:
                    _refresh_tokens(state, transcript, cfg)
                    _save_state(path, state, cfg)
                return {}
            if not native_context.context_ready(payload, session, transcript, config):
                return {}
            changed = _update_from_transcript(state, transcript, cfg)
            window_changed = _apply_hook_window(state, payload)
            _refresh_tokens(state, transcript, cfg)
            before = (state.get("nativeContext") or {}).get("phase")
            native_context.observe_receipt(state)
            decision = {} if native_context.work_in_flight(path) else native_context.stop_decision(
                payload, state, transcript, config)
            if decision and native_context.work_in_flight(path):
                return {}
            if (changed or window_changed or decision or before != (state.get("nativeContext") or {}).get("phase")):
                if not _save_state(path, state, cfg):
                    return {}
            return decision
    except (OSError, TimeoutError, ValueError):
        return {}


def handle_hook_event(payload: Any, data_dir: Path | str | None = None) -> dict[str, Any]:
    if not isinstance(payload, dict):
        return {}
    event = payload.get("hook_event_name") or ""
    if not isinstance(event, str):
        return {}
    if event in native_context.WORK_EVENTS:
        directory = Path(data_dir) if data_dir else Path(resolve_data_directory())
        return native_context.observe_work(payload, directory, load_config(directory))
    if native_context.sidechain(payload):
        return {}
    event = event.strip()
    if event == "UserPromptSubmit":
        return handle_user_prompt(payload, data_dir)
    if event == "SessionStart":
        return handle_session_start(payload, data_dir)
    if event == "PreCompact":
        return handle_pre_compact(payload, data_dir)
    if event == "Stop":
        return observe_stop(payload, data_dir)
    return {}
