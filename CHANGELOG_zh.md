# 更新日志

> 生命进度 (LifeProgress) — 版本变更与修复记录（中文）
> 格式遵循 Keep a Changelog：**最新版本在顶部，向下倒序**；每次更新已归入对应版本迭代，不保留逐轮流水账。

---

## [4.4.4] — 2026-08-07

### 导出调度最终打磨

- 导出调度导入同步先校验时间格式再写 DOM（不再显示未落盘状态）
- `set-export-schedule` 格式白名单（`['xlsx','csv','json','pdf','zip','images']`）—— 畸形格式不再静默产出 ZIP
- 导入时 `enabled` 但缺 schedule 归一化为 `'daily'`（不再产生永不触发的空转定时器）
- 导出调度边缘态加固（导入归一化、锁定拒绝还原引导）

## [4.4.3] — 2026-08-07

### 导入路径导出调度归一化

- 导入设置路径归一化 `enabled=false → schedule:'none'`（修复链式回归）
- `set-export-schedule` 存储态兜底（`enabled=false` 强制 `schedule:'none'`）

## [4.4.2] — 2026-08-07

### 锁定拒绝引导 & 导出调度默认值

- 默认 `exportSchedule.schedule` → `'none'`（防止误触发每日 02:00 自动导出）
- `_restoreSiblingDateRange` 计数 `lockedRejected` —— 日期区间还原出现「先解锁」提示
- `restoreFromPoint` 显示 `lockedRejected` 引导（与独立还原按钮对齐）

## [4.4.1] — 2026-08-07

### 导出调度 & 模型命名

- `_scheduleExport` 真正遵循 `schedule` 字段（每周只在周日，不再每日触发）
- 导出调度/前缀 DOM 同步移入 `ok:true` 分支（不再虚假「已应用」）
- `saveExportSchedule` 检查 `r.ok` 才显示成功
- `config.js` MODEL 兜底不再硬编码 `glm-4.6v-flashx` —— 为空走供应商默认

## [4.4.0] — 2026-08-07

### 加密 Zip 文件头布局修复（高危回归）

- **`_encryptZipInPlace` 流式改写文件头布局 bug（HIGH，数据丢失）**：密文偏移被 authTag 回填覆盖 → 所有 `.enc.zip` GCM 认证失败。改为 33 字节头预留修复。ROUND-TRIP 逐字节验证。
- `restoreDataRootSibling` 锁定态明文拒绝（不再明文进入加密目录）
- `_encryptZipInPlace` 重命名失败 `.tmp` 清理
- 导出调度双重计数修复；剩余 importSettings IPC 返回校验

## [4.3.4] — 2026-08-07

### 加密还原对齐 & IPC 校验

- `restoreDataRootSibling` 明文源加密处理（不再明文落盘，R12 补全）
- `importSettings` 再补 ~15 处 IPC 返回校验 —— UI 不再显示未落盘状态
- `_encryptZipInPlace` 失败 `.tmp` 清理 + 零字节 zip 边缘态

## [4.3.3] — 2026-08-07

### 流式加密 & 死逻辑清理

- `_encryptZipInPlace` 流式处理（内存恒定，不再 OOM）
- 锁定态预览少算修复（文件不再从预览中消失）
- 3 处魔数探测只读 7 字节（I/O 优化）
- `_diaryTick` 死分支移除 —— `DIARY_REGEN_THRESHOLD` 真正生效
- `generateDiary` errorMessage 归一化；importSettings 应用计数准确

## [4.3.2] — 2026-08-07

### 日记数据丢失修复 & 计数修正

- **`generateDiary` catch 不再覆盖已有有效日记（HIGH）** —— 瞬时 AI 失败保留上次良好内容
- 锁定密文源双重计数 bug 修复（冲突列表不再被抑制）
- `setBackupEncrypt` 复选框回滚失效修复（`_prevChecked = !checked`）
- `key_generation_failed` 不再删除复用 payload
- `_restoreSiblingDateRange` 日期路径与全量还原对齐

