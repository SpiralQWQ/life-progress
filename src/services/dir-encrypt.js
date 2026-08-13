// dir-encrypt.js — 目录级可选 AES-256-GCM 加密（P3，默认关闭）
//
// 目标目录：config 的 DIARY_DIR（diaries）与 LOG_DETAIL_DIR（log-details）。
// ⚠️ 覆盖范围刻意限定为以上两目录：原始 OCR 屏文本（C.ROOT/screenshots/*/data.json）、
// 摘要（SUMM_DIR/summaries）、手动补记（manual-notes）、导入（imported）、用户自定义
// （user-custom）与导出/备份包（exports）均保持明文，不在本加密范围内。这些目录的读写
// 在多个模块中走原生 fs 直读写，未接线本模块的 DIRENC 透明原语——若把 _TARGET_DIRS 扩展到
// 这些目录，启用后加密字节会被按明文 JSON 解析而丢数据，故绝不扩展；UI 文案必须如实标注
// 该局限（renderer.js renderDirEnc），不得宣称「屏幕内容受保护」。
// 设计（借鉴 Standard Notes / jrnl 的端到端加密思路，仅借鉴思路，不复制任何源码）：
//   - 启用时对两目录内所有文件逐个原地 AES-256-GCM 加密，文件头带魔数标记
//     （'SSADIR1' + version + 随机 IV + authTag），每次加密都用独立随机 IV（GCM 永不复用 IV）；
//   - 密码经 PBKDF2(100000, sha256) 派生 256-bit 密钥，密钥仅驻留内存（解锁态），
//     config 只持久化 salt + 一次性验证哈希（HMAC-SHA256 绑定派生密钥），绝不存明文密码或密钥；
//   - 默认关闭：未启用时读写走原样明文，行为与未改动前完全一致。
//
// 容错铁律（本模块所有对外函数绝不 throw）：
//   - 读取一律默认值回退：enabled+unlocked 走解密；enabled+locked 返回 locked:true + 默认值；
//     未启用原样读；文件缺失/损坏回退默认值；
//   - 写入：enabled+unlocked 加密落盘（原子 tmp+rename）；enabled+locked 拒绝并返回 {locked:true}；
//     未启用原样写。
//
// 依赖：仅 ../config（无循环依赖）；不 require('../main')，不承载 IPC/UI 逻辑。

var C = require('../config');
var crypto = require('crypto');
var fs = require('fs');
var fsp = fs.promises;
var path = require('path');
var helpers = require('./helpers'); // 复用 _atomicWriteFile 原子 tmp+rename 落盘

// ── 常量 ──
var _PBKDF2_ITERATIONS = 600000;       // PBKDF2-SHA256 迭代次数（OWASP 2023 推荐下限 600000）
var _LEGACY_PBKDF2_ITERATIONS = 100000; // 旧部署迭代次数：存量 salt+hash 首次解锁时据此识别并迁移
var _KEY_BYTES = 32;                    // AES-256
var _MAGIC = 'SSADIR1';                 // 魔数标记（文件头前缀，7 字节 latin1）
var _MAGIC_BUF = Buffer.from(_MAGIC, 'latin1');
var _HEADER_LEN = 7 + 1 + 12 + 16;      // magic + version(1) + iv(12) + authTag(16)
var _VERSION = 1;
var _VERIFY_CTX = Buffer.from('SSADIR1-password-verify-v1', 'utf-8');
// 文件级 AAD（Additional Authenticated Data）：加解密两侧以同一固定上下文 + 版本号绑定，
// 使文件头（version 字节等）一并受 GCM authTag 完整性保护——头被篡改/版本漂移会被校验拒绝
// 而非静默解出错误明文。这是 Node 内置 aes-256-gcm（经验证的原始密码原语）之上唯一自实现部分，
// 布局遵循业界通行「magic + version + IV + authTag」头格式，未引入任何额外原生依赖（离线
// Electron 打包不宜新增 heavyweight 加密库）。依赖面已收敛到 crypto API，缺陷风险集中在
// 头解析偏移——由下方常量长度 + 版本校验 + authTag 三重约束兜底。
var _AAD_CTX = Buffer.from('SSADIR1-file-v1', 'utf-8');
var _AAD = Buffer.concat([_AAD_CTX, Buffer.from([_VERSION])]);
var _MIN_PASSWORD_LEN = 8;
var _TARGET_DIRS = ['diary', 'logdetail']; // 目录类别键，映射到 config 路径 getter

