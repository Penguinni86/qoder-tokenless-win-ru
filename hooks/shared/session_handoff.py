"""Project-scoped handoffs and compact references backed by read-only Qoder transcripts."""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import time
from pathlib import Path
from typing import Any, Iterable

from native_context import sidechain
from plugin_config import context_settings, memory_settings, redaction_settings
from token_count import count_tokens as _estimate_tokens, counter_name

# Never scan a whole multi-GB history on a synchronous prompt hook.
READ_LIMIT = 8 * 1024 * 1024
# A Stop must prove the whole chain. Never fall back to the handoff tail for
# these references: an omitted tool call would make the proof unsound.
NATIVE_PREFIX = "parent-prefix-v1"
NATIVE_LIMIT = 32 * 1024 * 1024
# A confirmation can append rows after a valid near-limit Stop. This extra
# range is never available for opening a new reference or expanding one.
FEEDBACK_LIMIT = 2 * 1024 * 1024
MAX_COMPACT_REFERENCES = 3
REQUEST = re.compile(r"(?:接续上次|接续会话[ \t]+([\w.-]{1,128})|(?i:продолжить прошлую)(?=$|[\r\n：:，,。.!?])|(?i:продолжить сессию)[ \t]+([\w.-]{1,128}))(?=$|[\s：:，,。.!?])")
REF = re.compile(r"t[0-9a-f]{24}")
FOLD_REF = re.compile(r"\[(?:acp-stored|Tokenless fold) (f[0-9a-f]{16}) \|")


def project_key(cwd: Any) -> str:
    if not isinstance(cwd, str) or not os.path.isabs(cwd):
        return ""
    normalized = os.path.normcase(os.path.realpath(cwd))
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()


def record_source(state: dict, payload: dict, transcript: str) -> None:
    # The first CLI prompt arrives before its JSONL has been created.
    project = project_key(payload.get("cwd"))
    session = state["sessionId"]
    path = Path(transcript)
    if project and session != "unknown" and path.is_absolute() and path.name == session + ".jsonl":
        state["handoffProject"] = project
        state["handoffPath"] = str(path)


def _visible_turn(row: dict) -> tuple[str, str] | None:
    role = row.get("type")
    message = row.get("message")
    if role not in ("user", "assistant") or not isinstance(message, dict):
        return None
    if row.get("isMeta") or sidechain(row) or message.get("role", role) != role:
        return None
    origin = row.get("origin")
    if role == "user" and isinstance(origin, dict) and origin.get("kind", "human") != "human":
        return None
    value = message.get("content")
    if isinstance(value, list):
        value = "\n".join(item["text"] for item in value if isinstance(item, dict)
                          and item.get("type") == "text" and isinstance(item.get("text"), str))
    return (role, value.strip()) if isinstance(value, str) and value.strip() else None


def _tool_refs(row: dict) -> list[tuple[str, str]]:
    if row.get("type") != "user" or sidechain(row) or row.get("isMeta"):
        return []
    message = row.get("message")
    parts = message.get("content") if isinstance(message, dict) else None
    if not isinstance(parts, list):
        return []
    refs = []
    for part in parts:
        if not isinstance(part, dict) or part.get("type") != "tool_result" or part.get("is_error") or part.get("isError"):
            continue
        value = part.get("content")
        if isinstance(value, list):
            value = next((item.get("text") for item in value if isinstance(item, dict)
                          and item.get("type") == "text" and isinstance(item.get("text"), str)), "")
        call = part.get("tool_use_id") or part.get("toolUseId")
        if isinstance(call, str) and call and isinstance(value, str) and (match := FOLD_REF.match(value)):
            refs.append((match.group(1), call))
    return refs


def attachment_text(row: dict) -> str:
    """Only known prompt-bearing fields; never serialize an arbitrary attachment."""
    if row.get("type") != "attachment" or sidechain(row):
        return ""
    item = row.get("attachment")
    if not isinstance(item, dict):
        return ""
    if item.get("type") == "hook_output":
        value = item.get("output")
    elif item.get("type") == "skill_listing" and not row.get("isMeta"):
        value = item.get("content")
    else:
        return ""
    return value if isinstance(value, str) else ""