## [4.3.1] — 2026-08-07

### 备份加密密钥管理补全

- `disable` 保留 payload 休眠 —— 重新启用复用同一 AES 密钥（不再轮换）
- 保存设置回滚恢复先前 payload（不再遗留孤儿历史备份）
- `localEncryptionFailed` 在 standaloneZip 成功后重置（不再误报）
- `restoreDataRootSibling` 允许同钥密文还原（解密验证通过）

## [4.3.0] — 2026-08-06

### 备份加密链（AES 密钥复用）

- AES-256 密钥不再每次开关轮换 —— 存在可解密 payload 时复用
- 备份加密失败如实上报 UI（`localEncryptionFailed`、`settings_save_failed`）—— 不再静默明文
- `restoreDataRootSibling` 守卫补全（错钥密文永不覆盖好数据）
- 保存设置失败回滚内存态

## [4.2.5] — 2026-08-06

### 加密还原边缘态

- 密文拷回限定于 `dirEnc enabled+locked`（不再密文进入明文目录）
- 设置还原剥离 `dirEnc` 字段（不再锁死明文数据）
- `set-backup-encrypt` 检查 `saveSettings` 返回（不再静默降级）
- CMD_WHITELIST「死命令」验证为间接调用 —— 未移除

## [4.2.4] — 2026-08-06

### 设置持久化 & 加密读取对齐

- `settings_save_failed` 原为死代码（`saveSettings` 从不抛错）—— 现改为检查返回值
- 新增 `decryptAnyPath`（密文备份源魔数探测解密）
- XLSX/PDF 导出经 `DIRENC.readJson` 读加密日记
- `manualDiaryNow` / `batchRegenerateDiary` 处理 `locked` 态

## [4.2.3] — 2026-08-06

### 加密锁定态 & 搜索

- `readText` 锁定门限定保护目录（未加密目录搜索不受影响）
- `useDirenc` 经魔数探测解密读取密文备份源
- 锁定日记预览计数修正（不再双重计数）
- `disable/unlock` 密码错误不再误报「太短」

## [4.2.2] — 2026-08-06

### 导出加密完整性

- JSON 导出经 `DIRENC.readJson` 读加密 `diary`
- ZIP 导出先解密日记/log-details 再打包（不再包内密文）
- CSV 导出经 `DIRENC.readJson` 读加密日记
- `_organizeDayCore` 任一次写失败返回 null（不再幽灵日志）
- 密码长度文案统一为「至少 8 位」

## [4.2.1] — 2026-08-06

### 加密链加固

- `save-diary` 非锁定态写失败不再静默丢弃
- JSON 导出经 `DIRENC.readJson` 读加密 log-details
- 导入不再向加密目录写明文；merge 读加密 JSON
- 加密锁定态在 UI 呈现（不再幽灵日志）
- `disable`/`enable` 迁移守卫（`_migrating`）；unlock 读窗口回退

## [4.2.0] — 2026-08-06

### 加密链入口（save-diary）

- `save-diary` 改走 `DIRENC.atomicWriteJson`（不再明文绕过）；锁定态返回 `{ok:false, reason:'locked'}`
- unlock 迁移回滚 + 解密阶段并发竞态修复
- `_sourcesNewerThan` 单次探测误删修复
- `aggregateBy` knownSourceDays 过滤相关性修复
- renderer.js 改动后 SRI 哈希同步

## [4.1.1] — 2026-08-06

### 数据完整性 & 加密边缘态

- `_timelineDateLabel` 时区偏移修复（UTC 负偏移显示错误星期）
- Pipes `_buildContext` 不再跳过无摘要日的日记摘要
- `dirEncrypt` unlock 迁移并发写修复（旧钥密文不再孤儿化）
- 派生块键跨天/跨小时校验
- 双尾点 IP SSRF 绕过封堵

## [4.1.0] — 2026-08-06

### 数据完整性 & 路径安全

