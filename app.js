// la mer – A4 sheet maker. Runs fully in the browser (no server).
// pdf.js    : shows PDFs (upload + preview)
// pdf-lib   : builds the vector A4 PDF
// opentype  : turns typed English text (signature fonts) into vector outlines
import * as pdfjsLib from './lib/pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = './lib/pdf.worker.min.mjs';
const { PDFDocument, PDFName, PDFArray, PDFRef, decodePDFRawStream, rgb } = window.PDFLib;

const MM = 72 / 25.4; // 1 mm in PDF points
const $ = (id) => document.getElementById(id);

const state = {
  cfg: null,
  prod: null, // selected product {id,name,flip,pages:[{w,h,designs,positions}]}
  assets: {}, // url -> Uint8Array
  src: { bytes: null, pdf: null, name: '', pageIndex: 0, view: null, canvasScale: 1 },
  crop: null, // {x0,y0,x1,y1} in source PDF points (y up)
  color: null, // {hex, cmyk:[c,m,y,k]}
  scale: 1,
  dx: 0,
  dy: 0,
  flip: true,
  textCache: { key: null, doc: null },
  fonts: {}, // name -> opentype.Font
};

// ---------------------------------------------------------------- helpers
const status = (msg) => ($('status').textContent = msg || '');
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const r2 = (v) => Math.round(v * 100) / 100;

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

const hexToRgb = (hex) => { const n = parseInt(hex.slice(1), 16); return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]; };
function rgbToCmyk([r, g, b]) {
  const k = 1 - Math.max(r, g, b);
  if (k >= 1) return [0, 0, 0, 1];
  return [(1 - r - k) / (1 - k), (1 - g - k) / (1 - k), (1 - b - k) / (1 - k), k];
}

// ---------------------------------------------------------------- recolour (stays vector)
const toLatin1 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 8192) s += String.fromCharCode.apply(null, u8.subarray(i, i + 8192)); return s; };
const fromLatin1 = (s) => { const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 255; return u; };

function isDark(vals) {
  let r, g, b;
  if (vals.length === 1) r = g = b = vals[0];
  else if (vals.length === 3) [r, g, b] = vals;
  else if (vals.length === 4) { const [c, m, y, k] = vals; r = (1 - c) * (1 - k); g = (1 - m) * (1 - k); b = (1 - y) * (1 - k); }
  else return false;
  return 0.3 * r + 0.59 * g + 0.11 * b < 0.6; // white / light parts stay as they are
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
    return (keep ? keep + ' ' : '') + colorOp + (op === op.toUpperCase() ? ' K' : ' k') + ' ';
  });
}