// ── 运行时状态 ──
var _key = null;   // 解锁后驻留内存的派生密钥；锁定/未启用为 null
var _migrating = false; // 存量迁移进行中：阻塞并发透明写，防止 decrypt/encrypt 阶段留下旧钥/新钥孤立密文
var _migratePrevKey = null; // 存量迁移的旧派生密钥：迁移 encrypt 阶段 _key 已切 newKey 但旧密文文件
                            // 尚未重加密时，readText 解密失败回退用旧 key 重试，保证迁移窗口旧密文仍可读

// ── 目录路径解析（一律 path.join 基于 config getter，绝不硬编码绝对路径） ──
function _dirPath(kind) {
  if (kind === 'diary') return C.DIARY_DIR;
  if (kind === 'logdetail') return C.LOG_DETAIL_DIR;
  return '';
}

// 判定 absPath 是否位于加密目标目录内（diaries / log-details）。
// 关键：enabled+locked 的只读门禁必须只作用于加密目标目录——search.js 等读未加密目录
//（summaries/manual-notes/imported/user-custom）若被全局门禁拦下会全部返回空，与 dashboard
// 仍走原生 fs 显示这些摘要的行为矛盾。path.resolve 前缀匹配防 `..\` 逃逸误判。
function _isProtectedPath(absPath) {
  if (typeof absPath !== 'string' || !absPath) return false;
  var rp = path.resolve(absPath);
  if (C.DIARY_DIR) { var dp = path.resolve(C.DIARY_DIR); if (rp === dp || rp.indexOf(dp + path.sep) === 0) return true; }
  if (C.LOG_DETAIL_DIR) { var lp = path.resolve(C.LOG_DETAIL_DIR); if (rp === lp || rp.indexOf(lp + path.sep) === 0) return true; }
  return false;
}

// ── 状态查询 ──
function isEnabled() { return !!C.dirEncEnabled; }
function isUnlocked() { return !!_key; }
function getStatus() {
  return {
    enabled: isEnabled(),
    unlocked: isUnlocked(),
    salt: C.dirEncSalt || '',
    hash: C.dirEncHash || ''
  };
}

// ── 覆盖范围披露（数据保护故事的单点事实源） ──
// 返回受保护/未受保护目录的结构化说明。main.js encrypt-status 透传、renderer.js renderDirEnc
// 据此渲染如实警示，避免「数据保护」文案与真实覆盖范围漂移。绝不宣称屏幕内容受本功能保护。
// 与文件头注释保持一致：原始 OCR 屏文本（screenshots/*/data.json）、摘要 summaries、手动补记
// manual-notes、导入 imported、用户自定义 user-custom、导出/备份包 exports 均明文，不在本加密范围。
// 注意：未经把 DIRENC 透明读写原语接入各模块对上述目录的原生 fs 路径前，不得扩展 _TARGET_DIRS。
function getCoverage() {
  return {
    protectedDirs: [
      { key: 'diary', name: 'diaries', desc: '日记' },
      { key: 'logdetail', name: 'log-details', desc: '日志详情' }
    ],
    unprotectedDirs: [
      { key: 'screenshots', name: 'screenshots/*/data.json', desc: '原始 OCR 屏文本' },
      { key: 'summaries', name: 'summaries', desc: '摘要' },
      { key: 'manualNotes', name: 'manual-notes', desc: '手动补记' },
      { key: 'imported', name: 'imported', desc: '导入' },
      { key: 'userCustom', name: 'user-custom', desc: '用户自定义' },
      { key: 'exports', name: 'exports', desc: '导出/备份包' }
    ]
  };
}

