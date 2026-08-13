// handlers/kanban.js — 看板视图 (P2) IPC handlers
// 轮2重构：从 main.js _kanbanHandlers 拆出（0 共享状态依赖，纯模块引用）
// 看板 = 同一 JSON 纯前端投影，逻辑全在 services/kanban.js（listViews/saveView/deleteView/setOverride/getDayEntries）
const KANBAN = require('../services').kanban;

module.exports = {
  'kanban-load-views'() { return KANBAN.listViews(); },
  'kanban-save-view'(data) {
    const name = data && typeof data.name === 'string' ? data.name : '';
    const config = data && data.config;
    return KANBAN.saveView(name, config);
  },
  'kanban-delete-view'(data) {
    const name = data && typeof data.name === 'string' ? data.name : '';
    return KANBAN.deleteView(name);
  },
  'kanban-set-override'(data) {
    const dayKey = data && data.dayKey ? String(data.dayKey) : '';
    const field = data && data.field ? String(data.field) : '';
    const value = data && data.value !== undefined && data.value !== null ? data.value : '';
    return KANBAN.setOverride(dayKey, field, value);
  },
  'kanban-get-data'(data) {
    const from = data && data.from ? String(data.from) : '';
    const to = data && data.to ? String(data.to) : '';
    return KANBAN.getDayEntries(from, to);
  }
};
