// The sheet editor: canvas with the A4 page(s), objects (calligraphy PDF, English text, icons,
// logo, images), ACTION -> REPEAT into every bead/bar, and one-tap "flip all" for printing.
// All sizes are in mm, page origin = top-left.
import { MM, loadBytes, rememberBytes, rasterPdf, inkBox, pdfjsDoc, textToPdfContent, contentToPdfBytes,
  exportPdf, parseSvgPath, hexToRgb, rgbToCmyk } from './pdfutil.js';
import { uid, putBlob, saveProject } from './store.js';
import { fillIcons } from './icons.js';

const $ = (id) => document.getElementById(id);
const r2 = (v) => Math.round(v * 100) / 100;
const GUIDE_COLOR = '#00c8ff';

let CFG = null; // templates.json + library.json
let doc = null; // current project
let pageIdx = 0;
let sel = new Set(); // selected item ids
let multi = false;
let showGuides = true;
let onHome = null;

const view = { scale: 2, ox: 0, oy: 0 }; // css px per mm, page origin offset (css px)
let canvas, ctx, dpr = 1;

// ================================================================ document helpers
const page = () => doc.pages[pageIdx];
const firstCell = (pg) => cellsOf(pg).slice().sort((a, b) => (Math.round(a.y) - Math.round(b.y)) || (b.x - a.x))[0];
const cellsOf = (pg) => pg.positions.map(([x, y, k], i) => { const d = pg.designs[k]; return { i, x, y, k, d, cx: x + d.w / 2, cy: y + d.h / 2 }; });
const itemById = (id) => page().items.find((it) => it.id === id);
const mirrorOn = (pg) => doc.mirror && pg.flip !== false;

function mirrorPath(d, w) {
  return parseSvgPath(d).map((c) => c[0] === 'Z' ? 'Z' : c[0] + c.slice(1).map((v, i) => (i % 2 === 0 ? r2(w - v) : v)).join(' ')).join(' ');
}
function cellClip(pg, cell, mirrored) {
  const g = cell.d.guide;
  const d = g ? (mirrored && pg.flipOutline ? mirrorPath(g, cell.d.w) : g) : `M0 0 L${cell.d.w} 0 L${cell.d.w} ${cell.d.h} L0 ${cell.d.h} Z`;
  return { d, ox: cell.x, oy: cell.y };
}
function nearestCell(pg, x, y) {
  let best = null, bd = Infinity;
  for (const c of cellsOf(pg)) { const dd = (c.cx - x) ** 2 + (c.cy - y) ** 2; if (dd < bd) { bd = dd; best = c; } }
  return best;
}

// every place an item is drawn (repeated items: once per cell)
export function instancesOf(pg, it, mirror) {
  const out = [];
  const cells = cellsOf(pg);
  if (it.repeat) {
    for (const c of cells) {
      if (it.repeatKey && c.k !== it.repeatKey) continue;
      out.push({ item: it, cx: c.cx + (mirror ? -it.cx : it.cx), cy: c.cy + it.cy, rot: mirror ? -(it.rot || 0) : it.rot || 0,
        flipH: mirror ? !it.flipH : !!it.flipH, flipV: !!it.flipV, cell: c, clip: it.kind === 'image' ? cellClip(pg, c, mirror) : null });
    }
  } else {
    const c = it.kind === 'image' ? cells[it.cell || 0] : nearestCell(pg, it.cx, it.cy);
    const cx = mirror && c ? 2 * c.cx - it.cx : it.cx;
    out.push({ item: it, cx, cy: it.cy, rot: mirror ? -(it.rot || 0) : it.rot || 0, flipH: mirror ? !it.flipH : !!it.flipH, flipV: !!it.flipV,
      cell: c, clip: it.kind === 'image' && c ? cellClip(pg, c, mirror) : null });
  }
  return out;
}

// ---------------- undo / redo (snapshots of the pages)
let hist = [], histIdx = -1, previewSeen = false, exported = false;
const snap = () => JSON.stringify({ pages: doc.pages, mirror: !!doc.mirror });
function resetHistory() { hist = [snap()]; histIdx = 0; }
function pushHistory() {
  const sn = snap();
  if (hist[histIdx] === sn) return;
  hist = hist.slice(0, histIdx + 1); hist.push(sn);
  if (hist.length > 60) hist.shift();
  histIdx = hist.length - 1;
}
function restore(i) {
  histIdx = i;
  const o = JSON.parse(hist[i]);
  doc.pages = o.pages; doc.mirror = o.mirror;
  pageIdx = Math.min(pageIdx, doc.pages.length - 1);
  sel.clear();
  renderPageTabs();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => saveProject(doc).catch(console.error), 600);
  draw(); updatePanel();
}
const undo = () => histIdx > 0 && restore(histIdx - 1);
const redo = () => histIdx < hist.length - 1 && restore(histIdx + 1);

let saveTimer = null;
function changed() {
  pushHistory();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => saveProject(doc).catch(console.error), 600);
  draw();
  updatePanel();
}

