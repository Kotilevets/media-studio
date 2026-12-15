Ты — Senior DevOps / Full-Stack AI Engineer. Твоя задача — с нуля спроектировать, создать и проверить работоспособность автономной Docker-системы `media-studio` для быстрой генерации видео и презентаций по промпту (питчи, коммерческие предложения, технические доклады, промо-тизеры из кода и полноценные видеодемонстрации продуктов заказчику с озвучкой моим клонированным голосом).

В системе НЕ должно быть ручной записи экрана и хост-GUI программ: пользователь даёт промпт с задачей и (при наличии) URL продукта, а агент сам пишет сценарий, озвучивает его моим голосом, автономно снимает интерфейс в headless Chromium с плавным курсором и автозумами, монтирует видео, собирает слайды, проверяет качество кадров через vision и версионирует результат.

---

## 1. ЦЕЛЕВОЕ ЖЕЛЕЗО И ЖЁСТКИЕ ОГРАНИЧЕНИЯ

Система разворачивается на ноутбуке и обязана стабильно работать в этих лимитах:
- **ОС:** Windows 11 Pro + WSL2 (Ubuntu). Проект живёт строго внутри файловой системы WSL2 (`~/media-studio`), НЕ на `/mnt/c/`.
- **CPU:** Intel Core i9-13900H (14 ядер / 20 потоков).
- **GPU:** NVIDIA GeForce RTX 4060 Laptop GPU, 8 ГБ GDDR6 (поддержка CUDA и NVENC).
- **RAM:** 16 ГБ DDR5 (главное узкое место: WSL2 ограничен 9 ГБ RAM + 8 ГБ swap).

**Обязательные ограничения архитектуры:**
1. **Никакой локальной Ollama** — LLM-мозги агента и Presenton работают через внешние API, чтобы не конкурировать за 8 ГБ VRAM и 16 ГБ RAM.
2. **Жёсткие лимиты памяти** (`mem_limit`) на каждом Docker-контейнере.
3. **Умное управление VRAM:** в видеопамяти в каждый момент времени находится максимум одна тяжёлая задача. TTS-модель загружается лениво по первому запросу, кэширует голосовой промпт, имеет автовыгрузку по таймауту простоя (180 сек) и явный эндпоинт `POST /v1/unload`, который MCP-сервер обязан вызывать сразу после генерации всех аудиодорожек перед началом видеорендера.
4. **Никакой компиляции `flash-attn`** при сборке Docker (это повесит WSL2 на 16 ГБ RAM) — использовать встроенный в PyTorch `attn_implementation="sdpa"`.
5. **Изоляция целевого продукта:** репозиторий продукта монтируется в контейнер строго в режиме `:ro` (`/project:ro`). Запрещено писать любые файлы или инициализировать Git/`v2` внутри целевого репозитория.
6. **Локальная приватность:** `PRESENTON_COMMUNITY_ENABLED=false`, `V2_NO_CLOUD=1`, полный запрет на `v2 login` и `v2 push`.

---

## 2. СТРУКТУРА ПРОЕКТА

Создай следующую структуру внутри текущей директории (`~/media-studio`):

