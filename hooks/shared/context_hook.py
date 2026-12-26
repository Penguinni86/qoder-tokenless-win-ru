#!/usr/bin/env python3
"""Hook entrypoint for session, prompt, compaction and end-of-turn observations."""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from context_budget import handle_hook_event  # noqa: E402
from hook_utils import resolve_data_directory  # noqa: E402


def _log_error(error: Exception) -> None:
    try:
        import traceback

        log_dir = Path(resolve_data_directory()) / "hook-state"
        log_dir.mkdir(parents=True, exist_ok=True)
        log_path = log_dir / "hook-errors.log"
        if log_path.exists() and log_path.stat().st_size > 200_000:
            log_path.replace(log_dir / "hook-errors.log.1")
        entry = {
            "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "operation": "context",
            "error": f"{type(error).__name__}: {error}",
            "trace": traceback.format_exc(limit=6),
        }
        with log_path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(entry, ensure_ascii=False) + "\n")
    except Exception:
        pass


def main() -> None:
    if sys.platform == "win32":
        for stream in (sys.stdin, sys.stdout, sys.stderr):
            if hasattr(stream, "reconfigure"):
                try:
                    stream.reconfigure(encoding="utf-8", errors="replace")
                except (AttributeError, ValueError):
                    pass
    try:
        try:
            payload = json.load(sys.stdin)
        except (json.JSONDecodeError, EOFError, ValueError):
            payload = {}
        result = handle_hook_event(payload)
        if not isinstance(result, dict):
            result = {}
        print(json.dumps(result, ensure_ascii=False))
    except Exception as error:  # noqa: BLE001 - context hooks must always fail open
        _log_error(error)
        print("{}")


if __name__ == "__main__":
    main()
