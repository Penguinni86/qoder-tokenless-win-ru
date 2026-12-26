#!/usr/bin/env python3
"""Patch session_handoff.py continuation triggers for the Russian UI.

Run after applying the Python translations (apply_py.py) or on a fresh
upstream file; the regex anchors are language-independent.
"""
import re
import sys
from pathlib import Path

OLD_REQUEST = 'REQUEST = re.compile(r"(?:接续上次|接续会话[ \\t]+([\\w.-]{1,128}))(?=$|[\\s：:，,。])")'
NEW_REQUEST = (
    'REQUEST = re.compile(r"(?:接续上次|接续会话[ \\t]+([\\w.-]{1,128})'
    '|(?i:продолжить прошлую)(?=$|[\\r\\n：:，,。.!?])'
    '|(?i:продолжить сессию)[ \\t]+([\\w.-]{1,128}))(?=$|[\\s：:，,。.!?])")'
)
OLD_LSTRIP = 'value = REQUEST.sub("", value, count=1).lstrip(" ：:,，\\n") or value'
NEW_LSTRIP = 'value = REQUEST.sub("", value, count=1).lstrip(" ：:,，\\n.!?") or value'
NEW_GROUP = 'requested = match.group(1) or match.group(2)'


def main():
    root = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[2]
    path = root / "hooks" / "shared" / "session_handoff.py"
    src = path.read_text(encoding="utf-8")

    if NEW_REQUEST in src and NEW_LSTRIP in src and NEW_GROUP in src:
        print("session_handoff: already patched")
        return

    if OLD_REQUEST not in src:
        raise SystemExit(f"session_handoff: expected REQUEST line not found in {path}")
    src = src.replace(OLD_REQUEST, NEW_REQUEST)

    if OLD_LSTRIP in src:
        src = src.replace(OLD_LSTRIP, NEW_LSTRIP)
    elif NEW_LSTRIP not in src:
        raise SystemExit("session_handoff: expected lstrip line not found")

    pattern = re.compile(r"(?m)^(\s*)requested = match\.group\(1\)\s*$")
    src, count = pattern.subn(r"\1" + NEW_GROUP, src)
    if count != 1:
        raise SystemExit(f"session_handoff: expected one requested group line, found {count}")

    compile(src, str(path), "exec")
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(src)
    print("session_handoff: patched")


if __name__ == "__main__":
    main()
