"""Run normalized hook operations through the shared Protocol v2 transport."""

import hashlib
import json
import ntpath
import os
import sys
from pathlib import Path
from types import ModuleType

from fold_policy import fold_source_limit, is_fold_output
from hook_utils import (
    _TOKENLESS_FALLBACK,
    _TOKENLESS_LOCAL_LIB,
    _TOKENLESS_LOCAL_SHARE,
    build_post_tool_request,
    build_pre_tool_request,
    consume_output_optimization,
    mark_rtk_optimized,
    resolve_binary,
    resolve_data_directory,
    run_compress,
    skip,
    warn,
)
from plugin_config import compression_enabled, fold_settings, load_config, memory_settings, redaction_settings
from redact import PLACEHOLDER_RE, Redactor, redact_text, restore_text
from result_utils import post_tool_payload_fields

_PRE_TOOL_TIMEOUT = 8
_REDACTION_BLOCKED_COMMAND = (
    "printf '%s\\n' 'Tokenless redaction failed; command blocked.' >&2; exit 1"
)
_REDACTION_WITHHELD_TEXT = (
    "[Tokenless] Redaction failed; tool output withheld to avoid leaking sensitive data."
)


def _compose_message(*parts: object) -> str:
    return " ".join(part.strip() for part in parts if isinstance(part, str) and part.strip())


def _safe_restore(text: str) -> str:
    if not isinstance(text, str) or "{{REDACT_" not in text:
        return text
    try:
        return restore_text(text)
    except Exception as error:  # noqa: BLE001 - never break a hook on restore failure
        warn(f"failed to restore redaction placeholders: {type(error).__name__}")
        return text


def _redact_json_strings(value: object, redactor: Redactor, *, mcp: bool) -> tuple[object, int, list[str]]:
    placeholders: list[str] = []

    def clean(item: object) -> object:
        if isinstance(item, str):
            result = redactor.redact(item)
            placeholders.extend(result.placeholders)
            return result.text
        if isinstance(item, dict):
            # Encoded media is opaque. Treat text alongside media as normal input.
            opaque = None
            if mcp and item.get("type") in ("image", "audio"):
                opaque = "data"
            elif mcp and "uri" in item and "blob" in item:
                opaque = "blob"
            return {key: child if key == opaque else clean(child) for key, child in item.items()}
        if isinstance(item, list):
            return [clean(child) for child in item]
        return item

    sanitized = clean(value)
    return sanitized, len(placeholders), placeholders


def _privacy_note(replacements: int, placeholders: list[str]) -> str:
    if replacements <= 0:
        return ""
    kinds = sorted(
        {
            match.group(1)
            for placeholder in placeholders
            for match in [PLACEHOLDER_RE.fullmatch(placeholder)]
            if match is not None
        }
    )
    kind_text = f" ({', '.join(kinds[:6])})" if kinds else ""
    return f"Сокрыто {replacements} элем.{kind_text}, в командах можно повторно использовать плейсхолдеры."






def _child_scope(data: dict, config: dict) -> str:
    ctx = config.get("context")
    if isinstance(ctx, dict) and ctx.get("autoClearContext") is True:
        from native_context import child_scope, enabled, sidechain
        if enabled(config) and sidechain(data):
            # Never share a parent call ID or replay key with an ambiguous child.
            return child_scope(data) or "unidentified-" + os.urandom(16).hex()
    return ""


def _local_call(scope: str, call: str) -> str:
    if not scope or not call:
        return call
    key = json.dumps([scope, call], ensure_ascii=True).encode("ascii")
    return "child-" + hashlib.sha256(key).hexdigest()


