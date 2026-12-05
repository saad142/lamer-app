// la mer – A4 sheet maker. Runs fully in the browser (no server).
// pdf.js  : shows PDFs (upload + preview).   pdf-lib : builds the vector A4 PDF.
import * as pdfjsLib from './lib/pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = './lib/pdf.worker.min.mjs';
const { PDFDocument, PDFName, PDFArray, PDFRef, decodePDFRawStream, cmyk, rgb } = window.PDFLib;

const MM = 72 / 25.4; // 1 mm in PDF points
const $ = (id) => document.getElementById(id);

const state = {
  cfg: null,
  tpl: null,
  assets: {}, // url -> Uint8Array
  src: { bytes: null, pdf: null, pageIndex: 0, view: null, canvasScale: 1 },
  crop: null, // {x0,y0,x1,y1} in source PDF points (y up)
  color: null, // {hex, cmyk:[c,m,y,k]}
  scale: 1,
  dx: 0,
  dy: 0,
  flip: true,
  textCache: { key: null, doc: null },
};

// ---------- helpers ----------
const status = (msg) => ($('status').textContent = msg || '');
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

async function fetchBytes(url) {
  if (!state.assets[url]) {
    const r = await fetch(url);
    if (!r.ok) throw new Error('مش لاقي الملف: ' + url);
    state.assets[url] = new Uint8Array(await r.arrayBuffer());
  }
  return state.assets[url];
}

function download(bytes, name, type) {
  const blob = new Blob([bytes], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
}

function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

// ---------- recolour the calligraphy (vector, inside the PDF content stream) ----------
const toLatin1 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 8192) s += String.fromCharCode.apply(null, u8.subarray(i, i + 8192)); return s; };
const fromLatin1 = (s) => { const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 255; return u; };

function isDark(vals) {
  let r, g, b;
  if (vals.length === 1) r = g = b = vals[0];
  else if (vals.length === 3) [r, g, b] = vals;
  else if (vals.length === 4) { const [c, m, y, k] = vals; r = (1 - c) * (1 - k); g = (1 - m) * (1 - k); b = (1 - y) * (1 - k); }
  else return false;
  return 0.3 * r + 0.59 * g + 0.11 * b < 0.6; // keep white / light parts as they are
}

function recolorContent(txt, colorOp) {
  const num = '[-+]?(?:\\d+\\.?\\d*|\\.\\d+)';
  const re = new RegExp(`((?:${num}\\s+){1,4})(scn|SCN|sc|SC|rg|RG|g|G|k|K)(?=[\\s\\[\\]/<>()%]|$)`, 'g');
  const need = { g: 1, G: 1, rg: 3, RG: 3, k: 4, K: 4 };
  return txt.replace(re, (m, nums, op) => {
    const all = nums.trim().split(/\s+/);
    const n = need[op] || all.length;
    if (all.length < n) return m;
    const vals = all.slice(-n).map(Number);
    if (!isDark(vals)) return m;
    const keep = all.slice(0, all.length - n).join(' ');
    const stroke = op === op.toUpperCase();
    return (keep ? keep + ' ' : '') + colorOp + (stroke ? ' K' : ' k') + ' ';
  });
}

// returns a PDFDocument whose page `pageIndex` is recoloured (cached per file/page/colour)
async function textDoc() {
  const c = state.color;
  const isBlack = !c || c.hex === '#000000';
  const key = `${state.src.name}|${state.src.pageIndex}|${isBlack ? 'orig' : c.hex}`;
  if (state.textCache.key === key) return state.textCache.doc;
  const d = await PDFDocument.load(state.src.bytes, { ignoreEncryption: true });
  if (!isBlack) {
    const cm = c.cmyk || rgbToCmyk(hexToRgb(c.hex));
    const colorOp = cm.map((v) => +v.toFixed(4)).join(' ');
    const page = d.getPage(state.src.pageIndex);
    const contents = page.node.get(PDFName.of('Contents'));
    const refs = contents instanceof PDFArray ? contents.asArray() : [contents];
    for (const ref of refs) {
      const stream = d.context.lookup(ref);
      const txt = toLatin1(decodePDFRawStream(stream).decode());
      const ns = d.context.flateStream(fromLatin1(recolorContent(txt, colorOp)));
      if (ref instanceof PDFRef) d.context.assign(ref, ns);
      else page.node.set(PDFName.of('Contents'), d.context.register(ns));
    }
  }
  state.textCache = { key, doc: d };
  return d;
}