```text
media-studio/
├── docker-compose.yml
├── .env.example
├── .gitignore
├── .wslconfig.example              # Готовый шаблон для C:\Users\<user>\.wslconfig
├── bootstrap.sh                    # Идемпотентный скрипт установки, проверок и симлинков
├── README.md                       # Краткая инструкция по запуску и примерам промптов
├── AGENTS.md                       # Единые правила маршрутизации для всех агентов
├── CLAUDE.md -> AGENTS.md          # Симлинк для Claude Code
├── opencode.json                   # Готовый конфиг MCP для OpenCode
├── .codex/
│   └── config.toml                 # Готовый конфиг MCP для Codex CLI
├── .cursor/
│   └── mcp.json                    # Готовый конфиг MCP для Cursor
├── .agents/
│   └── skills/                     # Общие агентские скиллы
├── .claude/
│   └── skills -> ../.agents/skills # Симлинк для Claude Code
├── tts/
│   ├── Dockerfile.tts
│   ├── requirements.txt
│   └── server.py
├── studio/
│   ├── Dockerfile.studio
│   └── helpers/
│       ├── capture-runner.mjs      # Playwright-обёртка с плавным курсором и actions.json
│       └── video-composer.mjs      # Сборка видео (FFmpeg NVENC + автозумы + субтитры + звук)
├── studio-mcp/
│   ├── package.json
│   └── server.mjs                  # Универсальный Streamable HTTP MCP-сервер (порт 8090)
├── scripts/
│   └── prepare-voice.sh            # Подготовка сырого аудио в 24kHz mono WAV эталон
├── empty-project/                  # Заглушка для монтирования /project:ro по умолчанию
└── workspace/
    ├── brand/
    │   ├── brand.md                # Шаблон брендбука, палитры, шрифтов, УТП и словаря терминов
    │   └── voice/
    │       └── README.md           # Инструкция куда положить speaker.wav и speaker.txt
    ├── auth/                       # Сохранённые Playwright storageState JSON (в .gitignore)
    ├── decks/
    │   ├── presenton/
    │   └── slidev/
    └── videos/                     # Папки проектов (в каждой свой изолированный v2 init)
```

---

## 3. ДЕТАЛЬНЫЕ ТРЕБОВАНИЯ К КОМПОНЕНТАМ

### Компонент A: Контейнер `ms-tts` (Клонирование голоса на Qwen3-TTS)
- **Базовый образ:** `pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime` + `ffmpeg`, `sox`, `libsox-fmt-all`, `libsndfile1`.
- **Зависимости:** `qwen-tts`, `fastapi`, `uvicorn[standard]`, `soundfile`, `numpy`.
- **Модель:** `Qwen/Qwen3-TTS-12Hz-1.7B-Base` (переменная `QWEN_TTS_MODEL`, чтобы можно было переключить на `0.6B-Base`).
- **Запуск:** `uvicorn server:app --host 0.0.0.0 --port 8004 --workers 1` (строго 1 воркер!).
- **Обязательная логика `tts/server.py`:**
  - `dtype=torch.bfloat16`, `device_map="cuda:0"`, `attn_implementation="sdpa"`, `PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True`.
  - Потокобезопасный `asyncio.Lock` для последовательной генерации без гонок в VRAM.
  - Кэширование результата `model.create_voice_clone_prompt()` по имени голоса (`voice="speaker"` ищет `/voices/speaker.wav` и опциональный `/voices/speaker.txt`; если `.txt` есть — `x_vector_only_mode=False`, если нет — `x_vector_only_mode=True`).
  - Эндпоинты:
    - `GET /health` — статус, загружена ли модель, доступность CUDA, список доступных файлов в `/voices` и закэшированных промптов.
    - `POST /v1/audio/speech` — OpenAI-совместимый JSON (`input`, `voice`, `language` по умолчанию `"Russian"`, `response_format`: `"wav"` или `"mp3"` через `ffmpeg`).
    - `POST /v1/unload` — немедленно очищает `voice_prompts`, удаляет модель, вызывает `gc.collect()`, `torch.cuda.empty_cache()`, `torch.cuda.ipc_collect()`.
  - Фоновый watchdog каждые 30 сек проверяет `MODEL_IDLE_UNLOAD_SEC` (по умолчанию 180) и выгружает модель при простое.
- **Docker-лимиты:** `mem_limit: 4800m`, GPU reservation (`capabilities: [gpu]`), volume `./workspace/brand/voice:/voices:ro` и именованный volume `tts-hf-cache:/root/.cache/huggingface`.