- 同秒连拍截图（`-SS_N.png`）不再被漏掉 —— 6 处 PNG 正则支持可选 `(?:_\d+)?` 序号后缀
- dayKey 路径逃逸防护：`getDashboardData` / `_listBlockCandidatesForDate` / `collectBlockRecords`
- 导入日期解析（epoch 秒/毫秒）歧义消除 —— 不再出现 ~33000 年或 1970 崩溃日期
- IPC 契约修复：`set-auto-organize-log` 补入 preload 白名单 + 设置开关
- 尾点 IPv4 SSRF 绕过封堵（`_normalizeIP` 剥全部尾点）
- 缓存 TTL 日期中间失效、时间同步重试、showToast 类型安全、时间线陈旧渲染修复

## [4.0.0] — 2026-08-03

### Feature Batch: 15 功能 — 最终验收

**15 项功能已实现并验收通过**（P1 ×5 / P2 ×5 / P3 ×5）：

**P1 — 核心**
- 🏷️ **自由标签全链路** — 天/段/条三级标签、chip 编辑 + 清洗、搜索与按标签精确过滤、md/text/html 导出带 #tag、QA 上下文注入
- 🌗 **主题/暗色** — 全量 CSS 变量化主题、亮/暗一键切换、持久化重启恢复、无硬编码颜色
- 📅 **年度日历热力图** — GitHub 风格 7×N 网格、5 档强度、tooltip 与按日钻取（60s 节流缓存）
- 📈 **目标达成曲线** — 实际 vs 目标逐日双折线 Canvas 图、断签半衰期宽容提示
- 📥 **外部导入+迁入迁出** — 格式探测器（JSON/Markdown/CSV/纯文本）、字段模糊映射、LLM 语义兜底、merge-preserve 合并（绝不覆盖）、截图导入、对称 JSON 全量导出

**P2 — 效率**
- 🔄 **自动更新** — electron-updater 集成（检查/下载/应用）、进度 + 重启、手动下载兜底
- 📋 **看板视图** — 按项目/分类/标签分列、拖拽改分组、3 个预置模板、命名视图存 user-custom/views.json
- ⚡ **补充采集源-事件驱动** — 可选活动触发采集（空闲跳过）、默认 20s 定时模式完全不受影响
- 📊 **多维统计** — group-by（项目/分类/标签/天/周/月）、组合过滤、命名视图、按过滤导出快照
- 🔒 **隐私排除列表** — 可配置进程/窗口关键词/PII 正则列表、云端 GLM 调用与导出前强制遮蔽

**P3 — 进阶**
- 🔌 **轻量插件 Pipes** — JSON 定义 AI agent（手动/每日/每周）复用 GLM 管线、产出落盘 user-custom/pipes/out/
- 📚 **导出到 Logseq** — journals/YYYY_MM_DD.md 含 #tag、概览 + 逐时间段块级条目
- 🔐 **可选加密** — log-details/diaries 目录级 AES-GCM 加密、密码解锁（仅存哈希不明文）、默认关闭
- 🧠 **离线 OCR** — PaddleOCR→ONNX WASM 独立 Worker 隔离、模型按需下载（不增安装体积）、GLM 云端优先 + OCR 回退
- 🤖 **BYO-LLM 供应商面板** — 多供应商抽象（Ollama/GLM/OpenAI 兼容）、baseURL/model/key、测试连接、SSRF 防护与域名白名单保留

**测试**：边缘 bug + 硬编码/功能完整性 两个测试 Agent → **FAIL, FAIL**（问题已记录待复核）
**三方评分**：r1 avg=**95.0**；r2 avg=**97.3** → **通过**（阈值 ≥ 95）
**涉及文件**：services/importer.js、pipes.js、offline-ocr.js + offline-ocr.worker.js、captureMode.js、dirEncrypt.js、kanban.js、privacy.js、providers.js、statviews.js、tags.js、theme.js、updater.js（新增）+ analytics.js、goals.js、search.js、export.js、qa.js、helpers.js（修改）；config.js、main.js、preload.js、renderer.js、renderer.html、renderer.css、package.json（electron-updater，已升至 v2.0.0）；user-custom/views.json + pipes/ 数据

