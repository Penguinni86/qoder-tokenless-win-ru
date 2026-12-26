"""Bootstrap historical hook commands; reusable runtime code is host-independent."""

import importlib.util
import json
import sys
import time
from pathlib import Path

# Extensions carry a compact adapter tree; full installations use siblings.
_here = Path(__file__).resolve().parent
_adapter_root = _here / "adapters"
if not _adapter_root.is_dir():
    _adapter_root = _here.parent.parent
sys.path.insert(0, str(_adapter_root))

from hook_runtime import run_hook
from hook_utils import resolve_data_directory, skip, warn


def _log_hook_error(operation: str, error: Exception) -> None:
    try:
        import traceback

        log_dir = Path(resolve_data_directory()) / "hook-state"
        log_dir.mkdir(parents=True, exist_ok=True)
        log_path = log_dir / "hook-errors.log"
        if log_path.exists() and log_path.stat().st_size > 200_000:
            log_path.replace(log_dir / "hook-errors.log.1")
        entry = {
            "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "operation": operation,
            "error": f"{type(error).__name__}: {error}",
            "trace": traceback.format_exc(limit=8),
        }
        with log_path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(entry, ensure_ascii=False) + "\n")
    except Exception:
        pass


def main(operation: str) -> None:
    if sys.platform == "win32":
        for stream in (sys.stdin, sys.stdout, sys.stderr):
            if hasattr(stream, "reconfigure"):
                stream.reconfigure(encoding="utf-8")
    try:
        # Only detached plugins place shared hooks under <plugin>/hooks/shared.
        # An extension's <extension>/hooks must never probe its parent's adapter.
        if _here.name == "shared" and _here.parent.name == "hooks":
            spec = importlib.util.spec_from_file_location(
                "tokenless_local_adapter", _here.parent.parent / "hook_adapter.py"
            )
            adapter = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(adapter)
            agent_id = adapter.AGENT_ID
        else:
            from hook_dispatch import load_adapter, resolve_agent_id

            agent_id = resolve_agent_id()
            adapter = load_adapter(agent_id)
    except (FileNotFoundError, ImportError) as error:
        warn(f"Hook adapter unavailable: {error}. Passing through unchanged.")
        skip()
    try:
        run_hook(operation, adapter, agent_id)
    except Exception as error:  # noqa: BLE001 - hooks must always fail open
        _log_hook_error(operation, error)
        try:
            sys.stderr.write(f"[tokenless] hook {operation} failed open: {type(error).__name__}: {error}\n")
        except Exception:
            pass
        print("{}")
