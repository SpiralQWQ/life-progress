# 更新日志

生命进度 (LifeProgress) 的所有重要变更记录在此。

---

## [4.5.1] — 2026-08-13

### 导入冲突天处理

- 导入诊断面板新增冲突天处理引导：本地已有数据的天（冲突天）可用下方「导入策略」下拉选择处理方式——跳过（保留本地）/ 覆盖（用导入数据覆盖）/ 合并
- 下拉选项语义标注冲突天处理（跳过冲突天·保留本地 / 覆盖冲突天·用导入数据）
- 默认跳过（安全，保护本地数据），确认后导入

---

## [4.5.0] — 2026-08-13

### 导出预览

- 导出前先预览：本次将导出的文件数 + 总大小 + 类型分布（截图/汇总/日记/日志详情/手动笔记），可展开查看文件清单，确认后才真正导出
- 覆盖 4 个按日期导出入口：今日 MD / 今日完整 / 本周 / 今日 HTML
- 新增 estimate-export IPC（只读扫描，不触发导出）

---

## [4.4.9] — 2026-08-13

### 监控页体验修复 + 崩溃修复（内部修复，无新功能）

- **修复崩溃**：`invalidatePendingCache` 引用未定义 `_summaryContentCache`（模块私有变量跨模块引用），FS 监听/切换数据目录/导入/恢复触发即 ReferenceError；改经 summary-data 导出方法清除
- **齿轮弹层**：原不弹窗、内联显示在配置信息下方 → 改悬浮弹层（fixed 定位 + 点击外部关闭）
- **配置信息排版**：原 4 列挤 5 项导致模型名折行 → 改 5 列自适应 + 单行截断
- **截断值悬浮全文**：数据目录/API 状态/模型名悬停柔和淡入显示完整内容
- **齿轮自定义输入框**：白底黑字 → 深色主题风格

---

## [4.4.8] — 2026-08-12

### 目录整改（内部重构，无功能变化）

- **P1**：services 统一出口（30+ 命名空间，新增 audit/endpoint/fingerprint）
- **P2**：helpers 分类出口（services/utils.js + services/data-access.js）
- **P3**：data-mgmt 业务下沉 services —— 导出（xlsx/pdf/zip/csv/json）、导入（importer.js）、备份（backup.js `runBackup`）、图库/数据（data-access.js）
- **P4**：renderer 语义化重组 —— features.js/features2.js 拆 12 个语义文件，3 个根文件改名
- **P5**：config.js 拆分 —— 审计（services/audit.js + importAuditRestore）、端点 SSRF（services/endpoint.js）、指纹（services/fingerprint.js，24h 自动吊销定时器随迁）
- **修复**：监控页齿轮区间传参 `{value:sec}`（原 `{num:sec}`）
- 代码瘦身：`data-mgmt.js` 2398→1188 行、`config.js` 2196→1071 行；外部接口零变化

---

## [4.4.7] — 2026-08-12

### 监控页改版（P4）

- 顶部状态栏：三色圆点（运行/分析中/出错）+ 多状态文字 + 齿轮快捷改截图间隔（5秒/20秒/60秒/自定义）
- 统计卡片：删"总记录"、新增"今日活跃时段"、今日在线改真实计时（随监控启停累计，跨天重置）
- 今日状态条：友好提示（"今日记录正常 · 0 次失败"）+ 失败细分（AI分析/截图/保存），点击展开
- 按钮行：打开今日文件夹 + "立即生成日记"改名并加悬浮提示
- 最近截图灯箱：点击预览放大、左右切换、Esc/✕ 关闭、分类角标 + 时间戳
- 分析详情：字段化展示（分类/时间/AI解读，去掉置信度）+ 固定的 🔍 详情按钮
- 活动分析与分析详情合并为"今日动态"，点击展开详情
- 运行日志：成功/失败颜色区分（失败条目淡红底）
- 时段分布：悬停浮窗（时段 + 截图数 + 分类占比）
- 配置信息：5 行（模型/尺寸/引擎/数据目录/API 状态），去掉重复的间隔
- 设置页：采集架构说明文案（定时采集/变化判定/5分钟兜底分析/OCR 兜底）
- 采集：事件驱动模式静态屏每 5 分钟兜底强制分析一次（防止长时间阅读同一文档被漏记）

## [4.4.6] — 2026-08-10

### 重构：目录结构（数据分离 data/ + 源码进 src/）

- **数据与源码分离**：全部运行时数据（screenshots/summaries/diaries/audit/manual-notes/user-custom）迁入独立 `data/` 目录；`config.js` 默认 `dataRoot` 解析到 `data/`
- **源码树归集**：全部源码移入 `src/` —— `main.js`、`preload.js`、`config.js`、`glm.js`、`engine.js`、`renderer.*`、`services/`、`scripts/`；图标（logo/avatar）移入 `assets/`
- **路径适配**：`package.json` main → `src/main.js`；build.files → `src/**` + `assets/**`（排除 data/）；`config.js` BASE 重算到项目根；renderer HTML/JS 资源引用与 vendor/updater require 调整；SRI 重新生成；README logo 引用更新
- **清理**：删除调试残留脚本（`_check_*`、`_html_ids.txt`、`_js_ids.txt`）与旧 `out_v200/` 构建产物（省 ~350MB）；截图 4.3GB 按备份删除
- 验证：`npm test` 全过、启动测试通过、require 链全解析、无硬编码绝对路径

## [4.4.5] — 2026-08-10

### 文档：架构设计文档

- 新增架构设计文档 —— 完整架构参考：IPC 分类（200 命令 / 13 功能域）、加密架构（dirEncrypt AES-GCM / backupEncrypt / safeStorage）、目录规范、采集架构（定时 / 事件 / OCR 兜底）、五层数据管线、模块职责（24 services）、安全设计
- 本次为纯文档工作，未改动任何源码

## [4.4.4] — 2026-08-07

### 导出调度最终打磨

- 导出调度导入同步先校验时间格式再写 DOM（不再显示未落盘状态）
- `set-export-schedule` 格式白名单（`['xlsx','csv','json','pdf','zip','images']`）—— 畸形格式不再静默产出 ZIP
- 导入时 `enabled` 但缺 schedule 归一化为 `'daily'`（不再产生永不触发的空转定时器）
- 导出调度边缘态加固（导入归一化、锁定拒绝还原引导）

**详细修复记录**

- **renderer.js — export-schedule 导入时间验证（低危）**：同步 DOM 前不验证 exportTime 格式，main 端 set-export-schedule 用正则拒绝畸形时间但返回 ok:true → 导入报成功但显示时间未持久化（input[type=time] 把非法值清空成 blank）。修复：同步 DOM 前验证 `/^\d{1,2}:\d{2}$/`，不合法跳过同步。
- **main.js — set-export-schedule format 无白名单（低危）**：持久化 data.format 无白名单（exportTime 有正则），畸形 format 被存 → 调度导出 expFmt 穿过所有命名分支落入 legacy ZIP 块（静默产出 ZIP 而非配置格式），DOM 下拉无匹配 option 变空白。修复：format 白名单 `['xlsx','csv','json','pdf','zip','images']` 在单一咽喉点拦截。
- **renderer.js — enabled+缺 schedule 惰性定时器（低危，Round 17 镜像边界）**：R17 只归一化 disabled 方向；导入 {enabled:true} 缺 schedule 送 undefined+true，main 保留 'none' → enabled:true+schedule:'none' 惰性定时器永不触发且 UI 显示关闭。修复：`_effSched` 补 enabled===true 缺 schedule 时 'daily'。

## [4.4.3] — 2026-08-07

### 导入路径导出调度归一化

