<p align="center">
  <img src="logo.png" alt="LifeProgress" width="64">
</p>

<p align="center">
  <a href="README_zh.md"><kbd>🇨🇳 中文</kbd></a> · <kbd>🇺🇸 English</kbd>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-4.4.4-blue" alt="Version">
  <img src="https://img.shields.io/badge/electron-28.3.3-47848f" alt="Electron">
  <img src="https://img.shields.io/badge/AI-GLM%20%7C%20Qwen-8b5cf6" alt="AI">
  <img src="https://img.shields.io/badge/platform-Windows-lightgrey" alt="Platform">
  <img src="https://img.shields.io/badge/license-AGPL%203.0%20%7C%20Commercial-blue" alt="license">
</p>

<h1 align="center">LifeProgress</h1>
<p align="center"><b>Desktop Activity Tracker — Screenshot every 20s, AI analyzes everything</b></p>

<p align="center">
  <i>Capture. Analyze. Summarize. Ask.<br>
  Your life, automatically documented by AI.</i>
</p>

---

## 💛 Support / Tip

If this project has helped you in any way, you're welcome to buy me a coffee. It's completely voluntary — the project stays free and open-source regardless. For an independent developer, every small token of appreciation matters.

<p align="center">
  <img src="assets/donate_wechat.jpg" alt="WeChat Pay" width="200">
  <img src="assets/donate_alipay.jpg" alt="Alipay" width="200">
</p>

<p align="center"><i>Thanks for reading all the way down here. 🙏</i></p>

## What It Does

LifeProgress is a desktop activity-tracking tool. Every 20 seconds it captures your screen and sends it to GLM/Qwen cloud vision models for analysis, building a complete timeline — 10-minute summaries, daily AI diary, dashboard, and natural-language Q&A.

| Feature | Description |
|:----:|------|
| 📡 **Monitor** | Live screenshot preview, AI analysis results, hourly bar chart, online duration |
| 📊 **Timeline** | 28-hour heatmap (168 cells), activity timeline, category filter, detail popups |
| 📖 **Diary** | AI daily diary (summary, 3 key tasks, highlight, todos, suggestions, tips) |
| 📈 **Dashboard** | 84-day GitHub heatmap, donut chart, software rankings, hourly distribution |
| ⚙️ **Settings** | Dual provider + custom provider + vision model + visual customization + data management |
| 🖥️ **System Tray** | Background run on close, tray context menu, close-confirmation dialog |
| 💬 **Q&A** | Agentic 3-round search — ask "What was I doing yesterday afternoon?" |
| 🏷️ **Free Tags** | Day/block/entry 3-level tags, search filter, export with #tag |
| 🌗 **Dark Theme** | CSS-variable theming, one-click light/dark toggle, persisted |
| 📅 **Year Heatmap** | GitHub-style yearly calendar heatmap, per-day drill-down |
| 📈 **Goal Curves** | Actual vs target daily achievement curve (half-life streak tolerance) |
| 📥 **Import/Migrate** | External import (JSON/MD/CSV/text) + screenshot import + full JSON export |
| 🔄 **Auto-Update** | electron-updater check/download/apply, manual fallback |
| 📋 **Kanban Views** | Kanban board grouped by project/category/tag, named views |
| ⚡ **Event Capture** | Optional event-driven capture, idle skip |
| 📊 **Multi-Statistics** | Multi-dimensional group-by, named views, export by filter |
| 🔒 **Privacy Exclusions** | Process/keyword/PII exclusion lists, masked before cloud call |
| 🔌 **Pipes Plugins** | JSON-defined lightweight AI plugins (manual/daily/weekly) |
| 📚 **Logseq Export** | Logseq-compatible journals export with #tag |
| 🔐 **Optional Encryption** | Optional AES-GCM directory-level encryption |
| 🧠 **Offline OCR** | PaddleOCR→ONNX WASM worker, on-demand model download |
| 🤖 **BYO-LLM** | Multi-provider BYO-LLM panel (Ollama/GLM/OpenAI-compatible) |
| 💾 **Backup & Restore** | Scheduled + encrypted (.enc.zip) backup, restore points, rollback snapshots, cloud backup, integrity verify |
| 🧹 **Auto-Cleanup** | Auto-clean old screenshots by retention days (strategy/schedule/poll interval) |
| ⏰ **Scheduled Export** | Daily/weekly auto-export (XLSX/CSV/JSON/PDF/ZIP/HTML/MD/Logseq) |
| 🔑 **Recovery Key** | AES-256 backup-encryption recovery key export/import |

## First Launch