def _history_volume(rows: list[dict]) -> dict:
    """Visible input after the last real boundary, without system prompts or opaque media."""
    text = tools = attachments = 0
    seen = set()
    previous = None
    for row in rows:
        if sidechain(row):
            continue
        if (row.get("isCompactSummary") or row.get("type") in ("compact_boundary", "compact")
                or row.get("subtype") in ("compact_boundary", "compact")):
            text = tools = attachments = 0
            previous = None
            seen.clear()
        if row.get("type") == "attachment":
            if output := attachment_text(row):
                uid = row.get("uuid")
                if isinstance(uid, str) and uid:
                    if ("attachment", uid) in seen:
                        continue
                    seen.add(("attachment", uid))
                attachments += _estimate_tokens(output)
            continue
        if row.get("isMeta") and not row.get("isCompactSummary"):
            continue
        msg = row.get("message")
        if not isinstance(msg, dict) or row.get("type") not in ("user", "assistant"):
            continue
        turn = _visible_turn(row)
        if turn:
            role, value = turn
            request = msg.get("id") or row.get("uuid")
            if role == 'assistant' and request:
                if previous and previous[0] == request and value.startswith(previous[1]):
                    text -= previous[2]
                previous = (request, value, _estimate_tokens(value))
                text += previous[2]
            else:
                text += _estimate_tokens(value)
        content = msg.get("content")
        if not isinstance(content, list):
            continue
        for item in content:
            if not isinstance(item, dict) or item.get("type") not in ("tool_use", "tool_result"):
                continue
            key = item.get("id") or item.get("tool_use_id") or item.get("toolUseId")
            if isinstance(key, str) and key:
                tag = (item["type"], key)
                if tag in seen:
                    continue
                seen.add(tag)
            body = item.get("input" if item["type"] == "tool_use" else "content")
            if isinstance(body, list) and item["type"] == "tool_result":
                body = chr(10).join(p if isinstance(p, str) else p.get("text", "") for p in body
                                    if isinstance(p, str) or isinstance(p, dict) and isinstance(p.get("text"), str))
            if isinstance(body, dict) and ("blob" in body or body.get("type") in ("image", "audio")):
                continue
            if isinstance(body, (list, dict)):
                body = json.dumps(body, ensure_ascii=False, separators=(",", ":"))
            if isinstance(body, str):
                tools += _estimate_tokens(body)
    return {"text": text, "tools": tools, "attachments": attachments, "total": text + tools + attachments}


def _active_turns(raw: bytes, source: dict, *, recall: dict | None = None) -> list[tuple[str, str]]:
    # CLI / Desktop link all records (including attachments) to an active leaf.
    # IDE appends chronological text events and has no active-leaf requirement.
    measure = source.pop("_measure", False)
    activity = []
    chain = {}
    ordered = []
    references = []
    recalled = set()
    leaf = None
    identified = False
    for line in raw.splitlines():
        try:
            row = json.loads(line)
        except (ValueError, RecursionError):
            continue
        if not isinstance(row, dict):
            continue
        sid = row.get("sessionId") or row.get("session_id")
        if sid and sid != source["session"]:
            return []
        if sid:
            identified = True
        if sidechain(row):
            continue
        if row.get("type") == "active-leaf":
            leaf = row.get("leafUuid")
            continue
        if measure:
            activity.append(row)
        turn = _visible_turn(row)
        refs = _tool_refs(row)
        references.extend(refs)
        previous = None
        attachment = row.get("attachment")
        if (recall is not None and row.get("type") == "attachment"
                and isinstance(attachment, dict) and attachment.get("hookEventName") == "UserPromptSubmit"):
            output = attachment.get("output")
            if isinstance(output, str) and output.startswith("【Tokenless оригинал "):
                previous = output.partition("【Конец выдержки】")[0]
                recalled.add(previous)
        uid = row.get("uuid")
        if isinstance(uid, str):
            chain[uid] = (row.get("parentUuid"), turn, refs, previous)
        if turn:
            ordered.append(turn)
    if not identified:
        return []
    if measure:
        if leaf is not None:
            indexed = {r["uuid"]: r for r in activity if isinstance(r.get("uuid"), str)}
            activity = []
            cursor = leaf
            while isinstance(cursor, str) and cursor in indexed:
                item = indexed.pop(cursor)
                activity.append(item)
                cursor = item.get("parentUuid")
            activity.reverse()
            if cursor:
                source["partialBranch"] = True
        source["volume"] = _history_volume(activity)
    if leaf is None:
        current_refs = references[-4:][::-1]
        source["toolRefs"] = [ref for ref, _ in current_refs]
        if recall is not None:
            recall.update(refs=current_refs, seen=recalled)
        return ordered
    turns = []
    current_refs = []
    recalled.clear()
    while isinstance(leaf, str) and leaf in chain:
        leaf, turn, refs, previous = chain.pop(leaf)
        current_refs.extend(reversed(refs))
        if previous:
            recalled.add(previous)
        if turn:
            turns.append(turn)
    source["toolRefs"] = [ref for ref, _ in current_refs[:4]]
    if recall is not None:
        recall.update(refs=current_refs[:4], seen=recalled)
    return turns[::-1]