function rgbToCmyk([r, g, b]) {
  const k = 1 - Math.max(r, g, b);
  if (k >= 1) return [0, 0, 0, 1];
  return [(1 - r - k) / (1 - k), (1 - g - k) / (1 - k), (1 - b - k) / (1 - k), k];
}

// ---------- build the A4 sheet (same code for print PDF and preview) ----------
async function buildSheet({ forPrint }) {
  const t = state.tpl;
  const doc = await PDFDocument.create();
  doc.setTitle(`la mer – ${t.name}`);
  doc.setCreator('la mer sheet maker');
  const PH = t.page.h;
  const page = doc.addPage([t.page.w * MM, PH * MM]);
  const flip = forPrint && state.flip && t.flip !== false;
  const flipOutline = forPrint && t.flipOutline;

  const frame = t.frame ? (await doc.embedPdf(await fetchBytes(t.frame)))[0] : null;
  const logo = t.logo ? (await doc.embedPdf(await fetchBytes(state.cfg.logoFile)))[0] : null;
  let text = null;
  if (state.src.bytes && state.crop) {
    const td = await textDoc();
    const c = state.crop;
    text = await doc.embedPage(td.getPage(state.src.pageIndex), { left: c.x0, bottom: c.y0, right: c.x1, top: c.y1 });
  }

  // draw an embedded page into a box (mm, top-left origin), optionally mirrored
  const place = (emb, xmm, ymm, wmm, hmm, mirror) => {
    const x = xmm * MM, y = (PH - ymm - hmm) * MM, w = wmm * MM, h = hmm * MM;
    if (mirror) page.drawPage(emb, { x: x + w, y, xScale: -w / emb.width, yScale: h / emb.height });
    else page.drawPage(emb, { x, y, xScale: w / emb.width, yScale: h / emb.height });
  };

  for (const [cx, cy] of t.positions) {
    if (frame) place(frame, cx, cy, t.cell.w, t.cell.h, flipOutline);
    if (!forPrint && t.guide) drawGuide(page, t, cx, cy, PH, false);
    if (text) {
      const b = t.textBox;
      const cw = text.width / MM, ch = text.height / MM; // mm
      const s = Math.min(b.w / cw, b.h / ch) * state.scale;
      const w = cw * s, h = ch * s;
      const midX = cx + b.x + b.w / 2 + state.dx;
      const midY = cy + b.y + b.h / 2 + state.dy;
      place(text, midX - w / 2, midY - h / 2, w, h, flip);
    }
    if (logo) place(logo, cx + t.logo.x, cy + t.logo.y, t.logo.w, t.logo.h, flip);
  }
  return doc.save();
}

// cyan Illustrator-like guide (preview only, never in the print PDF)
function drawGuide(page, t, cx, cy, PH) {
  const g = t.guide;
  const color = rgb(0, 0.82, 1);
  if (g.type === 'circle') {
    page.drawEllipse({ x: (cx + t.cell.w / 2) * MM, y: (PH - cy - t.cell.h / 2) * MM, xScale: (t.cell.w / 2) * MM, yScale: (t.cell.h / 2) * MM, borderColor: color, borderWidth: 0.6 });
  } else if (g.type === 'rect') {
    page.drawRectangle({ x: cx * MM, y: (PH - cy - t.cell.h) * MM, width: t.cell.w * MM, height: t.cell.h * MM, borderColor: color, borderWidth: 0.6 });
  } else if (g.type === 'svg') {
    // g.d = SVG path in mm, origin = cell top-left
    page.drawSvgPath(g.d, { x: cx * MM, y: (PH - cy) * MM, scale: MM, borderColor: color, borderWidth: 0.6 / MM });
  }
}

// ---------- preview ----------
let renderTasks = [];
let previewBusy = false, previewAgain = false;

