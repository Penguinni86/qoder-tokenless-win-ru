"""Detached Qoder Desktop hook adapter delegating core protocol to upstream."""

from __future__ import annotations

import json
import os
import re
import shlex
import sys
from pathlib import Path

_SHARED_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "hooks", "shared")
if _SHARED_DIR not in sys.path:
    sys.path.insert(0, _SHARED_DIR)

import hook_utils
import upstream_qoder_adapter as _upstream
from hook_utils import SHELL_TOOLS, _bare_retrieve_hash, resolve_data_directory

AGENT_ID = "qoder-cli"

_PRIVATE_RECOVERY: dict[str, str] | None = None
_PRIVATE_RECOVERY_RESOLVED = False
_RECOVERY_CONTEXT: tuple[str, dict, str | None] | None = None
_SHELL_RECOVERY = False


def _is_executable(path: Path) -> bool:
    return path.is_file() and (os.name == "nt" or os.access(path, os.X_OK))


def _prepare_qoder_recovery(
    plugin_root: str, payload: dict, data_dir: str | None = None
) -> dict[str, str] | None:
    """Validate bundled binary and hooks layout for isolated retrieve execution."""
    if sys.platform not in ("darwin", "win32") or not os.path.isabs(plugin_root):
        return None
    root = Path(plugin_root)
    binary = root / "bin" / ("tokenless.exe" if sys.platform == "win32" else "tokenless")
    if not _is_executable(binary):
        return None
    required = (
        root / "hooks" / "run-hook.sh",
        root / "hooks" / "shared" / "rewrite_hook.py",
        root / "hooks" / "shared" / "upstream_qoder_adapter.py",
    )
    if not all(path.is_file() and os.access(path, os.R_OK) for path in required):
        return None
    session_id = payload.get("session_id")
    call_id = _upstream.tool_call_id(payload)
    if not isinstance(session_id, str) or not session_id or not call_id:
        return None
    try:
        resolved_data_dir = data_dir if data_dir is not None else resolve_data_directory()
        hooks = json.loads((root / "hooks" / "hooks.json").read_text(encoding="utf-8"))[
            "hooks"
        ]["PreToolUse"]
        bash_covered = any(
            re.fullmatch(group.get("matcher", ".*"), "Bash")
            and any(
                hook.get("type") == "command"
                and "rewrite_hook.py" in (hook.get("args") or shlex.split(hook.get("command", "")))
                for hook in group.get("hooks", [])
            )
            for group in hooks
        )
        if not bash_covered:
            return None
    except (OSError, ValueError, RuntimeError, KeyError, TypeError, AttributeError, re.error):
        return None

    return {
        "binary": binary.as_posix(),
        "TOKENLESS_AGENT_ID": AGENT_ID,
        "TOKENLESS_SESSION_ID": session_id,
        "TOKENLESS_TOOL_USE_ID": call_id,
        "TOKENLESS_DATA_DIR": resolved_data_dir,
        "TOKENLESS_STASH_DB": os.environ.get("TOKENLESS_STASH_DB", ""),
        "DSH_TOKENLESS_STASH_DB": os.environ.get("DSH_TOKENLESS_STASH_DB", ""),
    }


def _get_private_recovery() -> dict[str, str] | None:
    global _PRIVATE_RECOVERY, _PRIVATE_RECOVERY_RESOLVED
    if not _PRIVATE_RECOVERY_RESOLVED:
        _PRIVATE_RECOVERY_RESOLVED = True
        if _RECOVERY_CONTEXT is not None:
            plugin_root, payload, data_dir = _RECOVERY_CONTEXT
            _PRIVATE_RECOVERY = _prepare_qoder_recovery(plugin_root, payload, data_dir)
    return _PRIVATE_RECOVERY


def _qoder_retrieve_command(key: str) -> str | None:
    runtime = _get_private_recovery()
    if runtime is None:
        return None
    arguments = ["/usr/bin/env"]
    for name in (
        "TOKENLESS_AGENT_ID",
        "TOKENLESS_SESSION_ID",
        "TOKENLESS_TOOL_USE_ID",
        "TOKENLESS_DATA_DIR",
        "TOKENLESS_STASH_DB",
        "DSH_TOKENLESS_STASH_DB",
    ):
        arguments.append(f"{name}={runtime[name]}")
    arguments.extend((runtime["binary"], "retrieve", key))
    return " ".join(shlex.quote(argument) for argument in arguments)


