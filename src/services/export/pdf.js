// services/export/pdf.js — export-date-data 的 PDF 分支（P3 下沉：从 handlers/data-mgmt.js 迁入）
// 逻辑零改动；electron/ctx 依赖（进度/中止/页脚绘制/截图目录收集）经 opts 参数注入。
const path = require('path');
const fsp = require('fs').promises;
const C = require('../../config');
const DIRENC = require('../dir-encrypt');
const { _sanitizeError } = require('../helpers');

// PDF 布局常量（镜像 main.js PDF_*）
const PDF_THUMB_ASPECT = 0.75; // PDF 缩略图宽高比（4:3）
const PDF_THUMB_LIMIT = 9;     // PDF 报告每日期最多截图缩略图数
const PDF_GRID_COLS = 3;       // PDF 截图缩略图网格列数
const PDF_GRID_GUTTER = 8;     // PDF 截图缩略图网格间距（px）

// 生成 PDF 报告并落盘。返回 { ok, path, size } 或 { ok:false, reason }。
// opts: { dates, exportBaseDir, prefix, includeScreenshots, allScreenshots,
//         onProgress(cur,total), isAborted(), drawPdfPageFooter(doc,pw,mg,ph), collectDateDirs(dk) }
async function exportDatesToPdf(opts) {
  const dates = Array.isArray(opts.dates) ? opts.dates : [];
  const exportBaseDir = opts.exportBaseDir;
  const prefix = opts.prefix || '生命进度';
  const includeScreenshots = opts.includeScreenshots === true;
  const allScreenshots = opts.allScreenshots === true;
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : function () {};
  const isAborted = typeof opts.isAborted === 'function' ? opts.isAborted : function () { return false; };
  const drawPdfPageFooter = typeof opts.drawPdfPageFooter === 'function' ? opts.drawPdfPageFooter : function () {};
  const collectDateDirs = typeof opts.collectDateDirs === 'function' ? opts.collectDateDirs : async function () { return []; };

  const { jsPDF } = require('jspdf');
  // P3 修正：jspdf-autotable v5 需函数式调用（原 data-mgmt 的 doc.autoTable 在 v5 下不注册到原型，
  // 直接调用会 TypeError，PDF 导出实质不可用）。此处用 v5 官方用法，修复该潜在 bug。
  const autoTable = require('jspdf-autotable').default;
  const doc = new jsPDF();
  const pw = doc.internal.pageSize.getWidth();
  const ph = doc.internal.pageSize.getHeight();
  const mg = 20;
  const cw = pw - mg * 2;
  let y = mg;

  // Wrapped-text helper with auto page break
  const write = (text, size, spacing = 3) => {
    doc.setFontSize(size);
    const lh = size * 0.3528 * 1.5;
    const lines = doc.splitTextToSize(text, cw);
    for (const line of lines) {
      if (y + lh > ph - mg) { doc.addPage(); y = mg; }
      doc.text(line, mg, y);
      y += lh;
    }
    y += spacing;
  };

  // Title
  doc.setFontSize(22);
  doc.text('生命进度报告', mg, y);
  y += 14;

  // Metadata
  doc.setFontSize(10);
  doc.setTextColor(100);
  write(`生成时间: ${new Date().toLocaleString('zh-CN', { hour12: false })}`, 10, 2);
  write(`日期范围: ${dates.join(', ')}`, 10, 8);
  doc.setTextColor(0);

  let hasContent = false;
  let _pdfStep = 0;
  const _pdfTotal = dates.length;

  for (const dk of dates) {
    if (isAborted()) return { ok: false, reason: 'export_aborted' };
    _pdfStep++;
    onProgress(_pdfStep, _pdfTotal);
    if (y + 15 > ph - mg) { doc.addPage(); y = mg; }

    doc.setFontSize(16);
    doc.text(`${dk}`, mg, y);
    y += 10;

    // ── Summary table ──
    const sSrc = path.join(C.SUMM_DIR, `${dk}.json`);
    let sContent;
    try { sContent = await fsp.readFile(sSrc, 'utf-8'); } catch (e) { console.warn('[pdf] summary read failed:', _sanitizeError(e)); sContent = null; }
    if (sContent) {
      let records;
      try { records = JSON.parse(sContent); } catch (e) { console.warn('[pdf] summary parse failed:', _sanitizeError(e)); records = []; }
      if (Array.isArray(records) && records.length) {
        hasContent = true;
        doc.setFontSize(12);
        doc.setFont('Helvetica', 'bold');
        doc.text('活动汇总', mg, y);
        y += 7;
        doc.setFont('Helvetica', 'normal');

        autoTable(doc, {
          head: [['时段', '项目', '分类', '活动描述', '软件', '截图']],
          body: records.map(r => [
            r.timeRange || r.block || '',
            r.project || '',
            r.category || '',
            (r.description || '').substring(0, 100),
            Array.isArray(r.software) ? r.software.slice(0, 3).join(', ') : (r.software || ''),
            String(r.recordCount ?? '')
          ]),
          startY: y,
          margin: { left: mg, right: mg },
          styles: { fontSize: 8, cellPadding: 2, overflow: 'linebreak' },
          headStyles: { fillColor: [70, 130, 180], textColor: 255, fontStyle: 'bold' },
          alternateRowStyles: { fillColor: [240, 245, 250] },
          columnStyles: {
            0: { cellWidth: 18 },
            1: { cellWidth: 18 },
            2: { cellWidth: 14 },
            3: { cellWidth: cw - 86 },
            4: { cellWidth: 26 },
            5: { cellWidth: 10 }
          }
        });
        y = doc.lastAutoTable.finalY + 8;
      }
    }

    // ── Diary content ──
    // diary 走 DIRENC.readJson：dirEnc 启用时文件是密文字节，fsp.readFile+JSON.parse 失败会
    // 静默丢弃日记 section（PDF 丢数据，与 CSV 分支同类）。locked/缺失 → value null → 跳过。
    const dSrc = path.join(C.DIARY_DIR, `${dk}.json`);
    let dContent = null;
    try { const _dr = await DIRENC.readJson(dSrc); if (_dr && _dr.value != null) dContent = JSON.stringify(_dr.value); } catch (e) { console.warn('[pdf] diary read failed:', _sanitizeError(e)); }
    if (dContent) {
      if (y + 20 > ph - mg) { doc.addPage(); y = mg; }
      doc.setFontSize(12);
      doc.setFont('Helvetica', 'bold');
      doc.text('AI 日记', mg, y);
      y += 7;
      doc.setFont('Helvetica', 'normal');

      try {
        const dd = JSON.parse(dContent);
        // [data-export] Auto-generated diaries (generateDiary) never write
        // content/mood/productivity/diary/text — they carry {summary, top3,
        // highlights, todos, suggestions, tips}. Fall back through those fields
        // so auto-generated diaries render in the PDF instead of exporting empty.
        const _frag = (v) => Array.isArray(v) ? v.join('\n') : String(v || '');
        const dt = [dd.summary, dd.top3, dd.highlights, dd.suggestions, dd.tips]
          .filter(v => v !== undefined && v !== null && v !== '')
          .map(_frag).filter(Boolean).join('\n');
        if (dt) {
          hasContent = true;
          write(dt, 10, 4);
        }

        // Diary metadata
        const meta = [];
        if (dd.score !== undefined) meta.push(`评分: ${dd.score}`);
        if (meta.length) {
          doc.setTextColor(100);
          write(meta.join('  |  '), 9, 4);
          doc.setTextColor(0);
        }
      } catch (e) { console.warn("[export] diary parse failed:", _sanitizeError(e)); }
    }

    // ── Screenshot thumbnails (when includeScreenshots is set) ──
    if (includeScreenshots) {
      try {
        const dirs = await collectDateDirs(dk);
        const allPngs = [];
        for (const d of dirs) {
          for (const p of d.pngs) allPngs.push(p);
        }
        // Limit to first PDF_THUMB_LIMIT screenshots to keep PDF reasonable (or all if allScreenshots option set)
        const thumbs = allScreenshots ? allPngs : allPngs.slice(0, PDF_THUMB_LIMIT);
        if (thumbs.length > 0) {
          if (y + 20 > ph - mg) { doc.addPage(); y = mg; }
          doc.setFontSize(12);
          doc.setFont('Helvetica', 'bold');
          doc.text('截图缩略图', mg, y);
          y += 7;
          doc.setFont('Helvetica', 'normal');
          const thumbW = (cw - PDF_GRID_GUTTER) / PDF_GRID_COLS; // PDF_GRID_COLS columns
          const thumbH = thumbW * PDF_THUMB_ASPECT; // 4:3 aspect ratio
          let col = 0, row = 0;
          for (const pngPath of thumbs) {
            try {
              const imgData = await fsp.readFile(pngPath);
              const b64 = imgData.toString('base64');
              if (y + thumbH + 4 > ph - mg) { doc.addPage(); y = mg; col = 0; row = 0; }
              const xPos = mg + col * (thumbW + 4);
              doc.addImage(b64, 'PNG', xPos, y, thumbW, thumbH);
              col++;
              if (col >= PDF_GRID_COLS) { col = 0; y += thumbH + 4; }
            } catch (e) { console.warn('[pdf-thumb] corrupt image skipped:', _sanitizeError(e)); }
          }
          if (col > 0) y += thumbH + 4; // final row spacing
          y += 4;
        }
      } catch (e) { console.warn('[pdf-thumb] thumbnail generation error:', _sanitizeError(e)); }
    }

    y += 5;
  }

  if (!hasContent) return { ok: false, reason: '所选日期无汇总或日记数据可生成 PDF' };

  // Page numbers
  drawPdfPageFooter(doc, pw, mg, ph);

  const pdfPath = path.join(exportBaseDir, `${prefix}_报告_${new Date().toISOString().substring(0, 10)}.pdf`);
  await fsp.writeFile(pdfPath, Buffer.from(doc.output('arraybuffer')));
  const stat = await fsp.stat(pdfPath);
  return { ok: true, path: pdfPath, size: stat.size };
}

module.exports = { exportDatesToPdf };
