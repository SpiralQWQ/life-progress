<p align="center">
  <img src="assets/logo.png" alt="生命进度" width="64">
</p>

<p align="center">
  <kbd>🇨🇳 中文</kbd> · <a href="README.md"><kbd>🇺🇸 English</kbd></a>
</p>

<p align="center">
  <img src="https://img.shields.io/github/stars/SpiralQWQ/life-progress" alt="GitHub stars">
  <img src="https://img.shields.io/badge/版本-4.5.1-blue" alt="Version">
  <img src="https://img.shields.io/badge/electron-43.0.0-47848f" alt="Electron">
  <img src="https://img.shields.io/badge/AI-GLM%20%7C%20Qwen-8b5cf6" alt="AI">
  <img src="https://img.shields.io/badge/平台-Windows-lightgrey" alt="Platform">
  <img src="https://img.shields.io/badge/许可-AGPL%203.0%20%7C%20商业-blue" alt="license">
</p>

<h1 align="center">生命进度</h1>
<p align="center"><b>桌面活动追踪工具 — 每20秒截屏，AI 全自动分析</b></p>

<p align="center">
  <i>截屏。分析。汇总。提问。<br>
  你的生活，由 AI 自动记录。</i>
</p>

---

## 目录

- [这是什么](#这是什么)
- [首次启动](#首次启动)
- [架构](#架构)
- [快速开始](#快速开始)
- [历史功能（v1.2.3 及更早）](#历史功能v123-及更早)
- [配置](#配置)
- [七分类体系](#七分类体系)
- [核心特性](#核心特性)
- [IPC 接口](#ipc-接口-200-命令白名单见-srcpreloadjs)
- [安全设计](#安全设计)
- [已知问题](#已知问题)
- [FAQ](#faq)
- [路线图](#路线图)
- [贡献](#贡献)
- [相关文件](#相关文件)
- [许可证](#许可证)

## 这是什么

生命进度是一款桌面活动追踪工具。每 20 秒自动截取屏幕，发送到 GLM/Qwen 云端视觉模型分析，建立完整的时间线——10 分钟汇总、每日 AI 日记、数据看板、自然语言问答。

| 功能 | 说明 |
|:----:|------|
| 📡 **监控** | 实时截图预览、AI 分析结果、时段柱状图、在线时长 |
| 📊 **动态** | 28 小时热力图（168格）、活动时间线、分类筛选、详情弹窗 |
| 📖 **日记** | AI 每日日记（摘要、三件要事、高光时刻、待办、建议、提示） |
| 📈 **看板** | 84 天 GitHub 热力图、环形图、软件排行、时段分布 |
| ⚙️ **设置** | 双供应商 + 自定义供应商 + 视觉模型选择 + 视觉自定义 + 数据管理 |
| 🖥️ **系统托盘** | 关闭时后台运行、托盘右键菜单、关闭确认弹窗 |
| 💬 **问答** | Agentic 3 轮搜索 — 问"昨天下午在做什么？"直接回答 |
| 🏷️ **自由标签** | 天/段/条三级自由标签、搜索过滤、导出 #tag |
| 🌗 **暗色主题** | CSS 变量化主题、亮/暗一键切换、持久化 |
| 📅 **年度热力图** | GitHub 风格年度日历热力图、按日钻取 |
| 📈 **目标曲线** | 实际 vs 目标逐日达成曲线（半衰期断签宽容） |
| 📥 **导入/迁出** | 外部导入（JSON/MD/CSV/文本）+ 截图导入 + JSON 全量导出 |
| 🔄 **自动更新** | electron-updater 检查/下载/应用更新、手动兜底 |
| 📋 **看板视图** | 按项目/分类/标签分列看板、命名视图 |
| ⚡ **事件采集** | 可选事件驱动采集、空闲跳过 |
| 📊 **多维统计** | 多维分组聚合、命名视图、按过滤导出 |
| 🔒 **隐私排除** | 进程/关键词/PII 排除列表、云端前遮蔽 |
| 🔌 **Pipes 插件** | JSON 定义轻量 AI 插件（手动/每日/每周） |
| 📚 **Logseq 导出** | Logseq 兼容 journals 导出、含 #tag |
| 🔐 **可选加密** | 可选 AES-GCM 目录级加密 |
| 🧠 **离线 OCR** | PaddleOCR→ONNX WASM worker、按需下载模型 |
| 🤖 **BYO-LLM** | 多供应商 BYO-LLM 面板（Ollama/GLM/OpenAI 兼容） |
| 💾 **备份与恢复** | 计划 + 加密（.enc.zip）备份、还原点、回滚快照、云备份、完整性校验 |
| 🧹 **自动清理** | 按保留天数自动清理旧截图（策略/计划/轮询间隔） |
| ⏰ **定时导出** | 每日/每周自动导出（XLSX/CSV/JSON/PDF/ZIP/HTML/MD/Logseq） |
| 🔑 **恢复密钥** | AES-256 备份加密恢复密钥导出/导入 |

## 首次启动

1. **选择 AI 供应商** — GLM（智谱）或 Qwen（阿里百炼）
2. **填入 API Key** — 从供应商控制台复制粘贴
3. **测试连接** — 保存前自动验证 API 可用
4. **选择视觉模型** — 从可点击列表选择（或输入自定义模型 ID）

## 架构

```
┌──────────────────────────────────────────────────────────────┐
│                    Electron 桌面应用                           │
│  ┌─────────┐ ┌──────────┐ ┌───────┐ ┌──────────┐ ┌──────┐ │
│  │  监控   │ │  动态    │ │ 日记  │ │  看板    │ │ 问答 │ │
│  └────┬────┘ └────┬─────┘ └───┬───┘ └────┬─────┘ └──┬───┘ │
│       └───────────┴────────────┴──────────┴──────────┘      │
│                         IPC 桥接                              │
└───────────────────────────┬──────────────────────────────────┘
                            │
┌───────────────────────────┴──────────────────────────────────┐
│                     主进程 (Node.js)                           │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────────┐   │
│  │ 截图循环     │  │ 汇总周期     │  │ IPC 处理 (200 命令)│  │
│  │ (20s)        │  │ (10min)      │  │                  │   │
│  └──────┬───────┘  └──────┬───────┘  └────────┬─────────┘   │
│         │                 │                    │              │
│         ▼                 ▼                    ▼              │
│  ┌──────────────────────────────────────────────────────┐    │
│  │  services/ (helpers / summary / analytics / qa)      │    │
│  └──────────────────────┬───────────────────────────────┘    │
│                         │                                      │
└─────────────────────────┼──────────────────────────────────────┘
                          │ HTTPS
                   ┌──────┴──────┐
                   │ GLM 智谱    │
                   │  — 或 —      │
                   │ Qwen 阿里百炼│
                   └─────────────┘
```

### 五层数据管线

```
L1 (20s):   desktopCapturer → PNG → AI 视觉 → data.json (NDJSON 追加)
L2 (10min): collectBlockRecords → AI 文本 → summaries JSON (7 分类)
L3 (每日):  全天的 summaries → AI 文本 → diary JSON (增量保护)
L4 (聚合):  summaries 多日聚合 → 统计/排行/时段分布
L5 (问答):  3 轮 Agentic 关键词搜索 → AI 回答
```

### 模块结构

```
life-progress/
├── assets/                    应用图标 / 赞赏二维码 / logo
├── data/                      运行时数据 (screenshots/summaries/diaries/log-details)，与源码分离
├── vendor/xlsx                内置 xlsx（表格导出）
└── src/
    ├── main.js              (3860L)  Electron 主进程 (IPC + 托盘 + 定时器 + 调度)
    ├── main-state.js        (161L)   共享运行时状态（唯一真源）
    ├── config.js            (1071L)  配置：供应商/常量/getter（审计/端点/指纹已拆到 services）
    ├── glm.js               (275L)   AI API 客户端 (GLM/Qwen)
    ├── engine.js            (62L)    服务桶导出
    ├── preload.js           (312L)   IPC 安全桥接 (200 命令白名单)
    ├── renderer.html        (1468L)  前端 UI + 标签页
    ├── renderer.css         (1434L)  前端样式
    ├── renderer/            (5 + features/12)  前端逻辑模块（按业务域）
    ├── handlers/            (31)     IPC handler 模块（工厂 + ctx 注入，薄路由）
    ├── scripts/             (11)     校验/审计脚本 (npm test)
    └── services/            (35 + export/14)
        ├── summary.js + summary-data.js + summary-diary.js
        ├── analytics.js + analytics-dimensions.js + analytics-focus.js
        ├── export/ (csv / pdf / xlsx / zip / json-day / json-export / logseq / manual-notes / packages / renderers / snapshot / estimate)
        ├── backup.js / audit.js / endpoint.js / fingerprint.js (P3/P5 拆分域)
        ├── importer.js / search.js / dir-encrypt.js / pipes.js / kanban.js
        ├── updater.js / qa.js / providers.js / privacy.js / tags.js / goals.js
        ├── offline-ocr.js / statviews.js / manual.js / capture-mode.js / customize.js
        └── data-access.js / utils.js / date-utils-shared.js / log.js / sections.js / theme.js
```

## 快速开始

### 方式一：直接安装（推荐）

前往 [Releases](https://github.com/SpiralQWQ/life-progress/releases) 页面下载最新安装包，运行安装，首次打开会弹出配置向导——选择供应商（GLM/Qwen）、填入 API Key 即可。

### 方式二：源码运行

```bash
# 1. 进入应用目录
cd life-progress

# 2. 安装依赖
npm install

# 3. 启动（首次打开会弹出配置向导）
npm start
```

**前置要求**：Node.js 18+，GLM API Key 从 [open.bigmodel.cn](https://open.bigmodel.cn) 获取，
或 Qwen API Key 从 [百炼控制台](https://bailian.console.aliyun.com) 获取。

### 方式三：打包 Windows 安装包（可选）

```bash
npm run build
```

生成 Windows NSIS 安装包到 `dist/` 目录。

## 历史功能（v1.2.3 及更早）

### 🎨 视觉自定义

设置页 → 外观设置新增 5 个滑块：

| 设置项 | CSS 变量 | 范围 | 说明 |
|:-------|:--------:|:----:|------|
| **字体大小** | `--content-font-size` | 10–28px | 所有 UI 文字等比例缩放 |
| **背景透明度** | `--bg-opacity` | 5–90% | 内容面板透明效果 |
| **背景颜色** | `--accent-color` | 颜色选择器 | 强调/背景色相 |
| **闪光特效** | `--flash-op` / `--flash-dur` | 0–100% | 单一滑块：透明度(0→1) & 速度(3→0.5s) |
| **流动特效** | `--flow-op` / `--flow-dur` | 0–100% | 单一滑块：透明度(0→1) & 速度(5→1s) |

所有值通过 IPC `set-visual-setting` 持久化到 `settings.json`，通过 CSS 自定义属性实时生效，无需重建 DOM。

### 🔗 自定义供应商

除了内置的 GLM 和 Qwen，现在可以接入任意 OpenAI 兼容 API：

1. 在供应商下拉中选择 **Custom（第三方）**
2. 输入你的 **Endpoint URL**（如 `https://your-api.com/v1/chat/completions`）
3. 输入你的 **Model ID**（如 `gpt-4o-mini`）
4. 输入你的 **API Key**
5. 点击 **测试** 按钮验证连通性，通过后自动保存

端点地址和模型名与 API Key 一起存储在 `settings.json` 中。

### 📂 数据目录

- **浏览** 按钮打开原生文件夹选择器 → 截图/汇总/日记即时重定向
- **重置** 按钮恢复到默认目录
- 动态 getter（`ROOT` / `SUMM_DIR` / `DIARY_DIR`）优先使用 `_dataRoot`

### 📋 数据管理面板

按日期浏览截图数量，然后执行：

| 操作 | 说明 |
|:----|------|
| **压缩** | 将某日截图打包为 ZIP 下载 |
| **删除** | 删除某日全部截图 |
| **导出** | 将截图 + 汇总打包为便携 ZIP |

### 🖥️ 系统托盘

关闭窗口时：
- **确认弹窗**：后台运行 / 彻底关闭 / 取消
- **后台运行**最小化到托盘 — 点击托盘图标恢复
- **托盘右键菜单**：显示主窗口 / 退出
- 仅真正退出时才销毁托盘图标（`isQuitting` 守卫）

### 🔒 定时器断路器

- `_summBusy` / `_diaryBusy` 守卫变量防止回调重入
- `tick()` 使用剩余时间调度而非固定间隔
- `startSummCycle()` 在 `finally` 中重置 `isSummarizing`，防止死锁
- `processQueue()` 在 setTimeout 回调中完整 `await`，确保顺序执行
- `initDashboard()` 重新赋值前清除旧定时器，杜绝泄漏

## 配置

### 运行时配置（GUI 设置页）

| 参数 | 说明 |
|:-----|------|
| **AI 供应商** | GLM 智谱 / Qwen 阿里百炼，下拉切换 |
| **API Key** | 输入后自动测试连接，通过才保存 |
| **视觉模型** | 点击列表选择，或自定义模型 ID |
| **外观设置** | 自定义背景/AI头像/用户头像 |

### 文件配置 (config.js)

| 参数 | 默认值 | 说明 |
|:-----|:-----:|------|
| `INTERVAL` | 20000ms | 截图间隔 |
| `MODEL` | 按供应商动态切换 | 视觉+文本模型 |
| `MAX_W` | 1280px | 截图缩放宽度 |
| `SUMM_INTERVAL` | 600000ms | 10 分钟汇总间隔 |
| `MAX_LOGS` | 40 | 前端日志条数 |

## 七分类体系

| 分类 | 颜色 | 触发场景 |
|:-----|:---:|------|
| 工作 | `#6b9cf7` | 编程、文档、会议、调试 |
| 学习 | `#9b7cf7` | 课程、阅读、笔记、研究 |
| 娱乐 | `#5bc0c8` | 游戏、视频、音乐 |
| 社交 | `#f09060` | 聊天、邮件、社区 |
| 空闲 | `#5a5a6e` | 锁屏、闲置、屏保 |
| 创作 | `#e890c0` | 设计、写作、绘画 |
| 系统 | `#90b890` | 终端、文件管理、系统配置 |

## 核心特性

- **双供应商**：首次选择 GLM/Qwen，零配置切换；还支持自定义第三方供应商
- **视觉自定义**：字体大小、背景透明度/颜色、闪光/流动特效
- **数据管理**：按日压缩/删除/导出，日期网格浏览
- **系统托盘**：关闭到托盘、后台运行、确认弹窗
- **NDJSON 存储**：O(1) 流式追加写入，兼容旧 JSON 数组格式
- **物理按压反馈**：0.05s `scale(0.96)` + 内阴影 + brightness 动画
- **莫兰迪暗色主题**：玻璃拟态风格，WCAG AA 对比度
- **增量日记**：仅块数增加时覆盖；手动 `force=true` 强制更新
- **PNG 容错**：计数、时段、汇总均以 PNG 文件为准，不依赖损坏的 data.json
- **原子化定时器**：`finally` 块检查运行状态；`stop()` 强制清除
- **定时器断路器**：`_summBusy`/`_diaryBusy` 守卫、死锁恢复、原子调度
- **日志详情页**：每 30 分钟活动明细、时间段大标题、OCR 原文全量、手动备注、自动+手动整理、纯文本可永久保存
- **统计面板**：分类占比、软件 Top、专注连击、今日 vs 昨日
- **周报自动生成**：每周自动汇总活动
- **全文搜索**：日志 / OCR 原文 / 手动备注 / 日记
- **完整导出**：日志概览 + 详情 + 截图、周导出、HTML 可打印 PDF、敏感遮蔽
- **通用自定义层**：项目别名、分类覆盖、时间覆盖、日标签
- **手动补记**：记录屏幕之外活动 + 屏幕之外时间标注
- **目标与习惯追踪**：进度条与达成率
- **人生时间轴**：人生事件时间线 + 历史上的今天
- **AI 周回顾信**：每周 AI 回顾
- **隐私保险柜**：导出遮蔽开关 + 敏感串扫描
- **桌面托盘**：今日活跃、当前项目、导出今日

## IPC 接口 (200 命令，白名单见 src/preload.js)

> 完整 200 命令清单见 `src/preload.js` 的 `CMD_WHITELIST`（单一咽喉点）；以下为代表命令。

`start` · `stop` · `status` · `config` · `open-dir` · `get-summaries` · `get-diary` · `generate-diary` · `get-diary-dates` · `get-dashboard` · `get-heatmap` · `get-hourly` · `qa-ask` · `test-api` · `test-custom-api` · `get-key-status` · `set-key` · `set-model` · `clear-key` · `open-url` · `open-file` · `get-providers` · `start-summary-cycle` · `clear-all-data` · `quit` · `select-image` · `get-appearance` · `reset-appearance` · `get-visual-settings` · `set-visual-setting` · `select-data-dir` · `set-data-dir` · `get-data-dates` · `compress-date-data` · `delete-date-screenshots` · `export-date-data`

## 安全设计

- API Key 存储在 `%APPDATA%/LifeProgress/settings.json`，不硬编码在代码中
- `contextIsolation: true` + `nodeIntegration: false`
- Preload 仅暴露 `cmd()` + `onUpdate()` 两个方法
- **Stateless test-before-save**：保存配置前先用传入参数测试 API，通过才落盘，无竞态条件
- **DOM XSS 彻底防御**：纯 DOM API（createElement + textContent）+ `esc()` 转义 + `encodeURIComponent` 双层编码
- **Timer 重入防护**：重启动时清除全部定时器引用，无内存泄漏
- **Magic Number 校验**：上传的图片经文件头验证，防伪造扩展名
- **文件存在性检查**：`get-appearance` 自动清理已丢失的图片引用，静默回退默认
- **视觉 Key 白名单**：`src/handlers/visual.js` 仅接受 `ALLOWED_VISUAL_KEYS` 中定义的 Key
- **命令注入防御**：`execFileSync` + `JSON.stringify` 参数传递替代 `execSync` shell 拼接，彻底消除注入
- **API Key 泄露防御**：导出时从打包的 `settings.json` 中剔除密钥
- **本地文件安全**：专用 `open-file` IPC 使用 `shell.openPath()` — 不走协议校验绕过路径
- **日期格式校验**：压缩/删除/导出功能使用 `/^\d{4}-\d{2}-\d{2}$/` 正则过滤，防止路径遍历攻击
- **协议校验**：`open-url` 通过 `new URL(url).protocol` 验证链接协议

## 已知问题

| # | 严重度 | 描述 |
|:--|:-----:|------|
| 1 | 中 | Q&A 3 轮搜索耗时 10-20s，暂无流式输出 |
| 2 | ~~中~~ 已解决 | 自动清理已上线（设置 → 自动清理，按保留天数策略清理） |

## 贡献

欢迎任何形式的贡献——Bug 反馈、功能建议、Pull Request 都很有帮助。提交前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 并遵守我们的 [行为准则](CODE_OF_CONDUCT.md)。

## FAQ

**Q: 数据存在哪里？**
A: 所有运行数据都在应用的 `data/` 目录下（截图/汇总/日记）。源码在 `src/`。可在 设置 → 数据管理 更改数据根目录。

**Q: 你们会看到我的屏幕吗？**
A: 不会。分析通过你选择的云端 AI 供应商（GLM/Qwen）完成，API Key 由你自己掌控。截图只发给该供应商做分析，且隐私排除列表可让你在数据离开电脑前遮蔽进程/关键词/PII。

**Q: 需要哪个 AI 供应商？**
A: GLM（智谱）或 Qwen（阿里百炼）任选其一——需要从供应商控制台获取自己的 API Key。也支持自定义 OpenAI 兼容端点。

**Q: 离线能用吗？**
A: 核心的采集和存储离线可用，但 AI 分析需要联网访问你选的供应商。可选离线 OCR（PaddleOCR→ONNX）可在无网络时辅助文字识别。

**Q: 如何备份数据？**
A: 设置 → 备份与恢复 提供计划 + 加密备份、还原点、回滚快照、云备份。

**Q: 我的 API Key 安全吗？**
A: 存放在系统保护的 AppData 目录，永不硬编码，导出时自动剔除。

## 路线图

- **流式问答** —— 实时流式输出，替代当前 10–20 秒的往返等待
- **更多平台** —— macOS / Linux 版本
- **更多语言** —— 界面多语言（不止中英）
- **插件生态** —— 更丰富的 Pipes 插件与第三方集成
- **完全离线分析** —— 本地视觉模型，彻底摆脱网络

## 相关文件

- `CHANGELOG.md` — 完整版本历史（英文）
- `CHANGELOG_zh.md` — 完整版本历史（中文）
- `README.md` — 英文说明
- `assets/logo.png` — 应用图标（由 CSS 机器人眼渲染截图得到）

## 许可证

采用 **AGPL-3.0** 与**商业许可**双授权。

- **开源** — 代码以 AGPL-3.0 授权（见 [LICENSE](LICENSE)）。修改必须保持开源，包括网络服务。
- **商业** — 闭源或商业用途，参见 [COMMERCIAL.md](COMMERCIAL.md) 获取商业许可。

## 💛 支持 / 打赏

如果这个项目对你有任何帮助，欢迎请我喝杯咖啡。这完全是自愿的——无论是否支持，项目都保持免费开源。对于独立开发者来说，每一份小小的认可都弥足珍贵。

<p align="center">
  <img src="assets/donate_wechat.jpg" alt="微信支付" width="200">
  <img src="assets/donate_alipay.jpg" alt="支付宝" width="200">
</p>

<p align="center"><i>感谢你耐心读到这里。🙏</i></p>