async function textDoc() {
  const c = state.color;
  const isBlack = !c || c.hex === '#000000';
  const key = `${state.src.name}|${state.src.pageIndex}|${isBlack ? 'orig' : c.hex}`;
  if (state.textCache.key === key) return state.textCache.doc;
  const d = await PDFDocument.load(state.src.bytes, { ignoreEncryption: true });
  if (!isBlack) {
    const colorOp = (c.cmyk || rgbToCmyk(hexToRgb(c.hex))).map((v) => +v.toFixed(4)).join(' ');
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

// ---------------------------------------------------------------- build the sheet(s)
// Same code for the print PDF and the preview.  Print: mirrored (each design mirrored inside
// its own box, frame stays), no cyan guides.  Preview: as the customer sees it + cyan guides.
async function buildSheet({ forPrint }) {
  const prod = state.prod;
  const doc = await PDFDocument.create();
  doc.setTitle(`la mer – ${prod.name}`);
  doc.setCreator('la mer sheet maker');
  const mirror = forPrint && state.flip && prod.flip !== false;

  const embCache = {};
  const emb = async (url) => (embCache[url] ||= (await doc.embedPdf(await fetchBytes(url)))[0]);
  let text = null;
  if (state.src.bytes && state.crop) {
    const td = await textDoc();
    const c = state.crop;
    text = await doc.embedPage(td.getPage(state.src.pageIndex), { left: c.x0, bottom: c.y0, right: c.x1, top: c.y1 });
  }

  for (const pg of prod.pages) {
    const PH = pg.h;
    const page = doc.addPage([pg.w * MM, PH * MM]);
    // draw an embedded page into a box (mm, top-left origin), optionally mirrored
    const place = (e, xmm, ymm, wmm, hmm, flip) => {
      const x = xmm * MM, y = (PH - ymm - hmm) * MM, w = wmm * MM, h = hmm * MM;
      if (flip) page.drawPage(e, { x: x + w, y, xScale: -w / e.width, yScale: h / e.height });
      else page.drawPage(e, { x, y, xScale: w / e.width, yScale: h / e.height });
    };
    for (const [px, py, key] of pg.positions) {
      const d = pg.designs[key];
      // x inside the design, mirrored when printing
      const mx = (x, w) => (mirror ? d.w - x - w : x);
      if (d.frame) place(await emb(d.frame), px, py, d.w, d.h, false);
      if (!forPrint && d.guide) {
        page.drawSvgPath(d.guide, { x: px * MM, y: (PH - py) * MM, scale: MM, borderColor: rgb(0, 0.82, 1), borderWidth: 0.6 / MM });
      }
      if (text && d.textBox) {
        const b = d.textBox;
        const cw = text.width / MM, ch = text.height / MM;
        const s = Math.min(b.w / cw, b.h / ch) * state.scale;
        const w = cw * s, h = ch * s;
        const midX = mx(b.x, b.w) + b.w / 2 + (mirror ? -state.dx : state.dx);
        const midY = b.y + b.h / 2 + state.dy;
        place(text, px + midX - w / 2, py + midY - h / 2, w, h, mirror);
      }
      if (d.logo) place(await emb(state.cfg.logoFile), px + mx(d.logo.x, d.logo.w), py + d.logo.y, d.logo.w, d.logo.h, mirror);
    }
  }
  return doc.save();
}

// ---------------------------------------------------------------- preview
let previewBusy = false, previewAgain = false, renderTasks = [];

function canvasesFor(containerId, n, cls) {
  const box = $(containerId);
  while (box.children.length > n * 2) box.lastChild.remove();
  const out = [];
  for (let i = 0; i < n; i++) {
    let label = box.children[i * 2], cv = box.children[i * 2 + 1];
    if (!cv) {
      label = document.createElement('p'); label.className = 'pageLabel'; box.appendChild(label);
      cv = document.createElement('canvas'); cv.className = 'preview ' + cls; box.appendChild(cv);
    }
    label.textContent = n > 1 ? `صفحة ${i + 1}` : '';
    out.push(cv);
  }
  return out;
}

async function renderPreview() {
  if (!state.prod) return;
  if (previewBusy) { previewAgain = true; return; }
  previewBusy = true;
  try {
    const bytes = await buildSheet({ forPrint: false });
    const pdf = await pdfjsLib.getDocument({ data: bytes }).promise;
    renderTasks.forEach((r) => r.cancel());
    renderTasks = [];
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const pages = state.prod.pages;
    const cellCvs = canvasesFor('cells', pages.length, '');
    const sheetCvs = canvasesFor('sheets', pages.length, 'sheet');
    const jobs = [];
    for (let i = 0; i < pages.length; i++) {
      const pg = pages[i];
      const page = await pdf.getPage(i + 1);
      // close-up of the first design on this page (3 mm margin)
      const [px, py, key] = pg.positions[0];
      const d = pg.designs[key];
      const m = 3, cv = cellCvs[i];
      const cssW = Math.min(cv.clientWidth || $('previewCard').clientWidth - 30, 600);
      const scale = (cssW * dpr) / ((d.w + 2 * m) * MM);
      cv.width = Math.round((d.w + 2 * m) * MM * scale);
      cv.height = Math.round((d.h + 2 * m) * MM * scale);
      const t1 = page.render({ canvasContext: cv.getContext('2d'), viewport: page.getViewport({ scale, offsetX: -(px - m) * MM * scale, offsetY: -(py - m) * MM * scale }) });
      // whole sheet
      const sv = sheetCvs[i];
      const vp2 = page.getViewport({ scale: ((sv.clientWidth || cssW) * dpr) / (pg.w * MM) });
      sv.width = Math.round(vp2.width); sv.height = Math.round(vp2.height);
      const t2 = page.render({ canvasContext: sv.getContext('2d'), viewport: vp2 });
      renderTasks.push(t1, t2); jobs.push(t1.promise, t2.promise);
    }
    await Promise.allSettled(jobs);
  } catch (e) {
    if (e?.name !== 'RenderingCancelledException') { console.error(e); status('مشكلة في المعاينة: ' + e.message); }
  } finally {
    previewBusy = false;
    if (previewAgain) { previewAgain = false; renderPreview(); }
  }
}
const schedulePreview = debounce(renderPreview, 120);

function showWorkCards(withCrop) {
  $('cropCard').hidden = !withCrop;
  ['adjustCard', 'previewCard', 'exportCard'].forEach((id) => ($(id).hidden = false));
}

// ---------------------------------------------------------------- Arabic: uploaded PDF + crop box
async function loadSource(file) {
  status('');
  const bytes = new Uint8Array(await file.arrayBuffer());
  let pdf;
  try { pdf = await pdfjsLib.getDocument({ data: bytes.slice() }).promise; }
  catch { alert('الملف ده مش PDF سليم.'); return; }
  state.src = { bytes, pdf, name: file.name + file.size, pageIndex: 0, view: null, canvasScale: 1 };
  state.textCache = { key: null, doc: null };
  $('fileName').textContent = file.name;
  const sel = $('pageNum');
  sel.innerHTML = '';
  for (let i = 1; i <= pdf.numPages; i++) sel.add(new Option(String(i), String(i - 1)));
  $('pageSel').hidden = pdf.numPages < 2;
  showWorkCards(true);
  await showSourcePage(0);
}

async function showSourcePage(i) {
  state.src.pageIndex = i;
  state.textCache = { key: null, doc: null };
  const page = await state.src.pdf.getPage(i + 1);
  const canvas = $('srcCanvas');
  const base = page.getViewport({ scale: 1 });
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const scale = Math.min(1600, ($('cropWrap').clientWidth || 340) * dpr) / base.width;
  const vp = page.getViewport({ scale });
  canvas.width = Math.round(vp.width);
  canvas.height = Math.round(vp.height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  state.src.view = page.view;
  state.src.canvasScale = scale;
  autoCrop();
}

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
  if (!v || !c) return;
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

// ---------------------------------------------------------------- English: typed text -> vector PDF
const USER_FONTS_KEY = 'lamer.userFonts';

async function getFont(name) {
  if (state.fonts[name]) return state.fonts[name];
  const f = state.cfg.fonts.find((x) => x.name === name);
  const buf = (await fetchBytes(f.file)).buffer;
  return (state.fonts[name] = window.opentype.parse(buf.slice(0)));
}

async function registerCssFont(name, source) {
  try {
    const ff = new FontFace(name, source);
    await ff.load();
    document.fonts.add(ff);
  } catch { /* preview only */ }
}

// returns PDF bytes with the text as filled outlines (black), page = text size
function textToPdfBytes(font, text) {
  const size = 100;
  const lines = text.replace(/\r/g, '').split('\n').map((l) => l.trim());
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  const lineH = ((font.ascender - font.descender) / font.unitsPerEm) * size * 1.0;
  const widths = lines.map((l) => font.getAdvanceWidth(l, size));
  const maxW = Math.max(...widths, 1);
  const paths = lines.map((l, i) => font.getPath(l, (maxW - widths[i]) / 2, i * lineH + (font.ascender / font.unitsPerEm) * size, size));
  let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
  for (const p of paths) {
    const b = p.getBoundingBox();
    if (b.x1 === b.x2) continue;
    bx0 = Math.min(bx0, b.x1); by0 = Math.min(by0, b.y1); bx1 = Math.max(bx1, b.x2); by1 = Math.max(by1, b.y2);
  }
  if (!isFinite(bx0)) return null;
  const pad = 2, W = bx1 - bx0 + 2 * pad, H = by1 - by0 + 2 * pad;
  const X = (x) => r2(x - bx0 + pad), Y = (y) => r2(by1 - y + pad); // font y goes down, PDF y goes up
  const ops = ['0 g'];
  for (const p of paths) {
    let cx = 0, cy = 0;
    for (const c of p.commands) {
      if (c.type === 'M') { ops.push(`${X(c.x)} ${Y(c.y)} m`); cx = c.x; cy = c.y; }
      else if (c.type === 'L') { ops.push(`${X(c.x)} ${Y(c.y)} l`); cx = c.x; cy = c.y; }
      else if (c.type === 'C') { ops.push(`${X(c.x1)} ${Y(c.y1)} ${X(c.x2)} ${Y(c.y2)} ${X(c.x)} ${Y(c.y)} c`); cx = c.x; cy = c.y; }
      else if (c.type === 'Q') {
        const c1x = cx + (2 / 3) * (c.x1 - cx), c1y = cy + (2 / 3) * (c.y1 - cy);
        const c2x = c.x + (2 / 3) * (c.x1 - c.x), c2y = c.y + (2 / 3) * (c.y1 - c.y);
        ops.push(`${X(c1x)} ${Y(c1y)} ${X(c2x)} ${Y(c2y)} ${X(c.x)} ${Y(c.y)} c`); cx = c.x; cy = c.y;
      } else if (c.type === 'Z') ops.push('h');
    }
  }
  ops.push('f');
  return { content: ops.join('\n'), W, H };
}

async function applyEnglish() {
  const text = $('enText').value;
  if (!text.trim()) { alert('اكتب الكلام الأول.'); return; }
  const name = $('enFont').value;
  const font = name.startsWith('user:') ? state.fonts[name] : await getFont(name);
  const r = textToPdfBytes(font, text);
  if (!r) { alert('الخط ده مفيهوش الحروف دي.'); return; }
  const d = await PDFDocument.create();
  const page = d.addPage([r.W, r.H]);
  page.node.set(PDFName.of('Contents'), d.context.register(d.context.flateStream(r.content)));
  const bytes = await d.save();
  state.src = { bytes, pdf: null, name: `en|${name}|${text}`, pageIndex: 0, view: [0, 0, r.W, r.H], canvasScale: 1 };
  state.textCache = { key: null, doc: null };
  state.crop = { x0: 0, y0: 0, x1: r.W, y1: r.H };
  showWorkCards(false);
  schedulePreview();
  $('previewCard').scrollIntoView({ behavior: 'smooth' });
}

function loadUserFonts() {
  let list = [];
  try { list = JSON.parse(localStorage.getItem(USER_FONTS_KEY) || '[]'); } catch { list = []; }
  for (const f of list) addUserFont(f.name, Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0)).buffer, false);
}

function addUserFont(name, buf, save) {
  let font;
  try { font = window.opentype.parse(buf.slice(0)); } catch { alert('ملف الخط ده مش مدعوم.'); return; }
  const key = 'user:' + name;
  state.fonts[key] = font;
  registerCssFont(key, buf.slice(0));
  const sel = $('enFont');
  if (![...sel.options].some((o) => o.value === key)) sel.add(new Option('⭐ ' + name, key));
  if (save) {
    sel.value = key; updateFontPreview();
    try {
      const list = JSON.parse(localStorage.getItem(USER_FONTS_KEY) || '[]').filter((f) => f.name !== name);
      let s = ''; const u = new Uint8Array(buf); for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode.apply(null, u.subarray(i, i + 8192));
      list.push({ name, b64: btoa(s) });
      localStorage.setItem(USER_FONTS_KEY, JSON.stringify(list));
    } catch { /* storage full: the font works until the page is closed */ }
  }
}

function updateFontPreview() {
  const v = $('enFont').value;
  const p = $('fontPreview');
  p.style.fontFamily = `"${v}", cursive`;
  p.textContent = $('enText').value.split('\n')[0] || 'Happy Birthday';
}

// ---------------------------------------------------------------- products
function customProduct() {
  const w = +$('cW').value * 10, h = +$('cH').value * 10, gap = +$('cGap').value || 0;
  const count = Math.max(0, Math.floor(+$('cCount').value || 0));
  const shape = $('cShape').value, withLogo = $('cLogo').value === '1';
  const PW = 210, PH = 297, margin = 8; // default page margin (mm)
  if (!(w > 0 && h > 0)) return null;
  const cols = Math.floor((PW - 2 * margin + gap) / (w + gap));
  const rows = Math.floor((PH - 2 * margin + gap) / (h + gap));
  if (cols < 1 || rows < 1) return null;
  const n = count > 0 ? Math.min(count, cols * rows) : cols * rows;
  const usedRows = Math.ceil(n / cols), usedCols = Math.min(cols, n);
  const x0 = (PW - (usedCols * w + (usedCols - 1) * gap)) / 2;
  const y0 = (PH - (usedRows * h + (usedRows - 1) * gap)) / 2;
  const positions = [];
  for (let i = 0; i < n; i++) positions.push([r2(x0 + (i % cols) * (w + gap)), r2(y0 + Math.floor(i / cols) * (h + gap)), 'A']);
  const k = 0.5523, rx = w / 2, ry = h / 2;
  const guide = shape === 'circle'
    ? `M0 ${ry} C0 ${r2(ry - k * ry)} ${r2(rx - k * rx)} 0 ${rx} 0 C${r2(rx + k * rx)} 0 ${w} ${r2(ry - k * ry)} ${w} ${ry} C${w} ${r2(ry + k * ry)} ${r2(rx + k * rx)} ${h} ${rx} ${h} C${r2(rx - k * rx)} ${h} 0 ${r2(ry + k * ry)} 0 ${ry} Z`
    : `M0 0 L${w} 0 L${w} ${h} L0 ${h} Z`;
  const inset = shape === 'circle' ? 0.17 : 0.1;
  const tb = { x: r2(w * inset), y: r2(h * inset), w: r2(w * (1 - 2 * inset)), h: r2(h * (1 - 2 * inset)) };
  let logo = null;
  if (withLogo) {
    const lw = r2(Math.min(8.7, w * 0.18)), lh = r2((lw * 7.41) / 8.7);
    logo = { x: r2((w - lw) / 2), y: r2(h - lh - Math.max(2, h * (shape === 'circle' ? 0.06 : 0.04))), w: lw, h: lh };
    tb.h = r2(Math.min(tb.h, logo.y - 1.5 - tb.y));
  }
  return { id: 'custom', name: 'مقاس مخصص', flip: true, pages: [{ w: PW, h: PH, designs: { A: { w, h, guide, logo, textBox: tb } }, positions }] };
}

function setProduct(id) {
  $('customBox').hidden = id !== 'custom';
  const prod = id === 'custom' ? customProduct() : state.cfg.products.find((p) => p.id === id);
  if (!prod) { $('productInfo').textContent = 'المقاس ده مش بيدخل في ورقة A4.'; return; }
  state.prod = prod;
  status('');
  $('productInfo').textContent = prod.pages.map((pg) => {
    const ds = [...new Set(pg.positions.map((p) => p[2]))].map((k) => pg.designs[k]);
    return `${pg.positions.length} في الصفحة · ${ds.map((d) => `${r2(d.w)} × ${r2(d.h)} مم`).join(' / ')}`;
  }).join('  +  ');
  const noFlip = prod.flip === false;
  $('flipRow').hidden = noFlip;
  $('flipNote').hidden = !noFlip;
  schedulePreview();
}

// ---------------------------------------------------------------- UI wiring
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
  const b = document.createElement('label');
  b.className = 'chip';
  b.innerHTML = `<input type="color" value="#7a3cff" aria-label="لون تاني"> لون تاني`;
  const inp = b.querySelector('input');
  inp.addEventListener('input', () => select(b, { name: 'custom', hex: inp.value }));
  wrap.appendChild(b);
}

