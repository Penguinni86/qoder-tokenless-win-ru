#!/usr/bin/env python3
"""JSON-stdin CLI bridging Tokenless hooks/MCP tools with local memory and redaction."""

from __future__ import annotations

import json
import secrets
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from plugin_config import (  # noqa: E402
    config_path,
    config_snapshot,
    context_settings,
    fold_settings,
    load_config,
    memory_settings,
    redaction_settings,
    resolve_data_dir,
    save_config,
)


def _configure_streams() -> None:
    if sys.platform == "win32":
        for stream in (sys.stdin, sys.stdout, sys.stderr):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except (AttributeError, ValueError):
                pass


def _read_payload() -> dict:
    raw = sys.stdin.read()
    if not raw.strip():
        return {}
    value = json.loads(raw)
    return value if isinstance(value, dict) else {}


def _run(mode: str, payload: dict) -> dict:
    if mode == "archive":
        from memory_store import archive_output

        return archive_output(
            output=payload.get("output") or "",
            command=str(payload.get("command") or ""),
            tool_name=str(payload.get("toolName") or ""),
            session_id=str(payload.get("sessionId") or ""),
            tool_use_id=str(payload.get("toolUseId") or ""),
            message=str(payload.get("message") or ""),
            placeholders=payload.get("placeholders") or [],
            block_id=payload.get("blockId"),
        )
    if mode == "search":
        from memory_store import search_memory, search_fold_blocks

        query = str(payload.get("query") or "")
        limit = payload.get("limit", 10)
        result = search_memory(
            query=query,
            limit=limit,
            kind=payload.get("kind"),
            tags=payload.get("tags"),
        )
        if result.get("ok"):
            try:
                result["blocks"] = search_fold_blocks(query, limit=min(int(limit), 10))
            except (TypeError, ValueError):
                result["blocks"] = search_fold_blocks(query, limit=5)
        return result
    if mode == "expand":
        from memory_store import expand_memory, expand_fold_block
        from session_handoff import REF

        directory = resolve_data_dir()
        config = load_config(directory)
        settings = memory_settings(config)
        if not settings["enabled"]:
            return {"ok": False, "error": "memory is disabled"}
        raw_ids: list[str] = []
        if isinstance(payload.get("memoryId"), str) and payload["memoryId"].strip():
            raw_ids.append(payload["memoryId"].strip())
        if isinstance(payload.get("memoryIds"), list):
            raw_ids.extend(str(item).strip() for item in payload["memoryIds"] if str(item).strip())
        deduped: list[str] = []
        for item in raw_ids:
            if item not in deduped:
                deduped.append(item)
        if not deduped:
            return {"ok": False, "error": "memoryId or memoryIds is required"}
        query = payload.get("query")
        if query is not None:
            if not isinstance(query, str) or not query.strip() or len(query) > 256 or len(deduped) != 1:
                return {"ok": False, "error": "query requires one reference and 1-256 characters"}
            if len(query) > int(payload.get("maxChars") or 1200):
                return {"ok": False, "error": "maxChars must fit the complete query"}
        if any(REF.fullmatch(item) for item in deduped):
            if len(deduped) != 1:
                return {"ok": False, "error": "use one conversation reference at a time"}
            from context_budget import handoff_states
            from session_handoff import expand_handoff

            return expand_handoff({**payload, "memoryId": deduped[0]}, handoff_states(directory), directory, config)
        if query and not deduped[0].startswith("f"):
            return {"ok": False, "error": "query requires a fold or conversation reference"}
        deduped = deduped[:5]
        block_ids = [item for item in deduped if item.startswith("f") and len(item) >= 5]
        memory_ids = [item for item in deduped if item not in block_ids]
        result: dict = {"ok": True, "items": [], "missing": [], "blocks": [], "missingBlocks": []}
        if memory_ids:
            mem = expand_memory(
                memory_id=None,
                memory_ids=memory_ids,
                settings=settings,
                max_chars=payload.get("maxChars"),
                offset=payload.get("offset", 0),
            )
            if not mem.get("ok"):
                return mem
            result["items"] = mem.get("items", [])
            result["missing"] = mem.get("missing", [])
        for block_id in block_ids:
            block = expand_fold_block(
                block_id,
                settings=settings,
                max_chars=payload.get("maxChars") or (1200 if query else None),
                offset=payload.get("offset", 0),
                query=query,
            )
            if query and (block is None or not block["sources"]):
                if block is None or block["missingSources"] or block["invalidSources"]:
                    return {"ok": False, "error": "missing, expired or invalid fold source"}
                return {"ok": False, "error": "no matching text in this fold"}
            if block is None:
                result["missingBlocks"].append(block_id)
            else:
                result["blocks"].append(block)
        return result
    if mode == "compress-memory":
        from memory_store import create_fold_block
        from redact import redact_text

        memory_ids = payload.get("memoryIds")
        if (
            not isinstance(memory_ids, list)
            or not (1 <= len(memory_ids) <= 10)
            or any(not isinstance(item, str) or not item.strip() for item in memory_ids)
        ):
            return {"ok": False, "error": "memoryIds must contain 1-10 non-empty strings"}
        summary = payload.get("summary")
        if not isinstance(summary, str) or not summary.strip():
            return {"ok": False, "error": "summary is required"}
        if len(summary) > 8000:
            return {"ok": False, "error": "summary must be at most 8000 characters"}
        raw_topic = payload.get("topic")
        if raw_topic is not None and not isinstance(raw_topic, str):
            return {"ok": False, "error": "topic must be a string"}
        try:
            tier = int(payload.get("tier", 1))
        except (TypeError, ValueError):
            tier = 1
        tier = max(1, min(tier, 2))
        redacted_summary = redact_text(summary.strip())
        topic_text = ""
        topic_redactions = 0
        if isinstance(raw_topic, str) and raw_topic.strip():
            redacted_topic = redact_text(raw_topic.strip()[:160])
            topic_text = redacted_topic.text
            topic_redactions = redacted_topic.replacements
        block_id = "f" + secrets.token_hex(8)
        created = create_fold_block(
            block_id,
            summary=redacted_summary.text,
            tier=tier,
            topic=topic_text,
            session_id=str(payload.get("sessionId") or ""),
            direct_memory_ids=[item.strip() for item in memory_ids],
            chars_after=len(redacted_summary.text),
            metadata={
                "origin": "model",
                "redacted": redacted_summary.replacements + topic_redactions,
            },
        )
        if created.get("ok"):
            created["redacted"] = redacted_summary.replacements + topic_redactions
        return created
    if mode == "context":
        from context_budget import status_view

        result = status_view(payload.get("sessionId"), None)
        if payload.get("includeBlocks") is not True:
            result.pop("blocks", None)
        return result
    if mode == "config-get":
        return config_snapshot()
    if mode == "config-save":
        return save_config(payload.get("config"), expected_revision=payload.get("expectedRevision"))
    if mode == "remember":
        from memory_store import remember
        from redact import Redactor

        raw_content = payload.get("content") or ""
        if not isinstance(raw_content, str):
            raw_content = str(raw_content)
        directory = resolve_data_dir()
        config = load_config(directory)
        with Redactor(directory, redaction_settings(config)) as redactor:
            redacted = redactor.redact(raw_content)
            title = redactor.redact(payload.get("title") or "")
            raw_tags = payload.get("tags") or []
            if isinstance(raw_tags, str):
                raw_tags = raw_tags.split()
            tags = [redactor.redact(tag) for tag in raw_tags if isinstance(tag, str)]
        result = remember(
            content=redacted.text,
            title=title.text or None,
            tags=[tag.text for tag in tags],
            kind="manual",
            source="mcp",
            settings=memory_settings(config),
            data_dir=directory,
        )
        if result.get("ok"):
            result["redacted"] = redacted.replacements + title.replacements + sum(tag.replacements for tag in tags)
        return result
    if mode == "delete":
        from memory_store import delete_memory

        return delete_memory(str(payload.get("memoryId") or ""))
    if mode == "status":
        from memory_store import memory_status
        from redact import redaction_status

        directory = resolve_data_dir()
        config = load_config(directory)
        mem = memory_status(directory)
        mem["fold"] = mem["blocks"]
        # The model needs the policy and counts, only the configuration UI needs rule text.
        privacy = redaction_settings(config)
        for key in ("allowValues", "allowPatterns", "customRules"):
            privacy[key + "Count"] = len(privacy.pop(key))
        return {
            "ok": True,
            "configPath": str(config_path(directory)),
            "dataDir": str(directory),
            "redaction": redaction_status(directory),
            "memory": mem,
            "settings": {
                "redaction": privacy,
                "memory": memory_settings(config),
                "context": context_settings(config),
                "fold": fold_settings(config),
            },
        }
    if mode == "redact":
        from redact import redact_text

        result = redact_text(str(payload.get("text") or ""))
        return {
            "ok": True,
            "text": result.text,
            "replacements": result.replacements,
            "placeholders": result.placeholders,
        }
    if mode == "restore":
        from redact import restore_text

        return {"ok": True, "text": restore_text(str(payload.get("text") or ""))}
    return {"ok": False, "error": f"unknown mode: {mode}"}


def main() -> int:
    _configure_streams()
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    try:
        payload = _read_payload()
        result = _run(mode, payload)
    except Exception as error:  # noqa: BLE001 - hook/MCP bridge must return JSON, never traceback
        result = {"ok": False, "error": f"{type(error).__name__}: {str(error)[:300]}"}
    sys.stdout.write(json.dumps(result, ensure_ascii=False, separators=(",", ":")))
    sys.stdout.write("\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