// ================================================================ new items
function placeInFirstCell(it) {
  const pg = page();
  const c = firstCell(pg);
  const tb = c.d.textBox || { x: c.d.w * 0.2, y: c.d.h * 0.2, w: c.d.w * 0.6, h: c.d.h * 0.6 };
  it.w = r2(Math.min(tb.w, tb.h / it.aspect) * 0.9);
  it.cx = r2(c.x + tb.x + tb.w / 2);
  it.cy = r2(c.y + tb.y + tb.h / 2);
}
// zoom so one bead / bar fills most of the screen (used when something new is added)
function zoomToCell(c) {
  const st = $('stage');
  const W = st.clientWidth, H = st.clientHeight;
  view.scale = Math.min(60, Math.min((W * 0.8) / c.d.w, (H * 0.75) / c.d.h));
  view.ox = W / 2 - c.cx * view.scale;
  view.oy = H / 2 - c.cy * view.scale;
  draw(); zoomLabel();
}
function addItem(it, place = true) {
  it.id = uid();
  it.rot = it.rot || 0;
  if (place) placeInFirstCell(it);
  if (it.kind === 'image') page().items.unshift(it); // photos go behind text / logo
  else page().items.push(it);
  sel = new Set([it.id]);
  const c0 = it.kind === 'image' ? cellsOf(page())[it.cell || 0] : nearestCell(page(), it.cx, it.cy);
  if (c0 && cellsOf(page()).length > 1) zoomToCell(c0);
  changed();
}

async function pdfAspect(src, pageIndex = 0, crop = null) {
  if (crop) return (crop.y1 - crop.y0) / (crop.x1 - crop.x0);
  const d = await pdfjsDoc(src);
  const v = (await d.getPage(pageIndex + 1)).view;
  return (v[3] - v[1]) / (v[2] - v[0]);
}

export async function addLogo() {
  const src = CFG.logoFile;
  addItem({ kind: 'logo', name: 'لوجو la mer', src, aspect: await pdfAspect(src) });
}
async function addLibraryItem(li) {
  addItem({ kind: 'icon', name: 'أيقونة / عبارة', src: li.file, aspect: li.h / li.w });
}

// calligraphy PDF: pick file, then choose the phrase with the crop box
let cropState = null;
async function startCalligraphy(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const id = uid();
  await putBlob(id, bytes);
  const src = 'blob:' + id;
  rememberBytes(src, bytes);
  let d;
  try { d = await pdfjsDoc(src); } catch { alert('الملف ده مش PDF سليم.'); return; }
  cropState = { src, name: file.name.replace(/\.pdf$/i, ''), pageIndex: 0, pages: d.numPages };
  openSheet('sheetCrop');
  await showCropPage(0);
}
async function showCropPage(i) {
  cropState.pageIndex = i;
  const d = await pdfjsDoc(cropState.src);
  const p = await d.getPage(i + 1);
  const v = p.view;
  const wrap = $('cropWrap');
  const cv = $('cropCanvas');
  const scale = Math.min(1600, (wrap.clientWidth || 340) * 2) / (v[2] - v[0]);
  const vp = p.getViewport({ scale });
  cv.width = Math.round(vp.width); cv.height = Math.round(vp.height);
  const g = cv.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, cv.width, cv.height);
  await p.render({ canvasContext: g, viewport: vp }).promise;
  cropState.view = v;
  cropState.crop = await inkBox(cropState.src, i);
  const sel2 = $('cropPage');
  sel2.innerHTML = '';
  for (let k = 0; k < cropState.pages; k++) sel2.add(new Option('صفحة ' + (k + 1), k));
  sel2.value = i;
  $('cropPageRow').hidden = cropState.pages < 2;
  drawCropBox();
}
function drawCropBox() {
  const v = cropState.view, c = cropState.crop, box = $('cropBox');
  const W = v[2] - v[0], H = v[3] - v[1];
  Object.assign(box.style, { left: ((c.x0 - v[0]) / W) * 100 + '%', width: ((c.x1 - c.x0) / W) * 100 + '%',
    top: ((v[3] - c.y1) / H) * 100 + '%', height: ((c.y1 - c.y0) / H) * 100 + '%' });
}
function initCropDrag() {
  const box = $('cropBox');
  let drag = null;
  box.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const rect = $('cropCanvas').getBoundingClientRect();
    const v = cropState.view;
    drag = { mode: e.target.dataset.h || 'move', sx: e.clientX, sy: e.clientY, c: { ...cropState.crop }, k: (v[2] - v[0]) / rect.width };
    try { box.setPointerCapture(e.pointerId); } catch { /* tests */ }
  });
  box.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const v = cropState.view, min = 6;
    const dx = (e.clientX - drag.sx) * drag.k, dy = -(e.clientY - drag.sy) * drag.k;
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
    cropState.crop = c;
    drawCropBox();
  });
  const end = () => (drag = null);
  box.addEventListener('pointerup', end);
  box.addEventListener('pointercancel', end);
  $('cropAuto').onclick = async () => { cropState.crop = await inkBox(cropState.src, cropState.pageIndex); drawCropBox(); };
  $('cropAll').onclick = () => { const v = cropState.view; cropState.crop = { x0: v[0], y0: v[1], x1: v[2], y1: v[3] }; drawCropBox(); };
  $('cropPage').onchange = (e) => showCropPage(+e.target.value);
  $('cropAdd').onclick = () => {
    const c = cropState.crop;
    addItem({ kind: 'pdf', name: cropState.name, src: cropState.src, page: cropState.pageIndex, crop: { ...c }, aspect: (c.y1 - c.y0) / (c.x1 - c.x0) });
    closeSheets();
  };
}

