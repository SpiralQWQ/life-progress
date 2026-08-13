// handlers/ocr.js — 可选离线 OCR (P3) IPC handlers
// 轮2重构：从 main.js _ocrHandlers 拆出（ctx 注入 settings/saveSettings/_invalidateSettingsCache/win）
// 逻辑全在 services/offline-ocr.js（getStatus/runOcr/downloadModel），本 handler 仅 IPC 分发 + 设置持久化
const C = require('../config');
const OCR = require('../services').offlineOcr;
const fsp = require('fs').promises;
const { dialog } = require('electron');
const { _sanitizeError: _safeErrMsg } = require('../services').helpers;

module.exports = function createOcrHandlers(ctx) {
  const { settings, saveSettings, _invalidateSettingsCache, win } = ctx;
  return {
    // 状态：开关 / onnxruntime 是否安装 / 模型是否齐备 / 缺失清单（模型缺失时 UI 据此提示下载）
    'ocr-check-model'() {
      try { return OCR.getStatus(); }
      catch (e) { console.error('[ocr-check-model]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
    },
    // 开关（P3 默认关闭）：持久化 settings.json，缺失/非法由 C.setOfflineOcrEnabled 回退 false
    async 'ocr-set-enabled'(data) {
      try {
        const enabled = !!(data && data.enabled);
        const res = C.setOfflineOcrEnabled(enabled);
        if (res) {
          settings.offlineOcrEnabled = enabled;
          _invalidateSettingsCache();
          await saveSettings();
        }
        return { ok: res === true, enabled: C.offlineOcrEnabled };
      } catch (e) { console.error('[ocr-set-enabled]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
    },
    // 手动测试离线 OCR：data.path 缺失时弹原生文件选择框选 PNG；结果含 text/lines。
    // 运行时/模型缺失返回 {ok:false,type:'runtime_missing'|'model_missing'}，UI 据此提示，不崩溃。
    async 'ocr-run'(data) {
      try {
        let fpath = (data && typeof data.path === 'string' && data.path) ? data.path : '';
        if (!fpath) {
          if (!win || win.isDestroyed()) return { ok: false, reason: 'no_window' };
          const d = await dialog.showOpenDialog(win, {
            properties: ['openFile'],
            filters: [{ name: 'PNG 截图', extensions: ['png'] }]
          });
          if (d.canceled || !d.filePaths.length) return { ok: false, reason: 'canceled' };
          fpath = d.filePaths[0];
        }
        let buf = null;
        try { buf = await fsp.readFile(fpath); } catch (e) { return { ok: false, reason: 'read_failed', message: _safeErrMsg(e.message) }; }
        const r = await OCR.runOcr(buf);
        return {
          ok: r.ok, type: r.type, message: r.message,
          text: r.text, lines: r.lines, source: 'offline-ocr', path: fpath
        };
      } catch (e) { console.error('[ocr-run]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
    },
    // 按需下载模型（P3，默认不预装）：幂等（已存在跳过）；网络失败仅返回 failed 清单，不 throw
    async 'ocr-download-model'() {
      try { return await OCR.downloadModel({}); }
      catch (e) { console.error('[ocr-download-model]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
    }
  };
};