// ── 密码派生与验证 ──
function _deriveKey(password, salt, iterations) {
  // salt: Buffer；password: string；iterations: 迭代次数（缺省用当前推荐值）。
  // 返回 32 字节派生密钥。
  return crypto.pbkdf2Sync(String(password), salt, iterations || _PBKDF2_ITERATIONS, _KEY_BYTES, 'sha256');
}
// 一次性验证哈希：HMAC-SHA256(派生密钥, 固定上下文)。绑定密钥但不泄露密钥本身，
// 仅用于验证「输入的密码能否派生出正确的密钥」。
function _hashKey(key) {
  return crypto.createHmac('sha256', key).update(_VERIFY_CTX).digest('hex');
}
function _loadSalt() {
  var s = C.dirEncSalt || '';
  if (!s) return null;
  try { return Buffer.from(s, 'base64'); } catch (e) { return null; }
}
// 校验密码：返回 { ok:true, key, legacy } | null。
// legacy:true 表示命中旧部署（_LEGACY_PBKDF2_ITERATIONS 派生）的存量 salt+hash——
// unlock() 据此用提升后的迭代次数重派生并全量重加密，迁移 salt+hash。
function _checkPassword(password) {
  var salt = _loadSalt();
  var hash = C.dirEncHash || '';
  if (!salt || !hash) return null;
  try {
    var candidate = _deriveKey(password, salt, _PBKDF2_ITERATIONS);
    var computed = Buffer.from(_hashKey(candidate), 'hex');
    var expected = Buffer.from(hash, 'hex');
    if (computed.length === expected.length && crypto.timingSafeEqual(computed, expected)) {
      return { ok: true, key: candidate, legacy: false };
    }
    // 旧部署兼容：存量 salt+hash 由 _LEGACY_PBKDF2_ITERATIONS 生成，按旧参数复核命中即通过
    var legacy = _deriveKey(password, salt, _LEGACY_PBKDF2_ITERATIONS);
    var lc = Buffer.from(_hashKey(legacy), 'hex');
    if (lc.length === expected.length && crypto.timingSafeEqual(lc, expected)) {
      return { ok: true, key: legacy, legacy: true };
    }
    return null;
  } catch (e) { return null; }
}
function _verifyPassword(password) {
  return !!(_checkPassword(password));
}

// ── 单文件加解密原语 ──
function _hasMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < _MAGIC_BUF.length) return false;
  for (var i = 0; i < _MAGIC_BUF.length; i++) {
    if (buf[i] !== _MAGIC_BUF[i]) return false;
  }
  return true;
}
function _encryptBuf(buf, key) {
  var iv = crypto.randomBytes(12);
  var cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(_AAD); // 头（version 等）绑定进 GCM 认证范围：改头即校验失败
  var enc = Buffer.concat([cipher.update(buf), cipher.final()]);
  var tag = cipher.getAuthTag();
  var header = Buffer.alloc(_HEADER_LEN);
  _MAGIC_BUF.copy(header, 0);
  header[7] = _VERSION;
  iv.copy(header, 8);
  tag.copy(header, 20);
  return Buffer.concat([header, enc]);
}
// 容错解密：无魔数视为明文原样返回（兼容启用前已存在的文件 / 未加密误写）；魔数但校验失败 → throw。
// 防御纵深：① 长度 ≥ HEADER_LEN；② version 字节必须等于当前版本（版本漂移/损坏即拒绝）；
// ③ AAD 绑定头 → authTag 完整性校验（header 或密文被篡改即解密失败）。
function _decryptBuf(buf, key) {
  if (!_hasMagic(buf)) return buf;
  if (buf.length < _HEADER_LEN) throw new Error('encrypted_file_too_short');
  if (buf[7] !== _VERSION) throw new Error('encrypted_file_bad_version');
  var iv = buf.slice(8, 20);
  var tag = buf.slice(20, 36);
  var enc = buf.slice(_HEADER_LEN);
  var decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(_AAD);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]);
}