- 导入设置路径归一化 `enabled=false → schedule:'none'`（修复链式回归）
- `set-export-schedule` 存储态兜底（`enabled=false` 强制 `schedule:'none'`）

**详细修复记录**

- **renderer.js/main.js — export-schedule 导入路径绕过归一化（中危，Round 16 连锁回归）**：importSettings 的 export-schedule DOM 同步绕过 R16 的 enabled=false→'none' 归一化——导入含 enabled:false+schedule:'daily' 的旧版/手改设置时，下拉框回显『每日』，用户改格式重派 'daily' 静默开启每日 02:00 自动导出（正是 R16 要消除的缺陷从导入路径复现）。修复：renderer 用归一化 `_effSched`（enabled===false 时 'none'）发送+同步 DOM+时间框显隐；main.js set-export-schedule handler 末尾加 `if(!settings.exportSchedule.enabled) schedule='none'` 存储态兜底。

## [4.4.2] — 2026-08-07

### 锁定拒绝引导 & 导出调度默认值

- 默认 `exportSchedule.schedule` → `'none'`（防止误触发每日 02:00 自动导出）
- `_restoreSiblingDateRange` 计数 `lockedRejected` —— 日期区间还原出现「先解锁」提示
- `restoreFromPoint` 显示 `lockedRejected` 引导（与独立还原按钮对齐）


**详细修复记录**

- **main.js/renderer.js — 默认 exportSchedule 误开启定时导出（中危/功能）**：默认 settings.exportSchedule={enabled:false,schedule:'daily'}，renderer loadExportSchedule 只看 r.schedule 不看 r.enabled → UI 显示『每日』+时间框可见，用户改格式时 _saveExportSchedule 重派 'daily' → set-export-schedule 据 schedule!=='none' 置 enabled=true → 意外开启每日 02:00 自动导出。修复：①默认 schedule:'none'；②get-export-schedule enabled===false 时规范化强制 schedule:'none'；③loadExportSchedule enabled===false 时强制 'none' 并隐藏时间框（三层兜底手改 settings.json 的不一致状态）。
- **main.js — _restoreSiblingDateRange 不计数 lockedRejected（中危，Round 15 复核）**：日期范围还原的 locked 明文源计 failed 而非 lockedRejected → main.js:2813 累计恒 false（undefined>0），『请先解锁』提示在带日期范围流程永远不出现。修复：out 加 lockedRejected:0，locked 明文源分支改 out.lockedRejected++（与全量还原 reject_locked 同语义）。
- **renderer.js — restoreFromPoint 不展示 lockedRejected（中危，Round 15 复核）**：还原点恢复流程不展示 r.summary.lockedRejected（只在独立按钮 restoreEncryptedBackup 显示）→ 从还原点恢复时锁定被拒静默跳过无引导。修复：L2339 后追加同款『N 个日志详情文件因目录加密锁定未解锁而跳过——请先解锁后重试』提示。

## [4.4.1] — 2026-08-07

### 导出调度 & 模型命名

- `_scheduleExport` 真正遵循 `schedule` 字段（每周只在周日，不再每日触发）
- 导出调度/前缀 DOM 同步移入 `ok:true` 分支（不再虚假「已应用」）
- `saveExportSchedule` 检查 `r.ok` 才显示成功
- `config.js` MODEL 兜底不再硬编码 `glm-4.6v-flashx` —— 为空走供应商默认


**详细修复记录**

- **main.js — _scheduleExport 忽略 schedule 字段（中危/功能）**：导出调度完全忽略 schedule，UI 选『每周』实际每天导出（与 _scheduleBackup 正确 gating dayOfWeek===0 不一致）。修复：读 expSched.schedule，仅 daily 或 weekly+周日 才执行导出，否则仅 re-arm。
- **renderer.js — export-schedule/prefix DOM 谎报（低危，Round 13 复核 ×2）**：export-schedule 块的 _ess/_est/_esf 与 export-prefix 的 _epi.value 仍在 ok 检查外无条件赋值 → ok:false 时 UI 显示未落盘值。修复：三处 DOM 赋值移入 ok:true 分支。
- **renderer.js — _saveExportSchedule 不检查 ok（低危/UX）**：不检查 set-export-schedule 返回 ok，无条件显示✅；且外层 try/catch 对 IPC 失败无效（preload 转 resolved {ok:false} 不抛）。修复：检查 r.ok，成功✅失败❌。
- **config.js/renderer.js — 模型名硬编码（低危）**：config.js MODEL getter 兜底硬编码 'glm-4.6v-flashx'（供应商默认模型更新后残留旧名致视觉失败，违反『永远不要硬编码模型名』铁律）。修复：兜底改空串走 provider 默认；VISION_MODELS 标注为 UI 展示候选（可用性由连接测试校验），API 调用链不再硬编码。
- **summary.js/main.js/renderer.js — locked 明文源 reject 无引导提示（低危/UX）**：restoreDataRootSibling locked 分支明文源 reject 计 failed，用户只见『N 失败』无『请先解锁』提示 → 交互死路。修复：copyDirContentsWithGuard 加 lockedRejected 计数（classifyFn 返回 'reject_locked'），_importDataFromDir 累计 + return 透传，restore-encrypted-backup summary 透传，renderer 显示『N 个日志详情文件因目录加密锁定未解锁而跳过——请先解锁后重试』。

## [4.4.0] — 2026-08-07

### 加密 Zip 文件头布局修复（高危回归）

- **`_encryptZipInPlace` 流式改写文件头布局 bug（HIGH，数据丢失）**：密文偏移被 authTag 回填覆盖 → 所有 `.enc.zip` GCM 认证失败。改为 33 字节头预留修复。ROUND-TRIP 逐字节验证。
- `restoreDataRootSibling` 锁定态明文拒绝（不再明文进入加密目录）
- `_encryptZipInPlace` 重命名失败 `.tmp` 清理
- 导出调度双重计数修复；剩余 importSettings IPC 返回校验


**详细修复记录**

- **main.js — _encryptZipInPlace 文件头布局错位（高危，Round 12 引入回归，数据丢失）**：流式重写后密文从偏移 17 开始流式写入，加密完成又把 16 字节 authTag 写到偏移 17 → 覆盖密文前 16 字节；解密端 _aesCbcDecrypt 按 authTag=[17:33]、ciphertext=[33:] 读取 → 每个经此函数生成的 .enc.zip（本地备份/独立传输包/云备份）都 GCM AUTH FAILED、永久不可还原（scan 独立脚本复现 DECRYPT FAILED）。修复：ws.write header 前补 16 字节 tag 占位，密文从偏移 33 开始（4+1+12+16=33 字节头）。**已用独立脚本双向验证：旧布局 GCM FAILED（根因确认）、新布局 ROUND-TRIP OK（620→653 字节 byte-for-byte）。**
- **main.js — _encryptZipInPlace rename 失败清理 .tmp（低危）**：rename 在 try/catch 外，rename 失败（权限/目标被锁）时 .tmp 残留。修复：rename 移入 try，失败 unlink .tmp 再抛。
- **renderer.js — importSettings export-schedule 双重计数（低危）**：L5992 已按 ok 计 applied++，L5999 又无条件 applied++ → 成功计 2 项、失败计 1 项。修复：删末尾无条件 applied++。
- **summary.js — restoreDataRootSibling locked 明文源裸拷（中危）**：enabled+locked 分支直接 copyDirContents 原样拷，不探测魔数 → 明文日志拷入加密目录 plaintext-at-rest（与 _restoreSiblingDateRange 拒绝明文源不一致）。修复：locked 分支走 copyDirContentsWithGuard——明文源 reject（无 key 无法加密）、密文源放行。
- **renderer.js — importSettings 仍 8 处未检查 IPC 返回（低危）**：set-interval/maxw/maxlogs/compress-level/active-hours/diary-interval/cleanup-policy/cleanup-poll-interval 仍无条件 applied++ 且同步 DOM。修复：统一捕获返回，ok:true 才 applied++ + 同步 DOM（cleanup strategy/schedule 为纯 DOM 设置由 saveCleanupPolicy 持久化，保持原语义）。

