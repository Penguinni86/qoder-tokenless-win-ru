"""qoder hook protocol: host inputs, capabilities and output envelopes."""

from __future__ import annotations

import json
from pathlib import Path

from hook_utils import (
    SHELL_TOOLS,
    is_skill_file,
    is_tokenless_retrieve_command,
    tokenless_retrieve_command_available,
    warn,
)
from result_utils import (
    ToolResult,
    content_origin,
    process_result,
    result_status,
    select_text_field,
    extract_exit_code,
)

recovery_available = tokenless_retrieve_command_available
is_retrieve_result = is_tokenless_retrieve_command
schema_input = None  # This host has no BeforeModel schema replacement contract.


def post_tool_replacement_capability() -> str:
    return "full_retrievable" if recovery_available() else "lossless_only"


def prepare_input(data: dict) -> dict:
    return data


def tool_call_id(data: dict) -> str:
    return data.get("tool_use_id") or data.get("toolCallId", "")


def pre_tool_input(data: dict) -> tuple[str, dict | None]:
    return data.get("tool_name", ""), None


def pre_tool_output(arguments: dict) -> dict:
    return {
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "tool_input": {"command": arguments["command"]},
            "updatedInput": arguments,
        }
    }


def diagnostic_output(message: str) -> dict:
    if not message:
        return {}
    return {
        "suppressOutput": True,
        "hookSpecificOutput": {
            "hookEventName": "PostToolUse",
            "additionalContext": message,
        },
    }


def _read_text(tool: str, raw: object) -> str | None:
    """Accept only native text results. Binary and unfamiliar envelopes stay intact."""
    if isinstance(raw, str):
        text = raw
    elif not isinstance(raw, dict) or raw.get("error") or raw.get("is_error"):
        return None
    elif tool == "Read" and raw.get("type") == "text" and isinstance(raw.get("file"), dict):
        text = raw["file"].get("content")
    elif tool == "Grep" and raw.get("mode") == "content":
        text = raw.get("content")
    else:
        return None
    if not isinstance(text, str) or "\0" in text or is_skill_file(text.lstrip("\ufeff \r\n\t")):
        return None
    return text


def response(data: dict) -> ToolResult:
    tool = data.get("tool_name", "unknown")
    raw = data.get("tool_response", "")
    value = raw
    envelope = value
    minimum = 200
    can_replace = True
    if tool == "Bash" and isinstance(envelope, dict):
        # The native renderer consumes stdout, so no other field is replaceable.
        stdout = envelope.get("stdout")
        field = ("stdout", stdout) if isinstance(stdout, str) else None
        can_replace = field is not None
    else:
        field = (
            select_text_field(envelope, ("stdout", "stderr"), minimum)
            if tool in SHELL_TOOLS
            else None
        )
    arguments = data.get("tool_input", {})
    origin = content_origin(tool)
    command = (
        arguments.get("command")
        if origin == "command_output" and isinstance(arguments, dict)
        else None
    )
    status = result_status(
        data.get("status", ""),
        data.get("is_error") is True
        or (isinstance(raw, dict) and raw.get("isError") is True),
        process_result(value) if tool in SHELL_TOOLS else None,
    )
    if tool in ("Read", "Grep") and status == "success" and not is_mcp(data):
        text = _read_text(tool, raw)
        if text is not None:
            return ToolResult(text, envelope, None, "file_content", None, status, True, True, text_slot=True)
    return ToolResult(
        value,
        envelope,
        field,
        origin,
        command,
        status,
        can_replace,
        field is not None or not isinstance(raw, (dict, list)),
    )


def is_mcp(data: dict) -> bool:
    tool = data.get("tool_name", "")
    return isinstance(data.get("mcp_context"), dict) or tool == "mcp_call" or str(tool).startswith("mcp__")


def bypass_compression(data: dict) -> bool:
    raw = data.get("tool_response")
    if isinstance(raw, str) and is_skill_file(raw):
        return True
    if is_mcp(data) and isinstance(raw, (list, dict)):
        return True
    context = data.get("mcp_context")
    tool = data.get("tool_name", "")
    if isinstance(context, dict):
        tool = context.get("tool_name") or context.get("toolName") or context.get("tool") or tool
    # Desktop may expose only the dispatcher and its nested MCP tool name.
    if tool == "mcp_call" and isinstance(data.get("tool_input"), dict):
        tool = data["tool_input"].get("toolName", tool)
    name = str(tool).lower().split("__")[-1]
    return name.startswith("tokenless_") or name == "acp_retrieve"


def _post_output(data: dict, specific: dict) -> dict:
    result = {"suppressOutput": True, "hookSpecificOutput": specific}
    # IDE sends a string and declares updatedToolOutput at the root. Retain
    # the nested event for compatible runtimes and for additionalContext.
    transcript = Path(str(data.get("transcript_path") or ""))
    if isinstance(specific.get("updatedToolOutput"), str) and (
        transcript.parent.name.lower() == "transcript" or isinstance(data.get("extra"), dict)
    ):
        result["updatedToolOutput"] = specific["updatedToolOutput"]
    return result


def redacted_output(data: dict, sanitized: object, message: str) -> dict:
    key = "updatedToolOutput"
    if is_mcp(data) and isinstance(sanitized, (dict, list)):
        key = "updatedMCPToolOutput"
    elif data.get("tool_name") != "Bash" and isinstance(sanitized, (dict, list)):
        sanitized = json.dumps(sanitized, separators=(",", ":"), ensure_ascii=False)
    specific = {"hookEventName": "PostToolUse", key: sanitized}
    if message:
        specific["additionalContext"] = message
    return _post_output(data, specific)


def withheld_output(data: dict, message: str) -> dict:
    # On failure no part of the original envelope can be trusted as sanitized.
    raw = data.get("tool_response")
    if data.get("tool_name") == "Bash" and isinstance(raw, dict):
        result = {"stdout": message, "stderr": ""}
        code = extract_exit_code(raw, data)
        if code is not None:
            result["exit_code" if "exit_code" in raw else "exitCode"] = code
        return redacted_output(data, result, message)
    return redacted_output(data, message, message)


def response_output(data: dict, result: ToolResult, output: str, message: str) -> dict:
    if not result.replace_output:
        warn("tokenless compress returned an applied result for non-replaceable Qoder output.")
        return diagnostic_output(message)
    updated = result.replacement(output)
    if updated is None:
        warn("tokenless compress returned non-JSON for a structured slot.")
        return diagnostic_output(message)
    # Native Bash renders stdout from an object; other shapes need text.
    if not isinstance(updated, str) and not (
        data.get("tool_name") == "Bash"
        and result.field is not None
        and result.field[0] == "stdout"
    ):
        updated = (
            json.dumps(updated, separators=(",", ":"), ensure_ascii=False)
            if result.field is not None
            else output
        )
    specific = {"hookEventName": "PostToolUse", "updatedToolOutput": updated}
    if message:
        specific["additionalContext"] = message
    return _post_output(data, specific)