// ── 递归目录遍历（容错：目录缺失/不可读返回空数组） ──
function _walkFiles(root, out) {
  if (!root) return out;
  var entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (e) { return out; }
  for (var i = 0; i < entries.length; i++) {
    var ent = entries[i];
    if (!ent) continue;
    var name = ent.name;
    // 跳过原子写入残留的临时文件（.tmp 后缀），避免加密到未完成的文件
    if (/[.]tmp([.][^.]+)*$/i.test(name)) continue;
    var full = path.join(root, name);
    if (ent.isDirectory()) {
      _walkFiles(full, out);
    } else if (ent.isFile()) {
      out.push(full);
    }
  }
  return out;
}

// 对单个文件执行 加密(mode='encrypt') 或 解密(mode='decrypt')，原子 tmp+rename 写回。
// 返回 { ok, skipped }；绝不 throw。
async function _transformFile(filePath, key, mode) {
  var buf;
  try { buf = await fsp.readFile(filePath); } catch (e) { return { ok: false, skipped: false, error: 'read_failed' }; }
  var isEnc = _hasMagic(buf);
  if (mode === 'encrypt' && isEnc) return { ok: true, skipped: true };
  if (mode === 'decrypt' && !isEnc) return { ok: true, skipped: true };
  var out;
  try {
    if (mode === 'encrypt') out = _encryptBuf(buf, key);
    else out = _decryptBuf(buf, key);
  } catch (e) { return { ok: false, skipped: false, error: 'crypto_failed' }; }
  var tmp = filePath + '.tmp.' + process.pid + '.' + Date.now() + '.' + Math.random().toString(36).slice(2);
  try {
    await fsp.writeFile(tmp, out);
    await fsp.rename(tmp, filePath);
    return { ok: true, skipped: false };
  } catch (e) {
    try { await fsp.unlink(tmp); } catch (e2) { /* 忽略清理失败 */ }
    return { ok: false, skipped: false, error: 'write_failed' };
  }
}

// 对两目录内全部文件执行转换。返回 { files, skipped, failed, errors }。
async function _transformAll(key, mode) {
  var files = [];
  for (var i = 0; i < _TARGET_DIRS.length; i++) {
    _walkFiles(_dirPath(_TARGET_DIRS[i]), files);
  }
  var done = 0, skipped = 0, failed = 0, errors = [];
  for (var j = 0; j < files.length; j++) {
    var r = await _transformFile(files[j], key, mode);
    if (!r.ok) { failed++; if (errors.length < 10) errors.push(path.basename(files[j])); continue; }
    if (r.skipped) { skipped++; continue; }
    done++;
  }
  return { files: done, skipped: skipped, failed: failed, errors: errors };
}

// ── 对外操作 ──

// enable(password) → { ok, files, skipped, failed, errors } | { ok:false, reason }
// 启用加密：派生密钥 → 全量加密两目录 → config 落状态（main.js 负责持久化 settings.json）→ 保持解锁。
async function enable(password) {
  if (typeof password !== 'string' || !password) return { ok: false, reason: 'password_required' };
  if (password.length < _MIN_PASSWORD_LEN) return { ok: false, reason: 'password_too_short' };
  if (isEnabled()) return { ok: false, reason: 'already_enabled' };
  try {
    var salt = crypto.randomBytes(16);
    var key = _deriveKey(password, salt);
    var hash = _hashKey(key);
    // 先置内存态（写路径随后即走加密），再全量加密
    C.setDirEncState(true, salt.toString('base64'), hash);
    _key = key;
    // 全量加密遍历期间阻塞并发透明写（否则并发写用 _key 加密落盘、disable 后 enabled=false+
    // _key=null 文件保留魔数按明文解析失败 → 当日数据瞬时丢失）。finally 恢复。
    _migrating = true;
    var res;
    try { res = await _transformAll(key, 'encrypt'); } finally { _migrating = false; }
    // 全量失败（目录不可写）→ 回滚内存态，避免「宣称加密但文件仍是明文」
    if (res.files === 0 && res.skipped === 0 && res.failed > 0) {
      C.setDirEncState(false, '', '');
      _key = null;
      return { ok: false, reason: 'encrypt_all_failed', failed: res.failed };
    }
    return { ok: true, files: res.files, skipped: res.skipped, failed: res.failed, errors: res.errors };
  } catch (e) {
    C.setDirEncState(false, '', '');
    _key = null;
    return { ok: false, reason: 'enable_failed', error: (e && e.message) ? e.message : String(e) };
  }
}

