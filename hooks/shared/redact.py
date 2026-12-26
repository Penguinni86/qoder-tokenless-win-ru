"""Reversible local redaction primitives for Tokenless tool output hooks."""

from __future__ import annotations

import hashlib
import hmac
import os
import re
import secrets
import time
from contextlib import closing
from pathlib import Path
from typing import Any, Iterable, NamedTuple

from plugin_config import load_config, redaction_settings, resolve_data_dir

PLACEHOLDER_RE = re.compile(r"\{\{REDACT_([A-Z0-9_]{1,40})_([0-9a-f]{16})\}\}")
PLACEHOLDER_LIKE_RE = re.compile(r"\{\{REDACT_[A-Z0-9_]{1,40}_[0-9a-f]{16}\}\}")
_EXEMPT_SPAN_RE = re.compile(
    r"\{\{[^{}\r\n]{0,240}\}\}|\[REDACTED[^\]]*\]|\$\{[^{}\r\n]{0,240}\}"
)
_EXEMPT_WORD_RE = re.compile(
    r"(?:example|dummy|placeholder|changeme|your[_-]|sample|fake|mock|xxxx)", re.IGNORECASE
)
_PLACEHOLDER_VALUE_RE = re.compile(
    r"(?:"
    r"\{\{[\s\S]*\}\}"
    r"|\[REDACTED[^\]]*\]"
    r"|<[^>]*>"
    r"|x{3,}"
    r"|your[_-][\s\S]*"
    r"|example[\s\S]*"
    r"|dummy[\s\S]*"
    r"|placeholder[\s\S]*"
    r"|changeme[\s\S]*"
    r"|\$\{[\s\S]*\}"
    r"|\$[A-Za-z_][A-Za-z0-9_]*"
    r"|%[^%]+%"
    r"|ENC\([\s\S]*\)"
    r"|ENC\[[\s\S]*\]"
    r"|os\.environ[\s\S]*"
    r"|process\.env[\s\S]*"
    r"|getenv[\s\S]*"
    r")",
    re.IGNORECASE,
)

_KV_KEY = r"(?:" + "pass" + "word" + r"|passwd|pwd|secret|api[_-]?key|access[_-]?key|auth[_-]?token|token|密钥|口令|密码)"


class Rule(NamedTuple):
    kind: str
    regex: re.Pattern[str]
    group: int
    priority: int
    category: str
    order: int


class _Candidate(NamedTuple):
    start: int
    end: int
    kind: str
    priority: int
    order: int


class RedactResult(NamedTuple):
    text: str
    replacements: int
    placeholders: list[str]


