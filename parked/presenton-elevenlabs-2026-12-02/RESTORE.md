# Presenton и ElevenLabs: что убрано 02.12.2026 и как вернуть

Убрано по просьбе владельца. Presenton нужны ключ внешней LLM, ключ сервиса
изображений и пароль администратора, ElevenLabs — ключ API. На этой машине ни
тот, ни другой ни разу не запускались, образ Presenton не скачивался.

## Что здесь лежит

- `original/` — 18 файлов студии такими, какими они были перед удалением, с
  путями от корня проекта.
- `removal.patch` — что именно изменило удаление: разница между `original/` и
  файлами сразу после него. Это запись, а не инструмент: после удаления часть
  этих файлов правилась дальше, и в обратную сторону патч ложится уже не весь.
- `restore.patch` — патч возврата. Он накладывается на файлы студии в том
  виде, в каком они были в конце работы 03.12.2026, и возвращает Presenton и
  ElevenLabs, не трогая более поздние правки (подключение к Claude Code,
  навыки агента). Проверено на копии: ложится без смещений, скрипты проходят
  `bash -n`, Compose с профилем `decks` видит три сервиса, конфиги клиентов
  читаются, `node --check` проходит. Сам возврат не запускался.
- `rebuild-restore-patch.sh` — пересобирает `restore.patch` под файлы студии в
  их текущем виде. Нужен, если после 03.12.2026 менялся хотя бы один из 17
  файлов, которые патч покрывает (их список — в начале скрипта). Результат он
  сам проверяет на копии и, кроме `restore.patch`, ничего в студии не меняет.
  На неизменённых файлах собирает тот же патч байт в байт.

## Что убрано

| Где | Что |
| --- | --- |
| `docker-compose.yml` | сервис `presenton` (профиль `decks`, порт 5000) и три переменные `ELEVENLABS_*` у сервиса `studio` |
| `studio-mcp/tools.mjs`, `studio-mcp/server.mjs` | ветка ElevenLabs в синтезе речи; `tts_generate` принимает `provider` только `auto` и `local` |
| `bootstrap.sh`, `scripts/start.sh`, `scripts/install-autostart.sh` | параметр `--with-presenton` |
| `scripts/verify-runtime.sh` | проверка порта 5000 |
| `.codex/config.toml`, `.cursor/mcp.json`, `opencode.json` | сервер MCP `presenton` |
| `.env.example` и локальный `.env` | строки `ELEVENLABS_*`, `PRESENTON_*`, `LLM`, `OPENAI_API_KEY`, `OPENAI_MODEL`, `ANTHROPIC_API_KEY`, `GOOGLE_API_KEY`, `IMAGE_PROVIDER`, `PEXELS_API_KEY` |
| `.gitignore`, `bootstrap-windows.ps1`, `workspace/decks/presenton/` | папка данных Presenton (в ней был только `.gitkeep`) |
| `AGENTS.md`, `README.md`, `docs/PRODUCT.md`, `docs/SOURCES.md`, `docs/VALIDATION.md` | описания и маршрут «питч → Presenton» |

В локальном `.env` все убранные строки совпадали со строками примера: ключей
и паролей в них не было. `docs/USER-BRIEF.md` не менялся — это исходное
задание.

## Как вернуть

В Ubuntu, из корня проекта. Первая команда только проверяет, ложится ли патч.

```bash
patch -p1 --dry-run < parked/presenton-elevenlabs-2026-12-02/restore.patch
patch -p1 < parked/presenton-elevenlabs-2026-12-02/restore.patch
mkdir -p workspace/decks/presenton
```

Если проверка сообщает о кусках, которые не легли, значит, файлы с 03.12.2026
менялись. Тогда патч сначала пересобирают и повторяют проверку:

```bash
bash parked/presenton-elevenlabs-2026-12-02/rebuild-restore-patch.sh
```

Скрипт останавливается, не тронув патч, если не находит место для одной из
своих точных замен или если восстановленная копия не проходит проверки. Такое
место переносят руками, сверяясь с `original/`.

Дальше:

1. В `.env` вернуть строки 6–19 из `original/.env.example` и заполнить ключи.
   Для Presenton нужны `PRESENTON_AUTH_PASSWORD`, ключ выбранного провайдера
   LLM и ключ сервиса изображений, для ElevenLabs — `ELEVENLABS_API_KEY` и
   `ELEVENLABS_VOICE_ID`.
2. Пересобрать образ студии и поднять её заново (код ElevenLabs живёт в
   образе): `COMPOSE_PARALLEL_LIMIT=1 COMPOSE_BAKE=false docker compose build studio`,
   затем `bash scripts/start.sh`, а вместе с Presenton —
   `bash scripts/start.sh --with-presenton`. Образ Presenton скачается при
   первом таком запуске.
3. Если студия должна стартовать с Presenton сама, переустановить юнит:
   `bash scripts/install-autostart.sh --with-presenton`.
4. Дописать в `docs/VALIDATION.md`, что компоненты возвращены: этот файл —
   журнал, патч его не трогает, и строки об удалении в нём останутся.

Только ElevenLabs, без Presenton: из `restore.patch` нужны куски для
`studio-mcp/tools.mjs`, `studio-mcp/server.mjs`, три строки `ELEVENLABS_*` в
`docker-compose.yml` и три в `.env.example`; затем пункты 1 и 2.
