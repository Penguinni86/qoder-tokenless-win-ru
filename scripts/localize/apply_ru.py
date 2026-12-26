#!/usr/bin/env python3
"""Apply all current Russian localization dictionaries to a plugin directory.

Usage:
    python -X utf8 scripts/localize/apply_ru.py <target-plugin-root> [python-exe]

The target is usually a staging copy of a fresh upstream qoder-tokenless-win
package. Existing translations are matched by original string content, so
unchanged strings are translated even if line numbers changed; residual CJK
lines reported by each tool identify new or modified strings to translate.
"""
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
DATA = HERE / "data"

JS_TARGETS = [
    ("mcp/dashboard.js", "dashboard_chunks.json", "dashboard_ru.json"),
    ("mcp/server.mjs", "server_chunks.json", "server_ru.json"),
    ("mcp/credits.mjs", "credits_chunks.json", "credits_ru.json"),
    ("mcp/install-period.mjs", "install-period_chunks.json", "install-period_ru.json"),
    ("mcp/python-runtime.mjs", "python-runtime_chunks.json", "python-runtime_ru.json"),
    ("hooks/run-hook.mjs", "run-hook_chunks.json", "run-hook_ru.json"),
    ("guard/patch.mjs", "patch_chunks.json", "patch_ru.json"),
    ("guard/qoder.mjs", "qoder_chunks.json", "qoder_ru.json"),
    ("guard/window.mjs", "window_chunks.json", "window_ru.json"),
]
REPLACE_TARGETS = [
    ("mcp/dashboard.html", "dashboard_html_ru.json"),
    ("mcp/dashboard.css", "dashboard_css_ru.json"),
]
PY_MODULES = [
    "context_budget",
    "fold",
    "hook_runtime",
    "memory_store",
    "native_context",
    "plugin_config",
    "rolling_chat",
    "session_handoff",
]


def run(cmd):
    print("> " + " ".join(str(part) for part in cmd))
    subprocess.run(cmd, check=True)


def main():
    if len(sys.argv) < 2:
        raise SystemExit("usage: apply_ru.py <target-plugin-root> [python-exe]")
    root = Path(sys.argv[1]).resolve()
    py = sys.argv[2] if len(sys.argv) > 2 else sys.executable

    for rel, chunks, tr in JS_TARGETS:
        target = root / rel
        if not target.is_file():
            print("skip missing:", rel)
            continue
        run(["node", str(HERE / "apply_generic.js"), str(target), str(DATA / chunks), str(DATA / tr)])

    for rel, mapping in REPLACE_TARGETS:
        target = root / rel
        if not target.is_file():
            print("skip missing:", rel)
            continue
        run([py, "-X", "utf8", str(HERE / "apply_replacements.py"), str(target), str(DATA / mapping)])

    for module in PY_MODULES:
        target = root / "hooks" / "shared" / f"{module}.py"
        if not target.is_file():
            print("skip missing:", target)
            continue
        run([
            py, "-X", "utf8", str(HERE / "apply_py.py"), str(target),
            str(DATA / f"py_{module}_items.json"), str(DATA / f"py_{module}_ru.json"),
        ])

    run([py, "-X", "utf8", str(HERE / "patch_session_handoff.py"), str(root)])
    run([py, "-X", "utf8", str(HERE / "patch_credits.py"), str(root)])
    print("done")


if __name__ == "__main__":
    main()