// disable(password) → { ok, files, skipped, failed, errors } | { ok:false, reason }
// 关闭加密：校验密码 → 全量解密恢复明文 → config 清状态（main.js 负责持久化）。
// 容错回滚（激进回滚风险修复）：部分文件解密失败时绝不把状态置为「未加密」——否则这些
// 仍带魔数的加密态文件会在未启用路径下被直接读原始字节，JSON.parse 失败回退 null/空结构，
// 造成数据视觉丢失。同时绝不再做「补偿重加密」：对已解密文件强制重加密会在重加密写盘
// 失败时把有效明文覆盖/弄成不一致态，反而扩大损坏面。正确姿势是保留 enabled+unlocked 态
// 直接返回 {ok:false, reason:'decrypt_partial_failed'} —— 混合态（已解密=明文 + 未解密=加密）
// 在 enabled+unlocked 下由 _decryptBuf 的「无魔数原样返回 / 有魔数解密」透明读写天然一致，
// 调用方知悉后可重试 disable()，明文文件将被 skip、剩余加密文件继续解密，最终收敛全解密。
async function disable(password) {
  if (typeof password !== 'string' || !password) return { ok: false, reason: 'password_required' };
  if (!isEnabled()) return { ok: false, reason: 'not_enabled' };
  var check = _checkPassword(password);
  // disable 的密码已在此前 enable 时通过 ≥_MIN_PASSWORD_LEN 校验，这里失败只会是「密码错误」——
  // 若按长度判 password_too_short 会掩盖真实错误（用户误以为要换更长密码而非记起正确密码）。
  if (!check) return { ok: false, reason: 'wrong_password' };
  try {
    var key = check.key; // 含存量部署：旧参数派生的密钥同样能正确解密旧文件
    // 全量解密遍历期间阻塞并发透明写（否则并发写用 _key 加密落盘、disable 完成后 enabled=false+
    // _key=null 文件保留魔数按明文解析失败 → 当日数据瞬时丢失）。finally 恢复。
    _migrating = true;
    var res;
    try { res = await _transformAll(key, 'decrypt'); } finally { _migrating = false; }
    if (res.failed > 0) {
      // 部分解密失败：保持 enabled+unlocked（混合态透明可读），不做补偿重加密，绝不静默清空状态。
      console.error('[dirEncrypt.disable] 部分文件解密失败，保持加密态待重试', res.failed, res.errors);
      return { ok: false, reason: 'decrypt_partial_failed', files: res.files, skipped: res.skipped, failed: res.failed, errors: res.errors };
    }
    C.setDirEncState(false, '', '');
    _key = null;
    return { ok: true, files: res.files, skipped: res.skipped, failed: res.failed, errors: res.errors };
  } catch (e) {
    return { ok: false, reason: 'disable_failed', error: (e && e.message) ? e.message : String(e) };
  }
}

