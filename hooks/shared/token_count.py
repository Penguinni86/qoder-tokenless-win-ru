"""Offline text cost proxy shared with mcp/tokens.mjs. Never a host receipt.

The Windows launcher uses Python -S: no regex extension, downloads, model calls,
or optional site packages. Treat special-token-looking tool output as plain data.
"""
from __future__ import annotations

import hashlib
import heapq
import re
import sys
import unicodedata
from functools import lru_cache
from pathlib import Path

VOCAB = Path(__file__).resolve().parents[2] / 'mcp' / 'o200k.bin'
SHA256 = '59e4fa4efef0f94f47315ffc52e3ee0e6d5bce817b97fc53f49fd544b82f3372'
CHUNK = 4096  # bound heap space even for a single giant run of letters
_CJK = re.compile(r'[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]')


INDEX = VOCAB.with_suffix('.idx')
INDEX_SHA256 = '3268bdd754e14c90dbf47ef016478bac1c4f0dc5aa8313b6c63f1f88d8aa2aeb'


class _IndexedRanks:
    """Offsets have the same strict order as ranks; BPE only compares them."""

    def __init__(self, data: bytes, index: bytes):
        from zlib import crc32

        self._hash = crc32
        self._data = data
        self._slots = memoryview(index).cast('I')
        self._mask = len(self._slots) - 1

    def get(self, piece: bytes) -> int | None:
        length = len(piece)
        if length > 128:
            return None
        i = self._hash(piece) & self._mask
        while item := self._slots[i]:
            # CRC chooses the initial slot only. Resolve collisions by comparing
            # both length and bytes against the verified packed vocabulary.
            if (item & 255) == length and self._data.startswith(piece, item >> 8):
                return item >> 8
            i = (i + 1) & self._mask
        return None


@lru_cache(maxsize=1)
def _ranks() -> dict[bytes, int] | _IndexedRanks | None:
    try:
        data = VOCAB.read_bytes()
    except OSError:
        return None
    if hashlib.sha256(data).hexdigest() != SHA256:
        return None
    # Missing or damaged acceleration data must never change the estimator.
    if sys.byteorder == 'little':
        try:
            with INDEX.open('rb') as stream:
                index = stream.read((1 << 21) + 1)
            if hashlib.sha256(index).hexdigest() == INDEX_SHA256:
                return _IndexedRanks(data, index)
        except (OSError, ImportError):
            pass
    return {key: i for i, key in enumerate(data.split(b'\xff'))}


def counter_name() -> str:
    return 'o200k-v1' if _ranks() is not None else 'legacy-v1'


# stdlib re has no Unicode property escapes. Classify a shadow string of
# identical codepoint length, then slice the original (never normalize it).
# Ω = uncased letter, µ = combining mark; both belong to both case classes.
class _Classes(dict):
    def __missing__(self, cp: int) -> str:
        c = chr(cp)
        cat = unicodedata.category(c)
        if cp < 128 and not 28 <= cp <= 31:
            value = c
        elif cat in ('Lu', 'Lt'):
            value = 'A'
        elif cat == 'Ll':
            value = 's' if c == 'ſ' else 'a'
        elif cat.startswith('L'):
            value = 'Ω'
        elif cat.startswith('M'):
            value = 'µ'
        elif cat.startswith('N'):
            value = '0'
        elif cat.startswith('Z') or cp == 133:
            value = '\t'
        else:
            value = '!'
        if len(self) < 8192:
            self[cp] = value
        return value


_CLASSES = _Classes()
_PIECES = re.compile(
    r"[^\r\nA-Za-zΩ0-9]?(?:[A-ZΩµ]*[a-zΩµ]+|[A-ZΩµ]+[a-zΩµ]*)(?:'(?ai:s|d|m|t|ll|ve|re))?"
    r"|[0-9]{1,3}| ?[^\sA-Za-zΩ0-9]+[\r\n/]*|\s*[\r\n]+|\s+(?!\S)|\s+"
)


def _merge_count(piece: bytes, ranks: dict[bytes, int] | _IndexedRanks) -> int:
    n = len(piece)
    if n == 1 or ranks.get(piece) is not None:
        return 1
    # A pair is identified by its byte range. Only neighbors of a successful
    # merge change; obsolete heap entries are skipped. Ties go left to right.
    right = list(range(1, n + 1))
    left = list(range(-1, n - 1))
    heap = []

    def offer(i: int) -> None:
        if i < 0 or right[i] == n:
            return
        end = right[right[i]]
        rank = ranks.get(piece[i:end])
        if rank is not None:
            heapq.heappush(heap, (rank, i, end))

    for i in range(n - 1):
        offer(i)
    count = n
    while heap:
        _, i, end = heapq.heappop(heap)
        mid = right[i]
        if mid == n or right[mid] != end:
            continue
        right[i], right[mid] = end, n
        if end < n:
            left[end] = i
        count -= 1
        offer(left[i])
        offer(i)
    return count


def count_tokens(text: str) -> int:
    if not text:
        return 0
    ranks = _ranks()
    if ranks is None:
        cjk = len(_CJK.findall(text))
        units = len(text.encode('utf-16-le', 'surrogatepass')) // 2
        return cjk + (units - cjk + 3) // 4
    shadow = text.translate(_CLASSES) if not text.isascii() or re.search(r'[\x1c-\x1f]', text) else text
    cache: dict[bytes, int] = {}  # never retain tool text between calls
    total = 0
    for match in _PIECES.finditer(shadow):
        raw = text[match.start():match.end()].encode('utf-8', 'replace')
        for start in range(0, len(raw), CHUNK):
            part = raw[start:start + CHUNK]
            size = cache.get(part)
            if size is None:
                size = _merge_count(part, ranks)
                if len(cache) < 2048:
                    cache[part] = size
            total += size
    return total