function bindSlider(id, valId, fmt, apply) {
  const el = $(id);
  const upd = () => { $(valId).textContent = fmt(+el.value); apply(+el.value); schedulePreview(); };
  el.addEventListener('input', upd);
  upd();
}

async function init() {
  try {
    state.cfg = await (await fetch('templates.json', { cache: 'no-cache' })).json();
  } catch {
    document.body.innerHTML = '<p style="padding:20px">لازم الصفحة تتفتح من سيرفر (مش file://). اقرا docs/how-to-use.md</p>';
    return;
  }
  // products
  const sel = $('product');
  state.cfg.products.forEach((p) => sel.add(new Option(p.name, p.id)));
  sel.add(new Option('✏️ مقاس مخصص (الشيف بيحدد المقاس)', 'custom'));
  sel.addEventListener('change', () => setProduct(sel.value));
  ['cW', 'cH', 'cGap', 'cCount', 'cShape', 'cLogo'].forEach((id) => $(id).addEventListener('input', () => setProduct('custom')));
  setProduct(state.cfg.products[0].id);
  buildColorChips();

  // text mode tabs
  const setMode = (en) => {
    $('modeAr').classList.toggle('on', !en); $('modeEn').classList.toggle('on', en);
    $('arPanel').hidden = en; $('enPanel').hidden = !en;
  };
  $('modeAr').addEventListener('click', () => setMode(false));
  $('modeEn').addEventListener('click', () => setMode(true));

  // Arabic (PDF)
  $('file').addEventListener('change', (e) => e.target.files[0] && loadSource(e.target.files[0]));
  $('pageNum').addEventListener('change', (e) => showSourcePage(+e.target.value));
  $('autoCrop').addEventListener('click', autoCrop);
  $('fullCrop').addEventListener('click', fullCrop);
  initCropDrag();

  // English (typed)
  const fsel = $('enFont');
  for (const f of state.cfg.fonts) { fsel.add(new Option(f.name, f.name)); registerCssFont(f.name, `url(${f.file})`); }
  loadUserFonts();
  fsel.addEventListener('change', updateFontPreview);
  $('enText').addEventListener('input', updateFontPreview);
  $('fontFile').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    if (f) addUserFont(f.name.replace(/\.(ttf|otf|woff)$/i, ''), await f.arrayBuffer(), true);
  });
  $('enApply').addEventListener('click', () => applyEnglish().catch((e) => { console.error(e); alert('مشكلة: ' + e.message); }));
  updateFontPreview();

  // adjust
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
      download(bytes, `lamer-${state.prod.id}-print.pdf`, 'application/pdf');
      const mirrored = state.flip && state.prod.flip !== false;
      status('✅ ملف الطباعة اتعمل' + (mirrored ? ' (مقلوب)' : '') + (state.prod.pages.length > 1 ? ` · ${state.prod.pages.length} صفحات` : ''));
    } catch (e) { console.error(e); status('مشكلة: ' + e.message); }
  });
  window.addEventListener('resize', debounce(() => { drawCropBox(); renderPreview(); }, 250));
}

init();