1. **Select AI provider** — GLM (智谱) or Qwen (阿里百炼)
2. **Enter API Key** — paste your key from the provider's console
3. **Test connection** — automatically verifies the API before saving
4. **Choose vision model** — pick from the clickable list (or enter a custom model ID)

## Architecture

```
┌──────────────────────────────────────────────────────────────┐
│                    Electron Desktop App                       │
│  ┌─────────┐ ┌──────────┐ ┌───────┐ ┌──────────┐ ┌──────┐ │
│  │ Monitor │ │ Timeline │ │ Diary │ │Dashboard │ │  QA  │ │
│  └────┬────┘ └────┬─────┘ └───┬───┘ └────┬─────┘ └──┬───┘ │
│       └───────────┴────────────┴──────────┴──────────┘      │
│                         IPC Bridge                           │
└───────────────────────────┬──────────────────────────────────┘
                            │
┌───────────────────────────┴──────────────────────────────────┐
│                      Main Process (Node.js)                   │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────────┐   │
│  │ Screenshot   │  │ Summarize     │  │ IPC Handler      │   │
│  │ Cycle (20s)  │  │ Cycle (10min) │  │ (200 commands)   │   │
│  └──────┬───────┘  └──────┬───────┘  └────────┬─────────┘   │
│         │                 │                    │              │
│         ▼                 ▼                    ▼              │
│  ┌──────────────────────────────────────────────────────┐    │
│  │  services/ (helpers / summary / analytics / export…) │    │
│  └──────────────────────┬───────────────────────────────┘    │
│                         │                                      │
└─────────────────────────┼──────────────────────────────────────┘
                          │ HTTPS
                   ┌──────┴──────┐
                   │ GLM 智谱    │
                   │  — or —      │
                   │ Qwen 阿里百炼│
                   └─────────────┘
```

### Data Pipeline (5 Layers)

```
L1 (20s):   desktopCapturer → PNG → AI Vision → data.json (NDJSON append)
L2 (10min): collectBlockRecords → AI Text → summaries JSON (7 categories)
L3 (daily): full-day summaries → AI Text → diary JSON (incremental guard)
L4 (agg):   multi-day summaries → stats/rankings/hourly distribution
L5 (QA):    3-round agentic keyword search → AI answer
```

### Module Structure

```
ScreenshotAnalyzer/
├── config.js              (2191L) Dual-provider config + dynamic getters + custom provider
├── glm.js                 (275L)  AI API client (GLM/Qwen)
├── engine.js              (62L)   Service barrel export
├── main.js                (9951L) Electron main process (200 IPC + tray + timers + encryption + scheduler)
├── preload.js             (312L)  IPC security bridge (200-command whitelist)
├── renderer.html          (1378L) Frontend UI + CSS + 13 tabs
├── renderer.js            (11360L) Frontend logic + visual + data management
└── services/
    ├── helpers.js         (832L)  NDJSON I/O + date utils
    ├── summary.js         (1309L) 10min summary + diary (7 categories)
    ├── analytics.js       (1235L) Dashboard aggregation
    ├── export.js          (1636L) Export (JSON/ZIP/CSV/XLSX/PDF/images, encrypted-aware)
    ├── importer.js        (978L)  External import + migration
    ├── search.js          (604L)  Full-text search
    ├── dirEncrypt.js      (475L)  Directory-level AES-GCM encryption
    ├── pipes.js           (387L)  Lightweight plugin agents
    ├── kanban.js          (369L)  Kanban board views
    ├── updater.js         (358L)  Auto-update
    ├── qa.js              (302L)  Agentic Q&A engine
    ├── providers.js       (244L)  BYO-LLM provider abstraction
    ├── privacy.js         (208L)  Privacy exclusion lists
    ├── tags.js            (296L)  Free-form tagging
    ├── goals.js           (300L)  Goal tracking curves
    ├── offline-ocr.js     (577L)  Offline OCR (PaddleOCR→ONNX WASM)
    ├── statviews.js       (140L)  Multi-dimensional statistics
    ├── manual.js          (159L)  Manual capture
    ├── captureMode.js     (84L)   Capture mode
    ├── customize.js       (270L)  Visual customization
    ├── sections.js        (97L)   Section management
    ├── theme.js           (32L)   Light/dark theme
    └── date-utils-shared.js (106L) Shared date utilities
```

## Quick Start

### Option A: Download installer (recommended)

Download `LifeProgress-4.4.4-Setup.exe`, run it — the setup wizard walks you through provider and API key configuration.

### Option B: Run from source

```bash
# 1. Enter the app directory
cd ScreenshotAnalyzer

# 2. Install dependencies
npm install

# 3. Start (first launch shows the config wizard)
npm start
```