### Компонент B: Контейнер `ms-presenton` (Питчи и `.pptx`/PDF презентации)
- **Образ:** `ghcr.io/presenton/presenton:latest`.
- **Порт:** `5000:80` (MCP доступен на `http://localhost:5000/mcp`).
- **Переменные:** `LLM`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GOOGLE_API_KEY`, `IMAGE_PROVIDER`, `PEXELS_API_KEY`, `PRESENTON_COMMUNITY_ENABLED=false`, `CAN_CHANGE_KEYS=false`.
- **Лимиты и volumes:** `mem_limit: 1536m`, `./workspace/decks/presenton:/app_data`, `./workspace/brand:/brand:ro`.

### Компонент C: Контейнер `ms-studio` (Автономный браузер, рендер видео, Slidev, v2, MCP)
- **Базовый образ:** `node:22-bookworm`.
- **Установить внутрь образа:**
  - Системные пакеты: `ffmpeg`, `git`, `curl`, `python3`, `python3-pip`, `fonts-inter`, `fonts-dejavu-core`, `fonts-liberation`, `fonts-noto-core` (полная поддержка кириллицы).
  - Playwright + Chromium (`npx playwright install --with-deps chromium`).
  - Глобальные пакеты: `@slidev/cli`, `@slidev/theme-default`, `playwright`.
  - `agentnativeinc/v2` CLI (`curl -fsSL https://v2.video/install.sh | sh` с добавлением пути в `PATH`).
  - `explainroo` (установка с аккуратным fallback, если пакет требует доп. шагов, чтобы сборка Docker не падала).
  - Git global `user.name` и `user.email` для локальных коммитов `v2`.
- **Docker-настройки:**
  - `mem_limit: 4g`, `shm_size: "1gb"`.
  - `extra_hosts: ["host.docker.internal:host-gateway"]` (доступ к локальным dev-серверам на хосте).
  - GPU passthrough с `capabilities: [gpu, video]` и `NVIDIA_DRIVER_CAPABILITIES=compute,video,utility` (для аппаратного кодирования `h264_nvenc`).
  - Порты: `3030:3030` (Slidev), `4173:4173` (`v2 diff` UI), `8090:8090` (`studio-mcp`).
  - Volumes: `./workspace:/workspace`, `./studio-mcp:/opt/studio-mcp:ro`, `./studio/helpers:/opt/studio-helpers:ro`, `${TARGET_PROJECT_DIR:-./empty-project}:/project:ro`.

### Компонент D: Хелперы автономной съёмки и монтажа (`studio/helpers/`)
1. **`capture-runner.mjs`** — запускает переданный JSON-план действий или JS-сценарий в Playwright (1920x1080, 30/60fps):
   - Поддерживает загрузку cookies/session из `/workspace/auth/<name>.json`.
   - Автоматически инжектирует на страницу красивый SVG-курсор с плавным перемещением по кривой (cubic-bezier) и визуальным кольцом клика (click ripple).
   - Поддерживает декларативные шаги: `goto`, `waitForSelector`, `click`, `hover`, `type` (с реалистичной скоростью набора), `scroll`, `wait`, `screenshot`, `highlight` (подсветка элемента рамкой).
   - Записывает видео (`raw.webm` -> перекодирует в `raw.mp4`), сохраняет чистые PNG-скриншоты (без артефактов загрузки) для презентаций и генерирует `actions.json` с точными таймкодами (`t_sec`) и координатами (`x`, `y`, `type`) каждого клика/акцента.
2. **`video-composer.mjs`** — собирает финальный 1080p MP4:
   - Автоматически проверяет доступность `h264_nvenc` (если недоступен — плавно откатывается на `libx264 -preset fast`).
   - Склеивает озвучку сцен с настраиваемыми паузами (`300-450ms`), генерирует `.srt` субтитры из `subtitle_text` (не из `tts_text`!).
   - Умеет накладывать плавные автозумы/панорамирование на координаты из `actions.json`, скруглённую рамку окна на фирменном градиентном фоне, интро/аутро плашки и опциональный burn-in субтитров с кириллическим шрифтом Inter/DejaVu.
   - Также умеет собирать слайдшоу/синтетические видеоролики из HTML/HyperFrames или набора сцен, если живого UI нет.

### Компонент E: Универсальный MCP-сервер (`studio-mcp/server.mjs`)
Реализуй на официальном `@modelcontextprotocol/sdk` с транспортом **Streamable HTTP** на `0.0.0.0:8090/mcp` (плюс `GET /health`), чтобы его нативно понимали Claude Code, Codex CLI, OpenCode и Cursor. Защити все файловые пути (строго внутри `/workspace`, защита от path traversal).