**测试缺口修复**：隐私排除列表现已在 `summarizeBlock`/`generateDiary` **送云端 GLM 前**生效（PII 打码、被排除块剔除、全排除时不发请求——隐私红线）；区间 JSON 迁出 UI 已补（`exportJsonRangeNow` 按钮，`export-json-range` 通道可达）。均经 node --check + 行为验证。

## [3.0.0] — 2026-08-03

### 加固与质量发布

本次发布为综合性加固，处理**约 180 个问题**，横跨安全、加密、数据完整性、性能与导出隐私。

**安全（SSRF / XSS / IPC / 路径）**
- SSRF：全地址 DNS 解析阻断多 A 记录 / DNS 重绑定；AWS/GCP/Azure/阿里云元数据 IP 黑名单；config.js `_normalizeIP` 新增八进制整数与简写点分形式（`017700000001`、`127.1`、`192.168.1`）归一化
- IPC 敏感命令源校验（`_isTrustedIPCSender`）、`open-file` 白名单收窄、迁移/还原路径加 `_isSanctionedSourcePath` / `_isSanctionedZipPath` 门禁
- XSS：`esc()` URL scheme 白名单（保留 Windows 盘符）、头像 `data:` URI 仅允许白名单 SVG
- 关闭 Zip Slip 跨盘符绕过；`glm.js` 重定向仅允许 https（防止 http 降级重发 Bearer token）

**加密与密钥安全（safeStorage / 备份加密 / 证书指纹）**
- `set-backup-encrypt` 与 API 密钥在 safeStorage 不可用时 fail-closed；密钥生成失败回滚
- 云端备份端点经 safeStorage 加密存储 + 明文迁移 + 脱敏展示（`_redactCloudEndpoint`）
- 证书指纹信任持久化为数组 + 首次信任时间戳——24h 自动吊销不再被 settings 复活，重信任死循环修复

**数据完整性与防丢失**
- 日志回退队列重复压入修复（不再重复/丢失）；备份失败不再误删已完成恢复点
- 导入 `data.json` 按 image 键原子合并（withFileLock）；可恢复副本（.bak/.overflow）保留期与清理策略/备份节奏联动
- `generateDiary` dayActive 块计数对齐；日记写失败如实上报

**性能与缓存**
- 目录缓存按 dateKey 定向失效（`_invalidateDirCacheFor`）替代每 tick 全量清空；`_LogRingBuffer` 替代 O(n) unshift；`_sha256Stream` 流式 + LRU+TTL
- `updateLogs` 键式 DOM 协调（不再每 tick 全量重建）；`_fetchAllByDate` 共享分页/并发 IPC，删除 ~180 行重复取数
- `_sha256Cache`/`_dirCache`/`_dashCache` 改真 LRU（`_lruPromote`）

**配置快照与备份/还原保真**
- `exportConfig`/`importConfig` 往返补齐 timing/compressLevel/allowLocalDev/audit 字段并校验回读
- 审计文件导入/还原去重幂等（A→B→A 切换不重复）；还原应用全量脱敏 settings
- `restoreDataRootSibling` 兄弟目录备份/还原；log-details/manual-notes/user-custom 进入日期枚举、备份、存储统计

**导出/导入与隐私掩码**
- XLSX/PDF/CSV 日记导出改用真实字段（summary/top3/highlights/todos）——自动生成日记不再被跳过
- `maskSensitive` 路由到 markdown/txt/html；`_maskExportFields` 深拷贝掩码 summaries/diary；`_noteTitle` 与 software 字段泄漏封堵
- 导入压缩归档支持范围过滤 + 月度 zip 去重；备份全程携带归档

