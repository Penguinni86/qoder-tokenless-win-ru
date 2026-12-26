"""Bound Qoder CLI history between user turns, keeping the original sessions intact."""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from uuid import UUID, uuid4

from context_budget import _load_state, _refresh_tokens, _state_dir, _state_path, _update_from_transcript, projected_ratio, projected_tokens
from hook_utils import resolve_data_directory
from plugin_config import context_settings, load_config, memory_settings
from session_handoff import _active_turns, _estimate_tokens, _snapshot_bytes, prepare_handoff, project_key


def current_state(directory: Path, session: str, cfg: dict) -> dict:
    state = _load_state(_state_path(_state_dir(directory), session), session)
    path = state.get("handoffPath")
    if (state.get("handoffProject") != project_key(os.getcwd()) or not isinstance(path, str)
            or Path(path).name != session + ".jsonl" or not Path(path).is_file() or Path(path).is_symlink()):
        raise RuntimeError(f"Не найдено доступных сессий этого проекта {session}, проверьте плагин и записи сессий.")
    source = {"path": path, "session": session}
    turns = _active_turns(_snapshot_bytes(source), source)
    if not any(role == "user" for role, _ in turns):
        raise RuntimeError(f"Не удалось подтвердить сессию {session} с её достоверной историей пользователя; проверьте записи сессий и текущую ветку.")
    _update_from_transcript(state, path)
    _refresh_tokens(state, path, cfg)
    return state


def needs_rollover(state: dict, cfg: dict, incoming: int) -> bool:
    # Leave room for tools and the answer. The host may disclose only a ratio.
    budget = min(200000, cfg["budgetTokens"])
    threshold = min(cfg["pressureRatio"], 0.8)
    occupied = projected_tokens(state)
    return (occupied + incoming) / budget >= threshold or projected_ratio(state, incoming) >= 0.60


def plan_turn(directory: Path, previous: str | None, prompt: str) -> tuple[str, str, bool]:
    config = load_config(directory)
    cfg = context_settings(config)
    if not (cfg["enabled"] and cfg["sessionFoldEnabled"] and memory_settings(config)["enabled"]):
        raise RuntimeError("Для скользящего продолжения включите в панели контекст, межсессионное продолжение и локальную память.")
    if cfg["stateMaxSessions"] < 2:
        raise RuntimeError("Скользящему продолжению нужно хранить старую и новую сессии одновременно; установите число сохраняемых состояний контекста не меньше 2.")
    incoming = _estimate_tokens(prompt)
    if incoming >= min(cfg["budgetTokens"], 200000):
        raise RuntimeError("Этот ввод сам по себе достиг бюджета; отправьте его частями или читайте файл по мере необходимости.")
    if not previous:
        return str(uuid4()), prompt, False
    state = current_state(directory, previous, cfg)
    if not needs_rollover(state, cfg, incoming):
        return previous, prompt, True
    session = str(uuid4())
    request = f"Продолжение сессии {previous}: \n{prompt}"
    # Verify the exact source and available budget before sending anything. The
    # normal UserPromptSubmit hook will issue the actual reference in the new session.
    next_state = {"sessionId": session, "turnCount": 1}
    prepare_handoff({"cwd": os.getcwd(), "prompt": request}, next_state, [state], directory, config)
    if next_state.get("handoff", {}).get("session") != previous:
        raise RuntimeError(f"Сессия {previous} — не удалось прочитать достоверную историю, продолжение приостановлено.")
    if _estimate_tokens(request) + next_state["handoff"]["cardTokens"] >= min(cfg["budgetTokens"], 200000):
        raise RuntimeError("Ввод этого раунда и выдержка продолжения вместе достигли бюджета; сократите ввод.")
    return session, request, False


def run_turn(command: list[str], directory: Path, previous: str | None, prompt: str) -> str:
    session, request, resume = plan_turn(directory, previous, prompt)
    action = "продолжение" if resume else "скользящее продолжение" if previous else "новая"
    print(f"[Tokenless] {action} {session}", file=sys.stderr, flush=True)
    args = [*command, "--input-format", "stream-json", "--output-format", "stream-json", "--print",
            "--resume" if resume else "--session-id", session]
    event = {"type": "user", "session_id": session, "parent_tool_use_id": None,
             "message": {"role": "user", "content": request}}
    # JSON stdin keeps user text off the process command line and works for long prompts.
    response = subprocess.run(args, input=(json.dumps(event, ensure_ascii=False) + "\n").encode("utf-8"),
                              stdout=subprocess.PIPE, check=False)
    result = None
    for raw in response.stdout.splitlines():
        try:
            record = json.loads(raw)
        except ValueError:
            continue
        if isinstance(record, dict) and record.get("type") == "result":
            result = record
    if response.returncode or not result or result.get("subtype") != "success" or result.get("is_error"):
        detail = (result or {}).get("result") or f"Код выхода {response.returncode}, нет подтверждения успеха"
        raise RuntimeError(f"Qoder CLI {session} не завершён, {detail}")
    if result.get("session_id") != session:
        raise RuntimeError("Номер сессии в подтверждении Qoder CLI не совпадает с запросом; проверьте список сессий.")
    print(result.get("result", ""), flush=True)
    state = current_state(directory, session, context_settings(load_config(directory)))
    if previous and not resume and state.get("handoff", {}).get("session") != previous:
        raise RuntimeError(f"Новая сессия не подтвердила загрузку истории; сохраните исходную сессию {previous}.")
    ratio = state.get("usageRatio")
    usage = f", окно Qoder {ratio:.2%}" if ratio is not None else ""
    source = {"usage": "ввод запроса", "transcript": "по окну", "estimate": "по записям"}
    print(f'[Tokenless] {source[state["tokensSource"]]} {state["contextTokens"]:,} Tokens{usage}', file=sys.stderr)
    return session


def main() -> int:
    parser = argparse.ArgumentParser(description="Скользящее продолжение через Qoder CLI. Одна строка — одно сообщение; /exit для выхода.")
    parser.add_argument("--model", help="ID модели Qoder CLI, по умолчанию из настроек хоста")
    parser.add_argument("--resume", type=UUID, help="UUID сессии для продолжения в том же проекте")
    parser.add_argument("--once", action="store_true", help="Отправить весь stdin одним сообщением")
    parser.add_argument("--installed", action="store_true", help="Использовать плагины хоста, без --plugin-dir")
    args = parser.parse_args()
    runtime = shutil.which("qodercli")
    if not runtime:
        parser.error("Установите Qoder CLI и добавьте qodercli в PATH.")
    command = [runtime]
    if not args.installed:
        command.extend(["--plugin-dir", str(Path(__file__).resolve().parents[2])])
    if args.model:
        command.extend(["--model", args.model])
    session = str(args.resume) if args.resume else None
    try:
        directory = Path(resolve_data_directory())
        while True:
            if args.once:
                prompt = sys.stdin.read()
            else:
                prompt = input("Вы > " if sys.stdin.isatty() else "")
                if prompt.strip() == "/exit":
                    break
            if prompt.strip():
                session = run_turn(command, directory, session, prompt)
            if args.once:
                break
    except EOFError:
        pass
    except KeyboardInterrupt:
        return 130
    except (OSError, RuntimeError, ValueError) as exc:
        print(f"[Tokenless] {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