def _snapshot_bytes(source: dict, *, feedback_from: int | None = None) -> bytes:
    # Pin the original byte range. Qoder can append its summary or move the active
    # leaf without changing that range. A rewritten or shortened prefix is rejected.
    if not isinstance(source.get("path"), str) or not isinstance(source.get("session"), str):
        return b""
    path = Path(source["path"])
    if not path.is_absolute() or path.name != source["session"] + ".jsonl" or path.is_symlink():
        return b""
    try:
        with path.open("rb") as handle:
            stat = os.fstat(handle.fileno())
            end = source.get("end", stat.st_size)
            if type(end) is not int or not 0 < end <= stat.st_size:
                return b""
            limit = NATIVE_LIMIT
            if feedback_from is not None:
                if (source.get("snapshot") != NATIVE_PREFIX or not source.get("file")
                        or type(feedback_from) is not int or not 0 < feedback_from <= NATIVE_LIMIT
                        or feedback_from >= end):
                    return b""
                limit = max(limit, feedback_from + FEEDBACK_LIMIT)
            if "snapshot" in source:
                key = f"{stat.st_dev}:{stat.st_ino}"
                if (source["snapshot"] != NATIVE_PREFIX or end > limit or not stat.st_ino
                        or source.get("file", key) != key):
                    return b""
                source["file"] = key
                start = 0
            else:
                start = max(0, end - READ_LIMIT)
            handle.seek(start)
            raw = handle.read(end - start)
    except OSError:
        return b""
    digest = hashlib.sha256(raw).hexdigest()
    if len(raw) != end - start or source.get("sha256", digest) != digest:
        return b""
    source.update(sha256=digest, end=end, clipped=start > 0)
    if start:
        raw = raw.partition(b"\n")[2]
    return raw


def active_tool_refs(session: str, transcript: str) -> tuple[list[tuple[str, str]], set[str]]:
    source = {"path": transcript, "session": session}
    recall = {}
    _active_turns(_snapshot_bytes(source), source, recall=recall)
    return recall.get("refs", []), recall.get("seen", set())


def _snapshot(source: dict, directory: Path, config: dict) -> list[tuple[str, str]]:
    turns = _active_turns(_snapshot_bytes(source), source)
    if not any(role == "user" for role, _ in turns):
        return []
    # Redact before excerpting or paginating, including matches across the cut.
    from redact import Redactor

    settings = redaction_settings(config)
    if source.get("native"):
        # Stronger privacy for automatic continuation, including example addresses.
        settings.update(enabled=True, pii=True, credentials=True, internalIp=True, strictSnapshot=True,
                        allowValues=[], allowPatterns=[])
    with Redactor(directory, settings) as redactor:
        return [(role, redactor.redact(value).text) for role, value in turns]


def prepare_compact_reference(payload: dict, state: dict, transcript: str, *, native: bool = False) -> dict | None:
    project = project_key(payload.get("cwd"))
    session = state["sessionId"]
    if (not project or session == "unknown" or sidechain(payload)
            or state.get("handoffProject", project) != project
            or Path(state.get("handoffPath", transcript)) != Path(transcript)):
        return None
    source = {"path": transcript, "session": session, "project": project, "created": int(time.time())}
    if native:
        source.update(native=True, snapshot=NATIVE_PREFIX)
    return source if _snapshot_bytes(source) else None


def _compact_references(state: dict, cutoff: float) -> Iterable[dict]:
    references = state.get("compactReferences")
    if not isinstance(references, list):
        return
    for item in references:
        if (isinstance(item, dict) and item.get("session") == state.get("sessionId")
                and isinstance(item.get("created"), int) and item["created"] > cutoff
                and isinstance(item.get("id"), str) and REF.fullmatch(item["id"])):
            yield item