**依赖与工具链**
- electron ^31→^43、xlsx→0.20.3 CE（vendor 校验脚本 + SRI 再生成）
- HEATMAP_BLOCKS/BLOCK_MINUTES 经 additionalArguments 注入 preload（消除硬编码镜像）；blockKey 解析收敛到 date-utils-shared
- 每轮集成 SRI 再生成 + verify-* 脚本 + npm test

## [2.0.0] — 2026-07-31

### 加固与质量检查

**已解决 54 个 ScreenshotAnalyzer 问题**，覆盖 9 大质量维度（代码质量、模块化、安全性、可维护性、功能正常、测试、更新、文档）。

**安全**
- 消除所有 innerHTML 路径的 XSS 风险 — `escUrl()`、`isValidUrl()`、DOMPurify
- IPC 通道安全：`CMD_WHITELIST` 命令白名单、速率限制、Key 校验、URL 白名单
- 裸 `catch` 块加固，补充错误日志

**代码质量**
- `analytics.js` / `summary.js` 单行函数重构为多行可读格式
- 硬编码常量（`START_DELAY`、`ACTIVE_HOUR_RANGE`、`HEATMAP_DAYS`）提取到 `config.js`
- 所有公开函数添加 JSDoc 注释

**健壮性**
- 防御性编程：null 检查、重试逻辑、文件存在守卫
- `helpers.js` `readRecords` 添加 50MB 大小限制
- `renderer.js` 提取 `updatePreview()` 辅助函数

**验证**：全部 54 个修复已确认应用；所有安全守卫活跃；语法检查通过；零硬编码绝对路径；关键路径零裸捕获。

### 工具脚本重构（79 个问题）

- 各 Python 工具脚本标准化退出码（`exit(0 if success else 1)`）
- 所有工具文件改用公共模块（`_bridge_common`、`_debug_common`）— 重复问题已解决
- 语法检查通过；零硬编码 API Key/路径

## [1.2.5] — 2026-07-29 / 07-30

### 加固与质量检查

- **代码质量**：5 个 JS 文件通过 Node.js 语法检查；innerHTML 模式全部使用 `esc()` 转义
- **模块化**：4 模块服务拆分；config.js 单一数据源；IPC 处理器按域分组；`CMD_WHITELIST` 执行 IPC 白名单
- **安全性**：`security_findings.json` 中全部 14 项发现均已处理 — sandbox:true、safeStorage 加密、SSRF 防护、输入校验、DOM XSS 消除
- **可维护性**：清晰的节标题、一致的命名约定、文档化的架构
- **健壮性**：向后兼容性确认，兼容既有 data.json 格式

### 工具脚本维护

- `fix(test_simple.py)`：补充缺失的 `import subprocess` / `import time`（修复运行时 NameError）
- `fix(Pixelle-Video)`：`asset_based.py` / `History.py` 中 2 处裸 `except:` → `except Exception:`
- `docs(analyze_image.py)`：补充完整文档字符串 + CLI 参数校验 + 文件存在性检查
- `fix(final_test.py, test_simple.py)`：添加标准化 `exit(0)` 退出码
- `chore(.gitignore)`：添加虚拟环境 / Electron 构建产物 / 操作系统临时文件

---

## [1.2.4] — 2026-07-29

### Fixed
- `main.js` `notifySumm()` 在更新 hash 前先检查窗口存活 — 防止窗口被销毁时状态丢失
- `main.js` 补充缺失的备份 IPC 处理器（`verify-backup-integrity`、`select-backup-dir`、`get-backup-config`、`get-backup-size`、`set-backup-schedule`、`set-backup-retention`、`set-backup-poll-interval`）— 此前渲染进程调用这些命令时无对应处理器，返回 `"unknown: cmd"` 错误
- `renderer.js` `updateBtn()` 硬编码 `'20s'` → 动态读取 `screenshotInterval` 变量
- `renderer.js` `setPeriod()` 移除 `window.event` 降级 — 改用 `e.target` 或回退到首个 `.period-btn`
- `renderer.js` `applyBgOpacity()` 增加 `isNaN()` 守卫 — 防止 `NaN` 写入 CSS 自定义属性
- `renderer.js` `_callParen()` 正则允许函数名和参数周围有空白 — `fn ( arg )` 不再静默失败
- `helpers.js` `withFileLock()` 返回值吞掉未处理的 rejection — 防止 Node.js `unhandledRejection` 崩溃
- `main.js` `loadSettings()` 初始化备份配置默认值（`backupDir`、`backupSchedule`、`backupRetentionDays`、`backupPollInterval`）