def pre_tool(
    adapter: ModuleType, agent_id: str, *, recovery_only: bool = False
) -> None:
    try:
        input_data = json.load(sys.stdin)
    except (json.JSONDecodeError, EOFError, ValueError):
        skip()

    if not isinstance(input_data, dict):
        # A payload that is not a JSON object carries no command to
        # rewrite; take the same silent path as undecodable input instead
        # of raising, as the sibling schema hook already does.
        skip()

    if not recovery_only:
        directory = Path(resolve_data_directory())
        config = load_config(directory)
        section = config.get("context")
        if isinstance(section, dict) and section.get("autoClearContext") is True:
            from native_context import inspect_tool
            decision = inspect_tool(input_data, directory, config)
            if decision:
                print(json.dumps(decision, ensure_ascii=False))
                return
        # This handler is also registered for non-shell tools for the guard only.
        if input_data.get("tool_name") != "Bash":
            skip()

    if recovery_only:
        recover = getattr(adapter, "recovery_pre_tool_input", None)
        if recover is None:
            skip()
        recovery_input = recover(input_data)
        if recovery_input is None:
            skip()
        print(json.dumps(adapter.pre_tool_output(recovery_input), ensure_ascii=False))
        return

    input_data = adapter.prepare_input(input_data)
    tool_input = input_data.get("tool_input", {})
    if not isinstance(tool_input, dict):
        skip()
    command = tool_input.get("command", "")
    if not isinstance(command, str) or not command:
        skip()

    restored_command = _safe_restore(command)
    try:
        redaction = redact_text(restored_command)
    except Exception as error:  # noqa: BLE001 - fail closed on redaction failure
        warn(f"command redaction failed; blocking command: {type(error).__name__}")
        blocked_input = dict(tool_input)
        blocked_input["command"] = _REDACTION_BLOCKED_COMMAND
        print(json.dumps(adapter.pre_tool_output(blocked_input), ensure_ascii=False))
        return
    request_command = redaction.text
    fallback_input = None
    if restored_command != command:
        fallback_input = dict(tool_input)
        fallback_input["command"] = restored_command

    tokenless_bin = resolve_binary(
        "tokenless",
        _TOKENLESS_FALLBACK,
        _TOKENLESS_LOCAL_SHARE,
        _TOKENLESS_LOCAL_LIB,
    )
    if not tokenless_bin:
        if fallback_input is not None:
            print(json.dumps(adapter.pre_tool_output(fallback_input), ensure_ascii=False))
            return
        warn("tokenless is not installed. Hook disabled.")
        skip()

    session_id = input_data.get("session_id", "")
    tool_use_id = _local_call(_child_scope(input_data, config), adapter.tool_call_id(input_data))
    if not tool_use_id:
        if fallback_input is not None:
            print(json.dumps(adapter.pre_tool_output(fallback_input), ensure_ascii=False))
            return
        skip()

    tool_name, recovery_input = adapter.pre_tool_input(input_data)
    if recovery_input is not None:
        restored_recovery = dict(recovery_input)
        if isinstance(restored_recovery.get("command"), str):
            restored_recovery["command"] = _safe_restore(restored_recovery["command"])
        print(json.dumps(adapter.pre_tool_output(restored_recovery), ensure_ascii=False))
        return

    replacement_cap = (
        adapter.post_tool_replacement_capability()
        if hasattr(adapter, "post_tool_replacement_capability")
        else None
    )
    request_tool_input = dict(tool_input)
    request_tool_input["command"] = request_command
    request = build_pre_tool_request(
        request_tool_input,
        agent_id,
        tool_name,
        "command",
        session_id=session_id,
        tool_use_id=tool_use_id,
        post_tool_replacement=replacement_cap,
    )
    response = run_compress(tokenless_bin, request, _PRE_TOOL_TIMEOUT, "pre_tool")
    if response is None or response.get("action") != "replace_arguments":
        if fallback_input is not None:
            print(json.dumps(adapter.pre_tool_output(fallback_input), ensure_ascii=False))
            return
        skip()
    if response.get("output_optimization") != "rtk":
        if fallback_input is not None:
            print(json.dumps(adapter.pre_tool_output(fallback_input), ensure_ascii=False))
            return
        skip()

    updated_input = response.get("arguments")
    if not isinstance(updated_input, dict):
        if fallback_input is not None:
            print(json.dumps(adapter.pre_tool_output(fallback_input), ensure_ascii=False))
            return
        skip()
    rewritten = updated_input.get("command")
    if (
        not isinstance(rewritten, str)
        or not rewritten
        or rewritten == request_command
    ):
        if fallback_input is not None:
            print(json.dumps(adapter.pre_tool_output(fallback_input), ensure_ascii=False))
            return
        skip()

    restored_rewritten = _safe_restore(rewritten)
    if restored_rewritten == restored_command:
        if fallback_input is not None:
            print(json.dumps(adapter.pre_tool_output(fallback_input), ensure_ascii=False))
            return
        skip()

    try:
        mark_rtk_optimized(agent_id, session_id, tool_use_id)
    except OSError as error:
        warn(f"failed to persist PreTool optimization state: {error}")
        if fallback_input is not None:
            print(json.dumps(adapter.pre_tool_output(fallback_input), ensure_ascii=False))
            return
        skip()

    final_input = dict(updated_input)
    final_input["command"] = restored_rewritten
    print(json.dumps(adapter.pre_tool_output(final_input), ensure_ascii=False))