**Prerequisites**: Node.js 18+, GLM API Key from [open.bigmodel.cn](https://open.bigmodel.cn),
or Qwen API Key from [Bailian Console](https://bailian.console.aliyun.com).

## Earlier Features (v1.2.3 and earlier)

### 🎨 Visual Customization

Five new sliders in the Settings → Appearance section let you tweak the look:

| Setting | CSS Variables | Range | Description |
|:--------|:-------------:|:-----:|------|
| **Font Size** | `--content-font-size` | 10–28px | All UI text scales proportionally |
| **Bg Opacity** | `--bg-opacity` | 5–90% | Content panel transparency |
| **Bg Color** | `--accent-color` | color picker | Accent/background hue |
| **Flash** | `--flash-op` / `--flash-dur` | 0–100% | Single slider: sweep opacity (0→1) & speed (3→0.5s) |
| **Flow** | `--flow-op` / `--flow-dur` | 0–100% | Single slider: drift opacity (0→1) & speed (5→1s) |

All values are persisted to `settings.json` via IPC `set-visual-setting` and applied through CSS custom properties — no DOM rebuild needed.

### 🔗 Custom Provider

Beyond built-in GLM and Qwen, you can now connect any OpenAI-compatible API:

1. Select **Custom (第三方)** from the provider dropdown
2. Enter your **Endpoint URL** (e.g. `https://your-api.com/v1/chat/completions`)
3. Enter your **Model ID** (e.g. `gpt-4o-mini`)
4. Enter your **API Key**
5. Click **Test** → the app validates connectivity, then persists the config

Endpoint and model are stored alongside the API key in `settings.json`.

### 📂 Data Directory

- **Browse** button opens native folder picker → screenshots/summaries/diaries redirect immediately
- **Reset** button returns to app default root
- Dynamic getters (`ROOT`, `SUMM_DIR`, `DIARY_DIR`) respect `_dataRoot`

### 📋 Data Management Panel

Browse dates with screenshot counts, then:

| Action | Description |
|:-------|------|
| **Compress** | ZIP each date's screenshots into a downloadable archive |
| **Delete** | Remove all screenshots for a selected date |
| **Export** | Bundle screenshots + summaries into a portable ZIP |

### 🖥️ System Tray

When you close the window:
- A **confirmation dialog** asks: *Run in background / Quit / Cancel*
- **Background run** minimizes to tray — click the tray icon to restore
- **Tray context menu**: Show main window, or Quit
- The tray icon is fully destroyed on real quit only (via `isQuitting` guard)

### 🔒 Timer Circuit Breakers

- `_summBusy` / `_diaryBusy` guards prevent callback re-entrance
- `tick()` uses remaining-time scheduling instead of fixed interval
- `startSummCycle()` resets `isSummarizing` in `finally` for deadlock recovery
- `processQueue()` has full `await` in setTimeout for sequential execution
- `initDashboard()` clears interval before reassignment (no timer leak)

## Configuration

### Runtime Configuration (GUI Settings Tab)

| Parameter | Description |
|:-----|------|
| **AI Provider** | GLM 智谱 / Qwen 阿里百炼, dropdown switch |
| **API Key** | Auto-tests connection on input, saves only on success |
| **Vision Model** | Click list to select, or custom model ID |
| **Appearance** | Custom background / AI avatar / user avatar |

### File Configuration (config.js)

| Parameter | Default | Description |
|:----------|:-------:|------|
| `INTERVAL` | 20000ms | Screenshot interval |
| `MODEL` | auto (per provider) | Vision + text model |
| `MAX_W` | 1280px | Screenshot resize width |
| `SUMM_INTERVAL` | 600000ms | 10-minute summary interval |
| `MAX_LOGS` | 40 | Frontend log entries |

Providers are selected at runtime via the setup overlay; config.js dynamically switches endpoint, model name, and API key.

## 7-Category Classification

| Category | Color | Triggers |
|:---------|:-----:|------|
| Work | `#6b9cf7` | Coding, docs, meetings, debugging |
| Study | `#9b7cf7` | Courses, reading, research |
| Play | `#5bc0c8` | Games, videos, music |
| Social | `#f09060` | Chat, email, community |
| Idle | `#5a5a6e` | Lock screen, AFK, screensaver |
| Creative | `#e890c0` | Design, writing, painting |
| System | `#90b890` | Terminal, file management, config |

## Key Features

- **Dual provider**: First-launch GLM/Qwen choice, zero-config switch; custom third-party provider too
- **Visual customization**: Font size, bg opacity/color, flash/flow effects
- **Data management**: Per-date compress/delete/export with date grid
- **System tray**: Close to tray, background run, confirmation dialog
- **NDJSON Storage**: O(1) streaming append, backward-compatible with JSON arrays
- **Physics Click Feedback**: 0.05s `scale(0.96)` + inset shadow + brightness press animation
- **Muted Morandi Palette**: Dark glassmorphism theme, WCAG AA contrast
- **Incremental Diary**: Only overwrites when block count increases; `force=true` for manual
- **PNG Fault Tolerance**: Counts, hourly stats, summaries all use PNG files as ground truth
- **Atomic timers**: `finally` block checks running state; `stop()` forces cleanup
- **Timer Circuit Breakers**: `_summBusy`/`_diaryBusy` guards, deadlock recovery, atomic scheduling
- **Log Detail Page**: 30-min activity detail, section headers, full OCR text, manual notes, auto+manual organize, plain-text permanent save
- **Statistics Panel**: Category share, software Top, focus streak, today vs yesterday
- **Weekly Report**: Auto-generated weekly activity summary
- **Full-Text Search**: Logs / OCR text / manual notes / diaries
- **Complete Export**: Log overview + details + screenshots, weekly export, HTML printable PDF, sensitive masking
- **Custom Overlay Layer**: Project aliases, category overrides, time overrides, day tags
- **Manual Entry**: Log off-screen activities + off-screen time markers
- **Goals & Habits**: Progress bars and achievement rates
- **Life Timeline**: Life-event timeline + on-this-day
- **AI Weekly Review Letter**: Weekly AI recap
- **Privacy Vault**: Export masking toggle + sensitive-string scan
- **Desktop Tray**: Today's active time, current project, export today

## IPC API (200 Commands, whitelist in preload.js)

`start` · `stop` · `status` · `config` · `open-dir` · `get-summaries` · `get-diary` · `generate-diary` · `get-diary-dates` · `get-dashboard` · `get-heatmap` · `get-hourly` · `qa-ask` · `test-api` · `test-custom-api` · `get-key-status` · `set-key` · `set-model` · `clear-key` · `open-url` · `open-file` · `get-providers` · `start-summary-cycle` · `clear-all-data` · `quit` · `select-image` · `get-appearance` · `reset-appearance` · `get-visual-settings` · `set-visual-setting` · `select-data-dir` · `set-data-dir` · `get-data-dates` · `compress-date-data` · `delete-date-screenshots` · `export-date-data`

## Security

- API keys stored in `%APPDATA%/LifeProgress/settings.json`, never hardcoded
- `contextIsolation: true` + `nodeIntegration: false`
- Preload exposes only `cmd()` + `onUpdate()` methods
- **Stateless test-before-save**: API tested with pending config before persisting — no race conditions
- **DOM XSS defense**: pure DOM API (createElement + textContent) + `esc()` escaping + `encodeURIComponent` double-encoding
- **Timer re-entrance guard**: clears all timer refs on restart, no memory leaks
- **Magic Number validation**: uploaded images verified by file header, blocks fake extensions
- **File existence check**: `get-appearance` auto-cleans lost image refs, silent fallback to default
- **Visual key whitelist**: `ALLOWED_VISUAL_KEYS` in main.js IPC handler (only known keys accepted)
- **Command injection defense**: `execFileSync` + `JSON.stringify` args instead of `execSync` shell concatenation
- **API key leak defense**: export strips keys from packaged `settings.json`
- **Local file path safety**: dedicated `open-file` IPC uses `shell.openPath()` — no protocol validation bypass
- **Date format validation**: `/^\d{4}-\d{2}-\d{2}$/` for compress/delete/export — prevents path traversal
- **Protocol validation**: `open-url` validates link protocol via `new URL(url).protocol`

## Known Issues

| # | Severity | Description |
|:--|:-----:|------|
| 1 | Medium | Q&A 3-round search takes 10-20s, no streaming output yet |
| 2 | ~~Medium~~ Fixed | Auto-cleanup shipped (Settings → Auto-Cleanup, retention-day strategy) |

## Related Files

- `CHANGELOG.md` — Full version history (English)
- `CHANGELOG_zh.md` — Full version history (Chinese)
- `README_zh.md` — 中文说明
- `logo.png` — App icon (rendered from CSS robot-eye artwork)

## License

Dual-licensed under **AGPL-3.0** or a **commercial license**.

- **Open source** — the code is AGPL-3.0 (see [LICENSE](LICENSE)). Modifications must stay open-source, including network services.
- **Commercial** — for closed-source or commercial use, see [COMMERCIAL.md](COMMERCIAL.md) to obtain a commercial license.
