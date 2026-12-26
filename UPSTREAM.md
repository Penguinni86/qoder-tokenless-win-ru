# Обновление форка при выходе новой версии оригинала

Форк основан на пакете `qoder-tokenless-win` (на данный момент `0.0.11`). Публичного репозитория с исходниками этого пакета нет, поэтому обновление — это перенос нового оригинального пакета и повторное применение русской локализации, а не `git pull` из апстрима.

## Что лежит в `scripts/localize/`

- `data/` — текущие словари оригинала (`*_chunks.json` / `*_items.json`) и русские переводы (`*_ru.json`), включая `dashboard_html_ru.json` и `dashboard_css_ru.json`.
- `extract.js`, `extract_py.py` — извлечение уникальных строк с CJK из JS/HTML/Python для доперевода новых строк.
- `apply_generic.js`, `apply_py.py`, `apply_replacements.py` — применение словарей к файлам; старые переводы ищутся по исходному тексту строки, поэтому сохраняются, даже если номера строк изменились.
- `patch_session_handoff.py`, `patch_credits.py` — обязательные правки маркеров и русских триггеров продолжения.
- `apply_ru.py` — драйвер, запускающий все словари и патчи для указанной папки плагина.

## Чек-лист обновления

1. **Сохраните оригинал новой версии.** Установите/скачайте оригинальный `qoder-tokenless-win` новой версии из Qoder Marketplace и скопируйте нетронутый пакет в отдельную папку (например, `upstream/qoder-tokenless-win-<new>` вне репозитория или в отдельную ветку `upstream/<version>`). Старый оригинал `0.0.11` стоит хранить рядом для сравнения.

2. **Посмотрите, что изменилось в апстриме.** Сравните новый оригинал с предыдущим (`git diff --no-index --stat`, WinMerge, VS Code Diff). Особое внимание файлам:
   - `hooks/shared/*.py` (маркеры выдержек, регулярные выражения, новые поля настроек);
   - `mcp/server.mjs`, `mcp/credits.mjs`, `mcp/install-period.mjs`, `mcp/python-runtime.mjs`;
   - `guard/patch.mjs`, `guard/qoder.mjs`, `guard/window.mjs`;
   - `mcp/dashboard.html`, `mcp/dashboard.js`, `mcp/dashboard.css`;
   - `NOTICE`, `LICENSE`, `LICENSE.TOKEN-LESS`, `THIRD-PARTY-LICENSES.txt`.

3. **Подготовьте staging-копию.** Скопируйте новый оригинал в рабочую папку, например `C:\temp\tokenless-upstream-new`, и запустите драйвер из корня нашего репозитория:

   ```powershell
   python -X utf8 scripts/localize/apply_ru.py C:\temp\tokenless-upstream-new
   ```

   Драйвер применит все текущие словари, `dashboard.html`/`dashboard.css` и патчи маркеров. В выводе:
   - `mapping not found in source` / `MISSING` / `not found` — старые строки, которых больше нет в новом апстриме (проверьте, не заменил ли их новый текст);
   - `residual CJK lines` и `lines still containing CJK` — новые или изменённые китайские строки, которые нужно доперевести.

4. **Допереведите новые строки.** Для каждого файла с остаточным китайским текстом:
   - JS/MJS: `node scripts/localize/extract.js <файл> <новый_chunks.json>`, затем добавьте новые пары `raw -> перевод` в соответствующий `scripts/localize/data/*_ru.json` (для новых чанков можно расширить `*_chunks.json` новыми `idx`);
   - Python: `python -X utf8 scripts/localize/extract_py.py <файл> <новый_items.json>`, затем обновите `data/py_<module>_items.json` и `data/py_<module>_ru.json`;
   - HTML/CSS: добавьте новые строки в `dashboard_html_ru.json` / `dashboard_css_ru.json`.

   После правок словарей повторите шаг 3 на свежей копии staging и убедитесь, что в интерфейсных файлах не осталось нежелательного CJK (служебные regex-эвристики в `fold.py`, `context_budget.py`, `redact.py`, `session_handoff.py` можно оставлять как есть).

5. **Перенесите изменения в репозиторий.** Обновите содержимое плагина в корне репозитория из staging (не забудьте сохранить репозиторные файлы: `.github/`, `scripts/`, `release/`, `README.md`, `CHANGES.md`, `.gitignore`). Проверьте, что не появился сгенерированный `.qoder/marketplace.json`.

6. **Обновите идентификаторы и метаданные форка:**
   - `.qoder-plugin/plugin.json`: `name` = `qoder-tokenless-win-ru`, `displayName`, новая `version` (например, `0.2.0` для upstream `0.0.12`), описание, `homepage` = `https://github.com/Penguinni86/qoder-tokenless-win-ru`;
   - `mcp/install-period.mjs`: `const name = 'qoder-tokenless-win-ru';`;
   - `mcp/server.mjs`: запасная версия в `return "0.1.0";` (если менялась версия форка);
   - `README.md` и `CHANGES.md`: зафиксируйте базовую версию апстрима и новые изменения;
   - `NOTICE`: сохраните все исходные уведомления апстрима и добавьте/обновите блок о русском форке.

7. **Проверьте и соберите релиз:**

   ```powershell
   python -X utf8 scripts/validate_plugin.py
   python -X utf8 scripts/build_release.py
   ```

   Убедитесь, что ZIP создан в `release/qoder-tokenless-win-ru-<version>.zip`, а его корень содержит `.qoder-plugin/plugin.json` и не содержит `__pycache__`, `scripts/`, `release/`, `.git/`.

8. **Опубликуйте обновление:**
   - закоммитьте изменения в `main`;
   - поставьте тег `vX.Y.Z` и выполните `git push origin main --tags`;
   - создайте GitHub Release с новым ZIP (`gh release create vX.Y.Z release/qoder-tokenless-win-ru-X.Y.Z.zip`);
   - загрузите новый ZIP в Qoder Marketplace и обновите карточку плагина.

9. **Проверьте в Qoder.** Импортируйте/установите новый ZIP, перезапустите Qoder, откройте новую сессию и проверьте панель «Ещё → Tokenless», диагностику, настройки и русские подсказки хуков. Оригинальный `qoder-tokenless-win` должен оставаться отключённым, чтобы не было двух активных наборов хуков.

## Автоматическая проверка локализации (для себя)

На чистой копии оригинала `0.0.11` драйвер должен давать файлы, совпадающие с текущим форком, кроме:
- `mcp/install-period.mjs` — имя `qoder-tokenless-win-ru` вместо `qoder-tokenless-win`;
- `mcp/server.mjs` — версия `0.1.0` вместо `0.0.11`.