async function renderPreview() {
  if (!state.tpl) return;
  if (previewBusy) { previewAgain = true; return; }
  previewBusy = true;
  try {
    const bytes = await buildSheet({ forPrint: false });
    const pdf = await pdfjsLib.getDocument({ data: bytes }).promise;
    const page = await pdf.getPage(1);
    renderTasks.forEach((r) => r.cancel());
    renderTasks = [];
    const t = state.tpl;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);

    // close-up of the first design (3 mm margin)
    const [px, py] = t.positions[0];
    const m = 3;
    const cellCanvas = $('cellCanvas');
    const cssW = cellCanvas.clientWidth || 340;
    const scale = (cssW * dpr) / ((t.cell.w + 2 * m) * MM);
    cellCanvas.width = Math.round((t.cell.w + 2 * m) * MM * scale);
    cellCanvas.height = Math.round((t.cell.h + 2 * m) * MM * scale);
    const vp = page.getViewport({ scale, offsetX: -(px - m) * MM * scale, offsetY: -(py - m) * MM * scale });
    const t1 = page.render({ canvasContext: cellCanvas.getContext('2d'), viewport: vp });
    renderTasks.push(t1);

    // whole sheet
    const sheet = $('sheetCanvas');
    const sw = (sheet.clientWidth || cssW) * dpr;
    const vp2 = page.getViewport({ scale: sw / (t.page.w * MM) });
    sheet.width = Math.round(vp2.width);
    sheet.height = Math.round(vp2.height);
    const t2 = page.render({ canvasContext: sheet.getContext('2d'), viewport: vp2 });
    renderTasks.push(t2);
    await Promise.allSettled([t1.promise, t2.promise]);
  } catch (e) {
    if (e?.name !== 'RenderingCancelledException') { console.error(e); status('حصلت مشكلة في المعاينة: ' + e.message); }
  } finally {
    previewBusy = false;
    if (previewAgain) { previewAgain = false; renderPreview(); }
  }
}
const schedulePreview = debounce(renderPreview, 120);

// ---------- source PDF + crop box ----------
async function loadSource(file) {
  status('');
  const bytes = new Uint8Array(await file.arrayBuffer());
  let pdf;
  try {
    pdf = await pdfjsLib.getDocument({ data: bytes.slice() }).promise;
  } catch (e) {
    alert('الملف ده مش PDF سليم.');
    return;
  }
  state.src = { bytes, pdf, name: file.name + file.size, pageIndex: 0, view: null, canvasScale: 1 };
  state.textCache = { key: null, doc: null };
  $('fileName').textContent = file.name;
  const sel = $('pageNum');
  sel.innerHTML = '';
  for (let i = 1; i <= pdf.numPages; i++) sel.add(new Option(String(i), String(i - 1)));
  $('pageSel').hidden = pdf.numPages < 2;
  ['cropCard', 'adjustCard', 'previewCard', 'exportCard'].forEach((id) => ($(id).hidden = false));
  await showSourcePage(0);
}

async function showSourcePage(i) {
  state.src.pageIndex = i;
  state.textCache = { key: null, doc: null };
  const page = await state.src.pdf.getPage(i + 1);
  const canvas = $('srcCanvas');
  const base = page.getViewport({ scale: 1 });
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const target = Math.min(1600, ($('cropWrap').clientWidth || 340) * dpr);
  const scale = target / base.width;
  const vp = page.getViewport({ scale });
  canvas.width = Math.round(vp.width);
  canvas.height = Math.round(vp.height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  state.src.view = page.view; // [x0,y0,x1,y1] PDF points
  state.src.canvasScale = scale;
  autoCrop();
}

// auto-crop: bounding box of all dark pixels
function autoCrop() {
  const c = $('srcCanvas');
  const { width: W, height: H } = c;
  const d = c.getContext('2d').getImageData(0, 0, W, H).data;
  let x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4;
    if (d[i] + d[i + 1] + d[i + 2] < 600) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < 0) { fullCrop(); return; }
  const pad = 4;
  setCropFromPx(Math.max(0, x0 - pad), Math.max(0, y0 - pad), Math.min(W, x1 + pad), Math.min(H, y1 + pad));
}