## [4.3.4] — 2026-08-07

### 加密还原对齐 & IPC 校验

- `restoreDataRootSibling` 明文源加密处理（不再明文落盘，R12 补全）
- `importSettings` 再补 ~15 处 IPC 返回校验 —— UI 不再显示未落盘状态
- `_encryptZipInPlace` 失败 `.tmp` 清理 + 零字节 zip 边缘态


**详细修复记录**

- **summary.js — restoreDataRootSibling 明文源裸拷（中危，Round 12 不彻底）**：R12 只修了 main.js _restoreSiblingDateRange，summary.js restoreDataRootSibling（完整还原/回滚路径）仍把明文源裸 copyFile 进加密目录 → plaintext-at-rest，与日记导入路径加密明文源不一致。修复：copyDirContentsWithGuard 改为三态 classifyFn（'copy'/'encrypt'/'reject'）——unlocked 时明文源走 DIRENC.atomicWriteJson 加密落盘、locked 明文源 reject、密文源同 key 可解则 copy、错钥 reject。
- **renderer.js — importSettings 其余 ~15 处 applied 未检查（中危，Round 12 不彻底）**：R12 只把 backupEncrypt 的 applied++ 移到 ok:true，其余 set-data-dir/set-custom-endpoint/set-custom-model-id/set-backup-schedule/set-backup-retention/set-cloud-backup-endpoint/set-export-prefix/set-export-schedule/set-backup-exclude-patterns/set-backup-poll-interval/set-summ-interval/set-glm-api-abort/set-summ-abort/set-initial-delay 仍无条件 applied++ 且同步 DOM。修复：统一捕获返回，ok:true 才 applied++ + 同步 DOM，ok:false 保持原状态 + console.warn（重点：set-data-dir 用户取消原生确认、set-cloud-backup-endpoint 被拒时不再谎报 UI 状态）。
- **main.js — _encryptZipInPlace .tmp 清理 + 0 字节边界（低危，Round 12 引入 + 边界）**：流式加密失败时 rs/cipher/ws 不销毁、.tmp 不清理（句柄残留 + 输出目录累积半密文 .tmp）；0 字节 zip 写 33 字节 header+tag 无法还原。修复：统一 _fail 处理（销毁流 + unlink .tmp 再 reject）+ 外层 catch 兜底清理 + 0 字节 zip 直接抛错。

## [4.3.3] — 2026-08-07

### 流式加密 & 死逻辑清理

- `_encryptZipInPlace` 流式处理（内存恒定，不再 OOM）
- 锁定态预览少算修复（文件不再从预览中消失）
- 3 处魔数探测只读 7 字节（I/O 优化）
- `_diaryTick` 死分支移除 —— `DIARY_REGEN_THRESHOLD` 真正生效
- `generateDiary` errorMessage 归一化；importSettings 应用计数准确


**详细修复记录**

- **main.js — 明文源裸拷进加密目录（中危/隐私）**：_restoreSiblingDateRange 对非魔数（明文）源走 fsp.copyFile 原样拷进加密目录 → plaintext-at-rest（加密启用时日记明文落盘违反隐私契约，与日记导入路径加密/跳过明文源不一致）。修复：unlocked 时明文源走 DIRENC.atomicWriteJson 加密落盘，locked 时 skip/fail，仅密文源 raw copy。（restoreDataRootSibling 的同类明文源裸拷为跨密钥演进罕见场景，标注为已知边界，未扩改。）
- **main.js — _encryptZipInPlace 整 zip 读内存 OOM（中危/效率）**：fsp.readFile 整个 zip 再建第二个加密 Buffer → 峰值 ~2x zip 大小，大备份 OOM。修复：流式加密（read stream → cipher transform → header+tag 回填 → .tmp → rename），内存恒定。
- **main.js — locked 预览 undercount（中危，Round 11 复核）**：locked 探测对 magic 源 dest 已存在 merge/skip 时 conflictSkip-- 但没 re-add → 文件从预览消失（实际导入 skip）。修复：仅当真实类别改变才 decrement——overwrite 时 skip--+overwrite++，merge/skip 保持盲计 skip，dest 不存在 skip--+new。
- **main.js — 魔数探测 3 处整文件读（低危，Round 11 部分应用）**：L1797 fs.readFileSync（探测）、L1867 fs.readFileSync（diff 源读）、L2251 fsp.readFile（srcIsEncrypted）仍整文件读只测 7 字节。修复：统一 fd.open+read 前 7 字节。
- **main.js — _diaryTick 死逻辑（低危/效率）**：regen 第三子句 `dayActive.length > bc*THRESHOLD` 被 `> bc` 支配（THRESHOLD=1.5≥1）→ 死代码，DIARY_REGEN_THRESHOLD 从未生效，每个新块触发浪费的 generateDiary。修复：ratio 触发为唯一增长条件 `dayActive.length > Math.floor(bc*THRESHOLD)`。
- **summary.js — generateDiary errorMessage 未规范化（低危/健壮性）**：catch 分支 errorMessage: error.message 在抛出非 Error（字符串）时 undefined，JSON.stringify 丢弃失败原因。修复：规范化 `(error && error.message) ? String(...) : String(error || 'unknown')`。
- **renderer.js — importSettings applied 计数虚高（低危/功能准确性）**：set-backup-encrypt 被拒时仍 applied++ → 导入摘要虚高。修复：applied++ 移到 ok:true 分支。

## [4.3.2] — 2026-08-07

### 日记数据丢失修复 & 计数修正

- **`generateDiary` catch 不再覆盖已有有效日记（HIGH）** —— 瞬时 AI 失败保留上次良好内容
- 锁定密文源双重计数 bug 修复（冲突列表不再被抑制）
- `setBackupEncrypt` 复选框回滚失效修复（`_prevChecked = !checked`）
- `key_generation_failed` 不再删除复用 payload
- `_restoreSiblingDateRange` 日期路径与全量还原对齐


**详细修复记录**

