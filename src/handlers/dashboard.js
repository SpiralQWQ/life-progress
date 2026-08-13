// handlers/dashboard.js — 看板 (P1) IPC handlers
// 高风险专项拆分：从 main.js _dashboardHandlers 拆出（ctx 注入 win/_loadDashboardCache/HEATMAP_CACHE_TTL/_dashCache）
const E = require('../engine');
const S = require('../main-state'); // 共享状态（_heatmapCache/_heatmapCacheTs）
const C = require('../config'); // TOP_N 等
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const { app } = require('electron');
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/; // 日期格式校验


module.exports = function createHandlers(ctx) {
  const { win, _loadDashboardCache, HEATMAP_CACHE_TTL, _dashCache, _computeStorageStats, _drawPdfPageFooter, _recordExportHistory, _exportPrefix } = ctx;
  return {

  async 'get-dashboard'(data) { const dk = data?.dayKey || E.todayKey(); if (data?.dayKey && !DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' }; const dashData = await _loadDashboardCache(dk, data?.period || 'day'); return { data: dashData }; },
  async 'get-dashboard-full'(data) {
    const dk = data?.dayKey || E.todayKey();
    if (data?.dayKey && !DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
    const dashData = await _loadDashboardCache(dk, data?.period || 'day');
    const now = Date.now();
    if (!S._heatmapCache || (now - S._heatmapCacheTs) > HEATMAP_CACHE_TTL) {
      const hm = await E.getHeatmapData();
      S._heatmapCache = hm && !hm.error ? { days: hm } : { days: [], error: hm && hm.error };
      S._heatmapCacheTs = now;
    }
    const heatData = S._heatmapCache;
    const storageStats = await _computeStorageStats();
    return { data: { dashboard: dashData, heatmap: heatData, storageStats } };
  },
  async 'export-dashboard-data'(data) {
    const dk = data?.dayKey || E.todayKey();
    if (data?.dayKey && !DATE_RE.test(dk)) return { ok: false, reason: 'invalid_dayKey' };
    // Reuse _loadDashboardCache (same path as get-dashboard / get-dashboard-full) so exports hit the
    // same _dashCache TTL window instead of re-scanning raw records on every export.
    const dashData = await _loadDashboardCache(dk, data?.period || 'day');
    if (dashData && dashData.error) return { ok: false, reason: 'read_failed', error: dashData.error };
    const fmt = data?.format || 'json';
    if (fmt === 'pdf') {
      const { jsPDF } = require('jspdf');
      require('jspdf-autotable');
      const doc = new jsPDF();
      const pw = doc.internal.pageSize.getWidth();
      const ph = doc.internal.pageSize.getHeight();
      const mg = 20;
      let y = mg;
      doc.setFontSize(18);
      doc.text('仪表盘报告', mg, y);
      y += 12;
      doc.setFontSize(10);
      doc.setTextColor(100);
      doc.text('日期: ' + (data?.dayKey || new Date().toISOString().substring(0, 10)), mg, y);
      y += 6;
      doc.text('周期: ' + (data?.period || 'day'), mg, y);
      y += 8;
      doc.setTextColor(0);
      if (dashData.catDist && dashData.catDist.length > 0) {
        doc.setFontSize(12);
        doc.setFont('Helvetica', 'bold');
        doc.text('分类分布', mg, y);
        y += 7;
        doc.setFont('Helvetica', 'normal');
        const catRows = dashData.catDist.map(c => [c.name, c.pct + '%']);
        doc.autoTable({
          head: [['分类', '占比']],
          body: catRows, startY: y,
          margin: { left: mg, right: mg },
          styles: { fontSize: 9, cellPadding: 2 }
        });
        y = doc.lastAutoTable.finalY + 6;
      }
      if (dashData.swRank && Array.isArray(dashData.swRank) && dashData.swRank.length > 0) {
        if (y + 20 > ph - mg) { doc.addPage(); y = mg; }
        doc.setFontSize(12); doc.setFont('Helvetica', 'bold');
        doc.text('软件排名', mg, y); y += 7;
        doc.setFont('Helvetica', 'normal');
        const swRows = dashData.swRank.slice(0, C.TOP_N).map((r, i) => [String(i + 1), r.name || r.software || '', String(r.duration || r.count || '')]);
        doc.autoTable({
          head: [['#', '软件', '时长(分)']],
          body: swRows, startY: y,
          margin: { left: mg, right: mg },
          styles: { fontSize: 9, cellPadding: 2 }
        });
        y = doc.lastAutoTable.finalY + 6;
      }
      if (dashData.hourly && Array.isArray(dashData.hourly)) {
        if (y + 20 > ph - mg) { doc.addPage(); y = mg; }
        doc.setFontSize(12); doc.setFont('Helvetica', 'bold');
        doc.text('小时分布', mg, y); y += 7;
        doc.setFont('Helvetica', 'normal');
        const hrRows = dashData.hourly.map((h, i) => [String(h.hour ?? String(i).padStart(2, '0')), String(h.count ?? h ?? 0)]);
        doc.autoTable({
          head: [['小时', '截图数']],
          body: hrRows, startY: y,
          margin: { left: mg, right: mg },
          styles: { fontSize: 9, cellPadding: 2 }
        });
      }
      _drawPdfPageFooter(doc, pw, mg, ph);
      const expPath = path.join(app.getPath('desktop'), _exportPrefix() + '_仪表盘_' + new Date().toISOString().substring(0, 10) + '.pdf');
      await fsp.writeFile(expPath, Buffer.from(doc.output('arraybuffer')));
      const stat = await fsp.stat(expPath);
      await _recordExportHistory(fmt, { dates: [dk], fileCount: 1, size: stat.size }, expPath);
      return { ok: true, path: expPath };
    }
    // Default JSON format
    const expPath = path.join(app.getPath('desktop'), _exportPrefix() + '_仪表盘_' + new Date().toISOString().substring(0, 10) + '.json');
    fs.writeFileSync(expPath, JSON.stringify(dashData, null, 2));
    const stat = fs.statSync(expPath);
    await _recordExportHistory(fmt, { dates: [dk], fileCount: 1, size: stat.size }, expPath);
    return { ok: true, path: expPath };
  },

  };
};
