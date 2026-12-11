/**
 * LucidLayout In-Board Bookmarklet Widget (js/lucid-bookmarklet.js)
 *
 * Self-contained floating widget that runs directly inside Lucidchart / Lucidspark
 * (or any web page via bookmarklet). Supports PDF, DOCX, PPTX, XLSX, image folders,
 * and image files; provides grid layout, auto-sizing, 2-column spread linking, and
 * direct board pasting (all-at-once, chunk-at-a-time, or one-by-one auto-feed / step).
 */
(() => {
  'use strict';

  if (window.__lucidLayoutWidget && typeof window.__lucidLayoutWidget.toggle === 'function') {
    window.__lucidLayoutWidget.toggle();
    return;
  }

  // ── Constants & CDN dependencies ───────────────────────────────────────────
  const STORAGE_KEY = 'png-grid-lucid-settings';
  const THEME_KEY = 'png-grid-theme';
  const GAP_PIXELS_PER_LEVEL = 2;
  const CELL_SIZE_MIN = 40;
  const CELL_SIZE_MAX = 800;
  const THUMB_MAX_DIM = 720;
  const LUCID_MAX_IMAGE_DIM = 4000;
  const LUCID_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
  const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp|svg|bmp)$/i;
  const DOC_EXTENSIONS = /\.(pdf|docx|pptx|xlsx)$/i;

  const CDN = {
    pdfjs: [
      {
        module: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.2.67/build/pdf.min.mjs',
        worker: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.2.67/build/pdf.worker.min.mjs'
      },
      {
        module: 'https://unpkg.com/pdfjs-dist@4.2.67/build/pdf.min.mjs',
        worker: 'https://unpkg.com/pdfjs-dist@4.2.67/build/pdf.worker.min.mjs'
      }
    ],
    jszip: 'https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js',
    mammoth: 'https://cdn.jsdelivr.net/npm/mammoth@1.8.0/mammoth.browser.min.js',
    html2canvas: 'https://cdn.jsdelivr.net/npm/html2canvas@1.4.1/dist/html2canvas.min.js',
    xlsx: 'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js'
  };

  const loadedLibs = {};
  let pdfWorkerBlobUrl = null;

  // ── Utility helpers ────────────────────────────────────────────────────────
  function clamp(val, min, max) {
    const n = Number(val);
    if (!Number.isFinite(n)) return min;
    return Math.min(max, Math.max(min, n));
  }

  function uid() {
    return Math.random().toString(36).slice(2, 10);
  }

  function lucidId() {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789~_.';
    let out = '';
    for (let i = 0; i < 12; i += 1) {
      out += chars[Math.floor(Math.random() * chars.length)];
    }
    return out;
  }

  function escapeHtmlAttr(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function cleanDisplayName(name) {
    if (!name) return 'Image';
    const base = String(name).split('/').pop().replace(/\.[^.]+$/, '');
    return base.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim() || base || 'Image';
  }

  function loadSavedSettings() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {};
    } catch {
      return {};
    }
  }

  function saveSettings(patch) {
    try {
      const current = loadSavedSettings();
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...current, ...patch }));
    } catch {
      // Ignore storage quota / private mode failures
    }
  }

  function detectInitialTheme() {
    try {
      const saved = localStorage.getItem(THEME_KEY);
      if (saved === 'light' || saved === 'dark') return saved;
    } catch {
      // Fall back to media query
    }
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches
      ? 'light'
      : 'dark';
  }

  // ── Track Lucid Board Focus Target ─────────────────────────────────────────
  // Lucidchart / Lucidspark listen for paste events on their active editor /
  // hidden clipboard trap. Tracking the last focused element outside our widget
  // lets us restore focus to Lucid's exact receiver when dispatching paste.
  let hostEl = null;
  let openerFocusTarget = document.activeElement;
  let lastBoardFocusTarget = (
    document.activeElement && document.activeElement !== document.body
      ? document.activeElement
      : null
  );

  function isOutsideWidget(node) {
    if (!node || !(node instanceof Element)) return false;
    if (hostEl && (node === hostEl || hostEl.contains(node))) return false;
    return document.contains(node);
  }

  document.addEventListener('focusin', (e) => {
    if (isOutsideWidget(e.target) && e.target !== document.body && e.target !== document.documentElement) {
      lastBoardFocusTarget = e.target;
    }
  }, true);

  document.addEventListener('pointerdown', (e) => {
    if (isOutsideWidget(e.target)) {
      const focusable = e.target.closest('textarea, input, [contenteditable="true"], [tabindex], canvas');
      if (focusable && isOutsideWidget(focusable)) {
        lastBoardFocusTarget = focusable;
      }
    }
  }, true);

  // ── State ──────────────────────────────────────────────────────────────────
  const saved = loadSavedSettings();
  const state = {
    theme: detectInitialTheme(),
    minimized: false,
    cornerIndex: 0, // 0: top-right, 1: bottom-right, 2: bottom-left, 3: top-left
    customPos: null,
    assets: [], // { id, name, dataUrl, thumbUrl, width, height, included }
    rows: 1,
    cols: 1,
    firstRowOffset: 0,
    gapX: 12,
    gapY: 12,
    cellWidth: 160,
    cellHeight: 120,
    autoSizeCells: true,
    autoSizeMode: 'width',
    linkedColumnGaps: [],
    mergeLinkedSpreads: saved.mergeLinkedSpreads !== false,
    imageScale: clamp(saved.imageScale ?? 100, 25, 400),
    imagePixelScale: clamp(saved.imagePixelScale ?? 100, 25, 200),
    includeOutline: saved.includeOutline !== false,
    includePageLabels: saved.includePageLabels === true,
    labelMode: 'prefix', // 'prefix' | 'filename'
    labelPrefix: 'Page',
    labelStart: 1,
    labelTextSize: clamp(saved.labelTextSize ?? 14, 8, 72),
    pasteMode: 'chunks', // 'all' | 'chunks' | 'one'
    chunkSize: 4,
    chunkUnit: 'items', // 'items' | 'rows'
    chunkIndex: 0,
    pasteDelayMs: 800,
    keepGridPositions: true,
    importAbort: null,
    importing: false,
    autoFeeding: false,
    autoFeedPaused: false,
    autoFeedAbort: false,
    busyPasting: false
  };

  // ── Grid Math (mirrors main LucidLayout app) ───────────────────────────────
  function normalizeOffset(offset, cols) {
    const safeCols = Math.max(1, Number(cols) || 1);
    return clamp(Math.floor(Number(offset) || 0), 0, Math.max(0, safeCols - 1));
  }

  function minRowsForCols(cols, count, firstRowOffset = 0) {
    const minCols = Math.max(1, Number(firstRowOffset) + 1);
    const safeCols = Math.max(minCols, Number(cols) || 1);
    const remaining = Math.max(0, Number(count) || 0);
    if (remaining === 0) return 1;
    const offset = normalizeOffset(firstRowOffset, safeCols);
    const firstRowCap = Math.max(0, safeCols - offset);
    if (remaining <= firstRowCap) return 1;
    return 1 + Math.ceil((remaining - firstRowCap) / safeCols);
  }

  function recommendedDims(count, firstRowOffset = 0) {
    if (count <= 0) return { rows: 1, cols: Math.max(1, firstRowOffset + 1) };
    const minCols = Math.max(1, Number(firstRowOffset) + 1);
    const idealSide = Math.ceil(Math.sqrt(count));
    const maxCols = Math.max(20, idealSide * 2, minCols);
    let best = null;
    for (let cols = minCols; cols <= maxCols; cols += 1) {
      const rows = minRowsForCols(cols, count, firstRowOffset);
      const area = rows * cols;
      const aspectDelta = Math.abs(rows - cols);
      const score = area + aspectDelta * 50;
      if (!best || score < best.score) {
        best = { rows, cols, score };
      }
    }
    return best ? { rows: best.rows, cols: best.cols } : { rows: count, cols: minCols };
  }

  function syncLinkedColumnGaps() {
    const count = Math.max(0, state.cols - 1);
    const next = new Array(count).fill(false);
    for (let i = 0; i < count; i += 1) {
      next[i] = state.linkedColumnGaps[i] === true;
    }
    state.linkedColumnGaps = next;
  }

  function getActiveAssets() {
    return state.assets.filter((a) => a.included !== false);
  }

  function applyAutoCellSize() {
    if (!state.autoSizeCells) return;
    const active = getActiveAssets().filter((a) => a.width > 0 && a.height > 0);
    if (!active.length) return;
    const dim = state.autoSizeMode === 'height' ? 'height' : 'width';
    const ref = active.reduce((best, cur) => (cur[dim] > best[dim] ? cur : best));
    const rawW = Math.max(1, Math.round(ref.width) + 2);
    const rawH = Math.max(1, Math.round(ref.height) + 2);
    const minScale = Math.max(CELL_SIZE_MIN / rawW, CELL_SIZE_MIN / rawH);
    const maxScale = Math.min(CELL_SIZE_MAX / rawW, CELL_SIZE_MAX / rawH);
    const scale = minScale <= maxScale ? clamp(1, minScale, maxScale) : maxScale;
    state.cellWidth = Math.max(1, Math.round(rawW * scale));
    state.cellHeight = Math.max(1, Math.round(rawH * scale));
  }

  function buildGridSlots() {
    const active = getActiveAssets();
    const totalSlots = Math.max(1, state.rows * state.cols);
    const slots = new Array(totalSlots).fill(null);
    const startIdx = normalizeOffset(state.firstRowOffset, state.cols);
    let placed = 0;
    for (let i = 0; i < active.length && (startIdx + i) < totalSlots; i += 1) {
      slots[startIdx + i] = active[i];
      placed += 1;
    }
    return { slots, activeCount: active.length, placedCount: placed };
  }

  function getGapAfterCol(col) {
    if (col < 0 || col >= Math.max(0, state.cols - 1)) return 0;
    if (state.linkedColumnGaps[col] === true) return 0;
    return Math.max(0, state.gapX) * GAP_PIXELS_PER_LEVEL;
  }

  function getActualGapY() {
    return Math.max(0, state.gapY) * GAP_PIXELS_PER_LEVEL;
  }

  function getColumnOffsets() {
    const offsets = [];
    let x = 0;
    for (let c = 0; c < state.cols; c += 1) {
      offsets.push(x);
      x += state.cellWidth + getGapAfterCol(c);
    }
    return offsets;
  }

  function formatAssetLabel(asset, activeOrderIndex) {
    if (state.labelMode === 'filename') {
      return cleanDisplayName(asset.name);
    }
    const num = state.labelStart + activeOrderIndex;
    const prefix = String(state.labelPrefix || '').trim();
    return prefix ? `${prefix} ${num}` : String(num);
  }

  /**
   * Builds logical grid items (merging linked adjacent spread cells when enabled),
   * preserving global (x, y) coordinates within the full grid.
   */
  function computeGridItems() {
    const { slots } = buildGridSlots();
    const activeOrder = new Map();
    getActiveAssets().forEach((asset, idx) => activeOrder.set(asset.id, idx));

    const colOffsets = getColumnOffsets();
    const gapYPx = getActualGapY();
    const fullWidth = state.cols > 0
      ? colOffsets[state.cols - 1] + state.cellWidth
      : state.cellWidth;
    const fullHeight = state.rows * state.cellHeight + Math.max(0, state.rows - 1) * gapYPx;

    const items = [];
    for (let row = 0; row < state.rows; row += 1) {
      for (let col = 0; col < state.cols;) {
        const idx = row * state.cols + col;
        const firstAsset = slots[idx];
        if (!firstAsset) {
          col += 1;
          continue;
        }

        let endCol = col;
        if (state.mergeLinkedSpreads) {
          while (endCol < state.cols - 1) {
            if (!state.linkedColumnGaps[endCol]) break;
            const leftAsset = slots[row * state.cols + endCol];
            const rightAsset = slots[row * state.cols + endCol + 1];
            if (!leftAsset || !rightAsset) break;
            endCol += 1;
          }
        }

        const itemSlots = [];
        for (let c = col; c <= endCol; c += 1) {
          const slotIdx = row * state.cols + c;
          const asset = slots[slotIdx];
          if (!asset) break;
          const orderIdx = activeOrder.get(asset.id) ?? slotIdx;
          itemSlots.push({
            slotIndex: slotIdx,
            col: c,
            asset,
            label: formatAssetLabel(asset, orderIdx)
          });
        }

        if (!itemSlots.length) {
          col += 1;
          continue;
        }

        const startC = itemSlots[0].col;
        const finalC = itemSlots[itemSlots.length - 1].col;
        const x = colOffsets[startC];
        const y = row * (state.cellHeight + gapYPx);
        const width = (colOffsets[finalC] + state.cellWidth) - x;
        const height = state.cellHeight;

        items.push({
          index: items.length,
          row,
          startCol: startC,
          endCol: finalC,
          x,
          y,
          width,
          height,
          slots: itemSlots,
          isSpread: itemSlots.length > 1
        });

        col = finalC + 1;
      }
    }

    return { items, fullWidth, fullHeight };
  }

  function computeChunks(gridItemsResult) {
    const { items } = gridItemsResult;
    if (!items.length) return [];

    if (state.pasteMode === 'all') {
      return [{ index: 0, items, label: `Entire grid (${items.length} item${items.length === 1 ? '' : 's'})` }];
    }

    if (state.pasteMode === 'one') {
      return items.map((item, idx) => ({
        index: idx,
        items: [item],
        label: `Item ${idx + 1} of ${items.length} (${item.slots.map((s) => s.label).join(' + ')})`
      }));
    }

    const size = clamp(Math.round(Number(state.chunkSize) || 4), 1, 200);
    const chunks = [];

    if (state.chunkUnit === 'rows') {
      const distinctRows = [...new Set(items.map((it) => it.row))].sort((a, b) => a - b);
      for (let i = 0; i < distinctRows.length; i += size) {
        const rowSlice = new Set(distinctRows.slice(i, i + size));
        const group = items.filter((it) => rowSlice.has(it.row));
        const rStart = distinctRows[i] + 1;
        const rEnd = distinctRows[Math.min(distinctRows.length - 1, i + size - 1)] + 1;
        chunks.push({
          index: chunks.length,
          items: group,
          label: rStart === rEnd ? `Row ${rStart}` : `Rows ${rStart}–${rEnd}`
        });
      }
    } else {
      for (let i = 0; i < items.length; i += size) {
        const group = items.slice(i, i + size);
        const startNum = i + 1;
        const endNum = i + group.length;
        chunks.push({
          index: chunks.length,
          items: group,
          label: startNum === endNum ? `Item ${startNum}` : `Items ${startNum}–${endNum}`
        });
      }
    }

    return chunks;
  }

  // ── Image & Document Loading Pipeline ──────────────────────────────────────
  function loadScript(key, url) {
    if (loadedLibs[key]) return loadedLibs[key];
    loadedLibs[key] = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = url;
      s.onload = () => resolve(true);
      s.onerror = () => {
        delete loadedLibs[key];
        reject(new Error(`Could not load ${key} from CDN.`));
      };
      document.head.appendChild(s);
    });
    return loadedLibs[key];
  }

  async function resolvePdfWorkerSrc(workerUrl) {
    if (pdfWorkerBlobUrl) return pdfWorkerBlobUrl;
    try {
      const res = await fetch(workerUrl, { mode: 'cors' });
      if (res.ok) {
        const code = await res.text();
        pdfWorkerBlobUrl = URL.createObjectURL(
          new Blob([code], { type: 'text/javascript' })
        );
        return pdfWorkerBlobUrl;
      }
    } catch {
      // Fall back to direct URL if fetch/blob creation fails
    }
    return workerUrl;
  }

  async function loadPdfJs() {
    if (loadedLibs.pdfjs) return loadedLibs.pdfjs;
    loadedLibs.pdfjs = (async () => {
      let lastErr = null;
      for (const src of CDN.pdfjs) {
        try {
          const mod = await import(src.module);
          const workerSrc = await resolvePdfWorkerSrc(src.worker);
          return { pdfjsLib: mod.default || mod, workerSrc };
        } catch (err) {
          lastErr = err;
        }
      }
      delete loadedLibs.pdfjs;
      throw new Error(`Could not load PDF.js (${lastErr?.message || 'network error'}).`);
    })();
    return loadedLibs.pdfjs;
  }

  function loadImgElement(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Failed to decode image.'));
      img.src = src;
    });
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error(`Failed reading ${file.name}`));
      reader.readAsDataURL(file);
    });
  }

  function buildThumbnailUrl(img, mimeHint = 'image/jpeg') {
    const w = img.naturalWidth || img.width || 1;
    const h = img.naturalHeight || img.height || 1;
    const scale = Math.min(1, THUMB_MAX_DIM / Math.max(w, h));
    const tw = Math.max(1, Math.round(w * scale));
    const th = Math.max(1, Math.round(h * scale));
    const c = document.createElement('canvas');
    c.width = tw;
    c.height = th;
    const ctx = c.getContext('2d');
    if (mimeHint === 'image/png' || mimeHint === 'image/svg+xml' || mimeHint === 'image/gif') {
      ctx.clearRect(0, 0, tw, th);
      ctx.drawImage(img, 0, 0, tw, th);
      return c.toDataURL('image/png');
    }
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, tw, th);
    ctx.drawImage(img, 0, 0, tw, th);
    return c.toDataURL('image/jpeg', 0.84);
  }

  async function extractPdfPages(buffer, onProgress, signal) {
    onProgress({ current: 0, total: 1, label: 'Loading PDF engine…' });
    const { pdfjsLib, workerSrc } = await loadPdfJs();
    pdfjsLib.GlobalWorkerOptions.workerSrc = workerSrc;

    onProgress({ current: 0, total: 1, label: 'Opening PDF…' });
    const task = pdfjsLib.getDocument({ data: new Uint8Array(buffer) });
    const pdf = await task.promise;
    const pages = [];

    for (let i = 1; i <= pdf.numPages; i += 1) {
      if (signal?.aborted) {
        try { task.destroy(); } catch { /* ignore */ }
        break;
      }
      onProgress({ current: i, total: pdf.numPages, label: `Rendering PDF page ${i} of ${pdf.numPages}…` });
      const page = await pdf.getPage(i);
      const viewport = page.getViewport({ scale: 1.5 });
      const w = Math.max(1, Math.round(viewport.width));
      const h = Math.max(1, Math.round(viewport.height));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      await page.render({ canvasContext: ctx, viewport }).promise;

      const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
      const thumbScale = Math.min(1, THUMB_MAX_DIM / Math.max(w, h));
      let thumbUrl = dataUrl;
      if (thumbScale < 1) {
        const tc = document.createElement('canvas');
        tc.width = Math.max(1, Math.round(w * thumbScale));
        tc.height = Math.max(1, Math.round(h * thumbScale));
        tc.getContext('2d').drawImage(canvas, 0, 0, tc.width, tc.height);
        thumbUrl = tc.toDataURL('image/jpeg', 0.82);
      }

      pages.push({
        id: uid(),
        name: `Page ${i}`,
        dataUrl,
        thumbUrl,
        width: w,
        height: h,
        included: true
      });
    }
    return pages;
  }

  async function extractPptxSlides(buffer, onProgress, signal) {
    onProgress({ current: 0, total: 1, label: 'Loading PPTX reader…' });
    await loadScript('jszip', CDN.jszip);
    const zip = await window.JSZip.loadAsync(buffer);
    const presStr = await zip.file('ppt/presentation.xml')?.async('text');
    if (!presStr) throw new Error('Invalid PPTX file.');
    const parser = new DOMParser();
    const presXml = parser.parseFromString(presStr, 'text/xml');
    const slideIds = presXml.querySelectorAll('sldIdLst sldId');
    const total = slideIds.length || 1;

    const getByLocal = (node, name) => (
      node ? Array.from(node.getElementsByTagName('*')).filter((el) => el.localName === name) : []
    );
    const firstByLocal = (node, name) => getByLocal(node, name)[0] || null;
    const sldSz = firstByLocal(presXml, 'sldSz');
    const slideCx = Number(sldSz?.getAttribute('cx')) || 12192000;
    const slideCy = Number(sldSz?.getAttribute('cy')) || 6858000;
    const SLIDE_W = 960;
    const SLIDE_H = Math.max(360, Math.round(SLIDE_W * (slideCy / slideCx)));
    const toX = (emu) => ((Number(emu) || 0) / slideCx) * SLIDE_W;
    const toY = (emu) => ((Number(emu) || 0) / slideCy) * SLIDE_H;

    const results = [];
    for (let i = 1; i <= total; i += 1) {
      if (signal?.aborted) break;
      onProgress({ current: i, total, label: `Rendering slide ${i} of ${total}…` });
      const c = document.createElement('canvas');
      c.width = SLIDE_W;
      c.height = SLIDE_H;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, SLIDE_W, SLIDE_H);

      const slideFile = zip.file(`ppt/slides/slide${i}.xml`);
      if (slideFile) {
        const slideXml = parser.parseFromString(await slideFile.async('text'), 'text/xml');
        const relsFile = zip.file(`ppt/slides/_rels/slide${i}.xml.rels`);
        const relMap = {};
        if (relsFile) {
          const relsXml = parser.parseFromString(await relsFile.async('text'), 'text/xml');
          getByLocal(relsXml, 'Relationship').forEach((r) => {
            relMap[r.getAttribute('Id')] = r.getAttribute('Target');
          });
        }
        for (const pic of getByLocal(slideXml, 'pic')) {
          const blip = firstByLocal(pic, 'blip');
          const rId = blip?.getAttribute('r:embed') || blip?.getAttribute('embed');
          const relTarget = rId ? relMap[rId] : null;
          if (!relTarget) continue;
          const imgPath = relTarget.startsWith('../') ? `ppt/${relTarget.slice(3)}` : `ppt/slides/${relTarget}`;
          const imgFile = zip.file(imgPath);
          if (!imgFile) continue;
          const xfrm = firstByLocal(pic, 'xfrm');
          const off = firstByLocal(xfrm, 'off');
          const ext = firstByLocal(xfrm, 'ext');
          const sx = off ? toX(off.getAttribute('x')) : 0;
          const sy = off ? toY(off.getAttribute('y')) : 0;
          const sw = Math.max(8, ext ? toX(ext.getAttribute('cx')) : SLIDE_W / 2);
          const sh = Math.max(8, ext ? toY(ext.getAttribute('cy')) : SLIDE_H / 2);
          const bytes = await imgFile.async('uint8array');
          const extName = imgPath.split('.').pop().toLowerCase();
          const mime = extName === 'png' ? 'image/png' : (extName === 'svg' ? 'image/svg+xml' : 'image/jpeg');
          const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
          try {
            const im = await loadImgElement(url);
            const sc = Math.min(sw / (im.width || 1), sh / (im.height || 1));
            const dw = im.width * sc;
            const dh = im.height * sc;
            ctx.drawImage(im, sx + (sw - dw) / 2, sy + (sh - dh) / 2, dw, dh);
          } catch {
            // Skip unreadable embedded image
          } finally {
            URL.revokeObjectURL(url);
          }
        }
        for (const sp of getByLocal(slideXml, 'sp')) {
          const txBody = firstByLocal(sp, 'txBody');
          if (!txBody) continue;
          const runs = getByLocal(txBody, 't').map((n) => (n.textContent || '').trim()).filter(Boolean);
          if (!runs.length) continue;
          const xfrm = firstByLocal(sp, 'xfrm');
          const off = firstByLocal(xfrm, 'off');
          const ext = firstByLocal(xfrm, 'ext');
          const x = off ? toX(off.getAttribute('x')) : 24;
          const y = off ? toY(off.getAttribute('y')) : 24;
          const w = Math.max(40, ext ? toX(ext.getAttribute('cx')) : SLIDE_W - 48);
          const h = Math.max(20, ext ? toY(ext.getAttribute('cy')) : 80);
          const isTitle = y < SLIDE_H * 0.28;
          const fontSize = isTitle ? 22 : 14;
          const lh = isTitle ? 28 : 18;
          ctx.fillStyle = '#111827';
          ctx.font = `${isTitle ? '600' : '400'} ${fontSize}px system-ui, sans-serif`;
          ctx.textBaseline = 'top';
          let drawY = y + 6;
          let line = '';
          for (const word of runs.join(' ').split(/\s+/)) {
            const test = line ? `${line} ${word}` : word;
            if (ctx.measureText(test).width <= w - 12) {
              line = test;
            } else {
              if (line) {
                ctx.fillText(line, x + 6, drawY);
                drawY += lh;
              }
              line = word;
              if (drawY > y + h - lh) break;
            }
          }
          if (line && drawY <= y + h - lh) ctx.fillText(line, x + 6, drawY);
        }
      }

      const dataUrl = c.toDataURL('image/jpeg', 0.9);
      results.push({
        id: uid(),
        name: `Slide ${i}`,
        dataUrl,
        thumbUrl: dataUrl,
        width: SLIDE_W,
        height: SLIDE_H,
        included: true
      });
    }
    return results;
  }

  async function extractDocxPages(buffer, onProgress, signal) {
    onProgress({ current: 0, total: 1, label: 'Loading DOCX converter…' });
    await loadScript('mammoth', CDN.mammoth);
    await loadScript('html2canvas', CDN.html2canvas);
    const result = await window.mammoth.convertToHtml({ arrayBuffer: buffer });
    if (signal?.aborted) return [];

    const RENDER_W = 794;
    const PAGE_H = 1123;
    const holder = document.createElement('div');
    holder.style.cssText = `position:fixed;left:-9999px;top:0;width:${RENDER_W}px;background:#fff;color:#111;padding:32px 40px;font:14px/1.55 system-ui,sans-serif;z-index:-1;`;
    holder.innerHTML = result.value || '<p>(Empty document)</p>';
    document.body.appendChild(holder);
    try {
      await new Promise((r) => requestAnimationFrame(r));
      const fullH = Math.max(PAGE_H, holder.scrollHeight);
      const count = Math.max(1, Math.ceil(fullH / PAGE_H));
      onProgress({ current: 0, total: count, label: 'Rasterizing DOCX pages…' });
      const fullCanvas = await window.html2canvas(holder, {
        scale: 1,
        backgroundColor: '#ffffff',
        width: RENDER_W,
        height: fullH,
        windowWidth: RENDER_W,
        windowHeight: fullH,
        logging: false
      });
      const pages = [];
      for (let p = 0; p < count; p += 1) {
        if (signal?.aborted) break;
        onProgress({ current: p + 1, total: count, label: `Rendering page ${p + 1} of ${count}…` });
        const pc = document.createElement('canvas');
        pc.width = RENDER_W;
        pc.height = PAGE_H;
        const pctx = pc.getContext('2d');
        pctx.fillStyle = '#ffffff';
        pctx.fillRect(0, 0, RENDER_W, PAGE_H);
        pctx.drawImage(fullCanvas, 0, p * PAGE_H, RENDER_W, PAGE_H, 0, 0, RENDER_W, PAGE_H);
        const dataUrl = pc.toDataURL('image/jpeg', 0.9);
        pages.push({
          id: uid(),
          name: `Page ${p + 1}`,
          dataUrl,
          thumbUrl: dataUrl,
          width: RENDER_W,
          height: PAGE_H,
          included: true
        });
      }
      return pages;
    } finally {
      holder.remove();
    }
  }

  async function extractXlsxSheets(buffer, onProgress, signal) {
    onProgress({ current: 0, total: 1, label: 'Loading spreadsheet reader…' });
    await loadScript('xlsx', CDN.xlsx);
    const wb = window.XLSX.read(new Uint8Array(buffer), { type: 'array' });
    const results = [];
    const W = 960;
    const H = 640;

    for (let i = 0; i < wb.SheetNames.length; i += 1) {
      if (signal?.aborted) break;
      const sheetName = wb.SheetNames[i];
      onProgress({ current: i + 1, total: wb.SheetNames.length, label: `Rendering ${sheetName}…` });
      const sheet = wb.Sheets[sheetName];
      const c = document.createElement('canvas');
      c.width = W;
      c.height = H;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = '#15653a';
      ctx.fillRect(0, 0, W, 38);
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 15px system-ui, sans-serif';
      ctx.fillText(sheetName, 14, 24);

      const range = window.XLSX.utils.decode_range(sheet['!ref'] || 'A1');
      const maxR = Math.min(range.e.r, range.s.r + 24);
      const maxC = Math.min(range.e.c, range.s.c + 11);
      const colW = Math.max(54, Math.min(115, Math.floor((W - 44) / Math.max(1, maxC - range.s.c + 1))));
      const rowH = 22;

      for (let r = range.s.r; r <= maxR; r += 1) {
        const ri = r - range.s.r;
        const y = 40 + ri * rowH;
        if (y + rowH > H - 8) break;
        ctx.fillStyle = ri % 2 === 0 ? '#ffffff' : '#f4f7fb';
        ctx.fillRect(36, y, W - 36, rowH);
        ctx.fillStyle = '#e2e8f0';
        ctx.fillRect(0, y, 36, rowH);
        ctx.fillStyle = '#334155';
        ctx.font = '11px system-ui, sans-serif';
        ctx.fillText(String(r + 1), 8, y + 15);

        for (let col = range.s.c; col <= maxC; col += 1) {
          const ci = col - range.s.c;
          const cell = sheet[window.XLSX.utils.encode_cell({ r, c: col })];
          const text = cell ? String(window.XLSX.utils.format_cell(cell)).slice(0, 18) : '';
          const x = 36 + ci * colW;
          ctx.strokeStyle = '#cbd5e1';
          ctx.strokeRect(x, y, colW, rowH);
          if (text) {
            ctx.fillStyle = '#0f172a';
            ctx.fillText(text, x + 5, y + 15);
          }
        }
      }
      const dataUrl = c.toDataURL('image/png');
      results.push({
        id: uid(),
        name: sheetName,
        dataUrl,
        thumbUrl: dataUrl,
        width: W,
        height: H,
        included: true
      });
    }
    return results;
  }

  async function extractDocumentFile(file, onProgress, signal) {
    const buffer = await file.arrayBuffer();
    const view = new Uint8Array(buffer, 0, Math.min(8, buffer.byteLength));
    const head = String.fromCharCode(view[0] || 0, view[1] || 0, view[2] || 0, view[3] || 0);
    const lower = file.name.toLowerCase();

    if (head === '%PDF' || lower.endsWith('.pdf')) {
      return extractPdfPages(buffer, onProgress, signal);
    }
    if (lower.endsWith('.pptx')) {
      return extractPptxSlides(buffer, onProgress, signal);
    }
    if (lower.endsWith('.docx')) {
      return extractDocxPages(buffer, onProgress, signal);
    }
    if (lower.endsWith('.xlsx')) {
      return extractXlsxSheets(buffer, onProgress, signal);
    }
    throw new Error(`Unsupported document format (${file.name}). Use PDF, DOCX, PPTX, XLSX, or image files.`);
  }

  async function loadImageFiles(files, onProgress, signal) {
    const sorted = files.slice().sort((a, b) => {
      const ka = a.webkitRelativePath || a.relativePath || a.name;
      const kb = b.webkitRelativePath || b.relativePath || b.name;
      return ka.localeCompare(kb, undefined, { numeric: true, sensitivity: 'base' });
    });

    const loaded = [];
    for (let i = 0; i < sorted.length; i += 1) {
      if (signal?.aborted) break;
      const file = sorted[i];
      onProgress({ current: i + 1, total: sorted.length, label: `Loading image ${i + 1} of ${sorted.length}…` });
      try {
        const dataUrl = await readFileAsDataUrl(file);
        const img = await loadImgElement(dataUrl);
        const thumbUrl = buildThumbnailUrl(img, file.type);
        loaded.push({
          id: uid(),
          name: file.webkitRelativePath || file.relativePath || file.name,
          dataUrl,
          thumbUrl,
          width: img.naturalWidth || img.width || 160,
          height: img.naturalHeight || img.height || 120,
          included: true
        });
      } catch {
        // Skip unreadable image file
      }
    }
    return loaded;
  }

  // Recursive DataTransferItem directory reader for folder drag-and-drop
  async function collectDroppedFiles(dataTransfer) {
    const items = Array.from(dataTransfer?.items || []);
    const entries = items
      .map((item) => (typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null))
      .filter(Boolean);

    if (!entries.length) {
      return Array.from(dataTransfer?.files || []);
    }

    const out = [];
    async function walkEntry(entry, prefix = '') {
      if (entry.isFile) {
        const file = await new Promise((res, rej) => entry.file(res, rej));
        try {
          Object.defineProperty(file, 'relativePath', { value: prefix + file.name });
        } catch {
          // Ignore readonly property
        }
        out.push(file);
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        let batch = [];
        do {
          batch = await new Promise((res, rej) => reader.readEntries(res, rej));
          for (const child of batch) {
            await walkEntry(child, `${prefix}${entry.name}/`);
          }
        } while (batch.length > 0);
      }
    }

    for (const entry of entries) {
      await walkEntry(entry, '');
    }
    return out;
  }

  // ── Lucid Clipboard & Direct Board Paste Payload Builder ───────────────────
  function dataUrlByteLen(dataUrl) {
    const comma = dataUrl.indexOf(',');
    if (comma < 0) return 0;
    const b64 = dataUrl.slice(comma + 1);
    const pad = b64.endsWith('==') ? 2 : (b64.endsWith('=') ? 1 : 0);
    return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
  }

  function hasAlphaSample(ctx, width, height) {
    const sw = Math.min(64, Math.max(1, width));
    const sh = Math.min(64, Math.max(1, height));
    const sc = document.createElement('canvas');
    sc.width = sw;
    sc.height = sh;
    const sctx = sc.getContext('2d', { willReadFrequently: true });
    sctx.drawImage(ctx.canvas, 0, 0, sw, sh);
    const { data } = sctx.getImageData(0, 0, sw, sh);
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] < 250) return true;
    }
    return false;
  }

  function encodeCanvasWithinLucidLimits(canvas, hasAlpha) {
    if (hasAlpha) {
      const png = canvas.toDataURL('image/png');
      if (dataUrlByteLen(png) <= LUCID_MAX_IMAGE_BYTES) return png;
    }
    const qualities = [0.94, 0.88, 0.82, 0.75, 0.68, 0.6];
    for (const q of qualities) {
      const jpg = canvas.toDataURL('image/jpeg', q);
      if (dataUrlByteLen(jpg) <= LUCID_MAX_IMAGE_BYTES) return jpg;
    }
    return canvas.toDataURL('image/jpeg', 0.55);
  }

  function clampPixelTarget(w, h, pixelScalePct) {
    const pct = clamp(pixelScalePct, 25, 200) / 100;
    const sw = Math.max(1, w * pct);
    const sh = Math.max(1, h * pct);
    const cap = Math.min(1, LUCID_MAX_IMAGE_DIM / Math.max(1, sw, sh));
    return {
      width: Math.max(1, Math.round(sw * cap)),
      height: Math.max(1, Math.round(sh * cap))
    };
  }

  async function renderItemForLucid(item) {
    if (!item.isSpread) {
      const asset = item.slots[0].asset;
      const img = await loadImgElement(asset.dataUrl);
      const sw = img.naturalWidth || img.width || asset.width || 160;
      const sh = img.naturalHeight || img.height || asset.height || 120;
      const target = clampPixelTarget(sw, sh, state.imagePixelScale);
      const c = document.createElement('canvas');
      c.width = target.width;
      c.height = target.height;
      const ctx = c.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      if (/^data:image\/jpe?g/i.test(asset.dataUrl)) {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, target.width, target.height);
      } else {
        ctx.clearRect(0, 0, target.width, target.height);
      }
      ctx.drawImage(img, 0, 0, target.width, target.height);
      const alpha = hasAlphaSample(ctx, target.width, target.height);
      return {
        url: encodeCanvasWithinLucidLimits(c, alpha),
        width: target.width,
        height: target.height
      };
    }

    // Merged multi-column spread
    const decoded = [];
    for (const slot of item.slots) {
      const img = await loadImgElement(slot.asset.dataUrl);
      decoded.push(img);
    }
    const maxH = Math.max(1, ...decoded.map((im) => im.naturalHeight || im.height || 1));
    const widths = decoded.map((im) => {
      const w = im.naturalWidth || im.width || 1;
      const h = im.naturalHeight || im.height || 1;
      return Math.max(1, Math.round(w * (maxH / h)));
    });
    const compW = widths.reduce((acc, w) => acc + w, 0);
    const target = clampPixelTarget(compW, maxH, state.imagePixelScale);
    const c = document.createElement('canvas');
    c.width = target.width;
    c.height = target.height;
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, target.width, target.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    let drawX = 0;
    for (let i = 0; i < decoded.length; i += 1) {
      const dw = i === decoded.length - 1
        ? (target.width - drawX)
        : Math.max(1, Math.round(widths[i] * (target.width / compW)));
      ctx.drawImage(decoded[i], drawX, 0, dw, target.height);
      drawX += dw;
    }
    const alpha = hasAlphaSample(ctx, target.width, target.height);
    return {
      url: encodeCanvasWithinLucidLimits(c, alpha),
      width: target.width,
      height: target.height
    };
  }

  function createLucidLabelBlock({ text, x, y, width, height, align, zOrder, fontSize }) {
    const id = lucidId();
    const textValue = String(text || '');
    const safeFont = clamp(fontSize, 8, 72);
    const lucidFontSize = safeFont * 2.2222222222222223;
    const end = Math.max(1, textValue.length);
    const marks = [
      { s: 0, n: 'c', v: '#000000ff', e: end },
      { s: 0, n: 's', v: lucidFontSize, e: end }
    ];
    if (align === 'left' || align === 'right') {
      marks.unshift({ s: 0, n: 'a', v: align });
    }
    return {
      id,
      IsBlock: true,
      Action: {
        Action: 'CreateBlock',
        Class: 'DefaultTextBlockNew',
        Properties: {
          BG: 0,
          DisabledFeatures: [],
          Hidden: 0,
          Opacity: 100,
          Restrictions: { acap: false, scap: false },
          RuleList: [],
          ZOrder: zOrder,
          BoundingBox: { x, y, w: width, h: height },
          DataSyncStateIconPosition: null,
          FillColor: '#FFFFFF',
          FlipX: false,
          FlipY: false,
          GutterPadding: 5,
          IgnoreTheme: {},
          ImageFillProps: false,
          InsetMargin: 5,
          LineColor: '#000000',
          LineWidth: 2,
          NoteHint: '',
          Rotation: 0,
          Rounding: null,
          StrokeStyle: 'solid',
          TextAlign: align,
          TRotation: 0,
          TextVAlign: 'middle',
          TextWrap: 'fit',
          TraitsKeySourceCache: [],
          TraitsLucidFieldToSourceCache: [],
          DefaultTextStyle: (align === 'left' || align === 'right') ? { align } : {},
          FixedWidth: false,
          FixedHeight: false,
          MaxWidth: 1000000,
          GrowInAlignmentDirection: false,
          Transparent: 0,
          Text: { t: textValue, m: marks },
          Text_DynamicFontSize: false,
          Font: 'Inter',
          Lock: 0
        }
      }
    };
  }

  async function buildChunkLucidPayload(chunkItems, fullGridMetrics, onProgress) {
    const imageScale = clamp(state.imageScale, 25, 400) / 100;
    const pastedImageScale = clamp(state.imagePixelScale, 25, 200) / 100;
    const baseScale = 10;
    const geometryScale = baseScale * imageScale;
    const origin = { x: 10000, y: 1000 };

    const keepGlobal = state.keepGridPositions && state.pasteMode !== 'all';
    const minItemX = keepGlobal ? 0 : Math.min(...chunkItems.map((it) => it.x));
    const minItemY = keepGlobal ? 0 : Math.min(...chunkItems.map((it) => it.y));

    const labelHeight = Math.max(28, Math.round(state.labelTextSize * 2.8 * imageScale * pastedImageScale));
    const labelGap = Math.max(8, Math.round(state.labelTextSize * 0.65 * imageScale * pastedImageScale));

    const objects = [];
    const copiedItemIds = [];
    let zOrder = 20;
    let maxRight = 0;
    let maxBottom = 0;

    for (let i = 0; i < chunkItems.length; i += 1) {
      const item = chunkItems[i];
      onProgress?.(`Preparing image ${i + 1} of ${chunkItems.length}…`);
      const rendered = await renderItemForLucid(item);

      const sourceW = Math.max(1, rendered.width);
      const sourceH = Math.max(1, rendered.height);
      const relX = item.x - minItemX;
      const relY = item.y - minItemY;

      const boxW = item.width * pastedImageScale;
      const boxH = boxW * (sourceH / sourceW);
      const boxX = relX * pastedImageScale;
      const boxY = relY * pastedImageScale;

      const x = origin.x + boxX * geometryScale;
      const y = origin.y + boxY * geometryScale;
      const w = boxW * geometryScale;
      const h = boxH * geometryScale;

      const id = lucidId();
      copiedItemIds.push(id);
      objects.push({
        id,
        IsBlock: true,
        Action: {
          Action: 'CreateBlock',
          Class: 'UserImage2Block',
          Properties: {
            BG: 0,
            DisabledFeatures: [],
            Hidden: 0,
            Opacity: 100,
            Restrictions: { acap: false, scap: false },
            RuleList: [],
            ZOrder: zOrder,
            AspectRatio: sourceW / sourceH,
            BoundingBox: { x, y, w, h },
            DataSyncStateIconPosition: null,
            DynamicFontSize: false,
            FillColor: { pos: 'fill', url: rendered.url, polys: null },
            FlipX: false,
            FlipY: false,
            GutterPadding: 5,
            IgnoreTheme: {},
            ImageFillProps: {
              polys: [[{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }]],
              size: { width: sourceW, height: sourceH },
              url: rendered.url
            },
            InsetMargin: 0,
            LineColor: '#000000ff',
            LineWidth: state.includeOutline ? 1 : 0,
            NoteHint: '',
            Rotation: 0,
            Rounding: state.includeOutline ? 12 : 0,
            StrokeStyle: 'solid',
            StylePresetId: 'ss_presetShapeStyle1',
            TextAlign: 'center',
            TRotation: 0,
            TextVAlign: 'middle',
            TraitsKeySourceCache: [],
            TraitsLucidFieldToSourceCache: [],
            Text: ''
          }
        }
      });
      zOrder += 1;

      if (state.includePageLabels) {
        const labelY = y + h + labelGap;
        if (item.slots.length === 1) {
          const lbl = createLucidLabelBlock({
            text: item.slots[0].label,
            x,
            y: labelY,
            width: w,
            height: labelHeight,
            align: 'center',
            zOrder: zOrder + 1,
            fontSize: state.labelTextSize
          });
          objects.push(lbl);
          copiedItemIds.push(lbl.id);
          zOrder += 1;
        } else {
          const leftLbl = createLucidLabelBlock({
            text: item.slots[0].label,
            x,
            y: labelY,
            width: w / 2,
            height: labelHeight,
            align: 'left',
            zOrder: zOrder + 1,
            fontSize: state.labelTextSize
          });
          const rightLbl = createLucidLabelBlock({
            text: item.slots[item.slots.length - 1].label,
            x: x + w / 2,
            y: labelY,
            width: w / 2,
            height: labelHeight,
            align: 'right',
            zOrder: zOrder + 2,
            fontSize: state.labelTextSize
          });
          objects.push(leftLbl, rightLbl);
          copiedItemIds.push(leftLbl.id, rightLbl.id);
          zOrder += 2;
        }
      }

      maxRight = Math.max(maxRight, (boxX + boxW) * geometryScale);
      maxBottom = Math.max(
        maxBottom,
        (boxY + boxH) * geometryScale + (state.includePageLabels ? labelHeight + labelGap + 4 : 0)
      );
    }

    const fullScaledW = fullGridMetrics.fullWidth * pastedImageScale * geometryScale;
    const fullScaledH = fullGridMetrics.fullHeight * pastedImageScale * geometryScale;

    // Anchor Base to the center of the entire grid when keepGlobal is active so
    // sequential chunk pastes assemble into their exact row/column slots on the board.
    const anchorBase = keepGlobal
      ? { x: origin.x + fullScaledW / 2, y: origin.y + fullScaledH / 2 }
      : { x: origin.x + maxRight / 2, y: origin.y + maxBottom / 2 };

    const size = keepGlobal
      ? { w: Math.max(1, fullScaledW), h: Math.max(1, fullScaledH, maxBottom) }
      : { w: Math.max(1, maxRight), h: Math.max(1, maxBottom) };

    const payload = {
      Objects: objects,
      Base: anchorBase,
      Page: 'page1',
      Elements: {},
      Pages: {},
      Size: size,
      Plugins: ['/js/plugins/v2/default.js', '/js/plugins/v2/userimage.js'],
      Document: lucidId(),
      Panel: '',
      PanelOffset: { x: 0, y: 0 },
      BCUVersion: 164,
      CopiedItemIds: copiedItemIds
    };

    const escaped = escapeHtmlAttr(JSON.stringify(payload));
    const html = `<html><body><!--StartFragment--><span data-lucid-type="application/vnd.lucid.chart.objects" data-lucid-content="${escaped}"> </span><!--EndFragment--></body></html>`;
    const plainText = chunkItems
      .map((it) => it.slots.map((s) => s.label).join(' | '))
      .join('\n') || 'LucidLayout Grid';

    return { html, plainText, itemCount: chunkItems.length };
  }

  /**
   * Finds the best DOM receiver on the Lucid page for synthetic paste events.
   */
  function findLucidBoardTargets() {
    const candidates = [];
    const pushUnique = (el) => {
      if (el && isOutsideWidget(el) && !candidates.includes(el)) {
        candidates.push(el);
      }
    };

    pushUnique(lastBoardFocusTarget);

    // Common Lucidchart / Lucidspark hidden clipboard traps & canvas containers
    const selectors = [
      'textarea[class*="clipboard" i]',
      'textarea[aria-hidden="true"]',
      '[contenteditable="true"][class*="clipboard" i]',
      '#lucid-editor canvas',
      '[data-testid*="canvas" i]',
      'canvas[tabindex]',
      'canvas',
      'textarea'
    ];
    for (const sel of selectors) {
      document.querySelectorAll(sel).forEach((el) => pushUnique(el));
    }
    pushUnique(document.body);
    return candidates;
  }

  function makePasteClipboardEvent(html, plainText) {
    const dt = new DataTransfer();
    dt.setData('text/html', html);
    dt.setData('text/plain', plainText);
    const evt = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      composed: true,
      clipboardData: dt
    });
    if (!evt.clipboardData) {
      try {
        Object.defineProperty(evt, 'clipboardData', { value: dt });
      } catch {
        // Ignore if non-configurable
      }
    }
    return evt;
  }

  async function writeClipboardBackup(html, plainText) {
    if (!navigator.clipboard || typeof ClipboardItem === 'undefined') return false;
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          'text/html': new Blob([html], { type: 'text/html' }),
          'text/plain': new Blob([plainText], { type: 'text/plain' })
        })
      ]);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Dispatches a paste event directly to the Lucid board, restoring keyboard
   * focus back inside the widget afterward if a widget button initiated it.
   */
  async function dispatchDirectBoardPaste({ html, plainText }, { copyBackup = true, returnFocusEl = null } = {}) {
    if (copyBackup) {
      await writeClipboardBackup(html, plainText);
    }

    const targets = findLucidBoardTargets();
    let handledByBoard = false;

    for (const target of targets) {
      try {
        if (typeof target.focus === 'function' && target !== document.body) {
          target.focus({ preventScroll: true });
        }
      } catch {
        // Ignore focus failure on non-focusable canvas
      }

      const evt = makePasteClipboardEvent(html, plainText);
      target.dispatchEvent(evt);
      if (evt.defaultPrevented) {
        handledByBoard = true;
        break;
      }
    }

    if (returnFocusEl && typeof returnFocusEl.focus === 'function') {
      setTimeout(() => {
        if (state.minimized || !dialogEl?.open) return;
        try {
          returnFocusEl.focus({ preventScroll: true });
        } catch {
          // Ignore
        }
      }, 45);
    }

    return handledByBoard;
  }

  // ── Shadow DOM Styles (WCAG 2.2 AA verified dark & light themes) ───────────
  const WIDGET_CSS = `
    :host {
      all: initial;
      position: fixed;
      z-index: 2147483640;
      top: 16px;
      right: 16px;
      font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      font-size: 13px;
      line-height: 1.45;
      color-scheme: dark;
      --bg: #111827;
      --card: #1a2335;
      --card-alt: #222e45;
      --text: #eef2ff;
      --muted: #a8b6d1;
      --border: #5b6f91;
      --accent: #38bdf8;
      --accent-hover: #7dd3fc;
      --accent-ink: #07131f;
      --focus: #7dd3fc;
      --danger: #fca5a5;
      --success: #86efac;
      --shadow: 0 18px 44px rgba(0, 0, 0, 0.55);
    }

    :host([data-theme="light"]) {
      color-scheme: light;
      --bg: #ffffff;
      --card: #f4f7fb;
      --card-alt: #e8eef6;
      --text: #0f172a;
      --muted: #475569;
      --border: #64748b;
      --accent: #0369a1;
      --accent-hover: #075985;
      --accent-ink: #ffffff;
      --focus: #0284c7;
      --danger: #b91c1c;
      --success: #15803d;
      --shadow: 0 16px 40px rgba(15, 23, 42, 0.22);
    }

    @media (prefers-contrast: more) {
      :host {
        --bg: #000000;
        --card: #0b0f19;
        --text: #ffffff;
        --muted: #e2e8f0;
        --border: #ffffff;
      }
      :host([data-theme="light"]) {
        --bg: #ffffff;
        --card: #ffffff;
        --text: #000000;
        --muted: #1e293b;
        --border: #000000;
      }
    }

    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after {
        animation-duration: 0.01ms !important;
        transition-duration: 0.01ms !important;
      }
    }

    @media (forced-colors: active) {
      dialog.widget {
        border: 2px solid CanvasText;
      }
      .btn, .icon-btn, .cell-btn, .spread-pill {
        border: 1px solid ButtonText;
      }
    }

    *, *::before, *::after {
      box-sizing: border-box;
    }

    .sr-only {
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      margin: -1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
      white-space: nowrap;
      border: 0;
    }

    :focus-visible {
      outline: 2px solid var(--focus);
      outline-offset: 2px;
    }

    dialog.widget {
      position: static;
      margin: 0;
      padding: 0;
      width: min(410px, calc(100vw - 24px));
      max-height: calc(100dvh - 32px);
      display: none;
      flex-direction: column;
      background: var(--bg);
      color: var(--text);
      border: 1.5px solid var(--border);
      border-radius: 14px;
      box-shadow: var(--shadow);
      overflow: hidden;
    }

    dialog.widget[open] {
      display: flex;
    }

    dialog.widget.is-minimized {
      width: min(350px, calc(100vw - 24px));
    }

    .widget-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 10px 12px;
      background: var(--card);
      border-bottom: 1px solid var(--border);
      cursor: grab;
      user-select: none;
      touch-action: none;
    }

    .widget-header:active {
      cursor: grabbing;
    }

    .title-wrap {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }

    .brand-dot {
      width: 10px;
      height: 10px;
      border-radius: 3px;
      background: var(--accent);
      flex-shrink: 0;
    }

    h2 {
      margin: 0;
      font-size: 14px;
      font-weight: 700;
      letter-spacing: 0.01em;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .header-actions {
      display: flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
    }

    .icon-btn {
      min-width: 28px;
      min-height: 28px;
      padding: 0 6px;
      border-radius: 7px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
      font: inherit;
      font-size: 13px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }

    .icon-btn:hover {
      background: var(--card-alt);
    }

    .mini-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 12px;
      background: var(--bg);
    }

    .mini-bar[hidden] {
      display: none;
    }

    .mini-summary {
      font-size: 12px;
      color: var(--muted);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .mini-actions {
      display: flex;
      gap: 6px;
      flex-shrink: 0;
    }

    .widget-body {
      padding: 10px 12px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 10px;
      flex: 1 1 auto;
    }

    .widget-body[hidden] {
      display: none;
    }

    .section-card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .section-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    h3 {
      margin: 0;
      font-size: 12.5px;
      font-weight: 700;
      color: var(--text);
    }

    .badge {
      font-size: 11.5px;
      font-weight: 600;
      color: var(--muted);
    }

    .drop-zone {
      border: 1.5px dashed var(--border);
      border-radius: 8px;
      padding: 8px;
      background: var(--bg);
      display: flex;
      flex-direction: column;
      gap: 7px;
    }

    .drop-zone.is-dragover {
      border-color: var(--accent);
      background: var(--card-alt);
    }

    .drop-hint {
      margin: 0;
      font-size: 12px;
      color: var(--muted);
      text-align: center;
    }

    .btn-row {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }

    .btn {
      min-height: 30px;
      min-width: 30px;
      padding: 4px 10px;
      border-radius: 7px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
      font: inherit;
      font-size: 12.5px;
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
    }

    .btn:hover:not(:disabled) {
      background: var(--card-alt);
    }

    .btn:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }

    .btn-primary {
      background: var(--accent);
      color: var(--accent-ink);
      border-color: transparent;
      font-weight: 700;
    }

    .btn-primary:hover:not(:disabled) {
      background: var(--accent-hover);
      color: var(--accent-ink);
    }

    .btn-sm {
      min-height: 26px;
      padding: 2px 8px;
      font-size: 12px;
    }

    .btn-grow {
      flex: 1 1 auto;
    }

    .progress-wrap {
      display: flex;
      flex-direction: column;
      gap: 5px;
    }

    .progress-wrap[hidden] {
      display: none;
    }

    .progress-track {
      width: 100%;
      height: 8px;
      border-radius: 999px;
      background: var(--bg);
      border: 1px solid var(--border);
      overflow: hidden;
    }

    .progress-fill {
      height: 100%;
      width: 0%;
      background: var(--accent);
    }

    .progress-meta {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 11.5px;
      color: var(--muted);
    }

    .filter-bar {
      display: flex;
      align-items: center;
      gap: 5px;
      flex-wrap: wrap;
    }

    .filter-bar[hidden] {
      display: none;
    }

    .filter-bar label {
      font-size: 12px;
      font-weight: 600;
    }

    input[type="text"],
    input[type="number"],
    select {
      min-height: 28px;
      padding: 3px 7px;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
      font: inherit;
      font-size: 12.5px;
    }

    .filter-input {
      flex: 1 1 110px;
      min-width: 90px;
    }

    .grid-2 {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
    }

    .grid-3 {
      display: grid;
      grid-template-columns: 1fr 1fr 1fr;
      gap: 6px;
    }

    @media (max-width: 360px) {
      .grid-2, .grid-3 {
        grid-template-columns: 1fr;
      }
    }

    .field {
      display: flex;
      flex-direction: column;
      gap: 3px;
      min-width: 0;
    }

    .field label,
    .field-label-row label {
      font-size: 11.5px;
      font-weight: 600;
      color: var(--text);
    }

    .field-label-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 4px;
    }

    .val-readout {
      font-size: 11px;
      color: var(--muted);
      font-variant-numeric: tabular-nums;
    }

    .stepper {
      display: flex;
      align-items: center;
      gap: 4px;
    }

    .stepper input[type="number"] {
      width: 100%;
      min-width: 0;
      text-align: center;
    }

    input[type="range"] {
      width: 100%;
      margin: 2px 0;
      accent-color: var(--accent);
    }

    .check-row {
      display: flex;
      align-items: center;
      gap: 7px;
    }

    .check-row input[type="checkbox"] {
      width: 16px;
      height: 16px;
      margin: 0;
      accent-color: var(--accent);
      flex-shrink: 0;
    }

    .check-row label {
      font-size: 12px;
      cursor: pointer;
    }

    fieldset {
      margin: 0;
      padding: 7px 8px;
      border: 1px solid var(--border);
      border-radius: 8px;
      min-width: 0;
    }

    legend {
      padding: 0 4px;
      font-size: 11.5px;
      font-weight: 700;
      color: var(--text);
    }

    .spread-pills {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
      margin-bottom: 6px;
    }

    .spread-pill {
      min-height: 26px;
      padding: 2px 8px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
      font: inherit;
      font-size: 11.5px;
      font-weight: 600;
      cursor: pointer;
    }

    .spread-pill[aria-pressed="true"] {
      background: var(--accent);
      color: var(--accent-ink);
      border-color: transparent;
    }

    .hint-inline {
      margin: 0;
      font-size: 11.5px;
      color: var(--muted);
    }

    details.sub-details {
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--bg);
      padding: 6px 8px;
    }

    details.sub-details summary {
      cursor: pointer;
      font-size: 12px;
      font-weight: 600;
      color: var(--text);
    }

    .details-body {
      margin-top: 8px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .preview-scroll {
      max-height: 165px;
      overflow: auto;
      padding: 6px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--bg);
    }

    .preview-empty {
      margin: 0;
      padding: 16px 8px;
      text-align: center;
      font-size: 12px;
      color: var(--muted);
    }

    .preview-grid {
      display: grid;
      align-items: stretch;
    }

    .preview-blank {
      min-height: 44px;
      border: 1px dashed var(--border);
      border-radius: 5px;
      opacity: 0.45;
    }

    .cell-btn {
      position: relative;
      padding: 2px;
      min-height: 48px;
      min-width: 36px;
      border: 1px solid var(--border);
      border-radius: 5px;
      background: var(--card);
      color: var(--text);
      cursor: pointer;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      overflow: hidden;
    }

    .cell-btn.is-chunk-highlight {
      border: 2px solid var(--accent);
    }

    .cell-btn img {
      max-width: 100%;
      max-height: 54px;
      object-fit: contain;
      display: block;
    }

    .cell-tag {
      margin-top: 2px;
      font-size: 10px;
      color: var(--muted);
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .radio-row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }

    .radio-opt {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 12px;
      cursor: pointer;
    }

    .radio-opt input[type="radio"] {
      margin: 0;
      accent-color: var(--accent);
    }

    .chunk-controls {
      display: flex;
      flex-direction: column;
      gap: 7px;
    }

    .chunk-controls[hidden] {
      display: none;
    }

    .step-nav {
      display: flex;
      align-items: center;
      gap: 5px;
    }

    .status-footer {
      padding: 8px 12px;
      background: var(--card);
      border-top: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    .status-msg {
      font-size: 12px;
      color: var(--text);
    }

    .alert-msg {
      font-size: 12px;
      font-weight: 600;
      color: var(--danger);
    }

    .alert-msg:empty {
      display: none;
    }
  `;

  // ── Build Shadow DOM UI ────────────────────────────────────────────────────
  hostEl = document.createElement('div');
  hostEl.id = 'lucid-layout-widget-host';
  hostEl.dataset.theme = state.theme;

  const shadow = hostEl.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>${WIDGET_CSS}</style>
    <dialog id="llw-dialog" class="widget" aria-labelledby="llw-title">
      <div id="llw-header" class="widget-header">
        <div class="title-wrap">
          <span class="brand-dot" aria-hidden="true"></span>
          <h2 id="llw-title" tabindex="-1">LucidLayout Grid</h2>
        </div>
        <div class="header-actions">
          <button id="llw-dock-btn" type="button" class="icon-btn" aria-label="Move widget to next screen corner" title="Move widget corner">
            <span aria-hidden="true">◱</span>
          </button>
          <button id="llw-theme-btn" type="button" class="icon-btn" aria-label="Switch theme" aria-pressed="false" title="Switch light or dark theme">
            <span id="llw-theme-icon" aria-hidden="true">☀</span>
          </button>
          <button id="llw-min-btn" type="button" class="icon-btn" aria-expanded="true" aria-controls="llw-body" aria-label="Minimize widget" title="Minimize">
            <span aria-hidden="true">−</span>
          </button>
          <button id="llw-close-btn" type="button" class="icon-btn" aria-label="Close LucidLayout widget" title="Close">
            <span aria-hidden="true">✕</span>
          </button>
        </div>
      </div>

      <div id="llw-mini-bar" class="mini-bar" hidden>
        <span id="llw-mini-summary" class="mini-summary">No images loaded</span>
        <div class="mini-actions">
          <button id="llw-mini-paste-btn" type="button" class="btn btn-primary btn-sm" disabled>Paste</button>
          <button id="llw-restore-btn" type="button" class="btn btn-sm">Expand</button>
        </div>
      </div>

      <div id="llw-body" class="widget-body">
        <section class="section-card" aria-labelledby="llw-sec-import">
          <div class="section-head">
            <h3 id="llw-sec-import">1. Source Files</h3>
            <span id="llw-asset-badge" class="badge">0 loaded</span>
          </div>

          <div id="llw-drop-zone" class="drop-zone">
            <p class="drop-hint">Drop a PDF, document, folder, or images here</p>
            <div class="btn-row">
              <button id="llw-doc-btn" type="button" class="btn btn-primary btn-grow">
                <span aria-hidden="true">📄</span> PDF / Doc
              </button>
              <button id="llw-folder-btn" type="button" class="btn btn-grow">
                <span aria-hidden="true">📁</span> Folder
              </button>
              <button id="llw-files-btn" type="button" class="btn btn-grow">
                <span aria-hidden="true">🖼</span> Images
              </button>
              <button id="llw-clear-btn" type="button" class="btn btn-sm" disabled>Clear</button>
            </div>

            <label for="llw-doc-input" class="sr-only">Choose PDF, DOCX, PPTX, or XLSX document</label>
            <input id="llw-doc-input" type="file" class="sr-only" accept=".pdf,.docx,.pptx,.xlsx,application/pdf">

            <label for="llw-folder-input" class="sr-only">Choose image folder</label>
            <input id="llw-folder-input" type="file" class="sr-only" webkitdirectory>

            <label for="llw-files-input" class="sr-only">Choose image files</label>
            <input id="llw-files-input" type="file" class="sr-only" multiple accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml,image/bmp">

            <div id="llw-import-progress" class="progress-wrap" hidden>
              <div id="llw-import-bar" class="progress-track" role="progressbar" aria-label="File import progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
                <div id="llw-import-fill" class="progress-fill"></div>
              </div>
              <div class="progress-meta">
                <span id="llw-import-label">Loading…</span>
                <button id="llw-import-cancel-btn" type="button" class="btn btn-sm">Cancel</button>
              </div>
            </div>
          </div>

          <div id="llw-filter-bar" class="filter-bar" hidden>
            <label for="llw-range-input">Pages / items:</label>
            <input id="llw-range-input" type="text" class="filter-input" placeholder="All (e.g. 1-6, 9)" aria-describedby="llw-range-desc">
            <button id="llw-range-apply-btn" type="button" class="btn btn-sm">Apply</button>
            <button id="llw-range-all-btn" type="button" class="btn btn-sm">All</button>
            <span id="llw-range-desc" class="sr-only">Enter 1-based item numbers or ranges separated by commas.</span>
          </div>
        </section>

        <section class="section-card" aria-labelledby="llw-sec-grid">
          <div class="section-head">
            <h3 id="llw-sec-grid">2. Grid Config</h3>
            <button id="llw-autofit-btn" type="button" class="btn btn-sm">Auto-fit size</button>
          </div>

          <div class="grid-3">
            <div class="field">
              <label for="llw-rows-input">Rows</label>
              <div class="stepper">
                <button id="llw-rows-down" type="button" class="icon-btn" aria-label="Decrease rows">−</button>
                <input id="llw-rows-input" type="number" min="1" value="1">
                <button id="llw-rows-up" type="button" class="icon-btn" aria-label="Increase rows">+</button>
              </div>
            </div>
            <div class="field">
              <label for="llw-cols-input">Columns</label>
              <div class="stepper">
                <button id="llw-cols-down" type="button" class="icon-btn" aria-label="Decrease columns">−</button>
                <input id="llw-cols-input" type="number" min="1" value="1">
                <button id="llw-cols-up" type="button" class="icon-btn" aria-label="Increase columns">+</button>
              </div>
            </div>
            <div class="field">
              <label for="llw-offset-select">1st Row Start</label>
              <select id="llw-offset-select"></select>
            </div>
          </div>

          <div class="grid-2">
            <div class="field">
              <div class="field-label-row">
                <label for="llw-gapx-input">Horizontal gap</label>
                <span id="llw-gapx-val" class="val-readout">24px</span>
              </div>
              <input id="llw-gapx-input" type="range" min="0" max="65" value="12">
            </div>
            <div class="field">
              <div class="field-label-row">
                <label for="llw-gapy-input">Vertical gap</label>
                <span id="llw-gapy-val" class="val-readout">24px</span>
              </div>
              <input id="llw-gapy-input" type="range" min="0" max="65" value="12">
            </div>
          </div>

          <div class="check-row">
            <input id="llw-autosize-input" type="checkbox" checked>
            <label for="llw-autosize-input">Auto-size cells to imported image shape</label>
          </div>

          <div id="llw-autosize-mode-wrap" class="field">
            <label for="llw-autosize-mode">Reference image dimension</label>
            <select id="llw-autosize-mode">
              <option value="width">Match widest image</option>
              <option value="height">Match tallest image</option>
            </select>
          </div>

          <div id="llw-manual-size-wrap" class="grid-2" hidden>
            <div class="field">
              <div class="field-label-row">
                <label for="llw-cellw-input">Cell width</label>
                <span id="llw-cellw-val" class="val-readout">160px</span>
              </div>
              <input id="llw-cellw-input" type="range" min="40" max="800" value="160">
            </div>
            <div class="field">
              <div class="field-label-row">
                <label for="llw-cellh-input">Cell height</label>
                <span id="llw-cellh-val" class="val-readout">120px</span>
              </div>
              <input id="llw-cellh-input" type="range" min="40" max="800" value="120">
            </div>
          </div>

          <fieldset>
            <legend>2-Column Spread Links</legend>
            <div id="llw-spread-pills" class="spread-pills"></div>
            <div class="check-row">
              <input id="llw-merge-spreads" type="checkbox" checked>
              <label for="llw-merge-spreads">Merge linked spreads into a single image</label>
            </div>
          </fieldset>

          <details class="sub-details">
            <summary>Lucid Scale, Outlines &amp; Labels</summary>
            <div class="details-body">
              <div class="grid-2">
                <div class="field">
                  <label for="llw-scale-input">Size in Lucid (%)</label>
                  <input id="llw-scale-input" type="number" min="25" max="400" step="5" value="100">
                </div>
                <div class="field">
                  <label for="llw-pixel-scale-input">Pixel resolution (%)</label>
                  <input id="llw-pixel-scale-input" type="number" min="25" max="200" step="5" value="100">
                </div>
              </div>
              <div class="check-row">
                <input id="llw-outline-input" type="checkbox" checked>
                <label for="llw-outline-input">Add thin outline around images</label>
              </div>
              <div class="check-row">
                <input id="llw-labels-input" type="checkbox">
                <label for="llw-labels-input">Add text labels under images</label>
              </div>
              <div id="llw-label-fields" class="grid-3" hidden>
                <div class="field">
                  <label for="llw-label-mode">Label style</label>
                  <select id="llw-label-mode">
                    <option value="prefix">Prefix + #</option>
                    <option value="filename">Filename</option>
                  </select>
                </div>
                <div id="llw-prefix-wrap" class="field">
                  <label for="llw-label-prefix">Prefix</label>
                  <input id="llw-label-prefix" type="text" value="Page">
                </div>
                <div id="llw-start-wrap" class="field">
                  <label for="llw-label-start">Start #</label>
                  <input id="llw-label-start" type="number" min="0" value="1">
                </div>
                <div class="field">
                  <label for="llw-label-size">Text size (px)</label>
                  <input id="llw-label-size" type="number" min="8" max="72" value="14">
                </div>
              </div>
            </div>
          </details>
        </section>

        <section class="section-card" aria-labelledby="llw-sec-preview">
          <div class="section-head">
            <h3 id="llw-sec-preview">3. Layout Preview</h3>
            <span id="llw-preview-badge" class="badge">Empty</span>
          </div>
          <div id="llw-preview-scroll" class="preview-scroll" tabindex="0" aria-label="Grid layout preview">
            <p class="preview-empty">Import a PDF, folder, or images to preview the grid. Click any cell to exclude it.</p>
          </div>
        </section>

        <section class="section-card" aria-labelledby="llw-sec-paste">
          <div class="section-head">
            <h3 id="llw-sec-paste">4. Paste to Lucid Board</h3>
            <span id="llw-chunk-badge" class="badge"></span>
          </div>

          <fieldset>
            <legend>Paste Mode</legend>
            <div class="radio-row">
              <label class="radio-opt" for="llw-mode-chunks">
                <input id="llw-mode-chunks" type="radio" name="llwPasteMode" value="chunks" checked>
                <span>Chunks</span>
              </label>
              <label class="radio-opt" for="llw-mode-one">
                <input id="llw-mode-one" type="radio" name="llwPasteMode" value="one">
                <span>One by one</span>
              </label>
              <label class="radio-opt" for="llw-mode-all">
                <input id="llw-mode-all" type="radio" name="llwPasteMode" value="all">
                <span>All at once</span>
              </label>
            </div>
          </fieldset>

          <div id="llw-chunk-settings" class="chunk-controls">
            <div id="llw-chunk-size-grid" class="grid-3">
              <div class="field">
                <label for="llw-chunk-size">Per chunk</label>
                <input id="llw-chunk-size" type="number" min="1" max="100" value="4">
              </div>
              <div class="field">
                <label for="llw-chunk-unit">Unit</label>
                <select id="llw-chunk-unit">
                  <option value="items">Images</option>
                  <option value="rows">Rows</option>
                </select>
              </div>
              <div class="field">
                <label for="llw-paste-delay">Auto delay</label>
                <select id="llw-paste-delay">
                  <option value="450">0.45s</option>
                  <option value="800" selected>0.8s</option>
                  <option value="1400">1.4s</option>
                  <option value="2200">2.2s</option>
                </select>
              </div>
            </div>

            <div class="check-row">
              <input id="llw-keep-pos" type="checkbox" checked>
              <label for="llw-keep-pos">Keep full-grid positions across chunks</label>
            </div>

            <div id="llw-feed-progress" class="progress-wrap" hidden>
              <div id="llw-feed-bar" class="progress-track" role="progressbar" aria-label="Board paste progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
                <div id="llw-feed-fill" class="progress-fill"></div>
              </div>
            </div>

            <div class="btn-row">
              <button id="llw-autofeed-btn" type="button" class="btn btn-primary btn-grow" disabled>
                Auto-Paste All Chunks
              </button>
              <button id="llw-stop-feed-btn" type="button" class="btn" hidden>Stop</button>
            </div>

            <div class="step-nav">
              <button id="llw-prev-chunk-btn" type="button" class="icon-btn" aria-label="Previous chunk" disabled>◀</button>
              <button id="llw-step-paste-btn" type="button" class="btn btn-grow" disabled>Paste Chunk 1</button>
              <button id="llw-next-chunk-btn" type="button" class="icon-btn" aria-label="Next chunk" disabled>▶</button>
              <button id="llw-copy-chunk-btn" type="button" class="btn btn-sm" title="Copy current chunk for Ctrl+V" disabled>Copy</button>
            </div>
          </div>

          <div id="llw-all-actions" class="btn-row" hidden>
            <button id="llw-paste-all-btn" type="button" class="btn btn-primary btn-grow" disabled>
              Paste Entire Grid to Board
            </button>
            <button id="llw-copy-all-btn" type="button" class="btn" disabled>Copy (Ctrl+V)</button>
          </div>
        </section>
      </div>

      <div class="status-footer">
        <div id="llw-status" class="status-msg" role="status" aria-live="polite" aria-atomic="true">Ready. Choose or drop a PDF, folder, or images.</div>
        <div id="llw-alert" class="alert-msg" role="alert"></div>
      </div>
    </dialog>
  `;

  document.body.appendChild(hostEl);

  // ── Element References ─────────────────────────────────────────────────────
  const $ = (id) => shadow.getElementById(id);
  const dialogEl = $('llw-dialog');
  const titleEl = $('llw-title');
  const headerEl = $('llw-header');
  const dockBtn = $('llw-dock-btn');
  const themeBtn = $('llw-theme-btn');
  const themeIcon = $('llw-theme-icon');
  const minBtn = $('llw-min-btn');
  const closeBtn = $('llw-close-btn');
  const miniBar = $('llw-mini-bar');
  const miniSummary = $('llw-mini-summary');
  const miniPasteBtn = $('llw-mini-paste-btn');
  const restoreBtn = $('llw-restore-btn');
  const bodyEl = $('llw-body');
  const dropZone = $('llw-drop-zone');
  const assetBadge = $('llw-asset-badge');
  const docBtn = $('llw-doc-btn');
  const folderBtn = $('llw-folder-btn');
  const filesBtn = $('llw-files-btn');
  const clearBtn = $('llw-clear-btn');
  const docInput = $('llw-doc-input');
  const folderInput = $('llw-folder-input');
  const filesInput = $('llw-files-input');
  const importProgress = $('llw-import-progress');
  const importBar = $('llw-import-bar');
  const importFill = $('llw-import-fill');
  const importLabel = $('llw-import-label');
  const importCancelBtn = $('llw-import-cancel-btn');
  const filterBar = $('llw-filter-bar');
  const rangeInput = $('llw-range-input');
  const rangeApplyBtn = $('llw-range-apply-btn');
  const rangeAllBtn = $('llw-range-all-btn');
  const autofitBtn = $('llw-autofit-btn');
  const rowsInput = $('llw-rows-input');
  const rowsDownBtn = $('llw-rows-down');
  const rowsUpBtn = $('llw-rows-up');
  const colsInput = $('llw-cols-input');
  const colsDownBtn = $('llw-cols-down');
  const colsUpBtn = $('llw-cols-up');
  const offsetSelect = $('llw-offset-select');
  const gapXInput = $('llw-gapx-input');
  const gapXVal = $('llw-gapx-val');
  const gapYInput = $('llw-gapy-input');
  const gapYVal = $('llw-gapy-val');
  const autoSizeInput = $('llw-autosize-input');
  const autoSizeModeWrap = $('llw-autosize-mode-wrap');
  const autoSizeMode = $('llw-autosize-mode');
  const manualSizeWrap = $('llw-manual-size-wrap');
  const cellWInput = $('llw-cellw-input');
  const cellWVal = $('llw-cellw-val');
  const cellHInput = $('llw-cellh-input');
  const cellHVal = $('llw-cellh-val');
  const spreadPills = $('llw-spread-pills');
  const mergeSpreadsInput = $('llw-merge-spreads');
  const scaleInput = $('llw-scale-input');
  const pixelScaleInput = $('llw-pixel-scale-input');
  const outlineInput = $('llw-outline-input');
  const labelsInput = $('llw-labels-input');
  const labelFields = $('llw-label-fields');
  const labelModeSelect = $('llw-label-mode');
  const prefixWrap = $('llw-prefix-wrap');
  const startWrap = $('llw-start-wrap');
  const labelPrefixInput = $('llw-label-prefix');
  const labelStartInput = $('llw-label-start');
  const labelSizeInput = $('llw-label-size');
  const previewBadge = $('llw-preview-badge');
  const previewScroll = $('llw-preview-scroll');
  const chunkBadge = $('llw-chunk-badge');
  const modeChunksRadio = $('llw-mode-chunks');
  const modeOneRadio = $('llw-mode-one');
  const modeAllRadio = $('llw-mode-all');
  const chunkSettings = $('llw-chunk-settings');
  const chunkSizeGrid = $('llw-chunk-size-grid');
  const chunkSizeInput = $('llw-chunk-size');
  const chunkUnitSelect = $('llw-chunk-unit');
  const pasteDelaySelect = $('llw-paste-delay');
  const keepPosInput = $('llw-keep-pos');
  const feedProgress = $('llw-feed-progress');
  const feedBar = $('llw-feed-bar');
  const feedFill = $('llw-feed-fill');
  const autofeedBtn = $('llw-autofeed-btn');
  const stopFeedBtn = $('llw-stop-feed-btn');
  const prevChunkBtn = $('llw-prev-chunk-btn');
  const stepPasteBtn = $('llw-step-paste-btn');
  const nextChunkBtn = $('llw-next-chunk-btn');
  const copyChunkBtn = $('llw-copy-chunk-btn');
  const allActions = $('llw-all-actions');
  const pasteAllBtn = $('llw-paste-all-btn');
  const copyAllBtn = $('llw-copy-all-btn');
  const statusEl = $('llw-status');
  const alertEl = $('llw-alert');

  // ── Status & Debounced Live Announcements ──────────────────────────────────
  let statusDebounceTimer = null;

  function setStatus(msg, { debounce = false } = {}) {
    alertEl.textContent = '';
    if (!debounce) {
      clearTimeout(statusDebounceTimer);
      statusEl.textContent = msg;
      return;
    }
    clearTimeout(statusDebounceTimer);
    statusDebounceTimer = setTimeout(() => {
      statusEl.textContent = msg;
    }, 450);
  }

  function setError(msg) {
    alertEl.textContent = msg ? `Error: ${msg}` : '';
  }

  // ── Positioning & Dragging ─────────────────────────────────────────────────
  function applyCornerPosition(index) {
    state.cornerIndex = ((index % 4) + 4) % 4;
    state.customPos = null;
    hostEl.style.top = '';
    hostEl.style.right = '';
    hostEl.style.bottom = '';
    hostEl.style.left = '';
    if (state.cornerIndex === 0) {
      hostEl.style.top = '16px';
      hostEl.style.right = '16px';
    } else if (state.cornerIndex === 1) {
      hostEl.style.bottom = '16px';
      hostEl.style.right = '16px';
    } else if (state.cornerIndex === 2) {
      hostEl.style.bottom = '16px';
      hostEl.style.left = '16px';
    } else {
      hostEl.style.top = '16px';
      hostEl.style.left = '16px';
    }
  }

  let dragState = null;
  headerEl.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    const rect = hostEl.getBoundingClientRect();
    dragState = {
      pointerId: e.pointerId,
      offsetX: e.clientX - rect.left,
      offsetY: e.clientY - rect.top
    };
    headerEl.setPointerCapture(e.pointerId);
  });

  headerEl.addEventListener('pointermove', (e) => {
    if (!dragState || e.pointerId !== dragState.pointerId) return;
    const rect = hostEl.getBoundingClientRect();
    const maxX = Math.max(8, window.innerWidth - rect.width - 8);
    const maxY = Math.max(8, window.innerHeight - rect.height - 8);
    const left = clamp(e.clientX - dragState.offsetX, 8, maxX);
    const top = clamp(e.clientY - dragState.offsetY, 8, maxY);
    hostEl.style.right = 'auto';
    hostEl.style.bottom = 'auto';
    hostEl.style.left = `${Math.round(left)}px`;
    hostEl.style.top = `${Math.round(top)}px`;
    state.customPos = { left, top };
  });

  const endHeaderDrag = (e) => {
    if (dragState && e.pointerId === dragState.pointerId) {
      try { headerEl.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
      dragState = null;
    }
  };
  headerEl.addEventListener('pointerup', endHeaderDrag);
  headerEl.addEventListener('pointercancel', endHeaderDrag);

  dockBtn.addEventListener('click', () => {
    applyCornerPosition(state.cornerIndex + 1);
    const names = ['top-right', 'bottom-right', 'bottom-left', 'top-left'];
    setStatus(`Moved widget to ${names[state.cornerIndex]} corner.`);
  });

  // ── Theme & Minimize / Close ───────────────────────────────────────────────
  function syncThemeUi() {
    hostEl.dataset.theme = state.theme;
    const isLight = state.theme === 'light';
    themeIcon.textContent = isLight ? '🌙' : '☀';
    themeBtn.setAttribute('aria-pressed', String(isLight));
    themeBtn.setAttribute('aria-label', isLight ? 'Switch to dark theme' : 'Switch to light theme');
  }

  themeBtn.addEventListener('click', () => {
    state.theme = state.theme === 'light' ? 'dark' : 'light';
    try { localStorage.setItem(THEME_KEY, state.theme); } catch { /* ignore */ }
    syncThemeUi();
    setStatus(`Switched to ${state.theme} theme.`);
  });

  function setMinimized(minimized) {
    state.minimized = Boolean(minimized);
    dialogEl.classList.toggle('is-minimized', state.minimized);
    bodyEl.hidden = state.minimized;
    miniBar.hidden = !state.minimized;
    minBtn.setAttribute('aria-expanded', String(!state.minimized));
    minBtn.setAttribute('aria-label', state.minimized ? 'Expand widget' : 'Minimize widget');
    minBtn.querySelector('span').textContent = state.minimized ? '+' : '−';
  }

  minBtn.addEventListener('click', () => {
    setMinimized(!state.minimized);
  });

  restoreBtn.addEventListener('click', () => {
    setMinimized(false);
    minBtn.focus();
  });

  function closeWidget() {
    state.autoFeedAbort = true;
    if (state.importAbort) {
      state.importAbort.abort();
    }
    dialogEl.close();
    if (openerFocusTarget && isOutsideWidget(openerFocusTarget) && typeof openerFocusTarget.focus === 'function') {
      try { openerFocusTarget.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  }

  closeBtn.addEventListener('click', closeWidget);

  dialogEl.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeWidget();
    }
  });

  // ── Render & Sync UI ───────────────────────────────────────────────────────
  function syncOffsetOptions() {
    const safeCols = Math.max(1, state.cols);
    state.firstRowOffset = normalizeOffset(state.firstRowOffset, safeCols);
    offsetSelect.innerHTML = '';
    for (let c = 0; c < safeCols; c += 1) {
      const opt = document.createElement('option');
      opt.value = String(c);
      opt.textContent = `Col ${c + 1}`;
      if (c === state.firstRowOffset) opt.selected = true;
      offsetSelect.appendChild(opt);
    }
  }

  function renderSpreadPills() {
    syncLinkedColumnGaps();
    spreadPills.innerHTML = '';
    if (state.cols < 2) {
      const msg = document.createElement('p');
      msg.className = 'hint-inline';
      msg.textContent = 'Use 2+ columns to link side-by-side spreads.';
      spreadPills.appendChild(msg);
      return;
    }

    for (let c = 0; c < state.cols - 1; c += 1) {
      const linked = state.linkedColumnGaps[c] === true;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'spread-pill';
      btn.setAttribute('aria-pressed', String(linked));
      btn.setAttribute('aria-label', `Link column ${c + 1} and column ${c + 2} as spread`);
      btn.textContent = `${linked ? '🔗' : '↔'} Col ${c + 1}–${c + 2}`;
      btn.addEventListener('click', () => {
        state.linkedColumnGaps[c] = !state.linkedColumnGaps[c];
        renderAll();
        setStatus(
          state.linkedColumnGaps[c]
            ? `Linked columns ${c + 1} and ${c + 2} as a 0-gap spread.`
            : `Unlinked columns ${c + 1} and ${c + 2}.`
        );
      });
      spreadPills.appendChild(btn);
    }
  }

  function renderPreview(gridItemsResult, chunks) {
    const { slots, activeCount, placedCount } = buildGridSlots();
    const totalLoaded = state.assets.length;
    assetBadge.textContent = totalLoaded === 0
      ? '0 loaded'
      : (activeCount === totalLoaded ? `${totalLoaded} loaded` : `${activeCount} / ${totalLoaded} active`);
    clearBtn.disabled = totalLoaded === 0 || state.importing;
    filterBar.hidden = totalLoaded === 0;

    if (activeCount === 0) {
      previewBadge.textContent = 'Empty';
      previewScroll.innerHTML = '<p class="preview-empty">Import a PDF, folder, or images to preview the grid. Click any cell to exclude it.</p>';
      return;
    }

    const overflowCount = Math.max(0, activeCount - placedCount);
    previewBadge.textContent = overflowCount > 0
      ? `${state.rows}×${state.cols} • ${placedCount} placed (${overflowCount} overflow)`
      : `${state.rows}×${state.cols} • ${gridItemsResult.items.length} block${gridItemsResult.items.length === 1 ? '' : 's'}`;

    const activeChunk = chunks[clamp(state.chunkIndex, 0, Math.max(0, chunks.length - 1))];
    const highlightedSlots = new Set();
    if (activeChunk && state.pasteMode !== 'all') {
      activeChunk.items.forEach((it) => it.slots.forEach((s) => highlightedSlots.add(s.slotIndex)));
    }

    const gridEl = document.createElement('div');
    gridEl.className = 'preview-grid';
    gridEl.style.gridTemplateColumns = `repeat(${state.cols}, minmax(44px, 1fr))`;
    gridEl.style.rowGap = `${Math.min(10, Math.max(3, Math.round(state.gapY / 4)))}px`;
    gridEl.style.columnGap = `${Math.min(10, Math.max(3, Math.round(state.gapX / 4)))}px`;

    const activeOrder = new Map();
    getActiveAssets().forEach((a, idx) => activeOrder.set(a.id, idx));

    for (let r = 0; r < state.rows; r += 1) {
      for (let c = 0; c < state.cols; c += 1) {
        const slotIdx = r * state.cols + c;
        const asset = slots[slotIdx];
        if (!asset) {
          const blank = document.createElement('div');
          blank.className = 'preview-blank';
          blank.setAttribute('aria-hidden', 'true');
          gridEl.appendChild(blank);
          continue;
        }

        const orderIdx = activeOrder.get(asset.id) ?? slotIdx;
        const lbl = formatAssetLabel(asset, orderIdx);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'cell-btn';
        if (highlightedSlots.has(slotIdx)) {
          btn.classList.add('is-chunk-highlight');
        }
        if (c < state.cols - 1 && state.linkedColumnGaps[c]) {
          btn.style.borderTopRightRadius = '0';
          btn.style.borderBottomRightRadius = '0';
        }
        if (c > 0 && state.linkedColumnGaps[c - 1]) {
          btn.style.borderTopLeftRadius = '0';
          btn.style.borderBottomLeftRadius = '0';
        }
        btn.setAttribute('aria-label', `${lbl} (Row ${r + 1}, Column ${c + 1}). Activate to exclude from grid.`);
        btn.title = `${lbl} — click to exclude`;

        const img = document.createElement('img');
        img.src = asset.thumbUrl || asset.dataUrl;
        img.alt = lbl;
        const tag = document.createElement('span');
        tag.className = 'cell-tag';
        tag.setAttribute('aria-hidden', 'true');
        tag.textContent = lbl;

        btn.append(img, tag);
        btn.addEventListener('click', () => {
          asset.included = false;
          applyAutoCellSize();
          renderAll();
          setStatus(`Excluded ${lbl}. Click "All" in Pages / items to restore.`);
        });
        gridEl.appendChild(btn);
      }
    }

    previewScroll.innerHTML = '';
    previewScroll.appendChild(gridEl);
  }

  function renderPasteControls(gridItemsResult, chunks) {
    const hasItems = gridItemsResult.items.length > 0;
    const busy = state.busyPasting || state.importing;

    modeChunksRadio.checked = state.pasteMode === 'chunks';
    modeOneRadio.checked = state.pasteMode === 'one';
    modeAllRadio.checked = state.pasteMode === 'all';

    const isChunked = state.pasteMode !== 'all';
    chunkSettings.hidden = !isChunked;
    allActions.hidden = isChunked;

    // Hide chunk size/unit fields in "one by one" mode (keep delay & keepPos)
    chunkSizeInput.parentElement.hidden = state.pasteMode === 'one';
    chunkUnitSelect.parentElement.hidden = state.pasteMode === 'one';
    chunkSizeGrid.style.gridTemplateColumns = state.pasteMode === 'one' ? '1fr' : '';

    if (chunks.length === 0) {
      state.chunkIndex = 0;
      chunkBadge.textContent = '';
    } else {
      state.chunkIndex = clamp(state.chunkIndex, 0, chunks.length - 1);
      chunkBadge.textContent = isChunked
        ? `Chunk ${state.chunkIndex + 1} of ${chunks.length}`
        : `${gridItemsResult.items.length} block${gridItemsResult.items.length === 1 ? '' : 's'}`;
    }

    pasteAllBtn.disabled = !hasItems || busy;
    copyAllBtn.disabled = !hasItems || busy;

    if (state.autoFeeding) {
      autofeedBtn.disabled = false;
      autofeedBtn.textContent = state.autoFeedPaused ? 'Resume Auto-Paste' : 'Pause Auto-Paste';
      stopFeedBtn.hidden = false;
      feedProgress.hidden = false;
    } else {
      autofeedBtn.disabled = !hasItems || busy;
      autofeedBtn.textContent = state.pasteMode === 'one'
        ? `Auto-Paste One by One (${chunks.length})`
        : `Auto-Paste All ${chunks.length} Chunks`;
      stopFeedBtn.hidden = true;
      feedProgress.hidden = true;
    }

    prevChunkBtn.disabled = !hasItems || busy || state.autoFeeding || state.chunkIndex <= 0;
    nextChunkBtn.disabled = !hasItems || busy || state.autoFeeding || state.chunkIndex >= chunks.length - 1;
    stepPasteBtn.disabled = !hasItems || busy || state.autoFeeding;
    copyChunkBtn.disabled = !hasItems || busy || state.autoFeeding;

    stepPasteBtn.textContent = hasItems && chunks[state.chunkIndex]
      ? `Paste ${state.pasteMode === 'one' ? 'Item' : 'Chunk'} ${state.chunkIndex + 1} of ${chunks.length}`
      : 'Paste Chunk';

    // Sync minimized bar
    miniSummary.textContent = !hasItems
      ? 'No images loaded'
      : (isChunked
        ? `${gridItemsResult.items.length} items • Next: ${state.chunkIndex + 1}/${chunks.length}`
        : `${gridItemsResult.items.length} items ready`);
    miniPasteBtn.disabled = !hasItems || busy || state.autoFeeding;
    miniPasteBtn.textContent = isChunked ? `Paste ${state.chunkIndex + 1}/${chunks.length}` : 'Paste All';
  }

  function renderAll() {
    rowsInput.value = String(state.rows);
    colsInput.value = String(state.cols);
    syncOffsetOptions();

    gapXInput.value = String(state.gapX);
    gapXVal.textContent = `${state.gapX * GAP_PIXELS_PER_LEVEL}px`;
    gapYInput.value = String(state.gapY);
    gapYVal.textContent = `${state.gapY * GAP_PIXELS_PER_LEVEL}px`;

    autoSizeInput.checked = state.autoSizeCells;
    autoSizeModeWrap.hidden = !state.autoSizeCells;
    manualSizeWrap.hidden = state.autoSizeCells;
    autoSizeMode.value = state.autoSizeMode;
    cellWInput.value = String(state.cellWidth);
    cellWVal.textContent = `${state.cellWidth}px`;
    cellHInput.value = String(state.cellHeight);
    cellHVal.textContent = `${state.cellHeight}px`;

    mergeSpreadsInput.checked = state.mergeLinkedSpreads;
    renderSpreadPills();

    scaleInput.value = String(state.imageScale);
    pixelScaleInput.value = String(state.imagePixelScale);
    outlineInput.checked = state.includeOutline;
    labelsInput.checked = state.includePageLabels;
    labelFields.hidden = !state.includePageLabels;
    labelModeSelect.value = state.labelMode;
    prefixWrap.hidden = state.labelMode !== 'prefix';
    startWrap.hidden = state.labelMode !== 'prefix';
    labelPrefixInput.value = state.labelPrefix;
    labelStartInput.value = String(state.labelStart);
    labelSizeInput.value = String(state.labelTextSize);

    chunkSizeInput.value = String(state.chunkSize);
    chunkUnitSelect.value = state.chunkUnit;
    pasteDelaySelect.value = String(state.pasteDelayMs);
    keepPosInput.checked = state.keepGridPositions;

    const gridItemsResult = computeGridItems();
    const chunks = computeChunks(gridItemsResult);
    renderPreview(gridItemsResult, chunks);
    renderPasteControls(gridItemsResult, chunks);
  }

  // ── File Import Handlers ───────────────────────────────────────────────────
  async function handleIncomingFiles(rawFiles) {
    const fileList = Array.from(rawFiles || []);
    if (!fileList.length || state.importing) return;

    const docFiles = fileList.filter((f) => DOC_EXTENSIONS.test(f.name) || f.type === 'application/pdf');
    const imgFiles = fileList.filter((f) => IMAGE_EXTENSIONS.test(f.name) || f.type.startsWith('image/'));

    if (!docFiles.length && !imgFiles.length) {
      setError('No supported PDF, DOCX, PPTX, XLSX, or image files found.');
      return;
    }

    const abortController = new AbortController();
    state.importAbort = abortController;
    state.importing = true;
    importProgress.hidden = false;
    importFill.style.width = '0%';
    importBar.setAttribute('aria-valuenow', '0');
    setError('');
    renderAll();

    const updateProgress = ({ current = 0, total = 1, label = 'Loading…' }) => {
      const pct = total > 0 ? clamp(Math.round((current / total) * 100), 0, 100) : 0;
      importFill.style.width = `${pct}%`;
      importBar.setAttribute('aria-valuenow', String(pct));
      importLabel.textContent = label;
    };

    try {
      const imported = [];
      for (const docFile of docFiles) {
        if (abortController.signal.aborted) break;
        const pages = await extractDocumentFile(docFile, updateProgress, abortController.signal);
        imported.push(...pages);
      }
      if (imgFiles.length && !abortController.signal.aborted) {
        const imgs = await loadImageFiles(imgFiles, updateProgress, abortController.signal);
        imported.push(...imgs);
      }

      if (imported.length > 0) {
        state.assets = imported;
        state.chunkIndex = 0;
        rangeInput.value = '';
        const dims = recommendedDims(imported.length, state.firstRowOffset);
        state.rows = dims.rows;
        state.cols = dims.cols;
        syncLinkedColumnGaps();
        applyAutoCellSize();
        // Default to chunked mode automatically for multi-image imports so
        // large PDFs/folders never overwhelm Lucid in a single paste.
        if (imported.length > 6 && state.pasteMode === 'all') {
          state.pasteMode = 'chunks';
        }
        setStatus(`Loaded ${imported.length} item${imported.length === 1 ? '' : 's'} into a ${state.rows}×${state.cols} grid.`);
      } else if (abortController.signal.aborted) {
        setStatus('Import cancelled.');
      } else {
        setError('Could not extract any pages or images from the selected files.');
      }
    } catch (err) {
      setError(err.message || 'Import failed.');
    } finally {
      state.importing = false;
      state.importAbort = null;
      importProgress.hidden = true;
      docInput.value = '';
      folderInput.value = '';
      filesInput.value = '';
      renderAll();
    }
  }

  docBtn.addEventListener('click', () => docInput.click());
  folderBtn.addEventListener('click', () => folderInput.click());
  filesBtn.addEventListener('click', () => filesInput.click());

  docInput.addEventListener('change', () => handleIncomingFiles(docInput.files));
  folderInput.addEventListener('change', () => handleIncomingFiles(folderInput.files));
  filesInput.addEventListener('change', () => handleIncomingFiles(filesInput.files));

  importCancelBtn.addEventListener('click', () => {
    state.importAbort?.abort();
  });

  clearBtn.addEventListener('click', () => {
    state.assets = [];
    state.rows = 1;
    state.cols = 1;
    state.firstRowOffset = 0;
    state.linkedColumnGaps = [];
    state.chunkIndex = 0;
    rangeInput.value = '';
    renderAll();
    setStatus('Cleared all loaded images.');
  });

  dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropZone.classList.add('is-dragover');
  });
  dropZone.addEventListener('dragleave', () => {
    dropZone.classList.remove('is-dragover');
  });
  dropZone.addEventListener('drop', async (e) => {
    e.preventDefault();
    dropZone.classList.remove('is-dragover');
    const files = await collectDroppedFiles(e.dataTransfer);
    await handleIncomingFiles(files);
  });

  // Page / item range filter
  function parseOneBasedRanges(spec, maxCount) {
    const clean = String(spec || '').trim();
    if (!clean) return null;
    const selected = new Set();
    const parts = clean.split(',').map((p) => p.trim()).filter(Boolean);
    for (const part of parts) {
      const m = part.match(/^(\d+)\s*-\s*(\d+)$/);
      if (m) {
        const a = Number(m[1]);
        const b = Number(m[2]);
        const lo = Math.max(1, Math.min(a, b));
        const hi = Math.min(maxCount, Math.max(a, b));
        for (let n = lo; n <= hi; n += 1) selected.add(n - 1);
      } else if (/^\d+$/.test(part)) {
        const idx = Number(part) - 1;
        if (idx >= 0 && idx < maxCount) selected.add(idx);
      } else {
        throw new Error(`Invalid range "${part}". Use numbers like 1-6, 9.`);
      }
    }
    return selected;
  }

  rangeApplyBtn.addEventListener('click', () => {
    if (!state.assets.length) return;
    try {
      const set = parseOneBasedRanges(rangeInput.value, state.assets.length);
      if (!set || set.size === 0) {
        setError('No matching items in that range.');
        return;
      }
      state.assets.forEach((a, idx) => { a.included = set.has(idx); });
      const activeCount = getActiveAssets().length;
      const dims = recommendedDims(activeCount, state.firstRowOffset);
      state.rows = dims.rows;
      state.cols = dims.cols;
      state.chunkIndex = 0;
      applyAutoCellSize();
      renderAll();
      setStatus(`Filtered to ${activeCount} active item${activeCount === 1 ? '' : 's'}.`);
    } catch (err) {
      setError(err.message);
    }
  });

  rangeAllBtn.addEventListener('click', () => {
    state.assets.forEach((a) => { a.included = true; });
    rangeInput.value = '';
    const activeCount = getActiveAssets().length;
    const dims = recommendedDims(activeCount, state.firstRowOffset);
    state.rows = dims.rows;
    state.cols = dims.cols;
    state.chunkIndex = 0;
    applyAutoCellSize();
    renderAll();
    setStatus(`Restored all ${activeCount} items.`);
  });

  // ── Grid Configuration Event Listeners ─────────────────────────────────────
  function setRows(nextRows) {
    state.rows = Math.max(1, Math.round(Number(nextRows) || 1));
    state.chunkIndex = 0;
    renderAll();
  }

  function setCols(nextCols) {
    state.cols = Math.max(1, Math.round(Number(nextCols) || 1));
    const activeCount = getActiveAssets().length;
    if (activeCount > 0) {
      state.rows = minRowsForCols(state.cols, activeCount, state.firstRowOffset);
    }
    syncLinkedColumnGaps();
    state.chunkIndex = 0;
    renderAll();
  }

  rowsDownBtn.addEventListener('click', () => setRows(state.rows - 1));
  rowsUpBtn.addEventListener('click', () => setRows(state.rows + 1));
  rowsInput.addEventListener('change', () => setRows(rowsInput.value));

  colsDownBtn.addEventListener('click', () => setCols(state.cols - 1));
  colsUpBtn.addEventListener('click', () => setCols(state.cols + 1));
  colsInput.addEventListener('change', () => setCols(colsInput.value));

  offsetSelect.addEventListener('change', () => {
    state.firstRowOffset = normalizeOffset(offsetSelect.value, state.cols);
    const activeCount = getActiveAssets().length;
    if (activeCount > 0) {
      state.rows = Math.max(state.rows, minRowsForCols(state.cols, activeCount, state.firstRowOffset));
    }
    renderAll();
  });

  autofitBtn.addEventListener('click', () => {
    const count = getActiveAssets().length;
    const dims = recommendedDims(count, state.firstRowOffset);
    state.rows = dims.rows;
    state.cols = dims.cols;
    syncLinkedColumnGaps();
    applyAutoCellSize();
    state.chunkIndex = 0;
    renderAll();
    setStatus(`Auto-fit grid to ${state.rows} rows × ${state.cols} columns.`);
  });

  gapXInput.addEventListener('input', () => {
    state.gapX = clamp(gapXInput.value, 0, 65);
    renderAll();
    setStatus(`Horizontal gap ${state.gapX * GAP_PIXELS_PER_LEVEL}px.`, { debounce: true });
  });

  gapYInput.addEventListener('input', () => {
    state.gapY = clamp(gapYInput.value, 0, 65);
    renderAll();
    setStatus(`Vertical gap ${state.gapY * GAP_PIXELS_PER_LEVEL}px.`, { debounce: true });
  });

  autoSizeInput.addEventListener('change', () => {
    state.autoSizeCells = autoSizeInput.checked;
    applyAutoCellSize();
    renderAll();
  });

  autoSizeMode.addEventListener('change', () => {
    state.autoSizeMode = autoSizeMode.value === 'height' ? 'height' : 'width';
    applyAutoCellSize();
    renderAll();
  });

  cellWInput.addEventListener('input', () => {
    state.cellWidth = clamp(cellWInput.value, CELL_SIZE_MIN, CELL_SIZE_MAX);
    renderAll();
  });

  cellHInput.addEventListener('input', () => {
    state.cellHeight = clamp(cellHInput.value, CELL_SIZE_MIN, CELL_SIZE_MAX);
    renderAll();
  });

  mergeSpreadsInput.addEventListener('change', () => {
    state.mergeLinkedSpreads = mergeSpreadsInput.checked;
    saveSettings({ mergeLinkedSpreads: state.mergeLinkedSpreads });
    state.chunkIndex = 0;
    renderAll();
  });

  scaleInput.addEventListener('change', () => {
    state.imageScale = clamp(scaleInput.value, 25, 400);
    saveSettings({ imageScale: state.imageScale });
    renderAll();
  });

  pixelScaleInput.addEventListener('change', () => {
    state.imagePixelScale = clamp(pixelScaleInput.value, 25, 200);
    saveSettings({ imagePixelScale: state.imagePixelScale });
    renderAll();
  });

  outlineInput.addEventListener('change', () => {
    state.includeOutline = outlineInput.checked;
    saveSettings({ includeOutline: state.includeOutline });
    renderAll();
  });

  labelsInput.addEventListener('change', () => {
    state.includePageLabels = labelsInput.checked;
    saveSettings({ includePageLabels: state.includePageLabels });
    renderAll();
  });

  labelModeSelect.addEventListener('change', () => {
    state.labelMode = labelModeSelect.value === 'filename' ? 'filename' : 'prefix';
    renderAll();
  });

  labelPrefixInput.addEventListener('input', () => {
    state.labelPrefix = labelPrefixInput.value;
    renderAll();
  });

  labelStartInput.addEventListener('change', () => {
    state.labelStart = Math.max(0, Math.round(Number(labelStartInput.value) || 0));
    renderAll();
  });

  labelSizeInput.addEventListener('change', () => {
    state.labelTextSize = clamp(labelSizeInput.value, 8, 72);
    saveSettings({ labelTextSize: state.labelTextSize });
    renderAll();
  });

  // ── Paste & Chunking Event Listeners ───────────────────────────────────────
  [modeChunksRadio, modeOneRadio, modeAllRadio].forEach((radio) => {
    radio.addEventListener('change', () => {
      if (!radio.checked) return;
      state.pasteMode = radio.value;
      state.chunkIndex = 0;
      renderAll();
    });
  });

  chunkSizeInput.addEventListener('change', () => {
    state.chunkSize = clamp(Math.round(Number(chunkSizeInput.value) || 4), 1, 100);
    state.chunkIndex = 0;
    renderAll();
  });

  chunkUnitSelect.addEventListener('change', () => {
    state.chunkUnit = chunkUnitSelect.value === 'rows' ? 'rows' : 'items';
    state.chunkIndex = 0;
    renderAll();
  });

  pasteDelaySelect.addEventListener('change', () => {
    state.pasteDelayMs = clamp(Number(pasteDelaySelect.value) || 800, 200, 5000);
  });

  keepPosInput.addEventListener('change', () => {
    state.keepGridPositions = keepPosInput.checked;
  });

  prevChunkBtn.addEventListener('click', () => {
    state.chunkIndex = Math.max(0, state.chunkIndex - 1);
    renderAll();
  });

  nextChunkBtn.addEventListener('click', () => {
    const chunks = computeChunks(computeGridItems());
    state.chunkIndex = Math.min(Math.max(0, chunks.length - 1), state.chunkIndex + 1);
    renderAll();
  });

  async function pasteSingleChunkAction({ chunkIdx, copyOnly = false, triggerEl = null }) {
    if (state.busyPasting) return;
    const gridMetrics = computeGridItems();
    const chunks = computeChunks(gridMetrics);
    const chunk = chunks[chunkIdx];
    if (!chunk || !chunk.items.length) return;

    state.busyPasting = true;
    setError('');
    renderAll();

    try {
      const payload = await buildChunkLucidPayload(chunk.items, gridMetrics, (msg) => setStatus(msg));
      if (copyOnly) {
        const ok = await writeClipboardBackup(payload.html, payload.plainText);
        if (!ok) throw new Error('Browser blocked clipboard access.');
        setStatus(`Copied ${chunk.label} to clipboard. Click the Lucid board and press Ctrl+V.`);
      } else {
        const handled = await dispatchDirectBoardPaste(payload, {
          copyBackup: true,
          returnFocusEl: triggerEl
        });
        if (chunks.length > 1 && chunkIdx < chunks.length - 1) {
          state.chunkIndex = chunkIdx + 1;
          setStatus(
            handled
              ? `Pasted ${chunk.label} onto board. Ready for ${chunkIdx + 2} of ${chunks.length}.`
              : `Copied ${chunk.label} to clipboard (click the Lucid canvas once and press Ctrl+V). Ready for ${chunkIdx + 2} of ${chunks.length}.`
          );
        } else {
          setStatus(
            handled
              ? `Pasted ${chunk.label} directly onto the Lucid board!`
              : `Copied ${chunk.label} to clipboard — click the Lucid canvas and press Ctrl+V.`
          );
        }
      }
    } catch (err) {
      setError(err.message || 'Paste failed.');
    } finally {
      state.busyPasting = false;
      renderAll();
    }
  }

  pasteAllBtn.addEventListener('click', () => {
    pasteSingleChunkAction({ chunkIdx: 0, copyOnly: false, triggerEl: pasteAllBtn });
  });

  copyAllBtn.addEventListener('click', () => {
    pasteSingleChunkAction({ chunkIdx: 0, copyOnly: true, triggerEl: copyAllBtn });
  });

  stepPasteBtn.addEventListener('click', () => {
    pasteSingleChunkAction({ chunkIdx: state.chunkIndex, copyOnly: false, triggerEl: stepPasteBtn });
  });

  copyChunkBtn.addEventListener('click', () => {
    pasteSingleChunkAction({ chunkIdx: state.chunkIndex, copyOnly: true, triggerEl: copyChunkBtn });
  });

  miniPasteBtn.addEventListener('click', () => {
    pasteSingleChunkAction({
      chunkIdx: state.pasteMode === 'all' ? 0 : state.chunkIndex,
      copyOnly: false,
      triggerEl: miniPasteBtn
    });
  });

  // Auto-Feed sequential chunk paster (with Pause / Resume / Stop)
  async function runAutoFeed() {
    const gridMetrics = computeGridItems();
    const chunks = computeChunks(gridMetrics);
    if (!chunks.length) return;

    state.autoFeeding = true;
    state.autoFeedPaused = false;
    state.autoFeedAbort = false;
    setError('');
    const startIdx = state.chunkIndex >= chunks.length ? 0 : state.chunkIndex;
    renderAll();

    let directAcceptedAny = false;
    try {
      for (let idx = startIdx; idx < chunks.length; idx += 1) {
        while (state.autoFeedPaused && !state.autoFeedAbort) {
          await new Promise((r) => setTimeout(r, 150));
        }
        if (state.autoFeedAbort) break;

        state.chunkIndex = idx;
        const pct = Math.round((idx / chunks.length) * 100);
        feedFill.style.width = `${pct}%`;
        feedBar.setAttribute('aria-valuenow', String(pct));
        renderAll();

        const chunk = chunks[idx];
        setStatus(`Pasting ${idx + 1} of ${chunks.length} (${chunk.label})…`);
        const payload = await buildChunkLucidPayload(chunk.items, gridMetrics);
        if (state.autoFeedAbort) break;

        const handled = await dispatchDirectBoardPaste(payload, {
          copyBackup: idx === startIdx,
          returnFocusEl: null
        });
        if (handled) directAcceptedAny = true;

        const donePct = Math.round(((idx + 1) / chunks.length) * 100);
        feedFill.style.width = `${donePct}%`;
        feedBar.setAttribute('aria-valuenow', String(donePct));

        if (!handled && idx === startIdx) {
          // If the host page didn't accept synthetic paste on the first chunk,
          // pause instead of firing remaining chunks into a non-active canvas.
          state.autoFeedAbort = true;
          setStatus(
            'Board canvas was not active for auto-paste. Chunk 1 is on your clipboard — click the Lucid canvas once, then try again or press Ctrl+V.'
          );
          break;
        }

        if (idx < chunks.length - 1 && !state.autoFeedAbort) {
          await new Promise((r) => setTimeout(r, state.pasteDelayMs));
        }
      }

      if (!state.autoFeedAbort && directAcceptedAny) {
        state.chunkIndex = 0;
        setStatus(`Finished pasting all ${chunks.length} chunks onto the Lucid board!`);
      }
    } catch (err) {
      setError(err.message || 'Auto-paste interrupted.');
    } finally {
      state.autoFeeding = false;
      state.autoFeedPaused = false;
      state.autoFeedAbort = false;
      renderAll();
      try { autofeedBtn.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  }

  autofeedBtn.addEventListener('click', () => {
    if (!state.autoFeeding) {
      runAutoFeed();
      return;
    }
    state.autoFeedPaused = !state.autoFeedPaused;
    renderAll();
    setStatus(state.autoFeedPaused ? 'Auto-paste paused.' : 'Auto-paste resumed.');
  });

  stopFeedBtn.addEventListener('click', () => {
    state.autoFeedAbort = true;
    setStatus('Stopped auto-paste.');
  });

  // ── Public Controller & Initial Open ───────────────────────────────────────
  function openWidget() {
    if (!dialogEl.open) {
      openerFocusTarget = document.activeElement;
      dialogEl.show();
    }
    setMinimized(false);
    syncThemeUi();
    renderAll();
    titleEl.focus();
  }

  window.__lucidLayoutWidget = {
    open: openWidget,
    close: closeWidget,
    toggle() {
      if (dialogEl.open && !state.minimized) {
        closeWidget();
      } else {
        openWidget();
      }
    }
  };

  openWidget();
})();