def confirm_compact_reference(source: dict, payload: dict, state: dict, transcript: str, settings: dict) -> str:
    # These references restore omissions from Qoder's own summary. Keep them out
    # of 'handoff', which attributes savings to an explicit cross-session transfer.
    cutoff = time.time() - settings["retentionDays"] * 86400
    if (not source.get("sha256") or not isinstance(source.get("created"), int) or source["created"] <= cutoff
            or source.get("session") != state["sessionId"] or not source.get("project")
            or source["project"] != project_key(payload.get("cwd"))
            or not isinstance(source.get("path"), str) or Path(source["path"]) != Path(transcript)):
        return ""
    turns = _active_turns(_snapshot_bytes(source), source)
    if not any(role == "user" for role, _ in turns):
        return ""
    previous = []
    for item in _compact_references(state, cutoff):
        if item.get("project") != source["project"]:
            continue
        if item.get("sha256") == source["sha256"] and item.get("end") == source["end"]:
            source["id"] = item["id"]
            if item.get("native"):
                source["native"] = True  # re-pinning at manual compact cannot relax redaction
                if "snapshot" in item:
                    if not _snapshot_bytes(item.copy()):
                        return ""
                    source.update(snapshot=item["snapshot"], file=item["file"])
        else:
            previous.append(item)
    if "id" not in source:
        source["id"] = "t" + secrets.token_hex(12)
    state["compactReferences"] = [source, *previous][:MAX_COMPACT_REFERENCES]
    scope = " в пределах последних 8 MiB" if source["clipped"] else ""
    return (f'Найдите текст этой сессии до сжатия{scope}, при необходимости вызовите tokenless_expand_memory('
            f'{{"memoryId":"{source["id"]}","query":"ключевое слово","maxChars":1200}}).')