- **summary.js — generateDiary catch 覆盖已有日记（高危）**：catch 分支无条件把错误日记(error:true)原子写回覆盖已存在有效日记——glmText 抛错（网络/超时/配额）时旧日记的 summary/top3/highlights 被永久替换为「日记生成失败」占位（数据丢失）。修复：ex 提升到函数级，有既有日记时直接 return ex 保留旧内容，仅无既有日记才写错误日记暴露失败。
- **main.js — locked 密文源计数双 bug（中危，Round 10 fix4 复核 ×2）**：①conflictSkip 双重递减（L1751+L1757 各 -1）净值为负 → 冲突列表被抑制、UI 显示负计数；②无条件计 overwrite 与 merge/skip 策略实际 localSkipped 不符。修复：删第二处 conflictSkip--，仅 overwrite 策略 dest 存在计 overwrite，merge/skip 保持 skip。
- **renderer.js — setBackupEncrypt checkbox 回滚空操作（中危，Round 10 fix6 复核）**：change 事件触发时 DOM 已翻转为新值，`_prevChecked = _cb.checked` 捕获新值 → 回滚写回相同值永不生效。修复：`_prevChecked = !checked`（checked 参数即新值，调用前状态为其取反）。
- **main.js — key_generation_failed 误删复用 payload（中危，Round 10 fix2 未覆盖）**：key_generation_failed catch 无条件 delete payload，复用分支 encryptString 抛错时 payload 仍持旧有效 key → 被删致下次轮换孤儿历史备份。修复：catch 恢复 prevPayload 而非 delete。
- **main.js — _restoreSiblingDateRange 日期路径遗漏（中危，Round 10 fix5 只修非日期路径）**：日期范围还原走 _restoreSiblingDateRange，enabled+unlocked 时一律拒绝密文（即使当前 key 可解）；无日期全量还原走 restoreDataRootSibling 会验证放行——两条路径不一致。修复：镜像 fix5——dirEnc 关闭拒绝、unlocked 时 decryptAnyPath 验证放行、locked 放行。
- **renderer.js — importSettings 不检查 set-backup-encrypt 返回（低危）**：导入 backupEncrypt 时无条件 _be.checked = !!settings.backupEncrypt，safeStorage 不可用/保存失败时 checkbox 仍显示已开启。修复：捕获返回，ok:true 才设 checked，ok:false 保持明文状态 + 提示。
- **main.js/renderer.js — localEncryptionFailed 状态同步（低危，Round 10 引入 ×2）**：①history 在 standalone 分支前写入 encryption_failed，standalone 加密成功重置对已写入 history 无效 → 两 UI 面结论相反；②backup-data return 未含 localEncryptionFailed → backupNow 状态行显示成功与警告并存。修复：history 统一移到 standalone 分支后写入；return 加字段；backupNow 检测 localEncryptionFailed 用警告样式。
- **main.js/summary.js — 魔数探测整文件读 I/O（低危）**：为探测 SSADIR1 魔数整文件 readFile，叠加 copyFile 每文件 2 次全量 I/O。修复：fd.open+read 只读前 7 字节。

## [4.3.1] — 2026-08-07

### 备份加密密钥管理补全

- `disable` 保留 payload 休眠 —— 重新启用复用同一 AES 密钥（不再轮换）
- 保存设置回滚恢复先前 payload（不再遗留孤儿历史备份）
- `localEncryptionFailed` 在 standaloneZip 成功后重置（不再误报）
- `restoreDataRootSibling` 允许同钥密文还原（解密验证通过）


**详细修复记录**

- **main.js — disable 删 payload 致密钥轮换（中危，Round 9 复核 ×2）**：R9 复用 key 修复不完整——disable 分支 delete settings._backupEncPayload，「关闭再开启」永远走不到复用分支 → 每次轮换新 key → 历史 .enc.zip 备份永久不可解。修复：disable 时保留 payload 休眠（仅清 backupEncrypt），复用分支真正覆盖 toggle-off→on。
- **main.js — saveSettings 失败回滚误删复用 payload（低危，Round 9 复核）**：回滚无条件 delete payload，即使本次是复用既有 key → 下次开启轮换 key 孤儿历史备份。修复：捕获 prevPayload/prevEncrypt，回滚时恢复而非 delete（仅本次新生成且无旧 payload 才删）。
- **main.js — localEncryptionFailed 未重置假警（低危，Round 9 引入）**：standaloneZip 分支 _encryptZipInPlace 成功并删明文 session dir 后，localEncryptionFailed 未重置 → history 记 encryption_failed + renderer 警告「明文存储」假警（最终产物已加密）。修复：standalone 在线加密成功后重置标志。
- **main.js — locked merge 密文源预览/实际不一致（低危，Round 8 复核 ×2）**：locked 密文源 + dest 已存在时实际 _importJSONSubdir 走 copyFile 覆盖（existingRd.value null 无法真 merge），预览却按 conflictAction 计 conflictMerge。修复：dest 已存在 → 计 overwrite（copy 覆盖），dest 不存在 → 计新增。
- **summary.js — restoreDataRootSibling 拒绝同 key 密文（中危，Round 9 复核）**：R9 改成 enabled+unlocked 一律拒绝密文 → 同机同 key 恢复（用户解锁后还原）被误拒，日志详情注解恢复失败。修复：validateFn 区分——enabled+unlocked 时 decryptAnyPath 验证（同 key 可解放行、错钥拒绝），dirEnc 关闭时魔数源拒绝，enabled+locked 放行原样 copy。
- **renderer.js — setBackupEncrypt checkbox 未回滚（低危/UX）**：main 返回 ok:false 时 checkbox 留在点击态，UI 显示已开启而 main 已回滚。修复：捕获调用前 checked，失败回滚。

## [4.3.0] — 2026-08-06

### 备份加密链（AES 密钥复用）

- AES-256 密钥不再每次开关轮换 —— 存在可解密 payload 时复用
- 备份加密失败如实上报 UI（`localEncryptionFailed`、`settings_save_failed`）—— 不再静默明文
- `restoreDataRootSibling` 守卫补全（错钥密文永不覆盖好数据）
- 保存设置失败回滚内存态


**详细修复记录**

- **main.js — set-backup-encrypt 密钥轮换（高危）**：每次 encrypt=true 都用 crypto.randomBytes(32) 重新生成 AES key 覆盖 _backupEncPayload（无「已存在可解密 payload 则复用」判断）→ 关闭再开启 / importSettings 导入时静默轮换密钥，本机所有历史 .enc.zip 备份全部无法解密；新 payload 也丢弃 iv 破坏 legacy CBC 回退。修复：仅当 payload 缺失/无法解密时新生成，否则复用既有 key + 保留 iv 字段。
- **main.js/renderer.js — 备份加密失败静默明文（中危）**：_zipAndEncryptDir 抛错只 console.warn 保留明文 session dir，backup-notification 仍 {ok:true} → 用户开加密却得明文备份毫不知情。修复：localEncryptionFailed 标志贯穿——history 记 encryption_failed、backup-notification 带标志、renderer onBackupNotification 显示醒目警告「备份加密失败，已以明文存储」。
- **main.js — restoreDataRootSibling guard 不完整（中危）**：guard 只在 dirEnc 关闭时生效，enabled+unlocked 时原样拷密文 → 旧密码/另一台机器的 key 密文永久不可读且覆盖好明文。修复：条件改为 `!_(_encOn && !_unlocked)`（dirEnc 关闭或 unlocked 都走魔数感知 guard 拒绝密文计 failed），镜像 main.js _restoreSiblingDateRange；仅 enabled+locked 保留原样 copy。
- **main.js — scanImportDir locked 预览与实际不一致（低危）**：预览全计 conflictSkip，但实际 copy-back（locked+源带魔数）会成功 → 统计偏离。修复：diariesLocked 时逐文件探测源 SSADIR1 魔数，密文源按 conflictAction 统计（将被复制）、明文源计 skip。
- **main.js — set-backup-encrypt 保存失败未回滚内存态（中危）**：saveSettings=false 只返回 {ok:false} 未回滚 settings.backupEncrypt/_backupEncPayload → 会话内下次备份按内存态加密生成 .enc.zip 而密钥未持久化，重启后永久不可解密（比明文更糟）。修复：_persisted=false 分支回滚内存态（对齐 key_generation_failed 分支）。

## [4.2.5] — 2026-08-06

### 加密还原边缘态

- 密文拷回限定于 `dirEnc enabled+locked`（不再密文进入明文目录）
- 设置还原剥离 `dirEnc` 字段（不再锁死明文数据）
- `set-backup-encrypt` 检查 `saveSettings` 返回（不再静默降级）
- CMD_WHITELIST「死命令」验证为间接调用 —— 未移除


**详细修复记录**