// English text
const fonts = {};
async function getFont(name) {
  if (fonts[name]) return fonts[name];
  const f = CFG.fonts.find((x) => x.name === name);
  if (!f) throw new Error('الخط مش موجود');
  return (fonts[name] = window.opentype.parse((await loadBytes(f.file)).buffer.slice(0)));
}
let editingTextId = null;
function openTextSheet(it) {
  editingTextId = it ? it.id : null;
  $('enText').value = it ? it.text : '';
  if (it) $('enFont').value = it.font;
  $('enAdd').textContent = it ? '✔️ عدّل الكتابة' : '➕ ضيف الكتابة';
  updateFontPreview();
  openSheet('sheetText');
}
function updateFontPreview() {
  const v = $('enFont').value;
  $('fontPreview').style.fontFamily = `"${v}", cursive`;
  $('fontPreview').textContent = $('enText').value.split('\n')[0] || 'Baby';
}
async function applyText() {
  const text = $('enText').value;
  if (!text.trim()) { alert('اكتب الكلام الأول.'); return; }
  const fontName = $('enFont').value;
  const r = textToPdfContent(await getFont(fontName), text);
  if (!r) { alert('الخط ده مفيهوش الحروف دي.'); return; }
  const bytes = await contentToPdfBytes(r);
  const id = uid();
  await putBlob(id, bytes);
  const src = 'blob:' + id;
  rememberBytes(src, bytes);
  const aspect = r.H / r.W;
  const old = editingTextId && itemById(editingTextId);
  if (old) { old.src = src; old.text = text; old.font = fontName; old.name = text.split('\n')[0]; old.aspect = aspect; changed(); }
  else addItem({ kind: 'text', name: text.split('\n')[0], text, font: fontName, src, aspect });
  closeSheets();
}
function loadUserFonts() {
  let list = [];
  try { list = JSON.parse(localStorage.getItem('lamer.userFonts') || '[]'); } catch { list = []; }
  for (const f of list) {
    if (!CFG.fonts.some((x) => x.name === f.name)) CFG.fonts.push({ name: f.name, file: 'blob:font-' + f.name, user: true });
    registerUserFont(f.name).catch(() => {});
  }
}
async function registerUserFont(name) {
  const bytes = await loadBytes('blob:font-' + name);
  try { const ff = new FontFace(name, bytes.buffer.slice(0)); await ff.load(); document.fonts.add(ff); } catch { /* preview only */ }
}
async function addUserFont(file) {
  const name = file.name.replace(/\.(ttf|otf|woff)$/i, '');
  const bytes = new Uint8Array(await file.arrayBuffer());
  try { window.opentype.parse(bytes.buffer.slice(0)); } catch { alert('ملف الخط ده مش مدعوم.'); return; }
  await putBlob('font-' + name, bytes);
  rememberBytes('blob:font-' + name, bytes);
  if (!CFG.fonts.some((x) => x.name === name)) CFG.fonts.push({ name, file: 'blob:font-' + name, user: true });
  try { const list = JSON.parse(localStorage.getItem('lamer.userFonts') || '[]').filter((f) => f.name !== name); list.push({ name }); localStorage.setItem('lamer.userFonts', JSON.stringify(list)); } catch { /* ignore */ }
  await registerUserFont(name);
  fillFontSelect();
  $('enFont').value = name;
  updateFontPreview();
}
function fillFontSelect() {
  const s = $('enFont'); const v = s.value;
  s.innerHTML = '';
  for (const f of CFG.fonts) s.add(new Option((f.user ? '⭐ ' : '') + f.name, f.name));
  if (v) s.value = v;
}

// images (masked inside the bead / bar)
async function addImage(file) {
  let bytes = new Uint8Array(await file.arrayBuffer());
  const isPng = bytes[0] === 0x89 && bytes[1] === 0x50, isJpg = bytes[0] === 0xff && bytes[1] === 0xd8;
  const bmp = await createImageBitmap(new Blob([bytes]));
  if (!isPng && !isJpg) { // convert anything else (HEIC, WebP...) to JPEG
    const cv = document.createElement('canvas'); cv.width = bmp.width; cv.height = bmp.height;
    cv.getContext('2d').drawImage(bmp, 0, 0);
    bytes = new Uint8Array(await (await new Promise((r) => cv.toBlob(r, 'image/jpeg', 0.92))).arrayBuffer());
  }
  const id = uid();
  await putBlob(id, bytes);
  const src = 'blob:' + id;
  rememberBytes(src, bytes);
  const pg = page();
  const c = firstCell(pg);
  const aspect = bmp.height / bmp.width;
  const it = { kind: 'image', name: file.name, src, aspect, cell: c.i };
  coverCell(it, c);
  it.cx = r2(c.cx + (it.offX || 0)); it.cy = r2(c.cy + (it.offY || 0));
  addItem(it, false);
}
// photo fills the guide shape; on printed frames (no guide) it fits the text area instead
function coverCell(it, c) {
  if (c.d.guide) { it.w = r2(Math.max(c.d.w, c.d.h / it.aspect)); return; }
  const tb = c.d.textBox || { x: 0, y: 0, w: c.d.w, h: c.d.h };
  it.w = r2(Math.min(tb.w, tb.h / it.aspect));
  it.offX = r2(tb.x + tb.w / 2 - c.d.w / 2); it.offY = r2(tb.y + tb.h / 2 - c.d.h / 2);
}

