#!/usr/bin/env python3
"""Build the distributable Qoder plugin ZIP from the repository root."""
import json
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EXCLUDE_DIRS = {
    ".git",
    ".github",
    ".qoder",
    "scripts",
    "release",
    "__pycache__",
    "node_modules",
    "__MACOSX",
}
EXCLUDE_FILES = {".gitignore", ".DS_Store", "Thumbs.db", "UPSTREAM.md"}
SKIP_SUFFIXES = {".pyc", ".pyo", ".log", ".db", ".sqlite", ".sqlite3"}
REQUIRED_ENTRIES = {
    ".qoder-plugin/plugin.json",
    ".mcp.json",
    "hooks/hooks.json",
    "mcp/server.mjs",
}


def main():
    manifest = json.loads((ROOT / ".qoder-plugin" / "plugin.json").read_text(encoding="utf-8"))
    name = manifest["name"]
    version = manifest["version"]
    release_dir = ROOT / "release"
    release_dir.mkdir(exist_ok=True)
    archive = release_dir / f"{name}-{version}.zip"

    count = 0
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for path in sorted(ROOT.rglob("*")):
            rel = path.relative_to(ROOT)
            if any(part in EXCLUDE_DIRS for part in rel.parts[:-1]):
                continue
            if not path.is_file():
                continue
            if path.name in EXCLUDE_FILES or path.suffix.lower() in SKIP_SUFFIXES:
                continue
            zf.write(path, rel.as_posix())
            count += 1

    with zipfile.ZipFile(archive) as zf:
        names = set(zf.namelist())
    missing = sorted(REQUIRED_ENTRIES - names)
    if missing:
        archive.unlink(missing_ok=True)
        raise SystemExit("missing required entries: " + ", ".join(missing))

    size_mib = archive.stat().st_size / 1048576
    print(f"built {archive.relative_to(ROOT).as_posix()} ({count} files, {size_mib:.1f} MiB)")


if __name__ == "__main__":
    main()