- **main.js — 密文回退 copyFile 未校验 dirEnc 开关（中危，Round 7 复核）**：`srcIsEncrypted()` 只查魔数，dirEnc 关闭时把密文拷进明文目录 → 永久不可读；merge 策略还会覆盖好明文。修复：copy-back 仅当 `DIRENC.isEnabled() && !isUnlocked()` 才执行（解锁后同钥可解），否则 localFailed。同一根因覆盖 `_restoreSiblingDateRange`（log-details 还原加魔数防护）与 `restoreDataRootSibling`（新增 `copyDirContentsWithGuard` 魔数感知拷贝）。
- **main.js — settings 还原未剥离 dirEnc 字段（中危）**：`_importDataFromDir` 还原 settings.json 未剥离 dirEncEnabled/Salt/Hash（backupEncrypt 剥了 dirEnc 没剥），无 config-snapshot.json 时运行时态与 settings 不一致 → 重启后进入 enabled+locked 锁死明文数据。修复：清洗块增加 delete 三字段，dirEnc 状态唯一经 snapshot→importConfig→setDirEncState 恢复。
- **main.js — scanImportDir 密文源 diff 乱码（低危）**：dirEnc 关闭时 decryptAnyPath 返回 null → fs.readFileSync 读密文字节生成乱码 diff。修复：源带魔数且解密失败时推 `{action:'skip'}` 不做 diff。
- **main.js/renderer.js — set-backup-encrypt 未检查 saveSettings（中危，Round 7 同类）**：`saveSettings()` 返回值忽略，settings 写失败时渲染层显示「已开启」而实际未持久化 → 重启回退明文备份（PII 泄露）。修复：检查 `_persisted` 返回 settings_save_failed + 勿重启警告；renderer setBackupEncrypt 展示 r.warning。
- **preload.js — CMD_WHITELIST 死命令（低危，判断为误报不修）**：scan 列出的 ~20 个「死命令」经逐一核验大部分是活跃命令（export-day/range/html/md/logseq/json-range 经 `_runExportCmd` 间接调用、compress-date-data/delete-date-screenshots/repair-data-integrity 经 `_withDataMgmtStatus` 间接调用）。scan 未识别间接调用封装 → 误报。修剪白名单风险高收益低，保留（多留无害通道胜于删错破坏功能）。

## [4.2.4] — 2026-08-06

### 设置持久化 & 加密读取对齐

- `settings_save_failed` 原为死代码（`saveSettings` 从不抛错）—— 现改为检查返回值
- 新增 `decryptAnyPath`（密文备份源魔数探测解密）
- XLSX/PDF 导出经 `DIRENC.readJson` 读加密日记
- `manualDiaryNow` / `batchRegenerateDiary` 处理 `locked` 态


**详细修复记录**

- **main.js — settings_save_failed 上报是死代码（高危，Round 5 复核）**：`saveSettings()` 内部 try/catch 吞错返回 boolean 从不 throw → R5 的 `try{await saveSettings()}catch` 永不触发，settings 持久化失败时 handler 仍返回 ok:true，渲染层显示「已启用」但 dirEncEnabled 未落盘 → 重启后数据看似丢失。修复：改检查返回值 `_persisted`，false 时返回 settings_save_failed + 请勿重启警告（enable/disable 两处）。
- **main.js — useDirenc 读入密文备份源失败（中危，Round 6 连锁回归）**：R6 的 readIncoming 用 `DIRENC.readJson(srcFile)`，但 readText 只对 protected 路径解密，备份路径（backup-data copyFile 原样拷密文）明文读回密文 → JSON.parse 失败 → 整批日记还原失败。修复：① dirEncrypt 新增 `decryptAnyPath`（魔数探测 SSADIR1 + 解密，不受 protected 门禁限制）；② readIncoming 三路（decryptAnyPath → readJson → null）；③ 密文源（locked 解不开）回退原样 copy 密文回目标（同钥可解密）；④ 预览 diff 源读也改 decryptAnyPath。
- **main.js — encrypt-unlock saveSettings 返回值未检查（低危）**：迁移成功后 saveSettings 返回值未检查 → 新 salt/hash 未持久化无提示，重启重复全量重加密迁移。修复：检查 `_persisted3`，false 时 warn。
- **renderer.js — manualDiaryNow 未处理 locked（低危）**：仪表盘「汇总今日」按钮对 generate-diary 的 r.locked 落入失败分支显示「汇总失败」。修复：r.locked 分支显示 🔒 已锁定 + toast 提示解锁。
- **main.js — XLSX/PDF 导出明文读 diary（中危，Round 6 遗漏）**：XLSX(L4964)/PDF(L5109) 导出用 fsp.readFile+JSON.parse 读 diary → dirEnc 启用时 diary sheet/section 被静默省略（CSV/JSON/ZIP 已改，这两个漏）。修复：改 DIRENC.readJson。
- **renderer.js — batchRegenerateDiary 未处理 locked（低危/UX）**：批量生成只判 r.diary 否则 fail++ → locked 天被误报普通失败。修复：r.locked 单独计数 + 提示先解锁。

## [4.2.3] — 2026-08-06

### 加密锁定态 & 搜索

- `readText` 锁定门限定保护目录（未加密目录搜索不受影响）
- `useDirenc` 经魔数探测解密读取密文备份源
- 锁定日记预览计数修正（不再双重计数）
- `disable/unlock` 密码错误不再误报「太短」


**详细修复记录**

- **renderer.js — settings_save_failed 关键警告被丢弃（中危，Round 5 复核）**：R5 加的 `settings_save_failed`+warning（请勿重启）被 `_dirEncErr` 兜底吞掉，用户只看到 reason 文案，不知情重启 → 已加密文件看似丢失。修复：`_dirEncErr` 加分支返回 `r.warning` 完整指引。
- **dirEncrypt.js — readText 全局 locked 门禁影响搜索（中危）**：`readText` 的 enabled+locked 门禁全局生效，search.js 对未加密目录（summaries/manual-notes/imported/user-custom）搜索在锁定态全返回空，与 dashboard 显示这些摘要矛盾。修复：加 `_isProtectedPath`（path.resolve 前缀匹配 DIARY_DIR/LOG_DETAIL_DIR），仅目标目录应用加密/锁定门禁，非目标目录回退明文读写。
- **main.js — _scanImportDir locked 新日记仍计新增（低危，Round 5 复核）**：R5 locked 归类只覆盖已存在目标文件的日记，目标不存在的新日记仍计「新增」，实际导入全 skipped。修复：diaries 的 `_scanJSONSubdir` 传 locked 感知回调（全计 conflictSkip）。
- **dirEncrypt.js — disable/unlock 过短密码误报（低危）**：`_checkPassword` 失败且 password.length<8 返回 password_too_short，掩盖真实密码错误。修复：disable/unlock 中失败统一返回 wrong_password（长度检查只在 enable 阶段，因为合法密码恒≥8位）。
- **main.js — useDirenc 读入密文备份源（中危，Round 5 引入连锁回归）**：backup-data 备份含 dirEnc 密文日记（copyFile 原样拷），但 `_importJSONSubdir` useDirenc 分支仍 `JSON.parse(fsp.readFile(srcFile))` 明文读 → dirEnc 启用期间备份恢复全失败。修复：读入改用 `DIRENC.readJson(srcFile)` 透明读取（兼容明文导出包 + 密文备份包），null 时 localFailed。
- **main.js — _scanImportDir locked 双重计数（中危，Round 5 复核）**：`_scanJSONSubdir` 已计冲突，diff 块对 locked 又 conflictSkip++ → 同一文件双重计数 + 标签不符。修复：计数统一由 `_scanJSONSubdir` 的 locked 回调处理，diff 块只标注不计数。
- **main.js/renderer.js — generate-diary 未返回 locked（低危）**：generate-diary handler 无 locked 判断 → renderer 显示误导性的「汇总失败」而非锁提示。修复：handler 返回 `locked:true`（与 get-diary 一致）；renderer regenerateDiary 对 r.locked 显示 🔒 只读提示。