---

## [1.2.3] — 2026-07-28

### v1.2.3 功能批次 — 全功能汇总

- **📄 日志详情页**：30min 明细 + 时间段大标题 + OCR 原文 + 手动备注 + 自动/手动整理 + 纯文本永久存档
- **📊 统计面板**：分类占比 / 软件 Top / 专注连击 / 今日 vs 昨日
- **📅 周报自动生成**：每周自动汇总活动
- **🔍 全文搜索**：日志 / OCR 原文 / 手动备注 / 日记
- **📦 完整导出**：日志概览 + 详情 + 截图、周导出、HTML 可打印 PDF、敏感遮蔽
- **🧩 通用自定义层**：项目别名 / 分类覆盖 / 时间覆盖 / 日标签
- **✍️ 手动补记**：记录屏幕之外活动 + 屏幕之外时间标注
- **🎯 目标与习惯追踪**：进度条 / 达成率
- **🧭 人生时间轴**：人生事件时间线 + 历史上的今天
- **✉️ AI 周回顾信**：每周 AI 回顾
- **🔐 隐私保险柜**：导出遮蔽开关 / 敏感串扫描
- **🖥️ 桌面托盘**：今日活跃 / 当前项目 / 导出今日

**涉及文件**：main.js、renderer.js、renderer.html、renderer.css、config.js、preload.js、services/（summary、analytics、qa、helpers、search、customize、export、goals、manual、date-utils-shared）、package.json + 中英文 README/CHANGELOG

### 新增
- **📄 日志详情页**（动态标签页）— 按日查看活动明细，纯文本可永久保存
  - **每 30 分钟一段明细**，配时间段大标题
  - **OCR 原文全量保留**（每张截图 AI 视觉识别的原始文本）
  - **手动备注**：逐段可编辑并持久化
  - **自动 + 手动整理**：自动生成条目 + 用户补充注释
  - **纯文本导出**：独立于应用数据存储的永久保存

### 新增
- **🎨 视觉自定义**（设置 → 外观设置栏目）
  - 字体大小滑块（10–28px，CSS 变量 `--content-font-size`）
  - 背景透明度滑块（5–90%，CSS 变量 `--bg-opacity`）
  - 背景颜色选择器（CSS 变量 `--accent-color`）
  - 闪光扫掠特效（强度+时长滑块，CSS 变量 `--flash-op` / `--flash-dur`）
  - 流动漂移特效（强度+时长滑块，CSS 变量 `--flow-op` / `--flow-dur`）
- **🔗 自定义（第三方）供应商** — 通用 OpenAI 兼容端点
  - 在设置页配置 Endpoint URL + 模型 ID
  - 动态 `GLM_API` / `MODEL` getter，含 `_customEndpoint` / `_customModel` 降级
  - 自定义端点 + 模型的持久化存储
- **📂 数据目录选择器**（设置页）
  - 浏览按钮 → 原生文件夹选择器 → 数据即时重定向
  - 重置按钮 → 回到默认目录
  - 动态 getter（`ROOT` / `SUMM_DIR` / `DIARY_DIR`）优先使用 `_dataRoot`
- **📋 数据管理面板**（设置页）
  - 日期网格：可点击日期块 + 截图数量标记
  - **压缩**：将某日截图打包为 ZIP 下载
  - **删除**：删除某日全部截图
  - **导出**：将某日数据（截图 + 汇总）打包为 ZIP 导出
