#!/usr/bin/env python3
"""Static validation for the Qoder plugin source tree."""
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SKIP_DIRS = {"node_modules", "vendor", "__pycache__", ".git", ".github", "release", "scripts"}
REQUIRED = [".qoder-plugin/plugin.json", ".mcp.json", "hooks/hooks.json", "mcp/server.mjs"]


def main():
    errors = []

    for rel in REQUIRED:
        if not (ROOT / rel).is_file():
            errors.append(f"missing required file: {rel}")

    manifest_path = ROOT / ".qoder-plugin" / "plugin.json"
    manifest = {}
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        for key in ("name", "displayName", "version", "description", "author", "keywords"):
            if not manifest.get(key):
                errors.append(f"manifest missing field: {key}")
        if manifest.get("name") != ROOT.name:
            errors.append(f"manifest name {manifest.get('name')!r} != directory {ROOT.name!r}")
    except Exception as exc:
        errors.append(f"manifest parse error: {exc}")

    for path in ROOT.rglob("*.json"):
        if any(part in SKIP_DIRS for part in path.relative_to(ROOT).parts[:-1]):
            continue
        try:
            json.loads(path.read_text(encoding="utf-8"))
        except Exception as exc:
            errors.append(f"json parse error {path.relative_to(ROOT)}: {exc}")

    try:
        mcp = json.loads((ROOT / ".mcp.json").read_text(encoding="utf-8"))
        for cfg in mcp.get("mcpServers", {}).values():
            for arg in cfg.get("args", []):
                if isinstance(arg, str) and arg.startswith("${QODER_PLUGIN_ROOT}/"):
                    rel = arg.split("}", 1)[1].lstrip("/")
                    if not (ROOT / rel).is_file():
                        errors.append(f"mcp arg target missing: {rel}")
    except Exception as exc:
        errors.append(f"mcp parse error: {exc}")

    py_count = 0
    for path in ROOT.rglob("*.py"):
        if "__pycache__" in path.parts:
            continue
        py_count += 1
        try:
            compile(path.read_text(encoding="utf-8"), str(path), "exec")
        except Exception as exc:
            errors.append(f"python compile error {path.relative_to(ROOT)}: {exc}")

    js_count = 0
    node = shutil.which("node")
    for path in sorted(ROOT.rglob("*")):
        if not path.is_file() or path.suffix.lower() not in (".js", ".mjs"):
            continue
        if any(part in {"node_modules", "vendor"} for part in path.relative_to(ROOT).parts[:-1]):
            continue
        js_count += 1
        if node:
            proc = subprocess.run([node, "--check", str(path)], capture_output=True, text=True)
            if proc.returncode != 0:
                errors.append(f"js syntax error {path.relative_to(ROOT)}: {proc.stderr.strip()[:200]}")

    junk = [
        p.relative_to(ROOT).as_posix()
        for p in ROOT.rglob("*")
        if p.is_file() and (p.suffix in {".pyc", ".db", ".sqlite", ".log"} or p.name in {".DS_Store", "statistics-origin.json"})
    ]
    if junk:
        errors.append("unexpected local state: " + ", ".join(junk[:10]))

    if errors:
        for err in errors:
            print("ERROR:", err)
        sys.exit(1)

    print(f"manifest ok: {manifest.get('name')} {manifest.get('version')}")
    print(f"checked {py_count} python files, {js_count} js files" + ("" if node else " (node not found; JS syntax skipped)"))
    print("validation passed")


if __name__ == "__main__":
    main()