// ================================================================ drawing
const images = new Map(); // src -> HTMLImageElement
function imageEl(src) {
  if (!images.has(src)) {
    const im = new Image();
    images.set(src, im);
    loadBytes(src).then((b) => { im.onload = () => draw(); im.src = URL.createObjectURL(new Blob([b])); });
  }
  return images.get(src);
}
const rasters = new Map(); // key -> canvas (best loaded)
const pending = new Set();
function rasterFor(src, pageIndex, crop, color, pxW) {
  const base = `${src}|${pageIndex}|${crop ? [crop.x0, crop.y0, crop.x1, crop.y1].join(',') : ''}|${color || ''}`;
  const want = Math.min(2400, Math.max(64, 2 ** Math.ceil(Math.log2(Math.max(1, pxW)))));
  const have = rasters.get(base);
  if ((!have || have.width < want * 0.9) && !pending.has(base + want)) {
    pending.add(base + want);
    rasterPdf(src, pageIndex, crop, want, color).then((cv) => {
      const cur = rasters.get(base);
      if (!cur || cur.width < cv.width) { rasters.set(base, cv); draw(); }
    }).catch(console.error).finally(() => pending.delete(base + want));
  }
  return have;
}

const pathCache = new Map();
const path2d = (d) => { if (!pathCache.has(d)) pathCache.set(d, new Path2D(d)); return pathCache.get(d); };

let drawQueued = false;
export function draw() {
  if (drawQueued || !doc) return;
  drawQueued = true;
  requestAnimationFrame(() => { drawQueued = false; drawNow(ctx, canvas.width, canvas.height, view, dpr, { selection: true, guides: showGuides, mirror: null }); });
}

function drawNow(g, cw, ch, v, k, opt) {
  const pg = page();
  const mirror = opt.mirror === null ? mirrorOn(pg) : opt.mirror && pg.flip !== false;
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.fillStyle = opt.bg || '#e9e6e1';
  g.fillRect(0, 0, cw, ch);
  const s = v.scale * k;
  const px = (x) => (v.ox + x * v.scale) * k, py = (y) => (v.oy + y * v.scale) * k;
  // page
  g.save();
  g.shadowColor = 'rgba(0,0,0,.18)'; g.shadowBlur = 12 * k;
  g.fillStyle = '#fff';
  g.fillRect(px(0), py(0), pg.w * s, pg.h * s);
  g.restore();
  const cells = cellsOf(pg);
  // frames
  for (const c of cells) {
    if (!c.d.frame) continue;
    const r = rasterFor(c.d.frame, 0, null, null, c.d.w * s);
    if (r) g.drawImage(r, px(c.x), py(c.y), c.d.w * s, c.d.h * s);
  }
  // items
  for (const it of pg.items) {
    for (const ins of instancesOf(pg, it, mirror)) {
      const w = it.w * s, h = it.w * it.aspect * s;
      g.save();
      if (ins.clip) {
        g.translate(px(ins.clip.ox), py(ins.clip.oy)); g.scale(s, s);
        g.clip(path2d(ins.clip.d));
        g.setTransform(1, 0, 0, 1, 0, 0);
      }
      g.translate(px(ins.cx), py(ins.cy));
      g.rotate(((ins.rot || 0) * Math.PI) / 180);
      g.scale(ins.flipH ? -1 : 1, ins.flipV ? -1 : 1);
      if (it.kind === 'image') {
        const im = imageEl(it.src);
        if (im.complete && im.naturalWidth) g.drawImage(im, -w / 2, -h / 2, w, h);
      } else {
        const r = rasterFor(it.src, it.page || 0, it.crop || null, it.color || null, w);
        if (r) g.drawImage(r, -w / 2, -h / 2, w, h);
      }
      g.restore();
    }
  }
  // guides (cyan, never printed)
  if (opt.guides) {
    g.save();
    g.strokeStyle = GUIDE_COLOR; g.lineWidth = 1.2 * k;
    for (const c of cells) {
      if (!c.d.guide) continue;
      g.setTransform(s, 0, 0, s, px(c.x), py(c.y));
      g.lineWidth = (1.2 * k) / s;
      g.stroke(path2d(mirror && pg.flipOutline ? mirrorPath(c.d.guide, c.d.w) : c.d.guide));
    }
    g.restore();
  }
  // selection
  if (opt.selection && sel.size) {
    g.save();
    g.strokeStyle = '#d98a1c'; g.lineWidth = 1.5 * k; g.setLineDash([5 * k, 4 * k]);
    for (const it of pg.items) {
      if (!sel.has(it.id)) continue;
      for (const ins of instancesOf(pg, it, mirror)) {
        const w = it.w * s, h = it.w * it.aspect * s;
        g.setTransform(1, 0, 0, 1, 0, 0);
        g.translate(px(ins.cx), py(ins.cy)); g.rotate(((ins.rot || 0) * Math.PI) / 180);
        g.strokeRect(-w / 2, -h / 2, w, h);
        g.setLineDash([]); g.fillStyle = '#fff';
        g.beginPath(); g.arc(w / 2, h / 2, 7 * k, 0, Math.PI * 2); g.fill(); g.stroke(); // resize handle
        g.setLineDash([5 * k, 4 * k]);
      }
    }
    g.restore();
  }
}

