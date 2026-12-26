#!/usr/bin/env python3
"""Apply exact text replacements from a JSON mapping to a UTF-8 file."""
import json
import re
import sys
from pathlib import Path

CJK = re.compile(r"[\u4e00-\u9fff]")


def main():
    if len(sys.argv) != 3:
        raise SystemExit("usage: apply_replacements.py <file> <mapping.json>")
    target = Path(sys.argv[1])
    mapping = json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))
    src = target.read_text(encoding="utf-8")
    replaced = {}
    for old, new in mapping.items():
        count = src.count(old)
        if count:
            src = src.replace(old, new)
            replaced[old] = count
    with open(target, "w", encoding="utf-8", newline="") as f:
        f.write(src)
    missing = [k for k in mapping if k not in replaced]
    residual = [i for i, line in enumerate(src.splitlines(), 1) if CJK.search(line)]
    print(
        f"{target}: keys={len(mapping)} replaced={len(replaced)} "
        f"not_found={len(missing)} residual_cjk_lines={len(residual)}"
    )
    for key in missing:
        print("  not found:", repr(key))
    for line_no in residual[:20]:
        print("  residual line:", line_no)


if __name__ == "__main__":
    main()