// unlock(password) → Promise<{ ok } | { ok:false, reason }>
// 解锁：校验密码后把派生密钥驻留内存，当前会话可解密读写。
// 存量部署（旧迭代次数生成的 salt+hash）首次解锁时自动迁移：旧密钥解密 → 新迭代次数重派生
// → 全量重加密 → 更新 salt+hash；迁移失败保持旧态仅解锁（enabled+unlocked 混合态透明可读）。
async function unlock(password) {
  if (typeof password !== 'string' || !password) return { ok: false, reason: 'password_required' };
  if (!isEnabled()) return { ok: false, reason: 'not_enabled' };
  var r = _checkPassword(password);
  // 与 disable 同理：unlock 密码已通过 enable 的最小长度校验，失败只会是「密码错误」，
  // 按长度判 password_too_short 会掩盖真实错误。
  if (!r) return { ok: false, reason: 'wrong_password' };
  var salt = _loadSalt();
  if (!salt) return { ok: false, reason: 'state_missing' };
  if (!r.legacy) { _key = r.key; return { ok: true }; }
  // 存量迁移：先以旧派生密钥解锁（现有文件仍可解密），再按提升后的迭代次数重派生并全量重加密。
  // _migrating 阻塞并发透明写：decrypt 阶段 _key 为旧钥 r.key、encrypt 阶段为 newKey，
  // 任一阶段的并发写都会留下迁移后无法用最终 _key 解开的孤立密文。finally 恢复标志。
  _key = r.key;
  _migrating = true;
  _migratePrevKey = r.key; // 迁移窗口旧密文回退用：encrypt 阶段 _key 切 newKey 后，尚未重加密的旧 key 密文仍可读
  try {
    var newSalt = crypto.randomBytes(16);
    var newKey = _deriveKey(password, newSalt, _PBKDF2_ITERATIONS);
    var dec = await _transformAll(r.key, 'decrypt');
    if (dec.failed > 0) return { ok: true, migrated: false, reason: 'migration_decrypt_partial' };
    // 并发写一致性：在重加密遍历前先把 _key 切到 newKey。否则迁移加密阶段若发生并发透明写
    // （writeText 用当前 _key=r.key 加密落盘），该文件带魔数会被 _transformAll(newKey,'encrypt')
    // 当作已加密跳过，最终 _key 切到 newKey 后此文件用新钥解密失败 → crypto_failed → 不可读。
    // 提前切换后，并发写使用新钥、被遍历跳过也保持可读。（writeText 的 _migrating 守卫已挡并发，
    // 此切换与守卫双保险。）
    _key = newKey;
    var enc = await _transformAll(newKey, 'encrypt');
    if (enc.failed > 0) {
      // 回滚：重加密部分失败时，把已用 newKey 写盘的文件解密回明文，
      // 保持「明文 + 旧钥」一致态（旧钥可透明读明文），避免留下无法用 _key 解开的孤立密文
      //（newKey 是局部变量，失败即弃，那些文件将永久不可读 —— 违反「绝不损坏数据」）。
      // 先切回 r.key：_transformAll 用显式 key 参数不依赖 _key，提前切回可让回滚窗口内任何
      // 并发写用持久的 r.key 加密（保持可读），而非已弃的 newKey。
      _key = r.key;
      try { await _transformAll(newKey, 'decrypt'); } catch (e2) { /* 回滚尽力而为 */ }
      return { ok: true, migrated: false, reason: 'migration_encrypt_partial' };
    }
    C.setDirEncState(true, newSalt.toString('base64'), _hashKey(newKey));
    return { ok: true, migrated: true };
  } catch (e) {
    return { ok: true, migrated: false, reason: 'migration_failed' };
  } finally {
    _migrating = false;
    _migratePrevKey = null;
  }
}

// lock() → { ok }：清除内存密钥（立即回到只读态）。
function lock() {
  _key = null;
  return { ok: true };
}

// ── 透明读写原语（供被接线的读取/写入点复用；容错铁律，绝不 throw） ──

// readText(absPath) → { text: string|null, locked: bool }
//   enabled+unlocked（目标目录）→ 解密读取；enabled+locked（目标目录）→ {text:null, locked:true}；
//   未启用 / 非目标目录 → 原样读；缺失/损坏 → {text:null, locked:false}。
// 非目标目录（summaries/manual-notes/imported/user-custom）不受加密门禁——locked 只读态下仍可读，
// 否则 search.js 等对这些目录的搜索在锁定态会全部返回空，与 dashboard 显示这些摘要的行为矛盾。
async function readText(absPath) {
  try {
    if (isEnabled() && _isProtectedPath(absPath)) {
      if (!isUnlocked()) return { text: null, locked: true };
      var buf = await fsp.readFile(absPath);
      var dec;
      try { dec = _decryptBuf(buf, _key); }
      catch (e) {
        // 迁移窗口旧密文回退：encrypt 阶段 _key 已切 newKey 但该文件仍是旧 key 密文（尚未重加密），
        // 用 _migratePrevKey 重试一次，保证迁移 epoch 内旧密文文件仍可读，避免 UI 短暂显示「无日记」。
        if (_migratePrevKey && _hasMagic(buf)) { dec = _decryptBuf(buf, _migratePrevKey); }
        else throw e;
      }
      return { text: dec.toString('utf-8'), locked: false };
    }
    var raw = await fsp.readFile(absPath, 'utf-8');
    return { text: raw, locked: false };
  } catch (e) {
    return { text: null, locked: isEnabled() && !isUnlocked() && _isProtectedPath(absPath) };
  }
}