function resizeCanvas() {
  const wrap = $('stage');
  dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  canvas.width = Math.round(wrap.clientWidth * dpr);
  canvas.height = Math.round(wrap.clientHeight * dpr);
  draw();
}
export function fitWidth() {
  const wrap = $('stage');
  const pg = page();
  view.scale = (wrap.clientWidth - 24) / pg.w;
  view.ox = 12;
  view.oy = 12;
  draw();
  zoomLabel();
}
function zoomBy(f, cxPx, cyPx) {
  const wrap = $('stage');
  cxPx ??= wrap.clientWidth / 2; cyPx ??= wrap.clientHeight / 2;
  const mx = (cxPx - view.ox) / view.scale, my = (cyPx - view.oy) / view.scale;
  view.scale = Math.min(60, Math.max(0.5, view.scale * f));
  view.ox = cxPx - mx * view.scale; view.oy = cyPx - my * view.scale;
  draw(); zoomLabel();
}
function zoomLabel() { $('zoomVal').textContent = Math.round((view.scale / ((($('stage').clientWidth || 360) - 24) / page().w)) * 100) + '%'; }

// ================================================================ hit testing + gestures
function toMM(e) {
  const r = canvas.getBoundingClientRect();
  return { x: (e.clientX - r.left - view.ox) / view.scale, y: (e.clientY - r.top - view.oy) / view.scale, sx: e.clientX - r.left, sy: e.clientY - r.top };
}
function hit(p) {
  const pg = page(), mirror = mirrorOn(pg);
  const handleR = 12 / view.scale;
  for (let i = pg.items.length - 1; i >= 0; i--) {
    const it = pg.items[i];
    for (const ins of instancesOf(pg, it, mirror)) {
      const a = (-(ins.rot || 0) * Math.PI) / 180;
      const dx = p.x - ins.cx, dy = p.y - ins.cy;
      const lx = dx * Math.cos(a) - dy * Math.sin(a), ly = dx * Math.sin(a) + dy * Math.cos(a);
      const w = it.w, h = it.w * it.aspect;
      if (sel.has(it.id) && Math.hypot(lx - w / 2, ly - h / 2) < handleR) return { it, ins, handle: true };
      if (Math.abs(lx) <= w / 2 && Math.abs(ly) <= h / 2) return { it, ins };
    }
  }
  return null;
}
const groupOf = (it) => (it.group ? page().items.filter((x) => x.group === it.group) : [it]);

function initGestures() {
  const pts = new Map();
  let drag = null;
  canvas.addEventListener('pointerdown', (e) => {
    try { canvas.setPointerCapture(e.pointerId); } catch { /* synthetic events */ }
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2) { // pinch zoom
      const [a, b] = [...pts.values()];
      drag = { mode: 'pinch', d0: Math.hypot(a.x - b.x, a.y - b.y), s0: view.scale, ox0: view.ox, oy0: view.oy, m: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
      return;
    }
    const p = toMM(e);
    const h = hit(p);
    if (h) {
      const members = groupOf(h.it);
      if (multi) { members.forEach((m) => (sel.has(h.it.id) ? sel.delete(m.id) : sel.add(m.id))); }
      else if (!sel.has(h.it.id)) sel = new Set(members.map((m) => m.id));
      const moving = page().items.filter((x) => sel.has(x.id));
      drag = h.handle
        ? { mode: 'scale', it: h.it, ins: h.ins, start: p, w0: h.it.w, d0: Math.hypot(p.x - h.ins.cx, p.y - h.ins.cy) }
        : { mode: 'move', start: p, orig: moving.map((x) => ({ x, cx: x.cx, cy: x.cy })), mirrored: mirrorOn(page()) };
      updatePanel();
    } else {
      if (!multi) sel.clear();
      drag = { mode: 'pan', sx: e.clientX, sy: e.clientY, ox: view.ox, oy: view.oy };
      updatePanel();
    }
    draw();
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (!drag) return;
    if (drag.mode === 'pinch' && pts.size === 2) {
      const [a, b] = [...pts.values()];
      const f = Math.hypot(a.x - b.x, a.y - b.y) / drag.d0;
      const r = canvas.getBoundingClientRect();
      const mx = drag.m.x - r.left, my = drag.m.y - r.top;
      const s = Math.min(60, Math.max(0.5, drag.s0 * f));
      view.ox = mx - ((mx - drag.ox0) / drag.s0) * s; view.oy = my - ((my - drag.oy0) / drag.s0) * s; view.scale = s;
      draw(); zoomLabel();
    } else if (drag.mode === 'pan') {
      view.ox = drag.ox + e.clientX - drag.sx; view.oy = drag.oy + e.clientY - drag.sy; draw();
    } else if (drag.mode === 'move') {
      const p = toMM(e);
      const dx = p.x - drag.start.x, dy = p.y - drag.start.y;
      for (const o of drag.orig) {
        // a mirrored copy moves the other way in the data
        const sx = drag.mirrored ? -1 : 1;
        o.x.cx = r2(o.cx + dx * sx); o.x.cy = r2(o.cy + dy);
      }
      draw();
    } else if (drag.mode === 'scale') {
      const p = toMM(e);
      const d = Math.hypot(p.x - drag.ins.cx, p.y - drag.ins.cy);
      drag.it.w = r2(Math.max(1, drag.w0 * (d / drag.d0)));
      draw(); updatePanel();
    }
  });
  const end = (e) => {
    pts.delete(e.pointerId);
    if (drag && (drag.mode === 'move' || drag.mode === 'scale')) changed();
    if (pts.size < 2 && drag?.mode === 'pinch') drag = null;
    if (pts.size === 0) drag = null;
  };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
  canvas.addEventListener('wheel', (e) => { e.preventDefault(); const p = toMM(e); zoomBy(e.deltaY < 0 ? 1.1 : 0.9, p.sx, p.sy); }, { passive: false });
}