function fullCrop() {
  const v = state.src.view;
  state.crop = { x0: v[0], y0: v[1], x1: v[2], y1: v[3] };
  drawCropBox();
  schedulePreview();
}

function setCropFromPx(px0, py0, px1, py1) {
  const s = state.src.canvasScale, v = state.src.view;
  state.crop = { x0: v[0] + px0 / s, x1: v[0] + px1 / s, y1: v[3] - py0 / s, y0: v[3] - py1 / s };
  drawCropBox();
  schedulePreview();
}

function drawCropBox() {
  const v = state.src.view, c = state.crop, box = $('cropBox');
  const W = v[2] - v[0], H = v[3] - v[1];
  box.style.left = ((c.x0 - v[0]) / W) * 100 + '%';
  box.style.width = ((c.x1 - c.x0) / W) * 100 + '%';
  box.style.top = ((v[3] - c.y1) / H) * 100 + '%';
  box.style.height = ((c.y1 - c.y0) / H) * 100 + '%';
}

function initCropDrag() {
  const box = $('cropBox');
  let drag = null;
  box.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const rect = $('srcCanvas').getBoundingClientRect();
    const v = state.src.view;
    drag = { mode: e.target.dataset.h || 'move', sx: e.clientX, sy: e.clientY, c: { ...state.crop }, k: (v[2] - v[0]) / rect.width };
    try { box.setPointerCapture(e.pointerId); } catch { /* synthetic events in tests */ }
  });
  box.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const v = state.src.view, min = 8;
    const dx = (e.clientX - drag.sx) * drag.k, dy = -(e.clientY - drag.sy) * drag.k; // PDF y goes up
    const c = { ...drag.c };
    if (drag.mode === 'move') {
      const w = c.x1 - c.x0, h = c.y1 - c.y0;
      c.x0 = Math.min(Math.max(v[0], c.x0 + dx), v[2] - w); c.x1 = c.x0 + w;
      c.y0 = Math.min(Math.max(v[1], c.y0 + dy), v[3] - h); c.y1 = c.y0 + h;
    } else {
      if (drag.mode.includes('w')) c.x0 = Math.min(Math.max(v[0], c.x0 + dx), c.x1 - min);
      if (drag.mode.includes('e')) c.x1 = Math.max(Math.min(v[2], c.x1 + dx), c.x0 + min);
      if (drag.mode.includes('n')) c.y1 = Math.max(Math.min(v[3], c.y1 + dy), c.y0 + min);
      if (drag.mode.includes('s')) c.y0 = Math.min(Math.max(v[1], c.y0 + dy), c.y1 - min);
    }
    state.crop = c;
    drawCropBox();
    schedulePreview();
  });
  const end = () => { drag = null; };
  box.addEventListener('pointerup', end);
  box.addEventListener('pointercancel', end);
}

// ---------- UI wiring ----------
function buildColorChips() {
  const wrap = $('colors');
  wrap.innerHTML = '';
  const select = (btn, color) => {
    wrap.querySelectorAll('.chip').forEach((b) => b.setAttribute('aria-pressed', 'false'));
    btn.setAttribute('aria-pressed', 'true');
    state.color = color;
    schedulePreview();
  };
  state.cfg.colors.forEach((c, i) => {
    const b = document.createElement('button');
    b.className = 'chip';
    b.type = 'button';
    b.innerHTML = `<span class="dot" style="background:${c.hex}"></span>${c.name}`;
    b.onclick = () => select(b, c);
    wrap.appendChild(b);
    if (i === 0) { b.setAttribute('aria-pressed', 'true'); state.color = c; }
  });
  // any other colour
  const b = document.createElement('label');
  b.className = 'chip';
  b.innerHTML = `<input type="color" value="#7a3cff" aria-label="لون تاني"> لون تاني`;
  const inp = b.querySelector('input');
  inp.addEventListener('input', () => select(b, { name: 'custom', hex: inp.value }));
  wrap.appendChild(b);
}