// readJson(absPath) → { value: any|null, locked: bool }；JSON 解析失败回退 null。
async function readJson(absPath) {
  var r = await readText(absPath);
  if (r.text === null || r.text === undefined) return { value: null, locked: r.locked };
  try { return { value: JSON.parse(r.text), locked: r.locked }; }
  catch (e) { return { value: null, locked: r.locked }; }
}

// atomicWriteJson(absPath, obj) → { ok } | { ok:false, locked:true } | { ok:false, error }
//   enabled+unlocked → JSON 加密后原子落盘；enabled+locked → 拒绝（只读）；未启用 → 原样写。
async function atomicWriteJson(absPath, obj) {
  var json;
  try { json = JSON.stringify(obj); } catch (e) { return { ok: false, error: 'serialize_failed' }; }
  return writeText(absPath, json);
}

// writeText(absPath, text) → { ok } | { ok:false, locked:true } | { ok:false, error }；原子 tmp+rename。
async function writeText(absPath, text) {
  // 迁移进行中拒绝并发透明写：存量迁移 decrypt/encrypt 两阶段内 _key 在旧钥↔新钥间切换，
  // 并发写若用旧钥加密会留下带魔数密文，被 _transformAll(newKey) 跳过 → 迁移后永久不可读。
  // 直接拒绝让调用方走 locked 语义重试，避免留下任何孤立密文。（仅目标目录；非目标目录明文不受迁移影响）
  if (_migrating && _isProtectedPath(absPath)) return { ok: false, locked: true };
  var payload = Buffer.from(String(text), 'utf-8');
  if (isEnabled() && _isProtectedPath(absPath)) {
    if (!isUnlocked()) return { ok: false, locked: true };
    payload = _encryptBuf(payload, _key);
  }
  var dir = path.dirname(absPath);
  try { await fsp.mkdir(dir, { recursive: true }); } catch (e) { /* 目录创建失败由下方写失败兜底 */ }
  try {
    await helpers._atomicWriteFile(absPath, payload);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e && e.message) ? e.message : String(e) };
  }
}

module.exports = {
  isEnabled,
  isUnlocked,
  getStatus,
  getCoverage,
  enable,
  disable,
  unlock,
  lock,
  readText,
  readJson,
  atomicWriteJson,
  writeText,
  // 魔数感知解密读：对「任意路径」的密文文件解密读取（不受 _isProtectedPath 门禁限制）。
  // 用于备份/导入的密文源（backup-data copyFile 原样拷的密文位于备份目录，非 protected 路径）——
  // readText 对这些路径按明文读回密文，JSON.parse 必失败；本方法先探测 SSADIR1 魔数再解密。
  // enabled+unlocked 时才能解密；未启用/锁定/无魔数 → 返回 null。不 throw（容错铁律）。
  async decryptAnyPath(absPath) {
    try {
      var buf = await fsp.readFile(absPath);
      if (!_hasMagic(buf)) return null;
      if (!isEnabled() || !isUnlocked()) return null;
      var dec;
      try { dec = _decryptBuf(buf, _key); }
      catch (e) { if (_migratePrevKey) dec = _decryptBuf(buf, _migratePrevKey); else throw e; }
      return dec.toString('utf-8');
    } catch (e) { return null; }
  }
};