def _rewrite_qoder_retrieve(tool_name: str, arguments: object) -> dict | None:
    """Anchor bare `tokenless retrieve <key>` calls to the bundled plugin binary."""
    if tool_name not in SHELL_TOOLS or not isinstance(arguments, dict):
        return None
    command = arguments.get("command")
    if not isinstance(command, str):
        return None
    key = _bare_retrieve_hash(command)
    if key is None:
        return None
    rewritten = _qoder_retrieve_command(key)
    return {**arguments, "command": rewritten} if rewritten is not None else None


def recovery_available() -> bool:
    return _SHELL_RECOVERY or _get_private_recovery() is not None


def post_tool_replacement_capability() -> str:
    return "full_retrievable" if recovery_available() else "lossless_only"


def is_retrieve_result(tool_name: str, arguments: object) -> bool:
    """Recognize local retrieve invocations so their output is not re-compressed."""
    if not isinstance(tool_name, str):
        return False
    if _upstream.is_retrieve_result(tool_name, arguments):
        return True
    if tool_name not in SHELL_TOOLS or not isinstance(arguments, dict):
        return False
    command = arguments.get("command")
    if not isinstance(command, str) or not command.startswith("/usr/bin/env "):
        return False
    if _get_private_recovery() is None:
        return False
    try:
        parts = shlex.split(command)
    except ValueError:
        return False
    if not parts or not re.fullmatch(r"[0-9a-f]{24}", parts[-1]):
        return False
    return command == _qoder_retrieve_command(parts[-1])


def prepare_input(data: dict) -> dict:
    """Configure private bin PATH, isolated hook state dir, and recovery bridge."""
    global _PRIVATE_RECOVERY, _PRIVATE_RECOVERY_RESOLVED, _RECOVERY_CONTEXT, _SHELL_RECOVERY

    _PRIVATE_RECOVERY = None
    _PRIVATE_RECOVERY_RESOLVED = False
    _RECOVERY_CONTEXT = None

    plugin_root = os.environ.get("QODER_PLUGIN_ROOT") or os.path.dirname(
        os.path.abspath(__file__)
    )
    private_bin = os.path.join(plugin_root, "bin")
    has_private_bin = os.path.isabs(plugin_root) and os.path.isdir(private_bin)

    _SHELL_RECOVERY = (not has_private_bin) and _upstream.recovery_available()
    if has_private_bin:
        current_path = os.environ.get("PATH", "")
        path_parts = current_path.split(os.pathsep) if current_path else []
        if not path_parts or path_parts[0] != private_bin:
            os.environ["PATH"] = (
                private_bin + os.pathsep + current_path if current_path else private_bin
            )
            hook_utils._resolved_cache.clear()

    data_dir: str | None = None
    try:
        data_dir = resolve_data_directory()
        hook_utils._OPTIMIZATION_STATE_DIR = os.path.join(data_dir, "hook-state")
    except (OSError, ValueError, RuntimeError):
        pass

    prepared = _upstream.prepare_input(data)
    _RECOVERY_CONTEXT = (plugin_root, prepared, data_dir)
    return prepared


def pre_tool_input(data: dict) -> tuple[str, dict | None]:
    tool_name, recovery_input = _upstream.pre_tool_input(data)
    if not isinstance(tool_name, str):
        tool_name = ""
    if recovery_input is not None:
        return tool_name, recovery_input
    return tool_name, _rewrite_qoder_retrieve(tool_name, data.get("tool_input", {}))


def response(data: dict):
    if "tool_name" in data and not isinstance(data["tool_name"], str):
        data = {**data, "tool_name": "unknown"}
    return _upstream.response(data)


def __getattr__(name: str):
    return getattr(_upstream, name)


def __dir__() -> list[str]:
    return sorted(set(globals()) | set(dir(_upstream)))