function setTemplate(id) {
  state.tpl = state.cfg.templates.find((t) => t.id === id);
  const t = state.tpl;
  $('templateInfo').textContent = `${t.positions.length} في الشيت · المقاس ${t.cell.w} × ${t.cell.h} مم`;
  schedulePreview();
}

function bindSlider(id, valId, fmt, apply) {
  const el = $(id);
  const upd = () => { $(valId).textContent = fmt(+el.value); apply(+el.value); schedulePreview(); };
  el.addEventListener('input', upd);
  upd();
}

async function init() {
  try {
    state.cfg = await (await fetch('templates.json')).json();
  } catch (e) {
    document.body.innerHTML = '<p style="padding:20px">لازم الصفحة تتفتح من سيرفر (مش file://). اقرا docs/how-to-use.md</p>';
    return;
  }
  const sel = $('template');
  state.cfg.templates.forEach((t) => sel.add(new Option(t.name, t.id)));
  sel.addEventListener('change', () => setTemplate(sel.value));
  setTemplate(state.cfg.templates[0].id);
  buildColorChips();

  $('file').addEventListener('change', (e) => e.target.files[0] && loadSource(e.target.files[0]));
  $('pageNum').addEventListener('change', (e) => showSourcePage(+e.target.value));
  $('autoCrop').addEventListener('click', autoCrop);
  $('fullCrop').addEventListener('click', fullCrop);
  initCropDrag();

  bindSlider('scale', 'scaleVal', (v) => v + '%', (v) => (state.scale = v / 100));
  // the page is RTL, so a range slider's right end is its MIN value: invert so "knob right = text right"
  const mmFmt = (v) => (v === 0 ? '0' : (-v > 0 ? '+' : '') + -v + ' مم');
  bindSlider('dx', 'dxVal', mmFmt, (v) => (state.dx = -v));
  bindSlider('dy', 'dyVal', mmFmt, (v) => (state.dy = -v));
  $('resetAdj').addEventListener('click', () => {
    ['scale', 'dx', 'dy'].forEach((id) => { const el = $(id); el.value = id === 'scale' ? 100 : 0; el.dispatchEvent(new Event('input')); });
  });
  $('flip').addEventListener('change', (e) => (state.flip = e.target.checked));

  $('dlPrint').addEventListener('click', async () => {
    try {
      status('بيتعمل ملف الطباعة…');
      const bytes = await buildSheet({ forPrint: true });
      download(bytes, `lamer-${state.tpl.id}-print.pdf`, 'application/pdf');
      status('✅ ملف الطباعة اتعمل' + (state.flip ? ' (مقلوب)' : ''));
    } catch (e) { console.error(e); status('مشكلة: ' + e.message); }
  });

  const previewPng = async () => {
    const bytes = await buildSheet({ forPrint: false });
    const pdf = await pdfjsLib.getDocument({ data: bytes }).promise;
    const page = await pdf.getPage(1);
    const vp = page.getViewport({ scale: 150 / 72 }); // 150 dpi
    const c = document.createElement('canvas');
    c.width = Math.round(vp.width); c.height = Math.round(vp.height);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    return new Promise((res) => c.toBlob(res, 'image/png'));
  };
  $('dlPreview').addEventListener('click', async () => {
    try {
      status('بتتعمل الصورة…');
      const blob = await previewPng();
      download(new Uint8Array(await blob.arrayBuffer()), `lamer-${state.tpl.id}-preview.png`, 'image/png');
      status('✅ الصورة اتعملت');
    } catch (e) { console.error(e); status('مشكلة: ' + e.message); }
  });
  if (navigator.canShare) {
    $('share').hidden = false;
    $('share').addEventListener('click', async () => {
      try {
        const blob = await previewPng();
        const f = new File([blob], `lamer-${state.tpl.id}.png`, { type: 'image/png' });
        if (navigator.canShare({ files: [f] })) await navigator.share({ files: [f], title: 'la mer' });
        else status('المشاركة مش مدعومة هنا، استخدم زرار الصورة.');
      } catch (e) { if (e.name !== 'AbortError') status('مشكلة: ' + e.message); }
    });
  }
  window.addEventListener('resize', debounce(() => { if (state.src.pdf) drawCropBox(); renderPreview(); }, 250));
}

init();
