// handlers/pipes.js — 轻量插件 (Pipes 式) IPC handlers
// 轮2重构：从 main.js _pipesHandlers 拆出（依赖 PIPES 模块 + ctx._requireNativeConfirm）
// 逻辑全在 services/pipes.js（listPipes/runPipe/savePipe/deletePipe），本 handler 仅 IPC 分发
const PIPES = require('../services').pipes;
const { _sanitizeError: _safeErrMsg } = require('../services').helpers;

module.exports = function createPipesHandlers(ctx) {
  const { _requireNativeConfirm } = ctx;
  return {
    async 'list-pipes'() {
      try {
        var pipes = await PIPES.listPipes();
        return { ok: true, pipes: pipes };
      } catch (e) { console.error('[list-pipes]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
    },
    async 'run-pipe'(data) {
      try {
        var name = data && typeof data.name === 'string' ? data.name : '';
        if (!name) return { ok: false, reason: 'invalid_name' };
        return await PIPES.runPipe(name, (data && typeof data === 'object') ? data : {});
      } catch (e) { console.error('[run-pipe]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
    },
    async 'save-pipe'(data) {
      try {
        var pipe = data && typeof data.pipe === 'object' ? data.pipe : null;
        if (!pipe) return { ok: false, reason: 'invalid_pipe' };
        if (!(await _requireNativeConfirm('安全确认',
          '将保存当前流水线（Pipe）定义',
          '保存会写入该管线的 agent / GLM 定义与调度配置，供后续自动运行。\n\n此确认由主进程记录，不可绕过。'))) {
          return { ok: false, reason: 'user_cancelled' };
        }
        return await PIPES.savePipe(pipe);
      } catch (e) { console.error('[save-pipe]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
    },
    async 'delete-pipe'(data) {
      try {
        var name = data && typeof data.name === 'string' ? data.name : '';
        if (!name) return { ok: false, reason: 'invalid_name' };
        return await PIPES.deletePipe(name);
      } catch (e) { console.error('[delete-pipe]', _safeErrMsg(e)); return { ok: false, reason: 'failed', error: _safeErrMsg(e) }; }
    }
  };
};