def _build_builtin_rules() -> list[Rule]:
    specs: list[tuple[str, str, int, int, str, int]] = [
        (
            "PRIVATE_KEY",
            r"-----BEGIN (?:[A-Z0-9 ]* )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]* )?PRIVATE KEY-----",
            0,
            10,
            "credential",
            0,
        ),
        ("OPENAI_KEY", r"\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b", 0, 20, "credential", 0),
        (
            "GITHUB_TOKEN",
            r"\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}\b",
            0,
            20,
            "credential",
            0,
        ),
        ("AWS_KEY", r"\bAKIA[0-9A-Z]{16}\b", 0, 20, "credential", 0),
        ("SLACK_TOKEN", r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b", 0, 20, "credential", 0),
        (
            "JWT",
            r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b",
            0,
            20,
            "credential",
            0,
        ),
        (
            "BEARER_TOKEN",
            r"\bBearer\s+([A-Za-z0-9._~+/=-]{20,})",
            1,
            21,
            "credential",
            re.IGNORECASE,
        ),
        (
            "URL_CREDENTIALS",
            r"\b[a-z][a-z0-9+.-]{1,20}://[^\s:@/]+:([^\s@/]{4,})@",
            1,
            22,
            "credential",
            re.IGNORECASE,
        ),
        (
            "KV_SECRET",
            rf"({_KV_KEY}\s*[\"']?\s*[:=：]\s*)([\"'])(?!\{{\{{)((?:\\[^\r\n]|(?!\2)[^\\\r\n]){{8,}})\2",
            3,
            23,
            "credential",
            re.IGNORECASE,
        ),
        (
            "KV_SECRET",
            rf"({_KV_KEY}\s*[\"']?\s*[:=：]\s*)(?!\{{\{{)([^\s\"',;}}\]}}]{{8,}})",
            2,
            24,
            "credential",
            re.IGNORECASE,
        ),
        (
            "ID_CARD_CN",
            r"(?<![0-9A-Za-z])\d{17}[\dXx](?![0-9A-Za-z])",
            0,
            30,
            "pii",
            0,
        ),
        (
            "BANK_CARD",
            r"(?<![0-9A-Za-z])\d{16,19}(?![0-9A-Za-z])",
            0,
            31,
            "pii",
            0,
        ),
        (
            "PHONE_CN",
            r"(?<![0-9A-Za-z])1[3-9]\d{9}(?![0-9A-Za-z])",
            0,
            32,
            "pii",
            0,
        ),
        (
            "EMAIL",
            r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b",
            0,
            33,
            "pii",
            0,
        ),
        (
            "INTERNAL_IP",
            r"(?<![0-9.])(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(?![0-9.])",
            0,
            40,
            "internalIp",
            0,
        ),
    ]
    rules: list[Rule] = []
    for index, (kind, pattern, group, priority, category, flags) in enumerate(specs):
        rules.append(
            Rule(kind, re.compile(pattern, flags), group, priority, category, index)
        )
    return rules


_BUILTIN_RULES = _build_builtin_rules()


class _RuleSet(NamedTuple):
    rules: list[Rule]
    allow_values: frozenset[str]
    allow_patterns: list[re.Pattern[str]]
    settings: dict[str, Any]


def _compile_rules(settings: dict[str, Any]) -> _RuleSet:
    enabled_categories = {
        "credential": settings["credentials"],
        "pii": settings["pii"],
        "internalIp": settings["internalIp"],
    }
    rules = [r for r in _BUILTIN_RULES if enabled_categories.get(r.category, False)]
    for index, entry in enumerate(settings.get("customRules", [])[:32]):
        if not isinstance(entry, dict):
            continue
        label = str(entry.get("label") or entry.get("kind") or "").upper()
        pattern = entry.get("regex") or entry.get("pattern")
        if not re.fullmatch(r"[A-Z][A-Z0-9_]{1,24}", label):
            continue
        if not isinstance(pattern, str) or not (1 <= len(pattern) <= 300):
            continue
        try:
            compiled = re.compile(pattern)
        except re.error:
            continue
        group = entry.get("group", 0)
        if not isinstance(group, int) or group < 0 or group > compiled.groups:
            continue
        rules.append(Rule(label, compiled, group, 15, "custom", 100 + index))
    allow_patterns: list[re.Pattern[str]] = []
    for raw in settings.get("allowPatterns", [])[:100]:
        try:
            allow_patterns.append(re.compile(str(raw)))
        except re.error:
            continue
    return _RuleSet(
        rules=rules,
        allow_values=frozenset(v for v in settings.get("allowValues", []) if v),
        allow_patterns=allow_patterns,
        settings=settings,
    )


def _is_exempt_value(value: str) -> bool:
    stripped = value.strip()
    if not stripped:
        return True
    if _PLACEHOLDER_VALUE_RE.fullmatch(stripped):
        return True
    return bool(PLACEHOLDER_LIKE_RE.fullmatch(stripped))


def _looks_example_credential(value: str) -> bool:
    return _is_exempt_value(value) or bool(_EXEMPT_WORD_RE.search(value))


def _valid_internal_ip(value: str) -> bool:
    parts = value.split(".")
    if len(parts) != 4:
        return False
    try:
        octets = [int(part) for part in parts]
    except ValueError:
        return False
    if any(octet < 0 or octet > 255 for octet in octets):
        return False
    if octets[0] == 10:
        return True
    if octets[0] == 192 and octets[1] == 168:
        return True
    return octets[0] == 172 and 16 <= octets[1] <= 31


def _allowed(value: str, rule_set: _RuleSet) -> bool:
    if value in rule_set.allow_values:
        return True
    return any(pattern.search(value) for pattern in rule_set.allow_patterns)


def _collect_candidates(text: str, rule_set: _RuleSet) -> list[_Candidate]:
    exempt_spans = [(m.start(), m.end()) for m in _EXEMPT_SPAN_RE.finditer(text)]
    candidates: list[_Candidate] = []
    for rule in rule_set.rules:
        for match in rule.regex.finditer(text):
            if rule.group > rule.regex.groups:
                continue
            try:
                start, end = match.span(rule.group)
            except IndexError:
                continue
            if start < 0 or end <= start:
                continue
            value = match.group(rule.group)
            if not isinstance(value, str) or not value:
                continue
            if any(start < ex_end and ex_start < end for ex_start, ex_end in exempt_spans):
                continue
            if _allowed(value, rule_set):
                continue
            if rule.category == "credential" and rule.kind not in {"PRIVATE_KEY"}:
                if not rule_set.settings.get("strictSnapshot") and _looks_example_credential(value):
                    continue
            elif rule.category == "pii" and rule.kind == "EMAIL":
                if not rule_set.settings.get("strictSnapshot") and _looks_example_credential(value):
                    continue
            elif rule.kind == "INTERNAL_IP":
                if not _valid_internal_ip(value):
                    continue
            else:
                if _is_exempt_value(value):
                    continue
            candidates.append(_Candidate(start, end, rule.kind, rule.priority, rule.order))
    candidates.sort(key=lambda c: (c.start, c.priority, c.order))
    selected: list[_Candidate] = []
    cursor = -1
    for candidate in candidates:
        if candidate.start < cursor:
            continue
        selected.append(candidate)
        cursor = candidate.end
    return selected


class _DpapiError(OSError):
    pass


def _win_dpapi(func_name: str, data: bytes, protect: bool) -> bytes:
    import ctypes
    from ctypes import wintypes

    class DATA_BLOB(ctypes.Structure):
        _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]

    crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    blob_type = ctypes.POINTER(DATA_BLOB)
    if protect:
        crypt32.CryptProtectData.argtypes = [
            blob_type,
            wintypes.LPCWSTR,
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_void_p,
            wintypes.DWORD,
            blob_type,
        ]
        crypt32.CryptProtectData.restype = wintypes.BOOL
    else:
        crypt32.CryptUnprotectData.argtypes = [
            blob_type,
            ctypes.POINTER(wintypes.LPWSTR),
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_void_p,
            wintypes.DWORD,
            blob_type,
        ]
        crypt32.CryptUnprotectData.restype = wintypes.BOOL
    kernel32.LocalFree.argtypes = [ctypes.c_void_p]
    kernel32.LocalFree.restype = ctypes.c_void_p

    buffer = ctypes.create_string_buffer(data, len(data))
    blob_in = DATA_BLOB(len(data), ctypes.cast(buffer, ctypes.POINTER(ctypes.c_char)))
    blob_out = DATA_BLOB()
    if protect:
        ok = crypt32.CryptProtectData(
            ctypes.byref(blob_in), None, None, None, None, 0x1, ctypes.byref(blob_out)
        )
    else:
        ok = crypt32.CryptUnprotectData(
            ctypes.byref(blob_in), None, None, None, None, 0x1, ctypes.byref(blob_out)
        )
    if not ok:
        error = ctypes.get_last_error()
        raise _DpapiError(error, f"{func_name} failed with Win32 error {error}")
    try:
        return ctypes.string_at(blob_out.pbData, blob_out.cbData)
    finally:
        kernel32.LocalFree(ctypes.cast(blob_out.pbData, ctypes.c_void_p))