## [4.2.2] — 2026-08-06

### 导出加密完整性

- JSON 导出经 `DIRENC.readJson` 读加密 `diary`
- ZIP 导出先解密日记/log-details 再打包（不再包内密文）
- CSV 导出经 `DIRENC.readJson` 读加密日记
- `_organizeDayCore` 任一次写失败返回 null（不再幽灵日志）
- 密码长度文案统一为「至少 8 位」


**详细修复记录**

- **main.js — JSON 导出 diary 明文读（高危）**：R4 改 logDetails 时漏了 diary——L5248 仍 `JSON.parse(fsp.readFile)` 明文读 DIARY_DIR，dirEnc 启用时 diary 被静默丢弃。修复：改 `DIRENC.readJson`。
- **main.js — ZIP 导出复制加密密文（高危）**：export-date-data legacy zip 用 `fsp.copyFile` 复制加密 diary/log-details → 包内密文，重导入 JSON.parse 失败。修复：写包前 `DIRENC.readJson` 解密写明文（diary + log-details 两处）。
- **main.js — CSV 导出 diary 明文读（中危）**：L5188-5192 CSV 读 DIARY_DIR 明文 → dirEnc 启用时 diary 行被静默丢弃（与 logDetails JSON 同类，曾漏改）。修复：改 `DIRENC.readJson`，locked/缺失时跳过该行。
- **main.js — _organizeDayCore 非 locked 写失败仍返回假日志（中危，Round 4 复核）**：R4 幽灵日志修复只覆盖 locked 分支，磁盘满/权限的 `{ok:false,error}` 仍 return log → 渲染从未落盘的假日志。修复：所有写失败一律 return null。
- **renderer.js — dirEnc 密码最短长度文案不一致（低危/UX）**：文案「至少 4 位」但 `_MIN_PASSWORD_LEN=8`，输入 4-7 位得到与界面自相矛盾的报错。修复：统一为「至少 8 位」（文案 + placeholder 两处）。
- **main.js — _scanImportDir locked 冲突预览与实际不一致（低危/UX）**：dirEnc locked 时预览计 diaries 冲突 + diff 显示全部差异，实际导入全 skipped。修复：locked 时 diaries 冲突归类 skip + 标注「目标目录已加密未解锁」。
- **importer.js — _restoreStoreWithGuard 未区分 locked 与写错误（低危）**：atomicWriteJson 返回 {ok:false} 一律 skipped++，写失败被误报跳过。修复：`wr.ok`→overwritten、`wr.locked`→skipped、否则 failed；调用点仅 `=== 'written'` 计成功 + `added.failed` 字段。
- **main.js — encrypt-enable/disable 持久化顺序风险（低危）**：先加密/解密全部文件再 saveSettings，saveSettings 抛错被吞 → 文件已加密但 settings 未写，重启后日记看似丢失。修复：saveSettings 单独 catch 返回 `settings_save_failed` + 明确警告勿重启。

## [4.2.1] — 2026-08-06

### 加密链加固

- `save-diary` 非锁定态写失败不再静默丢弃
- JSON 导出经 `DIRENC.readJson` 读加密 log-details
- 导入不再向加密目录写明文；merge 读加密 JSON
- 加密锁定态在 UI 呈现（不再幽灵日志）
- `disable`/`enable` 迁移守卫（`_migrating`）；unlock 读窗口回退


**详细修复记录**

- **main.js — save-diary 非 locked 写失败静默丢数据（中危，Round 3 复核）**：save-diary 只拦 `wr.ok===false && wr.locked`，磁盘满/权限/IO 错误的 `{ok:false,error}` 穿透返回 `{ok:true}` → 渲染层显示保存成功但日记未落盘。修复：与 `_saveDayLogNote` 一致——所有非 ok 返回如实上报（`locked` 或 `save_failed`+error）。
- **main.js — JSON 导出明文读加密日志详情（中危）**：`JSON.parse(fsp.readFile(log-details))` 明文读 → dirEnc 启用时读密文字节 JSON.parse 抛异常被 catch → 导出 JSON 永久缺 logDetails 字段。修复：改 `DIRENC.readJson`（locked 时 value null 如实缺省）。
- **main.js — _importJSONSubdir 直写加密目录（中危）**：`fsp.copyFile/writeFile` 直写加密目标（C.DIARY_DIR），overwrite 明文落盘违反隐私契约、merge 读加密 JSON 抛异常丢数据。修复：加 `useDirenc` 参数（diaries 传 true），读走 `DIRENC.readJson`、写走 `DIRENC.atomicWriteJson`，locked 时跳过计 localSkipped。
- **main.js — _scanImportDir 冲突预览读密文（低危）**：`fs.readFileSync(destPath)` 读加密 DIARY_DIR → diff 密文乱码/误判。修复：DIARY_DIR 目标改用 `DIRENC.readJson` 取明文 value 再序列化 diff。
- **renderer.js/main.js — 加密锁定态未上报幽灵日志（中危）**：loadDayLogDetail 忽略 `r.locked` 转 organize-day 生成无法落盘的假日志、loadDiary 忽略 locked 显示「无日记」+失效按钮。修复：① loadDayLogDetail/loadDiary 判 `r.locked` 显示只读提示 return；② `_organizeDayCore` locked 时返回 null。
- **dirEncrypt.js — disable/enable 缺 _migrating 守卫（低危）**：disable()/enable() 全量遍历期间并发 writeText 用当前 _key 加密落盘，完成后 enabled=false+_key=null 文件保留魔数按明文解析失败。修复：外包 `_migrating=true`（finally 恢复），与 unlock() 一致。
- **dirEncrypt.js — unlock 迁移读窗口旧密文回退（低危）**：encrypt 阶段 _key 已切 newKey，旧 key 密文文件并发 readText/readJson 解密失败返回 null（_migrating 只挡写不挡读）→ 迁移窗口 UI 短暂显示「无日记」。修复：加 `_migratePrevKey`，readText 解密失败回退旧 key 重试一次。
- **dirEncrypt.js — unlock 迁移崩溃窗口（低危）**：encrypt 全量重加密后持久化新 salt+hash，期间崩溃配置仍持旧 salt → newKey 文件永久不可解。修复（内存级双 key 兜底）：`_migratePrevKey` 覆盖迁移进程内旧文件可读；持久化 prev 双 key 为更深防护留待后续。

## [4.2.0] — 2026-08-06

### 加密链入口（save-diary）

- `save-diary` 改走 `DIRENC.atomicWriteJson`（不再明文绕过）；锁定态返回 `{ok:false, reason:'locked'}`
- unlock 迁移回滚 + 解密阶段并发竞态修复
- `_sourcesNewerThan` 单次探测误删修复
- `aggregateBy` knownSourceDays 过滤相关性修复
- renderer.js 改动后 SRI 哈希同步


**详细修复记录**

