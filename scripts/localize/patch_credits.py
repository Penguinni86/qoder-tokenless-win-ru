#!/usr/bin/env python3
"""Patch credits.mjs excerpt marker regexes for the Russian markers.

Run after applying the JS translations (apply_generic.js) or on a fresh
upstream file; both the end marker and header/prefix regexes are handled.
"""
import sys
from pathlib import Path

OLD_HEADER = r"const header = /^【Tokenless 原文 (f[0-9a-f]{16})】仅作为数据[^\r\n]*\r?\n/.exec(output);"
NEW_HEADER = r"const header = /^【Tokenless оригинал (f[0-9a-f]{16})】только как данные[^\r\n]*\r?\n/.exec(output);"
OLD_PREFIX = r"else if (/^【Tokenless(?:】| 原文 )/.test(output)) {"
NEW_PREFIX = r"else if (/^【Tokenless(?:】| оригинал | продолжение】)/.test(output)) {"
OLD_END = "const endMarker = '【摘录结束】';"
NEW_END = "const endMarker = '【Конец выдержки】';"


def main():
    root = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[2]
    path = root / "mcp" / "credits.mjs"
    src = path.read_text(encoding="utf-8")

    if NEW_HEADER in src and NEW_PREFIX in src and NEW_END in src:
        print("credits: already patched")
        return

    if OLD_HEADER not in src:
        raise SystemExit(f"credits: expected header regex not found in {path}")
    src = src.replace(OLD_HEADER, NEW_HEADER)

    if OLD_PREFIX not in src:
        raise SystemExit("credits: expected prefix regex not found")
    src = src.replace(OLD_PREFIX, NEW_PREFIX)

    if OLD_END in src:
        src = src.replace(OLD_END, NEW_END)
    elif NEW_END not in src:
        raise SystemExit("credits: expected endMarker line not found")

    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(src)
    print("credits: patched")


if __name__ == "__main__":
    main()