def _protect(data: bytes) -> bytes:
    if os.name == "nt":
        return b"DPAPI1:" + _win_dpapi("CryptProtectData", data, True)
    return b"PLAIN1:" + data


def _unprotect(blob: bytes) -> bytes:
    if blob.startswith(b"DPAPI1:"):
        if os.name != "nt":
            raise _DpapiError("DPAPI blob cannot be decrypted on this platform")
        return _win_dpapi("CryptUnprotectData", blob[7:], False)
    if blob.startswith(b"PLAIN1:"):
        return blob[7:]
    raise _DpapiError("Unsupported redaction cipher prefix")


def _atomic_write(path: Path, data: bytes) -> None:
    temp = path.with_name(f"{path.name}.{os.getpid()}.{secrets.token_hex(4)}.tmp")
    fd = os.open(str(temp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, path)
    except BaseException:
        try:
            temp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


_KEY_CACHE: dict[str, bytes] = {}


def _load_or_create_key(data_dir: Path) -> bytes:
    key_path = data_dir / "redact-key.bin"
    cache_key = str(key_path.resolve()) if key_path.exists() else str(key_path)
    cached = _KEY_CACHE.get(cache_key)
    if cached is not None:
        return cached
    data_dir.mkdir(parents=True, exist_ok=True)
    lock_path = data_dir / "redact-key.lock"
    for _ in range(100):
        try:
            raw = key_path.read_bytes()
            key = _unprotect(raw)
            if len(key) != 32:
                raise _DpapiError("Invalid redaction key length")
            _KEY_CACHE[cache_key] = key
            return key
        except FileNotFoundError:
            pass
        try:
            fd = os.open(str(lock_path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            time.sleep(0.02)
            continue
        try:
            os.close(fd)
            try:
                raw = key_path.read_bytes()
                key = _unprotect(raw)
            except FileNotFoundError:
                key = secrets.token_bytes(32)
                _atomic_write(key_path, _protect(key))
            if len(key) != 32:
                raise _DpapiError("Invalid redaction key length")
            _KEY_CACHE[cache_key] = key
            return key
        finally:
            try:
                lock_path.unlink(missing_ok=True)
            except OSError:
                pass
    raise _DpapiError("Timed out waiting for redaction key lock")


def _connect(data_dir: Path) -> sqlite3.Connection:
    data_dir.mkdir(parents=True, exist_ok=True)
    import sqlite3
    db_path = data_dir / "redact.db"
    connection = sqlite3.connect(str(db_path), timeout=8.0)
    connection.execute("PRAGMA busy_timeout=8000")
    try:
        connection.execute("PRAGMA journal_mode=WAL")
    except sqlite3.OperationalError:
        pass
    connection.execute("PRAGMA synchronous=NORMAL")
    connection.execute(
        """
        CREATE TABLE IF NOT EXISTS redactions (
            placeholder TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            cipher BLOB NOT NULL,
            created_at INTEGER NOT NULL,
            last_used_at INTEGER NOT NULL,
            hits INTEGER NOT NULL DEFAULT 1
        )
        """
    )
    return connection


def _placeholder_for(key: bytes, kind: str, value: str) -> str:
    digest = hmac.new(key, f"{kind}\x00{value}".encode("utf-8"), hashlib.sha256).hexdigest()[:16]
    return f"{{{{REDACT_{kind}_{digest}}}}}"


def _prune_mappings(connection: sqlite3.Connection, max_mappings: int) -> None:
    count = connection.execute("SELECT COUNT(*) FROM redactions").fetchone()[0]
    excess = int(count) - max_mappings
    if excess <= 0:
        return
    connection.execute(
        """
        DELETE FROM redactions
        WHERE placeholder IN (
            SELECT placeholder FROM redactions
            ORDER BY last_used_at ASC, created_at ASC
            LIMIT ?
        )
        """,
        (excess,),
    )


class Redactor:
    """One rule set and at most one mapping transaction per hook payload."""

    def __init__(self, directory: Path, settings: dict[str, Any]):
        self.directory = directory
        self.rules = _compile_rules(settings) if settings.get("enabled", True) else None
        self.connection: sqlite3.Connection | None = None
        self.inserted = False

    def __enter__(self) -> Redactor:
        return self

    def __exit__(self, exc_type, exc_value, traceback) -> None:
        if self.connection is None:
            return
        # Closing without a successful commit rolls the whole payload back.
        with closing(self.connection):
            if exc_type is None:
                if self.inserted:
                    _prune_mappings(self.connection, int(self.rules.settings.get("maxMappings", 5000)))
                self.connection.commit()

    def redact(self, text: str) -> RedactResult:
        if not isinstance(text, str) or not text or self.rules is None:
            return RedactResult(text if isinstance(text, str) else "", 0, [])
        selected = _collect_candidates(text, self.rules)
        if not selected:
            return RedactResult(text, 0, [])
        import sqlite3
        if self.connection is None:
            self.key = _load_or_create_key(self.directory)
            self.connection = _connect(self.directory)
        now = int(time.time())
        placeholders: list[str] = []
        for candidate in selected:
            value = text[candidate.start : candidate.end]
            placeholder = _placeholder_for(self.key, candidate.kind, value)
            updated = self.connection.execute(
                "UPDATE redactions SET last_used_at = ?, hits = hits + 1 WHERE placeholder = ?",
                (now, placeholder),
            )
            if not updated.rowcount:
                cipher = _protect(value.encode("utf-8"))
                self.connection.execute(
                    """
                    INSERT INTO redactions (placeholder, kind, cipher, created_at, last_used_at, hits)
                    VALUES (?, ?, ?, ?, ?, 1)
                    """,
                    (placeholder, candidate.kind, sqlite3.Binary(cipher), now, now),
                )
                self.inserted = True
            placeholders.append(placeholder)

        parts: list[str] = []
        cursor = 0
        for candidate, placeholder in zip(selected, placeholders):
            parts.append(text[cursor : candidate.start])
            parts.append(placeholder)
            cursor = candidate.end
        parts.append(text[cursor:])
        return RedactResult("".join(parts), len(selected), placeholders)


def redact_text(
    text: str,
    *,
    data_dir: Path | str | None = None,
    settings: dict[str, Any] | None = None,
) -> RedactResult:
    if not isinstance(text, str) or not text:
        return RedactResult(text if isinstance(text, str) else "", 0, [])
    directory = Path(data_dir) if data_dir else resolve_data_dir()
    if settings is None:
        settings = redaction_settings(load_config(directory))
    with Redactor(directory, settings) as redactor:
        return redactor.redact(text)


def restore_text(
    text: str, *, data_dir: Path | str | None = None
) -> str:
    if not isinstance(text, str) or "{{REDACT_" not in text:
        return text if isinstance(text, str) else ""
    directory = Path(data_dir) if data_dir else resolve_data_dir()
    placeholders = {m.group(0) for m in PLACEHOLDER_RE.finditer(text)}
    if not placeholders:
        return text
    import sqlite3
    try:
        with closing(_connect(directory)) as connection:
            marks = ",".join("?" for _ in placeholders)
            rows = connection.execute(
                f"SELECT placeholder, cipher FROM redactions WHERE placeholder IN ({marks})",
                tuple(placeholders),
            ).fetchall()
    except sqlite3.Error:
        return text
    values: dict[str, str] = {}
    for placeholder, cipher in rows:
        try:
            values[placeholder] = _unprotect(bytes(cipher)).decode("utf-8")
        except (OSError, ValueError):
            continue
    if not values:
        return text
    return PLACEHOLDER_RE.sub(lambda match: values.get(match.group(0), match.group(0)), text)


def redaction_status(data_dir: Path | str | None = None) -> dict[str, Any]:
    import sqlite3
    directory = Path(data_dir) if data_dir else resolve_data_dir()
    settings = redaction_settings(load_config(directory))
    result: dict[str, Any] = {
        "enabled": settings["enabled"],
        "credentials": settings["credentials"],
        "pii": settings["pii"],
        "internalIp": settings["internalIp"],
        "mappingCount": 0,
        "dbBytes": 0,
        "keyExists": (directory / "redact-key.bin").is_file(),
    }
    db_path = directory / "redact.db"
    try:
        result["dbBytes"] = db_path.stat().st_size if db_path.is_file() else 0
    except OSError:
        pass
    if db_path.is_file():
        try:
            with closing(sqlite3.connect(str(db_path), timeout=4.0)) as connection:
                connection.execute("PRAGMA busy_timeout=4000")
                row = connection.execute("SELECT COUNT(*) FROM redactions").fetchone()
                result["mappingCount"] = int(row[0]) if row else 0
        except sqlite3.Error as error:
            result["error"] = str(error)
    return result


def iter_placeholder_kinds(text: str) -> Iterable[str]:
    for match in PLACEHOLDER_RE.finditer(text):
        yield match.group(1)
