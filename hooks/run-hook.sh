#!/usr/bin/env bash
# Self-contained fail-open wrapper for Tokenless Qoder hooks (macOS + Windows Git Bash).
set -euo pipefail

fail_open() { printf '{}\n'; exit 0; }

case "${OSTYPE:-}" in
  darwin*|msys*|mingw*|cygwin*) ;;
  *) fail_open ;;
esac

case "${1:-}" in
  rewrite_hook.py|compress_response_hook.py|context_hook.py)
    SCRIPT="$1"
    shift
    ;;
  *)
    fail_open
    ;;
esac

# Microsoft Store execution aliases (e.g. WindowsApps\python3) can exit 0
# silently in Git Bash, so validate real output instead of the exit code.
is_python3() {
  local out
  out="$("$@" -S -c 'import sys; sys.stdout.write("PY3:3" if (3, 10) <= sys.version_info < (4,) else "")' 2>/dev/null)" || return 1
  [ "$out" = "PY3:3" ]
}

PYTHON_BIN=""
PYTHON_ARGS=()

select_python() {
  [ -n "$PYTHON_BIN" ] && return 0
  if is_python3 "$@"; then
    PYTHON_BIN="$1"
    shift
    PYTHON_ARGS=("$@")
  fi
}

normalize_win_path() {
  case "$1" in
    [A-Za-z]:\\*) printf '%s' "${1//\\//}" ;;
    *) printf '%s' "$1" ;;
  esac
}

if [ -n "${TOKENLESS_PYTHON:-}" ]; then
  select_python "$(normalize_win_path "$TOKENLESS_PYTHON")"
fi
if [ -z "$PYTHON_BIN" ] && command -v python3 >/dev/null 2>&1; then
  select_python python3
fi
if [ -z "$PYTHON_BIN" ] && command -v python >/dev/null 2>&1; then
  select_python python
fi
if [ -z "$PYTHON_BIN" ] && command -v py >/dev/null 2>&1; then
  select_python py -3
fi
if [ -z "$PYTHON_BIN" ]; then
  # Fallback for hosts with a stale PATH snapshot: probe per-user Python installs.
  for win_base in "${LOCALAPPDATA:-}" "${HOME:-}"; do
    [ -n "$win_base" ] || continue
    base="$(normalize_win_path "$win_base")"
    case "$base" in
      /[A-Za-z]/*) base="$(cygpath -m "$base" 2>/dev/null || printf '%s' "$base")" ;;
    esac
    for cand in "$base"/Programs/Python/Python3*/python.exe "$base"/AppData/Local/Programs/Python/Python3*/python.exe; do
      [ -f "$cand" ] || continue
      select_python "$cand"
      [ -n "$PYTHON_BIN" ] && break 2
    done
  done
fi
if [ -z "$PYTHON_BIN" ]; then
  fail_open
fi

SELF="${BASH_SOURCE[0]}"
SELF="${SELF//\\//}"
case "$SELF" in
  /*|[A-Za-z]:/*) SCRIPT_DIR="${SELF%/*}" ;;
  */*) SCRIPT_DIR="${PWD}/${SELF%/*}" ;;
  *) SCRIPT_DIR="${PWD}" ;;
esac
SCRIPT_DIR="${SCRIPT_DIR:-/}"
while [ "$SCRIPT_DIR" != "/" ] && [ "${SCRIPT_DIR%/}" != "$SCRIPT_DIR" ]; do
  SCRIPT_DIR="${SCRIPT_DIR%/}"
done
case "$SCRIPT_DIR" in
  */.|*/..|*/./*|*/../*)
    SCRIPT_DIR="$(CDPATH='' cd -- "$SCRIPT_DIR" && pwd -P)" || fail_open
    ;;
esac
PLUGIN_ROOT="${SCRIPT_DIR%/*}"
PLUGIN_ROOT="${PLUGIN_ROOT:-/}"
SHARED="${SCRIPT_DIR}/shared"

if [ -n "${QODER_PLUGIN_ROOT:-}" ]; then
  QODER_PLUGIN_ROOT="${QODER_PLUGIN_ROOT//\\//}"
  export QODER_PLUGIN_ROOT
else
  export QODER_PLUGIN_ROOT="${PLUGIN_ROOT}"
fi

[ -r "${PLUGIN_ROOT}/hook_adapter.py" ] || fail_open
for resource in \
  "$SCRIPT" \
  hook_entry.py \
  hook_runtime.py \
  hook_utils.py \
  result_utils.py \
  tool_categories.json \
  upstream_qoder_adapter.py \
  fold.py \
  token_count.py \
  context_budget.py; do
  [ -r "${SHARED}/${resource}" ] || fail_open
done

unset TOKENLESS_CCR_PIPE
exec "$PYTHON_BIN" "${PYTHON_ARGS[@]}" -B -X utf8 "${SHARED}/${SCRIPT}" "$@"