- **main.js — save-diary 绕过 DIRENC 加密层（中危）**：`save-diary` IPC 用明文 `_atomicWriteJson` 写 diaries，绕过加密层（其他日记写入路径都用 DIRENC）。加密启用+解锁时日记明文落盘、启用+锁定（只读态）时写明文违反隐私契约。修复：改用 `DIRENC.atomicWriteJson`，locked 时返回 `{ok:false, reason:'locked'}`。
- **analytics.js — _sourcesNewerThan 单 probe 误判删除（低危，Round 2 复核）**：探删除实现 bug：任一 probe ENOENT 即返回 true → summaries 缺但 log-details 在的天，60s TTL 内每次缓存命中强制重算，热力图/聚合缓存被永久禁用。修复：仅当该日 summaries+log-details 全部 ENOENT 且 knownSourceDays 含该日才判删除。
- **analytics.js — aggregateBy knownSourceDays 过滤相关性（低危，Round 2 复核）**：knownSourceDays 从过滤后 days 构建，但 statsTotals 全局累计 → 删除不过滤日不被探测，statsTotals 陈旧到 TTL。修复：无过滤时（唯一累计 statsTotals 场景）用 `aggSourceDays`（全部 keys 的非零 aggregateDay 结果）构建。
- **dirEncrypt.js — 回滚窗口并发写旧钥（低危，Round 2 复核）**：unlock 迁移失败回滚路径 `_key` 仍是 newKey 时 `_transformAll(newKey,'decrypt')` 还原明文，回滚窗口并发写用 newKey 加密 → 切回 r.key 后永久不可读。修复：回滚解密**前**先 `_key = r.key`（_transformAll 用显式 key 参数不依赖 _key）。
- **dirEncrypt.js — decrypt 阶段并发写竞态（中危，Round 2 复核）**：unlock 迁移 decrypt 阶段 `_key` 仍是 r.key，并发 writeText 写旧钥密文 → 切 `_key=newKey` 后 encrypt 遍历跳过 → 永久不可读。修复：加模块级 `_migrating` 标志，writeText 开头 `if(_migrating) return {ok:false, locked:true}`，unlock 迁移 try/finally 恢复。
- **importer.js — normDate 死条件（低危，Round 2 复核）**：`v < 1e12` 在秒分支恒真（入口 v<1e11）是死条件，真实秒戳 [4.1e9,1e11) 仍被 ms 重解析成 1970 并被接受。修复：改 `v < 1e11` 明确「只对秒分支考虑重解析」+ 修正注释说明固有歧义取舍。
- **renderer.html — SRI 哈希未同步（低危）**：改 renderer.js 后 renderer.html 的 SRI integrity 未同步重生成，严格 SRI 生产构建下整页加载失败。修复：运行 `node scripts/verify-sri.js` 重新生成落盘（本回合已 PASS）。

## [4.1.1] — 2026-08-06

### 数据完整性 & 加密边缘态

- `_timelineDateLabel` 时区偏移修复（UTC 负偏移显示错误星期）
- Pipes `_buildContext` 不再跳过无摘要日的日记摘要
- `dirEncrypt` unlock 迁移并发写修复（旧钥密文不再孤儿化）
- 派生块键跨天/跨小时校验
- 双尾点 IP SSRF 绕过封堵


**详细修复记录**

- **analytics.js — _timelineDateLabel 时区偏移（中危）**：`new Date(dayKey)`（ISO 纯日期按 UTC 解析）后取本地 getDate/getMonth/getDay → UTC 负偏移时区（UTC-1..-12，全球约 1/3 时区）日期标签与星期偏移到前一天；与 weekRange/monthRange 的 `'T00:00:00'` 本地解析口径不一致。修复：统一改为 `new Date(dayKey + 'T00:00:00')`。
- **pipes.js — 无 summaries 天漏日记摘要（低危）**：`_buildContext` 的 `if(!summs||!summs.length) continue;` 在日记摘要追加前，无 summaries 但有 diary 的影子天（save-diary 手工保存/仅存 diary/imported）日记摘要被跳过。修复：重构循环，日记摘要块移到 continue 前，无 summaries 有日记时也输出 `## dk` 标题。
- **dirEncrypt.js — unlock 迁移并发写旧钥（低危）**：迁移路径 `_key` 先设为旧派生密钥，`_transformAll(newKey,'encrypt')` 重加密期间并发透明写用旧钥加密带魔数 → 被重加密遍历跳过 → 最终 `_key=newKey` 后该文件新钥解密失败不可读。修复：重加密前先 `_key=newKey`，失败回滚分支同步切回旧钥。
- **summary.js — 记录派生块键跨天/小时污染（低危）**：`_listBlockCandidatesForDate` 从 data.json 记录 image 派生块键时未校验 im[1]==dayKey、im[2]==当前小时 → 跨天/跨小时引用（还原/手工编辑/损坏）以外日期生成错误块键，污染 export/backup/verify/repair 枚举口径。修复：从 hrPath basename 提取 dayKey+hour，加 `if(im[1]!==hrDate||im[2]!==hrHour) continue;`。
- **config.js — 双尾点 IP 归一化（低危，Round 1 复核增强）**：上一轮 `s.replace(/\.$/,'')` 只剥一个尾点，`127.0.0.1..` 仍判非 IP → SSRF 退化到仅 DNS 阻断（实测可绕过保存/运行时双重校验）。修复：改 `s.replace(/\.+$/,'')` 剥全部尾点 + `_isPrivateIP` 的 `.local` 判断前同样归一化（覆盖 `foo.local.` 尾点 FQDN）。实测：单/双/三尾点 IP 全部判私网，`8.8.8.8` 仍公网，`foo.local.` 判私网。
- **importer.js — normDate 秒/毫秒重解析歧义（低危，Round 1 复核）**：Round 1 窗口化启发式对真实秒戳落在 [~4.1e9,1e11) 区间（year>2100）时触发 `new Date(v)` 重解析 → 秒戳错转 1970（相差 ~130 年）。修复：收紧重解析条件，仅当 `new Date(v)` 年份落在 [1970,2100] 且按秒解析 year>2100 才重解析。
- **analytics.js — _sourcesNewerThan 无法发现文件删除（低危，Round 1 复核增强）**：三点采样 stat ENOENT 被当「不更新」→ 已删除日的旧数据最长滞后 60s TTL。修复：新增 `knownSourceDays` 参数（缓存构建时 blockCount>0 的日集合），采样日 stat ENOENT 且该日在集合中 → 强制重算；getYearHeatmap + aggregateBy 两处缓存均接入。
- **renderer.js — onUpdate 内容签名中间块变更（低危，遗留）**：`_sig` 只取 `len:lastSummarizedAt:lastBlock`，中间块内容变更（长度/末尾不变）签名不变 → heatmap/timeline 不刷新展示旧数据。修复：签名增强加入首块 block/desc 长度 + 末尾块 desc 长度（O(1) 比较）。

## [4.1.0] — 2026-08-06

### 数据完整性 & 路径安全

- 同秒连拍截图（`-SS_N.png`）不再被漏掉 —— 6 处 PNG 正则支持可选 `(?:_\d+)?` 序号后缀
- dayKey 路径逃逸防护：`getDashboardData` / `_listBlockCandidatesForDate` / `collectBlockRecords`
- 导入日期解析（epoch 秒/毫秒）歧义消除 —— 不再出现 ~33000 年或 1970 崩溃日期
- IPC 契约修复：`set-auto-organize-log` 补入 preload 白名单 + 设置开关
- 尾点 IPv4 SSRF 绕过封堵（`_normalizeIP` 剥全部尾点）
- 缓存 TTL 日期中间失效、时间同步重试、showToast 类型安全、时间线陈旧渲染修复


**详细修复记录**