def _targeted_read(data: dict) -> bool:
    """A user-selected range is already a slice. Do not summarize it again."""
    args = data.get("tool_input")
    if isinstance(args, dict):
        selectors = {"offset", "limit", "startline", "endline", "linestart", "lineend", "linecount",
                     "numlines", "lines", "linerange", "range", "pages", "byteoffset", "start", "end"}
        for key, value in args.items():
            if (str(key).replace("_", "").lower() in selectors and value is not None and value != ""):
                return True
    raw = data.get("tool_response")
    file = raw.get("file") if isinstance(raw, dict) else None
    if isinstance(file, dict):
        start = file.get("startLine", file.get("start_line"))
        total = file.get("totalLines", file.get("total_lines"))
        size = file.get("numLines", file.get("num_lines"))
        if file.get("truncated") or (isinstance(start, int) and start > 1):
            return True
        if isinstance(total, int) and isinstance(size, int) and total > size:
            return True
    return False


def _read_key(data: dict, session: str, text: str, ccr_enabled: bool) -> str:
    # No file I/O or raw path in the archive. Compare the sanitized response,
    # not a stale on-disk copy. Missing paths use a content-only identity.
    raw = data.get("tool_response")
    file = raw.get("file") if isinstance(raw, dict) else None
    name = next((obj[k] for obj in (data.get("tool_input"), file) if isinstance(obj, dict)
                 for k in ("file_path", "filePath", "path", "FilePath", "file")
                 if isinstance(obj.get(k), str) and obj[k]), "")
    if name:
        cwd = data.get("cwd")
        name = ntpath.normcase(ntpath.normpath(ntpath.join(cwd if isinstance(cwd, str) else "", name)))
    # Deliberately switching engines starts a fresh preview. A transient CCR
    # failure does not: use the setting rather than the selected backend.
    identity = json.dumps([session, name, ccr_enabled], ensure_ascii=True).encode("ascii")
    return hashlib.sha256(identity + b"\0" + text.encode("utf-8", "surrogatepass")).hexdigest()


def _already_folded_read(directory: Path, session: str, key: str, call: str) -> bool:
    # Hooks run in separate processes. Only a committed archive proves a
    # digest was available. A repeat notification for one call is idempotent.
    db = directory / "memory.db"
    if not db.is_file():
        return False
    import sqlite3
    try:
        connection = sqlite3.connect(db.absolute().as_uri() + "?mode=ro", uri=True, timeout=0.15)
        try:
            rows = connection.execute(
                "SELECT metadata FROM fold_blocks WHERE session_id = ? AND tool_name = 'Read' "
                "AND instr(metadata, ?) > 0 ORDER BY rowid DESC",
                (session[:120], key),
            )
            for (raw,) in rows:
                try:
                    meta = json.loads(raw)
                except (TypeError, ValueError):
                    continue
                if isinstance(meta, dict) and meta.get("readKey") == key:
                    return not call or meta.get("toolUseId") != call
        finally:
            connection.close()
    except sqlite3.Error:
        # The ordinary archive path still handles unavailable/corrupt storage.
        return False
    return False