Реализуй 6 инструментов с чёткими Zod-схемами и понятными описаниями:
1. **`tts_generate`**:
   - Вход: `project_slug`, `voice` (default `"speaker"`), `language` (default `"Russian"`), `provider` (`"auto" | "local" | "elevenlabs"`), `pause_ms` (default `350`), `auto_unload` (default `true`), `scenes: [{ id, tts_text, subtitle_text }]`.
   - Логика: для каждой сцены вызывает `http://tts:8004/v1/audio/speech` (или ElevenLabs API при `TTS_PROVIDER=elevenlabs`), сохраняет `scene_<id>.wav`, замеряет точную длительность через `ffprobe`, склеивает единый `narration.wav`, генерирует `subtitles.srt` (из `subtitle_text`) и `timings.json`. В конце (в блоке `finally`) вызывает `POST http://tts:8004/v1/unload`, чтобы освободить VRAM.
   - Возвращает: пути к файлам, массив длительностей по сценам и общую длительность.
2. **`capture_ui`**:
   - Вход: `project_slug`, `base_url` (default `process.env.DEMO_APP_URL`), `auth_profile` (optional), `viewport` (default `1920x1080`), `steps` (декларативный список шагов Playwright с привязкой к `scene_id` и длительностям).
   - Запускает `capture-runner.mjs`, возвращает пути к `raw.mp4`, `actions.json` и список снятых `screenshots/*.png`.
3. **`render_video`**:
   - Вход: `project_slug`, `mode` (`"demo_ui" | "brag_hyperframes" | "slides_video"`), `source_video`, `narration_audio`, `subtitles_srt`, `actions_json`, `burn_subtitles` (bool), `zoom_on_clicks` (bool), `brand_bg` (hex/gradient), `output_name`.
   - Запускает `video-composer.mjs` (или рендер композиции `brag`/HyperFrames), возвращает путь к готовому MP4, размер, длительность и кодек (`h264_nvenc` / `libx264`).
4. **`build_slidev`**:
   - Вход: `project_slug`, `slides_md_path`, `action` (`"export_pdf" | "export_png" | "build_spa" | "start_preview" | "stop_preview"`).
   - Выполняет соответствующую команду `@slidev/cli` (preview привязывает к `--remote` / `0.0.0.0:3030`).
5. **`v2_control`**:
   - Вход: `project_slug`, `action` (`"init" | "status" | "save" | "log" | "comments" | "restore" | "start_diff" | "stop_diff"`), `message` / `version` (optional).
   - Выполняет команды `v2` строго внутри `/workspace/videos/<project_slug>/`. При `start_diff` запускает веб-интерфейс на `0.0.0.0:4173` и возвращает `http://localhost:4173`.
6. **`inspect_media`**:
   - Вход: `file_path` (MP4 или PDF), `frame_count` (default `6`).
   - Извлекает равномерно распределённые кадры (через `ffmpeg` для MP4 или `pdftoppm`/Playwright для PDF), сохраняет в `/workspace/.inspect/<name>/` и возвращает пути + base64 PNG-изображения (в формате MCP `image` content blocks), чтобы vision-модель агента могла визуально проверить вёрстку и кадры.

### Компонент F: Единый слой агентов (`AGENTS.md`, скиллы, конфиги, `bootstrap.sh`)
- **`AGENTS.md`** должен жёстко фиксировать:
  1. **Пути и изоляция:** `/project` только чтение, брендбук `./workspace/brand/brand.md` читать первым, все артефакты только в `./workspace/`, запрет `v2 login` / `v2 push`.
  2. **Правило двойного текста для русского TTS:** для каждой сцены агент обязан отдельно писать `subtitle_text` (чистый литературный текст с цифрами и английскими IT-терминалами) и `tts_text` (короткие реплики по 1–2 предложения, все числа прописью, латиница и аббревиатуры кириллицей фонетически, расставлены ударения в омографах).
  3. **Audio-first пайплайн:** сначала `tts_generate` -> получение точных длительностей сцен -> затем `capture_ui` с паузами под голос -> `render_video` -> `v2_control(save)` -> обязательный `inspect_media` (визуальная самопроверка 5–6 кадров на обрезанный текст, пустые экраны загрузки, наезды; если есть брак — исправить и перерендерить ДО показа пользователю).
  4. **Матрица маршрутизации задач:**
     - *Питч / КП (`.pptx`, PDF)* -> `presenton` MCP (с корпоративным шаблоном и скриншотами из `capture_ui`).
     - *Технический доклад / отчёт* -> `Slidev` (`slidev-ppt-agent` скилл + `build_slidev`).
     - *Быстрый промо-тизер 15–25 сек по коду / когда нет живого UI* -> скилл `/brag --full` в `./workspace/videos/<slug>/` + версионирование через `v2_control`.
     - *Видеодемонстрация продукта заказчику (1–3 мин)* -> полный автономный цикл `tts_generate` -> `capture_ui` -> `render_video` -> `inspect_media` -> `v2_control`.