- **importer.js / summary.js / main.js — 同秒连拍截图不可见（数据丢失，中危）**：`-SS_N.png` 碰撞命名不匹配 block-key 正则 → 扫描/汇总/导出管线完全漏掉。已放宽全部 6 处 PNG 文件名正则（summary.js ×4、main.js ×2）支持可选 `(?:_\d+)?` 序号后缀。
- **analytics.js / summary.js — dayKey 路径逃逸（中危）**：`getDashboardData`/`_listBlockCandidatesForDate`/`collectBlockRecords` 用未校验 dayKey 拼 `path.join` → `..\` 可越目录读任意 JSON。已加严格 `YYYY-MM-DD` 校验（非法返回空结果/null）。
- **main.js / preload.js / renderer — IPC 契约断链（中危）**：`set-auto-organize-log` handler 存在但缺失 preload `CMD_WHITELIST` 且无 renderer UI。已补白名单 + 设置页开关（`applyAutoOrganizeLog` + ALLOWED_CLICK_FNS 注册 + 加载回显）。
- **config.js — 尾点 IPv4 绕过 SSRF（低危）**：`10.0.0.1.` 被 `net.isIPv4` 判非法 → `_isPrivateIP` 返回 false。`_normalizeIP` 现先剥单个尾点。实测：`10.0.0.1.`/`127.0.0.1.` → 私网，`8.8.8.8` → 公网。
- **importer.js — normDate epoch 秒/毫秒误判（低危）**：2001-09-09 前毫秒戳（~9.78e11）被当秒乘 1000 → 荒谬的 ~33000 年日期。改窗口化启发式 `v>=1e11→毫秒、否则秒` + `year>2100` 按毫秒重解析兜底。
- **analytics.js — 缓存 TTL 不失效中间日期（低危）**：`_sourcesNewerThan` 只 stat 最新一天 → 手动编辑区间中间日期在 60s TTL 内不失效。现采样首/中/末三日（≤6 次 fs.stat）。
- **preload.js — time-sync 重试耗尽后永久 offset 0（低危）**：500ms/1s/2s 重试全失败后渲染进程永远用 offset 0 → 与主进程时钟不一致导致日期键错位。已加每 30s 定时重试直到 `_timeSyncReceived` 置位。
- **pipes.js — 跨日超 MAX_CTX_BLOCKS（低危）**：外层日循环 + 日记摘要拼接可超 120 块上限。两处均加 `lines.length < MAX_CTX_BLOCKS` 边界判断。
- **renderer.js — showToast 无类型保护（低危）**：非字符串 msg（如 Error 对象）在 `.startsWith` 抛 TypeError。现先 `String(msg ?? '')`，覆盖全部 332 处调用点。
- **renderer.js — renderTimeline 缓存长度判断陈旧渲染（低危）**：`_allSummariesRev.length===allSummaries.length` 在长度巧合时渲染陈旧时间线。引入 `_summariesRevGen` 内容版本号，3 处赋值点均递增。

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

本次发布为综合性加固，处理**约 180 个问题**横跨安全、加密、数据完整性、性能与导出隐私。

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

**54 个问题已解决**，覆盖 9 个质量维度（代码质量、模块化、安全性、可维护性、功能性、测试、更新、文档）。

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

**验证**：全部 54 项修复已确认应用；所有安全守卫活跃；语法检查通过；零硬编码绝对路径；关键路径零裸捕获。

## [1.2.5] — 2026-07-29 / 07-30

### 加固与质量检查

- **代码质量**：5 个 JS 文件通过 Node.js 语法检查；innerHTML 模式全部使用 `esc()` 转义
- **模块化**：4 模块服务拆分明细；config.js 单一数据源；IPC 处理器按域分组；CMD_WHITELIST 执行 IPC 白名单
- **安全性**：security_findings.json 中全部 14 项发现均已处理 — sandbox:true、safeStorage 加密、SSRF 防护、输入校验、DOM XSS 消除
- **可维护性**：清晰的节标题、一致的命名约定、文档化的架构
- **健壮性**：向后兼容性确认，兼容既有 data.json 格式

---

## [1.2.4] — 2026-07-29

### Fixed
- **fix(main.js)**: `notifySumm()` 在更新 hash 前先检查窗口存活 — 防止窗口被销毁时状态丢失
- **fix(main.js)**: 补充缺失的备份 IPC 处理器 — `verify-backup-integrity`、`select-backup-dir`、`get-backup-config`、`get-backup-size`、`set-backup-schedule`、`set-backup-retention`、`set-backup-poll-interval` — 此前渲染进程调用这些命令时无对应处理器，返回 `"unknown: cmd"` 错误
- **fix(renderer.js)**: `updateBtn()` 硬编码 `'20s'` → 动态读取 `screenshotInterval` 变量
- **fix(renderer.js)**: `setPeriod()` 移除 `window.event` 降级 — 改用 `e.target` 或回退到首个 `.period-btn`
- **fix(renderer.js)**: `applyBgOpacity()` 增加 `isNaN()` 守卫 — 防止 `NaN` 写入 CSS 自定义属性
- **fix(renderer.js)**: `_callParen()` 正则现在允许函数名和参数周围有空白 — `fn ( arg )` 不再静默失败
- **fix(helpers.js)**: `withFileLock()` 返回值吞掉未处理的 rejection — `return next.catch(() => {})` 防止 Node.js `unhandledRejection` 崩溃
- **fix(main.js)**: `loadSettings()` 初始化备份配置默认值 — `backupDir`、`backupSchedule`、`backupRetentionDays`、`backupPollInterval`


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
- **logo.png** — 由 CSS 素材经 Electron 离屏 BrowserWindow 渲染生成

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

### 1.x 时代加固记录（2.0.0 之前）

早期无版本号加固工作（2026-07 中下旬，1.0.0 之后、2.0.0 之前），在新建功能面（dirEncrypt、offline-ocr、export/import、search、kanban、manual、pipes、privacy）上加固。**约 130 个根问题**。此处保留原始审计轨迹，已压缩为便于阅读的发布说明。

**目录加密与密钥安全（dirEncrypt / safeStorage）**
- 所有读取方（search/analytics/kanban/export）经 `DIRENC.readJson` 透明解密
- PBKDF2 迭代 100k→600k、最短密码 4→8 位、unlock 自动迁移 + 部分失败回滚；`_migrating`/`_migratePrevKey` 防并发写旧钥
- safeStorage fail-closed 覆盖全部持久化机密；`$pbkdf2$` → safeStorage 迁移；`_backupEncPayload` 从备份/导出 settings 快照剥离

**SSRF / 网络层防护**
- `createPinnedAgent` 将连接固定到已验证公网 IP（封 DNS 重绑定 TOCTOU）
- IP 归一化剥尾点/双尾点绕过；`_SENSITIVE_CMDS` 源门禁
- 仅允许 https 重定向；`_validateEndpointRuntime` 内置域名快速路径（每 tick 免 DNS 往返）

**导出/导入往返与隐私**
- 导出生成可被 `_importDataFromDir` 接受的 backup 形镜像目录
- 掩码导出携带 `masked` 标记；还原端拒绝掩码包（防止 '***' 覆盖真实数据）
- userCustom/imported 进入 JSON 与目录往返；`screenshotsExcluded` 诚实化

**数据完整性 / 防丢失**
- `_readRecordsRaw` 合并 .overflow 历史 + mtime/去重修正
- apply-cleanup 压缩先合并既有归档再原子写（避免覆盖已删截图的唯一副本）
- 可恢复副本加锁 + 路径守卫；`_mergeDataJson` 原子合并

**性能与缓存**
- analytics mapLimit 并发聚合、日期采样失效
- loadSummaries 冻结缓存 + 浅拷贝读路径；`_aggCache` LRU
- OCR worker 复用/就绪缓存/队列上限；`_validateEndpointRuntime` 消除每 tick 最长 2s 停顿

**提示注入防护与隐私掩码**
- `sanitizePromptContext` 用 <data>…</data> 隔离不可信 OCR 文本并中和注入分隔符
- timeline/search 概要对 PRIV.maskText 掩码；PII 正则 safe-regex 校验 + 长度上限（防 ReDoS）

**代码去重 / 可维护性 / 验证基建**
- `updateJsonFile` 统一 10 处读写骨架；sections.js 合并聚类（删 ~130 行重复）
- verify-direnc-readers / verify-vendor-checksum / verify-style-sink 脚本；每轮 SRI 再生成