def post_tool(adapter: ModuleType, agent_id: str) -> None:
    try:
        if os.environ.get("TOKENLESS_CCR_PIPE") == "1":
            data = json.loads(sys.stdin.readline())
        else:
            data = json.load(sys.stdin)
    except (json.JSONDecodeError, EOFError, ValueError):
        warn("failed to read PostToolUse payload. Passing through unchanged.")
        skip()
    if not isinstance(data, dict):
        warn("PostToolUse payload is not a JSON object. Passing through unchanged.")
        skip()
    data = adapter.prepare_input(data)
    session_id = data.get("session_id", "")
    raw = data.get("tool_response", "")
    if not raw or raw == "{}":
        skip()
    try:
        base_result = adapter.response(data)
        directory = Path(resolve_data_directory())
        config = load_config(directory)
        scope = _child_scope(data, config)
        call_id = _local_call(scope, adapter.tool_call_id(data))
        try:
            optimization = consume_output_optimization(agent_id, session_id, call_id)
        except OSError as error:
            warn(f"failed to consume PreTool optimization state: {error}")
            optimization = "none"
        memory = memory_settings(config)
        with Redactor(directory, redaction_settings(config)) as redactor:
            sanitized_raw, replacements, placeholders = _redact_json_strings(
                raw, redactor, mcp=adapter.is_mcp(data)
            )
            safe_command = redactor.redact(base_result.command).text if base_result.command else None
        if replacements:
            sanitized_data = dict(data)
            sanitized_data["tool_response"] = sanitized_raw
            result = adapter.response(sanitized_data)
        else:
            result = base_result
    except Exception as error:  # noqa: BLE001 - fail closed on redaction failure
        warn(f"tool output redaction failed; withholding output: {type(error).__name__}")
        payload = adapter.withheld_output(data, _REDACTION_WITHHELD_TEXT)
        print(json.dumps(payload, ensure_ascii=False))
        return

    privacy_note = _privacy_note(replacements, placeholders)
    if result.status in ("denied", "interrupted") or adapter.bypass_compression(data) or not compression_enabled(config):
        payload = adapter.redacted_output(data, sanitized_raw, privacy_note) if replacements else {}
        print(json.dumps(payload, ensure_ascii=False))
        return

    tool_name = data.get("tool_name", "unknown")
    is_retrieve_cmd = adapter.is_retrieve_result(tool_name, data.get("tool_input"))
    retrieve = result.status == "success" and is_retrieve_cmd
    content, exit_code, replace_output = post_tool_payload_fields(result, data)
    # The native compressor excludes file reads. Only fold the exact text that
    # can be archived, and keep all other file result shapes in the host renderer.
    read_text = result.origin == "file_content"
    fold = fold_settings(config)
    if is_fold_output(content) or (read_text and (
        not result.text_slot or not fold["foldReadResults"]
        or (tool_name == "Read" and _targeted_read(data))
        or str(data.get("status", "")).lower() in ("error", "failed", "failure")
    )):
        payload = adapter.redacted_output(data, sanitized_raw, privacy_note) if replacements else {}
        print(json.dumps(payload, ensure_ascii=False))
        return

    binary = None if read_text else resolve_binary(
        "tokenless", _TOKENLESS_FALLBACK, _TOKENLESS_LOCAL_SHARE, _TOKENLESS_LOCAL_LIB
    )
    if not binary and not read_text:
        if replacements:
            payload = adapter.redacted_output(data, sanitized_raw, privacy_note)
            print(json.dumps(payload, ensure_ascii=False))
            return
        warn("tokenless is not installed. Response compression hook disabled.")
        skip()

    recovery = (
        not read_text and replace_output
        and (
            result.status == "success"
            or (result.status == "error" and exit_code is not None)
        )
        and optimization == "none"
        and not is_retrieve_cmd
        and adapter.recovery_available()
    )
    request = build_post_tool_request(
        content,
        agent_id,
        tool_name,
        result.status,
        result.origin,
        optimization,
        result_kind="retrieve" if retrieve else "tool",
        recovery={"kind": "shell" if recovery else "none"},
        session_id=session_id,
        tool_use_id=call_id,
        replace_output=replace_output,
        replace_with_text=bool(replace_output and result.replace_with_text),
        command=safe_command,
        exit_code=exit_code,
    )
    response = run_compress(binary, request, 8, "post_tool") if binary else None
    raw_message = (
        (response.get("additional_context") or "") if isinstance(response, dict) else ""
    )
    output = response.get("output") if isinstance(response, dict) else None
    applied = (
        replace_output
        and isinstance(response, dict)
        and response.get("disposition") == "applied"
        and isinstance(output, str)
        and bool(output)
    )

    fold_plan = None
    fold_source = output if applied else content
    segment_large = (
        fold["segmentLargeResults"] and tool_name in ("Bash", "Read", "Grep") and not adapter.is_mcp(data)
    )
    # Dense text can be expensive far below the normal character gate. Only
    # opt-in sessions incur the extra metering for short results.
    ctx = config.get("context")
    min_source = 10 if isinstance(ctx, dict) and ctx.get("autoClearContext") is True else 500
    # Qoder rejects plain text in JSON slots. Never publish a digest of a clipped source.
    if (
        replace_output and result.replace_with_text and not is_retrieve_cmd and result.status == "success"
        and fold["enabled"] and memory["enabled"] and memory["archiveCompressedOutput"]
        and isinstance(fold_source, str) and min_source <= len(fold_source) <= fold_source_limit(memory, segment_large)
    ):
        try:
            read_key = None
            repeated = False
            if tool_name == "Read" and read_text:
                session = str(session_id or "")
                read_scope = session + ":" + scope if scope else session
                read_key = _read_key(data, read_scope, fold_source, fold["ccrEnabled"])
                repeated = bool(session and session != "unknown" and
                                _already_folded_read(directory, session, read_key, str(call_id or "")))
                if not session or session == "unknown" or (repeated and min_source == 500):
                    payload = adapter.redacted_output(data, sanitized_raw, privacy_note) if replacements else {}
                    print(json.dumps(payload, ensure_ascii=False))
                    return
            # A deliberate reread normally returns the original. Only a native
            # pointer decision can override it, never ordinary preview sizing.
            from context_budget import adaptive_fold_config, result_tokens
            from fold import plan_fold
            from token_count import count_tokens

            def delivered_cost(candidate: str) -> int:
                # Use the adapter's actual response shape, including a preserved
                # command envelope, redaction notice and other hook messages.
                message = _compose_message(raw_message, privacy_note)
                specific = adapter.response_output(data, result, candidate, message).get("hookSpecificOutput", {})
                return result_tokens(adapter.tool_call_id(data), specific.get("updatedToolOutput", candidate),
                                     specific.get("additionalContext", ""))

            measured = count_tokens(fold_source)
            wire = delivered_cost(fold_source) if min_source == 10 else None
            selected = adaptive_fold_config(data, directory, config, len(fold_source), text=fold_source,
                                            incoming=measured, repeated=repeated, wire=wire)
            pointer = selected is not config and selected.get("_nativePointer") is True
            if repeated and not pointer:
                payload = adapter.redacted_output(data, sanitized_raw, privacy_note) if replacements else {}
                print(json.dumps(payload, ensure_ascii=False))
                return
            preview = selected.get("_nativePreview") if selected is not config else None
            native_plan = pointer or preview is not None
            fold_plan = plan_fold(
                fold_source,
                pointer_only=pointer,
                preview_tokens=preview,
                result_cost=delivered_cost if native_plan else None,
                result_limit=selected.get("_resultLimit") if native_plan else None,
                source_cost=selected.get("_sourceCost") if native_plan else None,
                tool_name=str(tool_name or ""),
                command=safe_command or "",
                session_id=str(session_id or ""),
                call_id=str(call_id or ""),
                ccr_eligible=read_text or result.origin == "command_output",
                config=selected,
                source_tokens=measured,
            )
            if fold_plan and read_key:
                fold_plan["metadata"]["readKey"] = read_key
        except Exception as error:  # noqa: BLE001 - folding must never break hooks
            warn(f"fold planning failed: {type(error).__name__}")

    def _archive_source(source_text: str) -> dict:
        try:
            from memory_store import archive_output

            return archive_output(
                output=source_text,
                command=safe_command or "",
                tool_name=str(tool_name) if isinstance(tool_name, str) else "",
                session_id=str(session_id or ""),
                tool_use_id=str(call_id or ""),
                message=str(raw_message or ""),
                placeholders=placeholders,
                native_input=content if applied and not retrieve and session_id and call_id else None,
                fold_plan=fold_plan,
                segment_large_results=segment_large,
                settings=memory,
                data_dir=directory,
            )
        except Exception as error:  # noqa: BLE001 - archiving must never break hooks
            warn(f"memory archive failed: {type(error).__name__}: {str(error)[:200]}")
            return {}


    if applied:
        extra_note = privacy_note
        archived: dict = {}
        if not retrieve:
            archived = _archive_source(output)
            if archived.get("ok") and archived.get("id"):
                extra_note = _compose_message(
                    extra_note,
                    f"Архив {archived['id']}, при необходимости tokenless_expand_memory.",
                )
        final_output = output
        if fold_plan and archived.get("ok") and archived.get("id"):
            final_output = fold_plan["summary"]
            extra_note = privacy_note
        message = _compose_message(raw_message, extra_note)
        payload = adapter.response_output(data, result, final_output, message)
    elif fold_plan and replace_output and fold_source:
        archived = _archive_source(fold_source)
        if archived.get("ok") and archived.get("id"):
            message = _compose_message(raw_message, privacy_note)
            payload = adapter.response_output(data, result, fold_plan["summary"], message)
        elif replacements:
            message = _compose_message(raw_message, privacy_note)
            payload = adapter.redacted_output(data, sanitized_raw, message)
        else:
            payload = adapter.diagnostic_output(raw_message)
    elif replacements:
        message = _compose_message(raw_message, privacy_note)
        payload = adapter.redacted_output(data, sanitized_raw, message)
    else:
        if isinstance(response, dict) and response.get("disposition") == "applied":
            warn("tokenless compress returned no output. Passing through unchanged.")
        payload = adapter.diagnostic_output(raw_message)
    print(json.dumps(payload, ensure_ascii=False))


def run_hook(operation: str, adapter: ModuleType, agent_id: str) -> None:
    if operation in ("pre_tool", "pre_tool_recovery"):
        pre_tool(adapter, agent_id, recovery_only=operation == "pre_tool_recovery")
    elif operation == "post_tool":
        post_tool(adapter, agent_id)
    elif operation == "before_model":
        from schema_runtime import before_model

        before_model(adapter, agent_id)
    else:
        raise ValueError(f"Unknown hook operation: {operation}")