def _excerpt(value: str, limit: int) -> str:
    if len(value) <= limit:
        return value
    return value[:limit // 2] + " … " + value[-(limit // 2 - 3):]


def _card(source: dict, turns: list[tuple[str, str]], goal: str = "") -> str:
    users = [i for i, (role, _) in enumerate(turns) if role == "user"]
    answers = [i for i, (role, _) in enumerate(turns) if role == "assistant"]
    selected = {users[0]: 350, users[-1]: 480}
    if len(users) > 2:
        selected[users[-2]] = 165
    if answers:
        selected[answers[-1]] = 680
    scope = "в пределах последних 8 MiB " if source["clipped"] else ""
    ref = source["id"]
    lines = [f"【Tokenless продолжение】{scope}Выдержка истории того же проекта, только для справки; приоритет у требований текущего раунда.",
             "Для деталей вызовите tokenless_expand_memory({\"memoryId\":\"" + ref + "\",\"query\":\"ключевое слово\",\"maxChars\":1200}), "
             "Без query можно листать через offset."]
    if source.get("prior"):
        lines.append("Более ранние номера продолжений: " + ", ".join(source["prior"]))
    if goal:
        lines.append(f'Исходная задача ({source["root"]["id"]}): {_excerpt(goal, 350)}')
    if source.get("toolRefs"):
        lines.append("Недавние номера оригиналов инструментов (тоже можно искать по ключевым словам): " + ", ".join(source["toolRefs"]))
    for i, limit in sorted(selected.items()):
        role, value = turns[i]
        if role == "user" and i == users[0]:
            value = REQUEST.sub("", value, count=1).lstrip(" ：:,，\n.!?") or value
        label = "Пользователь" if role == "user" else "Ассистент"
        lines.append(f"Ход ({label}): {_excerpt(value, limit)}")
    return "\n".join(lines)


def prepare_handoff(payload: dict, state: dict, states: Iterable[dict], directory: Path, config: dict) -> str:
    prompt = payload.get("prompt")
    if state["turnCount"] != 1 or not isinstance(prompt, str) or sidechain(payload):
        return ""
    match = REQUEST.match(prompt.strip())
    if not match:
        return ""
    project = project_key(payload.get("cwd"))
    requested = match.group(1) or match.group(2)
    cutoff = time.time() - memory_settings(config)["retentionDays"] * 86400
    for previous in states:
        session = previous.get("sessionId")
        if not session or session == state["sessionId"] or requested and session != requested:
            continue
        if not project or previous.get("handoffProject") != project or not previous.get("handoffPath"):
            continue
        path = Path(previous["handoffPath"])
        try:
            if path.stat().st_mtime < cutoff:
                continue
        except OSError:
            continue
        source = {"path": str(path), "session": session, "project": project, "_measure": True}
        turns = _snapshot(source, directory, config)
        if not turns:
            continue
        prior = previous.get("handoff") or {}
        goal = ""
        if (isinstance(prior, dict) and prior.get("project") == project and prior.get("created", 0) > cutoff
                and REF.fullmatch(str(prior.get("id", "")))):
            # Saving this state consumes one slot. The root has its own pinned snapshot.
            available = min(3, context_settings(config)["stateMaxSessions"] - 1)
            source["prior"] = [prior["id"], *prior.get("prior", [])][:available]
            inherited = [ref for ref in prior.get("toolRefs", []) if re.fullmatch(r"f[0-9a-f]{16}", str(ref))]
            source["toolRefs"] = list(dict.fromkeys(source["toolRefs"] + inherited))[:4]
            # Keep a pinned reference to the original task, never a chain of cards or raw prompts.
            root = prior.get("root") or prior
            if (isinstance(root, dict) and root.get("project") == project and root.get("created", 0) > cutoff
                    and root.get("sha256") and REF.fullmatch(str(root.get("id", "")))):
                anchor = {key: root[key] for key in ("id", "project", "path", "session", "sha256", "end", "created") if key in root}
                original = _snapshot(anchor, directory, config)
                if original:
                    goal = next(text for role, text in original if role == "user")
                    source["root"] = anchor
        created_ms = time.time_ns() // 1_000_000
        source.update(id="t" + secrets.token_hex(12), created=created_ms // 1000, createdMs=created_ms,
                      chars=sum(len(value) for _, value in turns), messages=len(turns))
        card = _card(source, turns, goal)
        # Pin a text-free proof to associate a delayed first prompt and the exact card.
        source["promptDigest"] = hashlib.sha256(prompt.strip().encode("utf-8")).hexdigest()
        source["cardDigest"] = hashlib.sha256(card.strip().encode("utf-8")).hexdigest()
        source["sourceModel"] = previous.get("usageModel")
        source["sourceWindow"] = previous.get("contextWindow")
        source["sourceRoute"] = previous.get("usageChannel")
        state["handoff"] = {**source, "counter": counter_name(), "cardChars": len(card), "cardTokens": _estimate_tokens(card),
                            "sourceTokens": sum(_estimate_tokens(text) for _, text in turns)}
        return card
    return "【Tokenless】Не найдено сессий того же проекта для продолжения. Сообщите, что история не загружена, и уточните у пользователя нужные детали."


def expand_handoff(payload: dict, states: Iterable[dict], directory: Path, config: dict) -> dict:
    cfg = context_settings(config)
    settings = memory_settings(config)
    if not cfg["enabled"] or not cfg["sessionFoldEnabled"] or not settings["enabled"]:
        return {"ok": False, "error": "session handoff is disabled"}
    ref = payload["memoryId"]
    cutoff = time.time() - settings["retentionDays"] * 86400
    source = next((item for state in states
                   for handoff in [state.get("handoff") if isinstance(state.get("handoff"), dict) else {}]
                   for item in (handoff, handoff.get("root"), *_compact_references(state, cutoff))
                   if isinstance(item, dict) and item.get("id") == ref and item.get("created", 0) > cutoff), None)
    if not source or not source.get("sha256"):
        return {"ok": False, "error": "missing or expired conversation reference"}
    turns = _snapshot(source, directory, config)
    if not turns:
        return {"ok": False, "error": "conversation snapshot is missing or has changed"}
    text = "\n\n".join(f"[{role}]\n{value}" for role, value in turns)
    offset = max(0, int(payload.get("offset") or 0))
    limit = min(20000, max(1, int(payload.get("maxChars") or 1200)))
    query = payload.get("query")
    if query:
        hit = text.find(query, offset)
        if hit < 0:
            return {"ok": False, "error": "no matching text in this conversation snapshot"}
        offset = max(offset, hit - min(240, max(0, (limit - len(query)) // 3)))
    end = offset + limit
    return {"ok": True, "items": [{"id": ref, "kind": "conversation", "content": text[offset:end],
             "offset": offset, "nextOffset": end if end < len(text) else None, "chars": len(text),
             "clipped": source["clipped"]}], "blocks": [], "missing": [], "missingBlocks": []}