// ================================================================ actions on selection
const selected = () => page().items.filter((x) => sel.has(x.id));

function actRepeat() {
  const pg = page();
  if (!sel.size) return;
  for (const it of selected()) {
    if (it.repeat) continue;
    const c = it.kind === 'image' ? cellsOf(pg)[it.cell || 0] : nearestCell(pg, it.cx, it.cy);
    it.cx = r2(it.cx - c.cx); it.cy = r2(it.cy - c.cy);
    it.repeat = true; it.repeatKey = null;
  }
  const n = cellsOf(pg).length;
  fitWidth();
  toast(`اتكرر في ${n} ${n > 2 ? 'حباية' : 'تصميم'} ✔️ أي تعديل بيتطبق على الكل`);
  changed();
}
function actUnrepeat() {
  const pg = page();
  const c = firstCell(pg);
  for (const it of selected()) {
    if (!it.repeat) continue;
    it.cx = r2(c.cx + it.cx); it.cy = r2(c.cy + it.cy);
    it.repeat = false; it.repeatKey = null; it.cell = c.i;
  }
  changed();
}
function actScale(f) { for (const it of selected()) it.w = r2(Math.max(1, it.w * f)); changed(); }
function actRotate(d) { for (const it of selected()) it.rot = ((it.rot || 0) + d + 540) % 360 - 180; changed(); }
function actFlip(axis) { for (const it of selected()) it[axis] = !it[axis]; changed(); }
function actDelete() { page().items = page().items.filter((x) => !sel.has(x.id)); sel.clear(); changed(); }
function actDuplicate() {
  const copies = selected().map((it) => ({ ...JSON.parse(JSON.stringify(it)), id: uid(), cx: it.cx + 3, cy: it.cy + 3, group: null }));
  page().items.push(...copies);
  sel = new Set(copies.map((c) => c.id));
  changed();
}
function actOrder(front) {
  const its = page().items;
  const s = its.filter((x) => sel.has(x.id)), rest = its.filter((x) => !sel.has(x.id));
  page().items = front ? [...rest, ...s] : [...s, ...rest];
  changed();
}
function actGroup(on) { const gid = on ? uid() : null; for (const it of selected()) it.group = gid; changed(); }
function actColor(c) { for (const it of selected()) if (it.kind !== 'image') { it.color = c ? c.hex : null; it.cmyk = c ? c.cmyk || null : null; } changed(); }
function actResetCrop() {
  const pg = page();
  for (const it of selected()) if (it.kind === 'image') {
    const c = it.repeat ? firstCell(pg) : cellsOf(pg)[it.cell || 0];
    coverCell(it, c); it.rot = 0;
    if (it.repeat) { it.cx = it.offX || 0; it.cy = it.offY || 0; } else { it.cx = r2(c.cx + (it.offX || 0)); it.cy = r2(c.cy + (it.offY || 0)); }
  }
  changed();
}
function cmykOf(hex) {
  const p = CFG.colors.find((c) => c.hex.toLowerCase() === hex.toLowerCase());
  return p?.cmyk || rgbToCmyk(hexToRgb(hex));
}

// ================================================================ panels
let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2600);
}

function updateSteps() {
  const items = doc.pages.flatMap((p) => p.items).filter((x) => x.kind !== 'logo');
  const done = [items.length > 0, items.some((x) => x.repeat) || (items.length > 0 && doc.pages.every((p) => p.positions.length < 2)), previewSeen, exported];
  const now = done.indexOf(false);
  document.querySelectorAll('#steps button').forEach((b, i) => { b.classList.toggle('done', done[i]); b.classList.toggle('now', i === now); });
}

function updatePanel() {
  if (!doc) return;
  updateSteps();
  $('undoBtn').disabled = histIdx <= 0;
  $('redoBtn').disabled = histIdx >= hist.length - 1;
  $('mirrorBadge').hidden = !mirrorOn(page());
  const its = selected();
  $('toolsPanel').hidden = its.length > 0;
  $('itemPanel').hidden = its.length === 0;
  $('multiBtn').classList.toggle('on', multi);
  $('guidesBtn').classList.toggle('on', !showGuides);
  $('flipAllBtn').classList.toggle('on', !!doc?.mirror);
  $('flipAllBtn').disabled = page().flip === false;
  if (!its.length) return;
  const it = its[0];
  $('itemName').textContent = its.length > 1 ? `${its.length} عناصر` : it.name || '';
  $('itemSize').textContent = its.length > 1 ? '' : `${r2(it.w)} × ${r2(it.w * it.aspect)} مم`;
  const allRep = its.every((x) => x.repeat);
  $('repeatBtn').hidden = allRep;
  $('unrepeatBtn').hidden = !its.some((x) => x.repeat);
  $('colorBtn').hidden = its.every((x) => x.kind === 'image');
  $('editTextBtn').hidden = !(its.length === 1 && it.kind === 'text');
  $('resetCropBtn').hidden = !its.some((x) => x.kind === 'image');
  $('groupBtn').hidden = its.length < 2 || its.every((x) => x.group && x.group === its[0].group);
  $('ungroupBtn').hidden = !its.some((x) => x.group);
  $('repeatState').textContent = allRep ? '🔁 متكرر في كل الحبات' : '';
}