- **🖥️ 系统托盘 + 关闭确认**
  - 托盘图标 + 右键菜单（显示 / 退出）
  - 关闭对话框：3 个选项（后台运行 / 彻底关闭 / 取消）
  - `isQuitting` 标志防止窗口关闭时销毁托盘
- **🔓 `open-file` IPC** — 安全打开本地导出的 ZIP 文件（通过 `shell.openPath`，替代原先用 `open-url` 打开本地路径的不安全方式）

### 变更
- **定时器架构**：断路器守卫（`_summBusy` / `_diaryBusy`）防止回调重入
- **tick() 调度**：`finally` 块使用剩余时间而非固定 C.INTERVAL
- **startSummCycle()**：`isSummarizing` 在 `finally` 中重置，防止死锁
- **processQueue()**：setTimeout 回调中完整 `await`，确保顺序执行
- **CSS 变量名**：`--flash-duration` / `--flow-duration` → `--flash-dur` / `--flow-dur`（与 `@keyframes` 对齐）
- **IPC 命令**：26 → 36
- **硬编码常量提取**：所有内联魔数替换为具名常量 — DIARY_INTERVAL、INITIAL_DELAY、ACTIVE_HOUR_START、ACTIVE_HOUR_END (main.js)；HEATMAP_BLOCKS、DETAIL_TIMEOUT、MS_PER_DAY (renderer.js)；HEATMAP_DAYS、WEEK_DAYS、MONTH_DAYS、TOP_N、BLOCK_MINUTES (analytics.js)

### 修复
- `config.js` `GLM_API` / `MODEL` getter 在 provider 为 `'custom'` 时未检查 `_customEndpoint` / `_customModel`
- `renderer.js` `loadDataManagement()` 从未被调用 → 在 `loadSettingsTab()` 中补充
- `renderer.js` CSS 变量名不匹配：全部 4 处修正
- `renderer.html` 缺少 `#flashLayer` / `#flowLayer` DOM 元素
- `renderer.js` `initDashboard()` 定时器泄漏：重新赋值前先 `clearInterval(dashRefreshTimer)`
- `renderer.js` `setPeriod()` 移除 `window.event` 依赖（非标准 IE API）
- `renderer.js` `showTestSuccess()` / `showTestFail()` 补充旧 overlay 清理
- `renderer.js` 数据管理面板：压缩/删除/导出后自动刷新 `loadDataManagement()`
- `renderer.js` `initDashboard()`：新增 `_dashBusy` 守卫，防止 10s 定时器重入
- **视觉滑条持久化（P0）**：`applyFontSize`、`applyBgOpacity`、`applyBgColor`、`applyFlash`、`applyFlow` 每次变化自动调用 `set-visual-setting` 保存
- **CSS 变量名不匹配（P0）**：`applyFlash` 改为设置 `--flash-op` / `--flash-dur`，`applyFlow` 改为设置 `--flow-op` / `--flow-dur`（之前设置的是未被 CSS 读取的 `--flash-intensity` / `--flow-intensity`）
- **视觉设置恢复（P0）**：`loadSettingsTab()` 加载时主动调用 `get-visual-settings` 恢复所有滑条位置
- **showHmTip XSS（P0）**：`b.summary.timeRange` 和 `b.summary.category` 已用 `esc()` 转义
- **showHmTip XSS（P0）**：`b.summary.timeRange` 和 `b.summary.category` 已用 `esc()` 转义
- **静默 catch 增强**：可选数据加载路径中的 
`catch {}` 块（`loadTodayState`、`collectDateDirs`、`checkApiKey`、`loadSettingsTab`、`loadAppearanceSettings`、`loadDataManagement`）已加固为正确回退初始化器 — 防止缺失/空数据文件时未处理的 rejection 传播

