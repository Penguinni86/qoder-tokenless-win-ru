"""Cheap eligibility checks shared by the hook, planner and archive."""
from __future__ import annotations

import re
from typing import Any

MAX_FOLD_SEGMENTS = 16


def fold_source_limit(settings: dict[str, Any], segment_large_results: bool) -> int:
    limit = int(settings.get("maxContentChars", 20000))
    return min(500000, limit * MAX_FOLD_SEGMENTS) if segment_large_results else limit


def is_fold_output(text: str) -> bool:
    # Upstream can prefix a stored result or a retrieved page with an ACP message tag.
    body = text.lstrip()
    if body.startswith("<acp "):
        body = re.sub(r"^<acp [^>]*>[^<]*</acp>\s*", "", body, count=1)
    return body.startswith(("[Tokenless fold ", "[acp-stored ", "[acp-retrieved ", "\U0001f4e6 [acp-stored "))