function renderPageTabs() {
  const bar = $('pageTabs');
  bar.innerHTML = '';
  doc.pages.forEach((pg, i) => {
    const b = document.createElement('button');
    b.textContent = 'صفحة ' + (i + 1);
    b.className = i === pageIdx ? 'on' : '';
    b.onclick = () => { pageIdx = i; sel.clear(); renderPageTabs(); fitWidth(); updatePanel(); };
    bar.appendChild(b);
  });
  const add = document.createElement('button');
  add.textContent = '＋ صفحة';
  add.onclick = () => openSheet('sheetAddPage');
  bar.appendChild(add);
}

function buildColorSheet() {
  const wrap = $('colorList');
  wrap.innerHTML = '';
  const mk = (label, hex, c) => {
    const b = document.createElement('button');
    b.className = 'chip';
    b.innerHTML = hex ? `<span class="dot" style="background:${hex}"></span>${label}` : label;
    b.onclick = () => { actColor(c); closeSheets(); };
    wrap.appendChild(b);
  };
  mk('↺ اللون الأصلي', null, null);
  for (const c of CFG.colors) mk(c.name, c.hex, c);
  const l = document.createElement('label');
  l.className = 'chip';
  l.innerHTML = '<input type="color" value="#7a3cff"> لون تاني';
  l.querySelector('input').addEventListener('change', (e) => { const hex = e.target.value; actColor({ hex, cmyk: rgbToCmyk(hexToRgb(hex)) }); closeSheets(); });
  wrap.appendChild(l);
}

function buildLibrarySheet() {
  const grid = $('libGrid');
  grid.innerHTML = '';
  for (const li of CFG.library.items) {
    const b = document.createElement('button');
    b.className = 'libItem';
    b.innerHTML = `<img src="${li.thumb}" alt="" loading="lazy">`;
    b.onclick = () => { addLibraryItem(li); closeSheets(); };
    grid.appendChild(b);
  }
}

export function openSheet(id) {
  document.querySelectorAll('.sheet').forEach((s) => (s.hidden = s.id !== id));
  $('sheetBack').hidden = false;
}
export function closeSheets() {
  document.querySelectorAll('.sheet').forEach((s) => (s.hidden = true));
  $('sheetBack').hidden = true;
}

// ================================================================ preview + export
async function showPreview() {
  const pg = page();
  const ov = $('previewOverlay');
  ov.hidden = false;
  const cv = $('previewCanvas');
  const k = Math.min(window.devicePixelRatio || 1, 3);
  const W = ov.clientWidth - 16;
  const v = { scale: W / pg.w, ox: 0, oy: 0 };
  cv.style.width = W + 'px';
  cv.style.height = pg.h * v.scale + 'px';
  cv.width = Math.round(W * k); cv.height = Math.round(pg.h * v.scale * k);
  const g = cv.getContext('2d');
  const once = () => drawNow(g, cv.width, cv.height, v, k, { selection: false, guides: true, mirror: false, bg: '#fff' });
  once();
  setTimeout(once, 500); setTimeout(once, 1500); // sharper rasters arrive later
  previewSeen = true; updatePanel();
}