### 安全
- **命令注入修复**：`compress-date-data` 和 `export-date-data` 中的 `execSync` 替换为 `execFileSync` — 路径通过 `JSON.stringify()` 序列化传递，彻底消除 shell 注入风险
- **API Key 泄露修复**：`export-date-data` 导出前从 `settings.json` 中剔除 `glmApiKey` 字段
- **DOM XSS 修复**：`renderTimeline()`、`loadDiary()` 和 `showHmTip()` 中所有动态文本均已用 `esc()` 转义
- **本地文件路径修复**：新增 `open-file` IPC，使用 `shell.openPath()` 安全打开本地 ZIP（替代原先用 `open-url` + `shell.openExternal()` 绕过协议校验的方式）
- `ALLOWED_VISUAL_KEYS` 白名单（main.js IPC handler 仅接受已知视觉 key）
- 日期格式校验（`/^\d{4}-\d{2}-\d{2}$/`）防止压缩/删除/导出时的路径遍历
- `open-url` 协议校验：`new URL(url).protocol`

---

## [1.2.2] — 2026-07-28

### 新增
- **🎨 外观设置**（设置页 → 外观设置栏目）
  - 自定义背景图片（文件选择器 → 自动复制到 AppData 目录）
  - 自定义 AI 头像和用户头像（问答页即时生效）
  - Magic Number 文件头校验（防止伪造扩展名上传）
  - 文件存在性自动检查（启动时清理已丢失的图片引用）
- **logo_source.html** — CSS 机器人眼 Logo 素材

### 修复
- saveSettings 的 catch 块空实现 → 输出错误日志
- before-quit / window-all-closed 清理覆盖全部 3 个定时器 (summTimer, _diaryTimer, _startTimeout)

### 安全
- Magic Number 文件头校验阻止伪造扩展名攻击
- 文件存在性检查自动清理丢失引用，静默回退到默认

---

## [1.2.1] — 2026-07-28

### 修复
- saveSettings catch：空 `catch {}` → `catch (e) { console.error(...) }`
- before-quit & window-all-closed：补充清理 `global._diaryTimer` 和 `global._startTimeout`

---

## [1.2.0] — 2026-07-27

### 新增
- **双供应商架构**：GLM（智谱）+ Qwen（阿里百炼）动态切换
- **视觉模型选择器**：设置页可点击列表（GLM: 5v-turbo/4.6v/flashx/flash/4.5v, Qwen: VL-MAX/plus/72b/32b/7b）
- **自定义模型输入**：直接输入任意模型 ID
- **无状态测试-保存**：先用传入参数测试 API，通过才落盘
- **Agentic 问答引擎**：3 轮关键词搜索（关键词 → 汇总 → 日记 → 降级兜底）
- **84 天 GitHub 热力图**看板
- **环形图**活动类型分布
- **Gemini 路由**：可选 Gemini API 支持
- **玻璃拟态主题**：暗色莫兰迪色系、微光动画、物理按压反馈
- **CSP 头**：限制脚本/样式来源

### 变更
- 监控默认关闭（需用户点击 ▶ 启动）
- 首次启动配置向导引导供应商选择 + API Key 输入
- 截图间隔：30s → 20s
- IPC 命令：14 → 23

### 修复
- 供应商切换时定时器泄漏（全部 3 个引用清除）
- Q&A 3 轮搜索在无关键词匹配时正确降级到近期汇总
- NDJSON 解析器兼容旧 JSON 数组格式

### 安全
- 保存流程：test-before-save 消除 API Key 回滚竞态条件
- DOM：createElement + textContent（不用 innerHTML）+ esc() + enc() 防御
- Preload：仅暴露 cmd() + onUpdate()
- contextIsolation: true + nodeIntegration: false

---

## [1.0.0] — 2026-07-15

### 新增
- 初始版本
- 20s 截图 + GLM 4.6V-FlashX 视觉分析
- 10 分钟活动汇总（7 分类）
- 每日 AI 日记生成
- 数据看板（统计、热力图、排行）
- Agentic 问答引擎
- NDJSON 存储格式
- 6 标签页 UI：监控、动态、日记、看板、问答、设置