- **Конфиги подключения MCP** для всех клиентов:
  - `opencode.json`
  - `.codex/config.toml`
  - `.cursor/mcp.json`
  - Команды `claude mcp add` внутри `bootstrap.sh` и `README.md`.
- **`bootstrap.sh`** должен:
  1. Проверить, что запущен не на `/mnt/c/` (выдать чёткое предупреждение, если пользователь ошибся папкой).
  2. Проверить наличие Docker, `docker compose` и GPU-проброса (`nvidia-smi` внутри тестового контейнера).
  3. Создать недостающие директории, `.env` из `.env.example`, симлинки `CLAUDE.md -> AGENTS.md` и `.claude/skills -> ../.agents/skills`.
  4. Поставить агентские скиллы (`latent-spaces/brag`, `Rory-X/slidev-ppt-agent`) через `npx skills add` (с non-fatal fallback, если нет сети или CLI).
  5. Собрать и поднять контейнеры (`docker compose up -d --build`).
- **`scripts/prepare-voice.sh`**: принимает путь к исходному аудио, таймкод начала и длительность (например `./scripts/prepare-voice.sh raw.mp3 00:00:10 15 speaker`), вырезает и нормализует через `ffmpeg` (`-ac 1 -ar 24000 -af "highpass=f=80,loudnorm"`) в `workspace/brand/voice/<name>.wav` и напоминает создать `<name>.txt`.

---

## 4. ПОРЯДОК ВЫПОЛНЕНИЯ И КРИТЕРИИ ПРИЁМКИ (DEFINITION OF DONE)

Выполняй работу пошагово, не оставляй заглушек `TODO` в ключевой логике:
1. Создай всю структуру папок и базовые шаблоны (`.env.example`, `.wslconfig.example`, `.gitignore`, `workspace/brand/brand.md`, `empty-project/README.md`).
2. Напиши сервис `tts/` (`Dockerfile.tts`, `requirements.txt`, `server.py`).
3. Напиши `studio/Dockerfile.studio` и рабочие хелперы `capture-runner.mjs`, `video-composer.mjs`.
4. Напиши `studio-mcp/package.json` и полный `studio-mcp/server.mjs` со всеми 6 MCP-инструментами.
5. Напиши `docker-compose.yml`, `AGENTS.md`, конфиги OpenCode / Codex / Cursor, `scripts/prepare-voice.sh`, `bootstrap.sh` и `README.md`.
6. **Обязательная самопроверка перед сдачей:**
   - Проверь валидность `docker compose config`.
   - Проверь синтаксис всех `.mjs` (`node --check`), `.py` (`python3 -m py_compile`) и `.sh` (`bash -n`) файлов.
   - Если Docker демон доступен прямо сейчас: собери образы `studio` и `tts`, подними стек и проверь:
     - `curl http://localhost:8090/health` (studio-mcp)
     - `curl http://localhost:8004/health` (tts + `cuda_available: true`)
     - `curl -I http://localhost:5000` (presenton)
     - Наличие `h264_nvenc`, `playwright`, `slidev` и `v2` внутри `ms-studio`.
   - В финальном отчёте перечисли, что создано, какие проверки прошли, и дай 3 короткие команды для моего первого тестового запуска (подготовка голоса, настройка `.env`, первый промпт на генерацию демо).