// print PDF: mirrored automatically (pages with flip:false, like cards, never)
async function doExport(mirrored) {
  closeSheets();
  toast('بيتعمل ملف الطباعة…');
  try {
    const inst = doc.pages.map((pg) => pg.items.flatMap((it) => instancesOf(pg, it, mirrored && pg.flip !== false)));
    const bytes = await exportPdf(doc, inst, cmykOf);
    const blob = new Blob([bytes], { type: 'application/pdf' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `lamer-${(doc.name || 'sheet').replace(/[\\/:*?"<>|]+/g, '-')}.pdf`;
    document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
    exported = true; updatePanel();
    toast(`✅ ملف الطباعة اتعمل (${doc.pages.length} صفحة${mirrored ? ' · مقلوب' : ''})`);
  } catch (e) { console.error(e); alert('مشكلة في التصدير: ' + e.message); }
}

// ================================================================ open / wiring
export function openDoc(d, cfg, homeFn) {
  doc = d; CFG = cfg; onHome = homeFn;
  pageIdx = 0; sel.clear(); multi = false;
  $('home').hidden = true; $('editor').hidden = false;
  $('docName').textContent = doc.name;
  resetHistory(); previewSeen = false; exported = false;
  renderPageTabs();
  fillFontSelect();
  resizeCanvas();
  fitWidth();
  updatePanel();
}

export function addPageFromTemplate(tplPage) {
  const pg = JSON.parse(JSON.stringify(tplPage));
  pg.items = pg.items || [];
  doc.pages.push(pg);
  pageIdx = doc.pages.length - 1;
  sel.clear();
  renderPageTabs(); fitWidth(); changed();
}
export const currentDoc = () => doc;
export function duplicateCurrentPage() {
  const pg = JSON.parse(JSON.stringify(page()));
  pg.items.forEach((it) => (it.id = uid()));
  doc.pages.push(pg); pageIdx = doc.pages.length - 1; sel.clear();
  renderPageTabs(); fitWidth(); changed();
}
function deleteCurrentPage() {
  if (doc.pages.length < 2) { alert('لازم يفضل صفحة واحدة على الأقل.'); return; }
  if (!confirm('تمسح الصفحة دي؟')) return;
  doc.pages.splice(pageIdx, 1); pageIdx = Math.max(0, pageIdx - 1); sel.clear();
  renderPageTabs(); fitWidth(); changed();
}

export function initEditor(cfg) {
  CFG = cfg;
  window.lamerDebug = { doc: () => doc, view, page: () => page(), instancesOf, sel: () => sel };
  canvas = $('canvas'); ctx = canvas.getContext('2d');
  new ResizeObserver(() => resizeCanvas()).observe($('stage'));
  initGestures();
  initCropDrag();
  loadUserFonts();
  for (const f of CFG.fonts) if (!f.user) { const ff = new FontFace(f.name, `url(${f.file})`); ff.load().then(() => document.fonts.add(ff)).catch(() => {}); }
  buildColorSheet();
  buildLibrarySheet();
  fillIcons();

  const on = (id, fn) => $(id).addEventListener('click', fn);
  on('homeBtn', () => { saveProject(doc).finally(() => onHome && onHome()); });
  on('docName', () => { const n = prompt('اسم الشغل', doc.name); if (n) { doc.name = n; $('docName').textContent = n; changed(); } });
  on('zoomIn', () => zoomBy(1.25)); on('zoomOut', () => zoomBy(0.8)); on('zoomFit', fitWidth);
  on('previewBtn', showPreview);
  on('previewClose', () => ($('previewOverlay').hidden = true));
  on('printBtn', () => openSheet('sheetExport'));
  on('exportMirrored', () => doExport(true));
  on('exportPlain', () => doExport(false));
  on('undoBtn', undo); on('redoBtn', redo);
  on('moreToolsBtn', () => openSheet('sheetMoreTools'));
  on('moreItemBtn', () => openSheet('sheetMoreItem'));
  on('pageAddBtn', () => openSheet('sheetAddPage'));
  document.querySelectorAll('#steps button').forEach((b) => b.addEventListener('click', () => {
    const st = +b.dataset.step;
    if (st === 1) toast('اختار تحت: عربي أو English أو أيقونات أو صورة');
    else if (st === 2) {
      const it = page().items.find((x) => x.kind !== 'logo' && !x.repeat);
      if (it) { sel = new Set([it.id]); draw(); updatePanel(); toast('ظبط العنصر في أول حباية، وبعدين «كرّر في الكل»'); }
      else toast(page().items.some((x) => x.kind !== 'logo') ? 'كله متكرر ✔️' : 'ضيف كتابة الأول');
    } else if (st === 3) showPreview();
    else openSheet('sheetExport');
  }));
  on('sheetBack', closeSheets);
  document.querySelectorAll('.sheetClose').forEach((b) => b.addEventListener('click', closeSheets));

  // tools
  on('addCalliBtn', () => $('calliFile').click());
  $('calliFile').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) startCalligraphy(f).catch((er) => alert(er.message)); });
  on('addTextBtn', () => openTextSheet(null));
  on('addIconBtn', () => openSheet('sheetLib'));
  on('addLogoBtn', () => { closeSheets(); addLogo(); });
  on('addImageBtn', () => $('imageFile').click());
  $('imageFile').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) addImage(f).catch((er) => alert('مشكلة في الصورة: ' + er.message)); });
  on('multiBtn', () => { closeSheets(); multi = !multi; updatePanel(); toast(multi ? 'دوس على العناصر اللي عايز تختارها' : 'التحديد المتعدد اتقفل'); });
  on('guidesBtn', () => { closeSheets(); showGuides = !showGuides; updatePanel(); draw(); });
  on('flipAllBtn', () => { closeSheets(); doc.mirror = !doc.mirror; toast(doc.mirror ? 'ده شكل الطباعة (مقلوب). ملف الـ PDF بيتقلب لوحده.' : 'رجعت للعرض العادي'); changed(); });
  on('pageDupBtn', () => { closeSheets(); duplicateCurrentPage(); });
  on('pageDelBtn', () => { closeSheets(); deleteCurrentPage(); });
  // buttons inside the "more" sheet for an item close the sheet after acting
  document.querySelectorAll('#sheetMoreItem .grid3 button').forEach((b) => b.addEventListener('click', () => { if (b.id !== 'editTextBtn') closeSheets(); }));

  // text sheet
  $('enFont').addEventListener('change', updateFontPreview);
  $('enText').addEventListener('input', updateFontPreview);
  $('fontFile').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) addUserFont(f); });
  on('enAdd', () => applyText().catch((e) => alert(e.message)));

  // item panel
  on('doneBtn', () => { sel.clear(); multi = false; updatePanel(); draw(); });
  on('repeatBtn', actRepeat); on('unrepeatBtn', actUnrepeat);
  on('smallerBtn', () => actScale(0.95)); on('biggerBtn', () => actScale(1.05));
  on('rotL', () => actRotate(-15)); on('rotR', () => actRotate(15)); on('rot0', () => { for (const it of selected()) it.rot = 0; changed(); });
  on('flipHBtn', () => actFlip('flipH')); on('flipVBtn', () => actFlip('flipV'));
  on('dupBtn', actDuplicate); on('delBtn', actDelete);
  on('frontBtn', () => actOrder(true)); on('backBtn', () => actOrder(false));
  on('groupBtn', () => actGroup(true)); on('ungroupBtn', () => actGroup(false));
  on('colorBtn', () => openSheet('sheetColor'));
  on('editTextBtn', () => openTextSheet(selected()[0]));
  on('resetCropBtn', actResetCrop);
  window.addEventListener('keydown', (e) => { if ((e.key === 'Delete' || e.key === 'Backspace') && sel.size && document.activeElement === document.body) actDelete(); });
}
