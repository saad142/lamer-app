// The sheet editor: canvas with the A4 page(s), objects (calligraphy PDF, English text, icons,
// logo, images), ACTION -> REPEAT into every bead/bar, and one-tap "flip all" for printing.
// All sizes are in mm, page origin = top-left.
import { MM, loadBytes, rememberBytes, rasterPdf, inkBox, pdfjsDoc, textToPdfContent, contentToPdfBytes,
  exportPdf, parseSvgPath, hexToRgb, rgbToCmyk } from './pdfutil.js?v=20261223-1650';
import { uid, putBlob, saveProject, listProjects, getProject, deleteProject, listTemplates, saveTemplate, deleteTemplate } from './store.js?v=20261223-1650';
import { importTemplate } from './importtpl.js?v=20261223-1650';
import { fillIcons } from './icons.js?v=20261223-1650';

const $ = (id) => document.getElementById(id);
const r2 = (v) => Math.round(v * 100) / 100;
const GUIDE_COLOR = '#00c8ff';

let CFG = null; // templates.json + library.json
let doc = null; // current project
let pageIdx = 0;
let sel = new Set(); // selected item ids
let multi = false;
let showGuides = true;
let tool = null; // open tool in the rail (null = rail closed)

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
// «نقشة سلاب»: the item tiled in rows like bricks (every 2nd row shifted half a step),
// filling every bead (cut by its outline) or, on a page without beads, the whole page.
function patternAreas(pg, mirror) {
  const cells = cellsOf(pg);
  if (!cells.length) return [{ x: 0, y: 0, W: pg.w, H: pg.h, cell: null, clip: { d: `M0 0 L${pg.w} 0 L${pg.w} ${pg.h} L0 ${pg.h} Z`, ox: 0, oy: 0, page: true } }];
  return cells.map((c) => ({ x: c.x, y: c.y, W: c.d.w, H: c.d.h, cell: c, clip: cellClip(pg, c, mirror) }));
}
function patternInstances(pg, it, mirror) {
  const out = [];
  const p = it.pattern, w = it.w, h = it.w * it.aspect;
  const sx = w + p.gx, sy = h + p.gy, m = mirror ? -1 : 1;
  const rot = mirror ? -(it.rot || 0) : it.rot || 0, flipH = mirror ? !it.flipH : !!it.flipH;
  for (const a of patternAreas(pg, mirror)) {
    const cx0 = a.x + a.W / 2 + m * it.cx, cy0 = a.y + a.H / 2 + it.cy;
    const r0 = Math.floor((a.y - h - cy0) / sy), r1 = Math.ceil((a.y + a.H + h - cy0) / sy);
    for (let r = r0; r <= r1; r++) {
      const y = cy0 + r * sy, off = m * (Math.abs(r) % 2) * (sx / 2);
      const c0 = Math.floor((a.x - w - cx0 - off) / sx), c1 = Math.ceil((a.x + a.W + w - cx0 - off) / sx);
      for (let c = c0; c <= c1; c++) out.push({ item: it, cx: cx0 + off + c * sx, cy: y, rot, flipH, flipV: !!it.flipV, cell: a.cell, clip: a.clip });
    }
  }
  return out;
}

export function instancesOf(pg, it, mirror) {
  if (it.pattern) return patternInstances(pg, it, mirror);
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
  saveTimer = setTimeout(() => { if (hasContent()) saveProject(doc).catch(console.error); }, 600);
  draw();
  updatePanel();
}

// ================================================================ new items
function placeInFirstCell(it) {
  const pg = page();
  const c = firstCell(pg);
  if (!c) { // empty page (no template yet): middle of the page
    it.w = r2(Math.min(80, 60 / it.aspect)); it.cx = pg.w / 2; it.cy = pg.h / 2; return;
  }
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
  sel = new Set([it.id]); activeCell = null;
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
  openTool('en');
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
  const it = { kind: 'image', name: file.name, src, aspect, cell: c ? c.i : -1 };
  if (c) { coverCell(it, c); it.cx = r2(c.cx + (it.offX || 0)); it.cy = r2(c.cy + (it.offY || 0)); }
  else { it.w = 80; it.cx = pg.w / 2; it.cy = pg.h / 2; }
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
  const pg = opt.pg || page();
  const mirror = opt.mirror === null ? mirrorOn(pg) : opt.mirror && pg.flip !== false;
  g.setTransform(1, 0, 0, 1, 0, 0);
  if (!opt.flat) { g.fillStyle = '#232323'; g.fillRect(0, 0, cw, ch); }
  const s = v.scale * k;
  const px = (x) => (v.ox + x * v.scale) * k, py = (y) => (v.oy + y * v.scale) * k;
  // page
  g.save();
  if (!opt.flat) { g.shadowColor = 'rgba(0,0,0,.18)'; g.shadowBlur = 12 * k; }
  g.fillStyle = '#fff';
  g.fillRect(px(0), py(0), pg.w * s, pg.h * s);
  g.restore();
  g.save();
  if (opt.flat) { g.beginPath(); g.rect(px(0), py(0), pg.w * s, pg.h * s); g.clip(); } // nothing spills onto the next page
  const cells = cellsOf(pg);
  // frames
  for (const c of cells) {
    if (!c.d.frame) continue;
    const r = rasterFor(c.d.frame, 0, null, null, c.d.w * s);
    if (!r) continue;
    g.save();
    g.translate(px(c.x), py(c.y));
    if (mirror && c.d.flipFrame) { g.translate(c.d.w * s, 0); g.scale(-1, 1); } // flowers photo turns with the text
    g.drawImage(r, 0, 0, c.d.w * s, c.d.h * s);
    g.restore();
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
      if (it.pattern) {
        g.setTransform(1, 0, 0, 1, 0, 0);
        for (const a of patternAreas(pg, mirror)) g.strokeRect(px(a.x), py(a.y), a.W * s, a.H * s);
        continue;
      }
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
    drawRotHandle(g, k, px, py);
  }
  g.restore();
}

// ---------------- rotate by hand: round handle above the selected item (one bead only)
const ROT_GAP = 30; // css px between the item and the handle
let activeCell = null; // the bead that was touched last
let rotDrag = null; // while turning: { below, angle }
function rotTarget() {
  const pg = page(), its = selected().filter((x) => !x.pattern);
  if (!its.length) return null;
  const list = instancesOf(pg, its[its.length - 1], mirrorOn(pg));
  const first = firstCell(pg);
  return list.find((n) => n.cell && n.cell.i === activeCell) || list.find((n) => n.cell && first && n.cell.i === first.i) || list[0];
}
// centre of the handle and of the item edge it hangs from (mm)
function rotHandle() {
  const n = rotTarget();
  if (!n) return null;
  const a = ((n.rot || 0) * Math.PI) / 180, h = (n.item.w * n.item.aspect) / 2;
  const at = (d) => ({ x: n.cx - d * Math.sin(a), y: n.cy + d * Math.cos(a) });
  const L = h + ROT_GAP / view.scale;
  let below = false;
  if (rotDrag) below = rotDrag.below;
  else { // no room above on the screen: hang it below
    const p = at(-L), sx = view.ox + p.x * view.scale, sy = view.oy + p.y * view.scale, st = $('stage');
    below = sx < 14 || sy < 14 || sx > st.clientWidth - 14 || sy > st.clientHeight - 14;
  }
  const m = below ? 1 : -1;
  return { ins: n, below, ...at(m * L), edge: at(m * h) };
}
function drawRotHandle(g, k, px, py) {
  const hd = rotHandle();
  if (!hd) return;
  const x = px(hd.x), y = py(hd.y);
  g.save();
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.strokeStyle = '#d98a1c'; g.lineWidth = 1.5 * k;
  g.beginPath(); g.moveTo(px(hd.edge.x), py(hd.edge.y)); g.lineTo(x, y); g.stroke();
  g.fillStyle = '#d98a1c';
  g.beginPath(); g.arc(x, y, 12 * k, 0, Math.PI * 2); g.fill();
  g.strokeStyle = '#fff'; g.lineWidth = 1.8 * k; // round arrow
  g.beginPath(); g.arc(x, y, 5.5 * k, -Math.PI * 0.35, Math.PI * 1.2); g.stroke();
  const ax = x + 5.5 * k * Math.cos(-Math.PI * 0.35), ay = y + 5.5 * k * Math.sin(-Math.PI * 0.35);
  g.beginPath(); g.moveTo(ax - 4 * k, ay - 1.5 * k); g.lineTo(ax, ay); g.lineTo(ax + 0.5 * k, ay - 4.5 * k); g.stroke();
  if (rotDrag) { // the angle, next to the finger
    const t = Math.round(rotDrag.angle) + '°';
    g.font = `600 ${14 * k}px system-ui, sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle'; g.direction = 'ltr';
    const ty = y + (hd.below ? 30 : -30) * k;
    g.fillStyle = 'rgba(0,0,0,.75)'; g.fillRect(x - 24 * k, ty - 12 * k, 48 * k, 24 * k);
    g.fillStyle = '#fff'; g.fillText(t, x, ty);
  }
  g.restore();
}
const norm180 = (d) => ((((d + 180) % 360) + 360) % 360) - 180;
function startRotate(p) {
  const pg = page(), mirrored = mirrorOn(pg), hd = rotHandle();
  const its = selected().filter((x) => !x.pattern);
  const cell = hd.ins.cell ? hd.ins.cell.i : -1;
  const parts = its.map((x) => { const l = instancesOf(pg, x, mirrored); const n = l.find((q) => q.cell && q.cell.i === cell) || l[0]; return { x, sx: n.cx, sy: n.cy, cx: x.cx, cy: x.cy, rot: x.rot || 0 }; });
  // several items (Baby + name) turn together around their common centre
  const c = { x: parts.reduce((a, o) => a + o.sx, 0) / parts.length, y: parts.reduce((a, o) => a + o.sy, 0) / parts.length };
  const main = parts.find((o) => o.x.id === hd.ins.item.id);
  rotDrag = { below: hd.below, angle: hd.ins.rot || 0 };
  return { mode: 'rotate', parts, c, main, m: mirrored ? -1 : 1, a0: Math.atan2(p.y - c.y, p.x - c.x) };
}
function moveRotate(d, p) {
  let deg = ((Math.atan2(p.y - d.c.y, p.x - d.c.x) - d.a0) * 180) / Math.PI; // turn on the screen
  const shown = norm180(d.main.rot * d.m + deg);
  const near = Math.round(shown / 90) * 90;
  if (Math.abs(shown - near) < 3) deg += near - shown; // easy to get exactly straight
  const a = (deg * Math.PI) / 180;
  for (const o of d.parts) {
    const vx = o.sx - d.c.x, vy = o.sy - d.c.y;
    o.x.rot = Math.round(norm180(o.rot + d.m * deg) * 10) / 10;
    o.x.cx = r2(o.cx + d.m * (vx * Math.cos(a) - vy * Math.sin(a) - vx));
    o.x.cy = r2(o.cy + (vx * Math.sin(a) + vy * Math.cos(a) - vy));
  }
  rotDrag.angle = norm180(d.main.rot * d.m + deg);
}

let lastStageW = 0;
function resizeCanvas() {
  const wrap = $('stage');
  dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  canvas.width = Math.round(wrap.clientWidth * dpr);
  canvas.height = Math.round(wrap.clientHeight * dpr);
  // the stage width changed (phone rotated, window resized): show the whole page again
  if (doc && Math.abs(wrap.clientWidth - lastStageW) > 40) { lastStageW = wrap.clientWidth; fitWidth(); return; }
  draw();
}
// show the whole page, centred
export function fitWidth() {
  const wrap = $('stage');
  const pg = page();
  const W = wrap.clientWidth, H = wrap.clientHeight;
  view.scale = Math.min((W - 24) / pg.w, (H - 70) / pg.h);
  view.ox = (W - pg.w * view.scale) / 2;
  view.oy = Math.max(12, (H - 50 - pg.h * view.scale) / 2);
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
function zoomLabel() { const st = $('stage'); if (!$('zoomVal') || !doc) return; const fit = Math.min((st.clientWidth - 24) / page().w, (st.clientHeight - 70) / page().h); $('zoomVal').textContent = Math.round((view.scale / fit) * 100) + '%'; }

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
      if (rotDrag) { rotDrag = null; changed(); }
      const [a, b] = [...pts.values()];
      drag = { mode: 'pinch', d0: Math.hypot(a.x - b.x, a.y - b.y), s0: view.scale, ox0: view.ox, oy0: view.oy, m: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
      return;
    }
    const p = toMM(e);
    const rh = sel.size ? rotHandle() : null;
    if (rh && Math.hypot(p.x - rh.x, p.y - rh.y) < 18 / view.scale) { drag = startRotate(p); draw(); return; }
    const h = hit(p);
    if (h) {
      activeCell = h.ins.cell ? h.ins.cell.i : null;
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
    } else if (drag.mode === 'rotate') { moveRotate(drag, toMM(e)); draw(); }
  });
  const end = (e) => {
    pts.delete(e.pointerId);
    if (drag && (drag.mode === 'move' || drag.mode === 'scale' || drag.mode === 'rotate')) { rotDrag = null; changed(); }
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
  if (!sel.size) { toast('اختار العنصر الأول (من «تحديد»)'); return; }
  if (!cellsOf(pg).length) { toast('اختار قالب الأول (حبات أو بار أو مقاس مخصص)'); return; }
  for (const it of selected()) {
    if (it.repeat || it.pattern) continue;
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
function actPattern(on) {
  const its = selected();
  if (!its.length) { toast('اختار الكلمة الأول (من «تحديد»)'); return; }
  for (const it of its) {
    if (on) {
      const h = it.w * it.aspect;
      it.pattern = { gx: r2(Math.max(2, it.w * 0.35)), gy: r2(Math.max(2, h * 0.6)) };
      it.repeat = false; it.repeatKey = null; it.cx = 0; it.cy = 0;
    } else {
      delete it.pattern;
      const c = firstCell(page());
      it.cx = c ? c.cx : page().w / 2; it.cy = c ? c.cy : page().h / 2;
    }
  }
  if (on) { fitWidth(); toast(cellsOf(page()).length ? 'النقشة اتعملت جوه كل حباية' : 'النقشة ملت الصفحة'); }
  changed();
}
function actGap(axis, v) { for (const it of selected()) if (it.pattern) it.pattern[axis] = v; changed(); }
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
    if (!c) continue;
    coverCell(it, c); it.rot = 0;
    if (it.repeat) { it.cx = it.offX || 0; it.cy = it.offY || 0; } else { it.cx = r2(c.cx + (it.offX || 0)); it.cy = r2(c.cy + (it.offY || 0)); }
  }
  changed();
}
function cmykOf(hex) {
  const p = CFG.colors.find((c) => c.hex.toLowerCase() === hex.toLowerCase());
  return p?.cmyk || rgbToCmyk(hexToRgb(hex));
}

// ================================================================ preview + export
// customer preview: ALL the pages next to each other in one picture (page 1 on the left)
let previewTimer = null;
function showPreview() {
  const ov = $('previewOverlay');
  ov.hidden = false;
  let pages = doc.pages.filter((p) => p.positions.length || p.items.length); // skip empty pages
  if (!pages.length) pages = [page()];
  const n = pages.length, gap = n > 1 ? 8 : 0; // css px, the grey line between the pages
  const cv = $('previewCanvas');
  const W = ov.clientWidth - 16, H = Math.max(200, ov.clientHeight - ov.querySelector('.pvHead').offsetHeight - 24);
  const pw = Math.max(...pages.map((p) => p.w)), ph = Math.max(...pages.map((p) => p.h));
  const fit = (cols) => { const rows = Math.ceil(n / cols); return Math.min((W - gap * (cols - 1)) / (cols * pw), (H - gap * (rows - 1)) / (rows * ph)); };
  // up to 3 pages: one row. More: the grid that shows them biggest (always side by side)
  let cols = n;
  if (n > 3) for (let c = 2; c < n; c++) if (fit(c) > fit(cols)) cols = c;
  const rows = Math.ceil(n / cols), scale = fit(cols);
  const cw = cols * pw * scale + (cols - 1) * gap, ch = rows * ph * scale + (rows - 1) * gap;
  const k = Math.min(window.devicePixelRatio || 1, 3);
  cv.style.width = cw + 'px'; cv.style.height = ch + 'px';
  cv.width = Math.round(cw * k); cv.height = Math.round(ch * k);
  const g = cv.getContext('2d');
  const paint = () => {
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.fillStyle = '#777'; g.fillRect(0, 0, cv.width, cv.height);
    pages.forEach((pg, i) => {
      const v = { scale, ox: (i % cols) * (pw * scale + gap), oy: Math.floor(i / cols) * (ph * scale + gap) };
      drawNow(g, cv.width, cv.height, v, k, { pg, flat: true, selection: false, guides: true, mirror: false });
    });
  };
  // paint again until every drawing / photo has arrived
  clearTimeout(previewTimer);
  let left = 60;
  const loop = () => {
    if (ov.hidden) return;
    paint();
    const busy = pending.size || pages.some((p) => p.items.some((it) => it.kind === 'image' && !imageEl(it.src).complete));
    if (left-- > 0 && (busy || left > 57)) previewTimer = setTimeout(loop, 300);
  };
  loop();
}

// print PDF = exactly what the screen shows (flipped only after «قلب الكل»), no cyan guides
const cleanName = (n) => n.trim().replace(/\.pdf$/i, '').replace(/[\\/:*?"<>|\n]+/g, '-').trim();
function askExport() {
  if (!hasContent()) { toast('الصفحة فاضية'); return; }
  $('pdfName').value = doc.name || '';
  openSheet('sheetExport');
  $('pdfName').focus(); $('pdfName').select();
}
async function doExport(fileName) {
  const mirrored = !!doc.mirror;
  toast('بيتعمل ملف الطباعة…');
  try {
    const inst = doc.pages.map((pg) => pg.items.flatMap((it) => instancesOf(pg, it, mirrorOn(pg))));
    const bytes = await exportPdf(doc, inst, cmykOf);
    const blob = new Blob([bytes], { type: 'application/pdf' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = fileName + '.pdf'; // exactly the name the user typed
    document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
    toast(`✅ ملف الطباعة اتعمل (${doc.pages.length} صفحة${mirrored ? ' · مقلوب' : ''})`);
  } catch (e) { console.error(e); alert('مشكلة في التصدير: ' + e.message); }
}


// ================================================================ UI: top bar + right rail
const hasContent = () => doc.pages.some((p) => p.positions.length || p.items.length);
let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2600);
}
const narrow = () => window.innerWidth < 600;

// open / close a tool in the rail (tapping the open tool again closes the rail)
export function openTool(name) {
  tool = name;
  updatePanel();
}
function toggleTool(name) { openTool(tool === name ? null : name); }
// on a phone the open rail covers the page: close it after something was added
function afterAdd() { if (narrow()) openTool(null); }

function updatePanel() {
  if (!doc) return;
  const rail = $('rail');
  rail.classList.toggle('open', !!tool);
  rail.querySelectorAll('.tool[data-t]').forEach((b) => b.classList.toggle('on', b.dataset.t === tool));
  document.querySelectorAll('.pnl').forEach((p) => (p.hidden = p.id !== 'p-' + tool));
  $('undoBtn').disabled = histIdx <= 0;
  $('redoBtn').disabled = histIdx >= hist.length - 1;
  const pg = page();
  $('mirrorBadge').hidden = !mirrorOn(pg);
  $('flipState').textContent = doc.mirror ? 'الحالة: مقلوب (مرايا) — الـ PDF هيطلع مقلوب' : 'الحالة: عادي — الـ PDF هيطلع عادي';
  $('flipGo').textContent = doc.mirror ? 'رجّع عادي' : 'اقلب الكل أفقي';
  $('guidesGo').textContent = showGuides ? 'إخفاء الخط السماوي' : 'إظهار الخط السماوي';
  $('multiGo').textContent = multi ? 'اقفل التحديد المتعدد' : 'ابدأ التحديد المتعدد';
  $('emptyHint').hidden = !!(pg.positions.length || pg.items.length);
  // selected item panel
  const its = selected();
  const pat = its.find((x) => x.pattern);
  $('patNone').hidden = its.length > 0;
  $('patBox').hidden = its.length === 0;
  $('patOn').hidden = !!pat; $('patOff').hidden = !pat; $('patGaps').hidden = !pat;
  if (pat) {
    $('gx').value = pat.pattern.gx; $('gxVal').textContent = pat.pattern.gx + ' مم';
    $('gy').value = pat.pattern.gy; $('gyVal').textContent = pat.pattern.gy + ' مم';
  }
  $('patWhere').textContent = cellsOf(pg).length ? `النقشة هتتعمل جوه كل حباية (${cellsOf(pg).length}).` : 'الصفحة من غير حبات: النقشة هتملا الصفحة كلها.';
  $('selNone').hidden = its.length > 0;
  $('selBox').hidden = its.length === 0;
  $('repNone').hidden = its.length > 0;
  $('repBox').hidden = its.length === 0;
  if (its.length) {
    const it = its[0];
    $('itemName').textContent = its.length > 1 ? `${its.length} عناصر` : it.name || '';
    $('itemSize').textContent = its.length > 1 ? '' : `${r2(it.w)} × ${r2(it.w * it.aspect)} مم`;
    $('editTextBtn').hidden = !(its.length === 1 && it.kind === 'text');
    $('resetCropBtn').hidden = !its.some((x) => x.kind === 'image');
    $('groupBtn').hidden = its.length < 2 || its.every((x) => x.group && x.group === its[0].group);
    $('ungroupBtn').hidden = !its.some((x) => x.group);
    const allRep = its.every((x) => x.repeat);
    $('repeatGo').hidden = allRep;
    $('unrepeatGo').hidden = !its.some((x) => x.repeat);
    $('repState').textContent = allRep ? '✔️ متكرر في كل الحبات. أي تعديل بيتطبق على الكل.' : `هيتكرر في ${cellsOf(pg).length || 0} مكان.`;
  }
}

function renderPageTabs() {
  const bar = $('pageTabs');
  bar.innerHTML = '';
  doc.pages.forEach((pg, i) => {
    const b = document.createElement('button');
    b.className = 'tab' + (i === pageIdx ? ' on' : '');
    b.textContent = 'صفحة ' + (i + 1);
    b.onclick = () => { if (i === pageIdx) return; pageIdx = i; sel.clear(); renderPageTabs(); fitWidth(); updatePanel(); };
    bar.appendChild(b);
  });
  const add = document.createElement('button');
  add.className = 'tab'; add.textContent = '＋'; add.title = 'صفحة جديدة فاضية';
  add.onclick = () => { doc.pages.push(blankPage()); pageIdx = doc.pages.length - 1; sel.clear(); renderPageTabs(); fitWidth(); changed(); };
  bar.appendChild(add);
}

export function openSheet(id) {
  document.querySelectorAll('.sheet').forEach((s) => (s.hidden = s.id !== id));
  $('sheetBack').hidden = false;
}
export function closeSheets() {
  document.querySelectorAll('.sheet').forEach((s) => (s.hidden = true));
  $('sheetBack').hidden = true;
}

// ---------------- templates: put a product (beads / bars) on the current page
const blankPage = () => ({ w: 210, h: 297, flip: true, designs: {}, positions: [], items: [] });
function pageFromTemplate(tp, flip) {
  const pg = JSON.parse(JSON.stringify(tp));
  pg.flip = flip !== false;
  pg.items = [];
  for (const [key, d] of Object.entries(pg.designs)) {
    if (!d.logo) continue; // the template's own la mer logo, repeated like in the sample PDF
    pg.items.push({ id: uid(), kind: 'logo', name: 'لوجو la mer', src: CFG.logoFile, aspect: d.logo.h / d.logo.w, w: d.logo.w,
      cx: r2(d.logo.x + d.logo.w / 2 - d.w / 2), cy: r2(d.logo.y + d.logo.h / 2 - d.h / 2), rot: 0, repeat: true, repeatKey: key });
  }
  return pg;
}
function applyProduct(prod) {
  const cur = page();
  if (cur.items.some((x) => x.kind !== 'logo') && !confirm('الصفحة دي فيها شغل. تحط القالب الجديد مكانها؟ (الشغل اللي عليها هيتمسح)')) return;
  const pages = prod.pages.map((p) => pageFromTemplate(p, prod.flip));
  doc.pages.splice(pageIdx, 1, ...pages);
  if (/^(صفحة|شغل) /.test(doc.name) || !doc.named) { doc.name = prod.name; $('docName').textContent = doc.name; }
  sel.clear();
  renderPageTabs(); fitWidth(); changed();
  toast(pages.length > 1 ? `اتحط في ${pages.length} صفحات` : 'اتحط القالب ✔️');
  afterAdd();
}
const info = (p) => p.pages.map((pg) => {
  const ds = [...new Set(pg.positions.map((x) => x[2]))].map((k) => pg.designs[k]);
  return `${pg.positions.length} × ${ds.map((d) => `${Math.round(d.w)}×${Math.round(d.h)}`).join('/')}`;
}).join(' + ');
// One time only (Saad asked, 2026-12-23): remove the medium round bar that was imported as a plain
// background, without its outline. The built-in «بار دائري وسط (بدون زخرفة)» is the working one.
async function removeBrokenMediumBar() {
  const KEY = 'lamer.fix.mediumBar2';
  try {
    if (localStorage.getItem(KEY)) return;
    const bad = (await listTemplates()).filter((t) => t.user && t.note === 'no-ai' && /وسط/.test(t.name.normalize('NFC')));
    for (const t of bad) await deleteTemplate(t.id);
    localStorage.setItem(KEY, '1');
    if (bad.length) toast('اتمسحت نسخة البار الوسط القديمة ✔️ استخدم «بار دائري وسط (بدون زخرفة)»');
  } catch (e) { console.error(e); }
}
async function renderTemplates() {
  const list = $('tplList');
  list.innerHTML = '';
  const user = await listTemplates();
  for (const p of [...CFG.products, ...user]) {
    const row = document.createElement('div');
    row.className = 'li';
    row.innerHTML = `<button class="liMain"><b></b><small>${info(p)} مم</small></button>${p.user ? '<button class="liX" title="مسح">✕</button>' : ''}`;
    row.querySelector('b').textContent = (p.user ? '⭐ ' : '') + p.name;
    row.querySelector('.liMain').onclick = () => applyProduct(p);
    if (p.user) row.querySelector('.liX').onclick = async () => { if (confirm(`تمسح القالب «${p.name}»؟`)) { await deleteTemplate(p.id); renderTemplates(); } };
    list.appendChild(row);
  }
}

// ---------------- custom size
function customProduct() {
  const w = +$('cW').value * 10, h = +$('cH').value * 10, gap = +$('cGap').value || 0;
  const count = Math.max(0, Math.floor(+$('cCount').value || 0));
  const shape = $('cShape').value, withLogo = $('cLogo').value === '1';
  const PW = 210, PH = 297, margin = 8; // page margin (mm)
  if (!(w > 0 && h > 0)) return null;
  const cols = Math.floor((PW - 2 * margin + gap) / (w + gap)), rows = Math.floor((PH - 2 * margin + gap) / (h + gap));
  if (cols < 1 || rows < 1) return null;
  const n = count > 0 ? Math.min(count, cols * rows) : cols * rows;
  const uc = Math.min(cols, n), ur = Math.ceil(n / cols);
  const x0 = (PW - (uc * w + (uc - 1) * gap)) / 2, y0 = (PH - (ur * h + (ur - 1) * gap)) / 2;
  const positions = [];
  for (let i = 0; i < n; i++) positions.push([r2(x0 + (i % cols) * (w + gap)), r2(y0 + Math.floor(i / cols) * (h + gap)), 'A']);
  const k = 0.5523, rx = w / 2, ry = h / 2;
  const guide = shape === 'circle'
    ? `M0 ${ry} C0 ${r2(ry - k * ry)} ${r2(rx - k * rx)} 0 ${rx} 0 C${r2(rx + k * rx)} 0 ${w} ${r2(ry - k * ry)} ${w} ${ry} C${w} ${r2(ry + k * ry)} ${r2(rx + k * rx)} ${h} ${rx} ${h} C${r2(rx - k * rx)} ${h} 0 ${r2(ry + k * ry)} 0 ${ry} Z`
    : `M0 0 L${w} 0 L${w} ${h} L0 ${h} Z`;
  const ins = shape === 'circle' ? 0.17 : 0.1;
  const tb = { x: r2(w * ins), y: r2(h * ins), w: r2(w * (1 - 2 * ins)), h: r2(h * (1 - 2 * ins)) };
  let logo = null;
  if (withLogo) {
    const lw = r2(Math.min(8.7, w * 0.18)), lh = r2((lw * 7.41) / 8.7);
    logo = { x: r2((w - lw) / 2), y: r2(h - lh - Math.max(2, h * (shape === 'circle' ? 0.06 : 0.04))), w: lw, h: lh };
    tb.h = r2(Math.min(tb.h, logo.y - 1.5 - tb.y));
  }
  return { id: 'custom', name: `مقاس ${w / 10}×${h / 10} سم`, flip: true, pages: [{ w: PW, h: PH, designs: { A: { w, h, guide, logo, textBox: tb } }, positions }] };
}
function customInfo() { const p = customProduct(); $('cInfo').textContent = p ? `${p.pages[0].positions.length} في الورقة` : 'المقاس ده مش بيدخل في A4'; }

// ---------------- my files (saved projects)
async function renderFiles() {
  const list = $('fileList');
  const ps = (await listProjects()).filter((p) => p.id !== doc.id);
  list.innerHTML = ps.length ? '' : '<p class="hint">مفيش شغل تاني محفوظ.</p>';
  for (const p of ps) {
    const row = document.createElement('div');
    row.className = 'li';
    const when = new Date(p.updated).toLocaleString('ar-EG', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    row.innerHTML = `<button class="liMain"><b></b><small>${p.pages.length} صفحة · ${when}</small></button><button class="liX" title="مسح">✕</button>`;
    row.querySelector('b').textContent = p.name;
    row.querySelector('.liMain').onclick = async () => { openDoc(await getProject(p.id), CFG); };
    row.querySelector('.liX').onclick = async () => { if (confirm(`تمسح «${p.name}»؟`)) { await deleteProject(p.id); renderFiles(); } };
    list.appendChild(row);
  }
}
export function newDoc() {
  const d = new Date();
  return { id: uid(), name: `شغل ${d.getDate()}/${d.getMonth() + 1}`, mirror: false, pages: [blankPage()] };
}

function buildColorList() {
  const wrap = $('colorList');
  wrap.innerHTML = '';
  const mk = (label, hex, c) => {
    const b = document.createElement('button');
    b.className = 'sw' + (hex ? '' : ' reset');
    b.title = label;
    if (hex) b.style.background = hex; else b.textContent = '↺';
    b.onclick = () => { if (!sel.size) { toast('اختار العنصر الأول'); return; } actColor(c); };
    wrap.appendChild(b);
  };
  mk('اللون الأصلي', null, null);
  for (const c of CFG.colors) mk(c.name, c.hex, c);
  $('colorPick').addEventListener('change', (e) => { if (!sel.size) { toast('اختار العنصر الأول'); return; } const hex = e.target.value; actColor({ hex, cmyk: rgbToCmyk(hexToRgb(hex)) }); });
}
function buildLibrary() {
  const grid = $('libGrid');
  grid.innerHTML = '';
  for (const li of CFG.library.items) {
    const b = document.createElement('button');
    b.className = 'libItem';
    b.innerHTML = `<img src="${li.thumb}" alt="" loading="lazy">`;
    b.onclick = () => { addLibraryItem(li); afterAdd(); };
    grid.appendChild(b);
  }
}

// ================================================================ open / wiring
export function openDoc(d, cfg) {
  doc = d; if (cfg) CFG = cfg;
  pageIdx = 0; sel.clear(); multi = false;
  $('docName').textContent = doc.name;
  resetHistory();
  renderPageTabs();
  fillFontSelect();
  resizeCanvas();
  fitWidth();
  openTool(null);
  try { localStorage.setItem('lamer.lastDoc', doc.id); } catch { /* ignore */ }
}
export const currentDoc = () => doc;
function duplicateCurrentPage() {
  const pg = JSON.parse(JSON.stringify(page()));
  pg.items.forEach((it) => (it.id = uid()));
  doc.pages.splice(pageIdx + 1, 0, pg); pageIdx++; sel.clear();
  renderPageTabs(); fitWidth(); changed();
}
function deleteCurrentPage() {
  if (doc.pages.length < 2) { if (confirm('تفضّي الصفحة؟')) { doc.pages[0] = blankPage(); sel.clear(); renderPageTabs(); fitWidth(); changed(); } return; }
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
  buildColorList();
  buildLibrary();
  removeBrokenMediumBar().then(renderTemplates);
  fillIcons();
  $('appVer').textContent = 'نسخة التطبيق: ' + (document.documentElement.dataset.v || 'تجربة');

  const on = (id, fn) => $(id).addEventListener('click', fn);
  // rail tools
  document.querySelectorAll('#rail .tool[data-t]').forEach((b) => b.addEventListener('click', () => {
    const t = b.dataset.t;
    if (t === 'files' && tool !== 'files') renderFiles();
    toggleTool(t);
  }));
  on('railToggle', () => openTool(tool ? null : 'sel'));
  // top bar
  on('docName', () => { const n = prompt('اسم الشغل', doc.name); if (n) { doc.name = n; doc.named = true; $('docName').textContent = n; changed(); } });
  on('undoBtn', undo); on('redoBtn', redo);
  on('exportBtn', askExport);
  $('exportForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const n = cleanName($('pdfName').value);
    if (!n) { $('pdfName').focus(); return; }
    // the work gets the same name, so it is easy to find in «ملفاتي»
    if (n !== doc.name) { doc.name = n; doc.named = true; $('docName').textContent = n; changed(); }
    closeSheets();
    doExport(n);
  });
  on('zoomIn', () => zoomBy(1.25)); on('zoomOut', () => zoomBy(0.8)); on('zoomFit', fitWidth);
  on('previewClose', () => ($('previewOverlay').hidden = true));
  on('sheetBack', closeSheets);
  document.querySelectorAll('.sheetClose').forEach((b) => b.addEventListener('click', closeSheets));
  // templates + custom size + files
  on('importBtn', () => $('importFile').click());
  $('importFile').addEventListener('change', async (e) => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    const name = prompt('اسم القالب', f.name.normalize('NFC').replace(/\.pdf$/i, '')); // iPhone file names split «ئ» in two
    if (!name) return;
    try {
      toast('بيتقري…');
      const t = await importTemplate(new Uint8Array(await f.arrayBuffer()), name);
      await saveTemplate(t);
      renderTemplates();
      if (t.note === 'no-ai') alert('الملف ده مفيهوش outline نقدر نقراه (لازم يكون PDF محفوظ من Illustrator أو VectorCraft). اتضاف كخلفية بس، من غير الخط السماوي.');
      else toast(`اتضاف ✔️ ${info(t)}`);
    } catch (er) { console.error(er); alert('مقدرتش أقرا الملف: ' + er.message); }
  });
  ['cW', 'cH', 'cGap', 'cCount', 'cShape', 'cLogo'].forEach((id) => $(id).addEventListener('input', customInfo));
  customInfo();
  on('cGo', () => { const p = customProduct(); if (!p) { toast('المقاس ده مش بيدخل في A4'); return; } applyProduct(p); });
  on('newDocBtn', () => { openDoc(newDoc(), CFG); toast('صفحة جديدة فاضية'); });
  // add things
  on('arPick', () => $('calliFile').click());
  $('calliFile').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) startCalligraphy(f).then(() => afterAdd()).catch((er) => alert(er.message)); });
  on('imgPick', () => $('imageFile').click());
  $('imageFile').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) addImage(f).then(afterAdd).catch((er) => alert('مشكلة في الصورة: ' + er.message)); });
  on('logoGo', () => { addLogo().then(afterAdd); });
  $('enFont').addEventListener('change', updateFontPreview);
  $('enText').addEventListener('input', updateFontPreview);
  $('fontFile').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) addUserFont(f); });
  on('enAdd', () => applyText().then(afterAdd).catch((e) => alert(e.message)));
  // whole-page tools
  on('repeatGo', actRepeat); on('unrepeatGo', actUnrepeat);
  on('patOn', () => actPattern(true)); on('patOff', () => actPattern(false));
  // spacing sliders: live while dragging, saved once at the end
  for (const ax of ['gx', 'gy']) {
    $(ax).addEventListener('input', (e) => { const v = +e.target.value; $(ax + 'Val').textContent = v + ' مم'; for (const it of selected()) if (it.pattern) it.pattern[ax] = v; draw(); });
    $(ax).addEventListener('change', (e) => actGap(ax, +e.target.value));
  }
  on('flipGo', () => { doc.mirror = !doc.mirror; toast(doc.mirror ? 'كله اتقلب مرايا — الـ PDF هيطلع كده' : 'رجع عادي'); changed(); });
  on('guidesGo', () => { showGuides = !showGuides; updatePanel(); draw(); });
  on('multiGo', () => { multi = !multi; updatePanel(); toast(multi ? 'دوس على العناصر اللي عايزها' : 'التحديد المتعدد اتقفل'); });
  on('previewGo', () => { showPreview(); });
  on('pageDupBtn', duplicateCurrentPage); on('pageDelBtn', deleteCurrentPage);
  // selected item
  on('smallerBtn', () => actScale(0.95)); on('biggerBtn', () => actScale(1.05));
  on('rotL', () => actRotate(-15)); on('rotR', () => actRotate(15)); on('rot0', () => { for (const it of selected()) it.rot = 0; changed(); });
  on('flipHBtn', () => actFlip('flipH')); on('flipVBtn', () => actFlip('flipV'));
  on('dupBtn', actDuplicate); on('delBtn', actDelete);
  on('frontBtn', () => actOrder(true)); on('backBtn', () => actOrder(false));
  on('groupBtn', () => actGroup(true)); on('ungroupBtn', () => actGroup(false));
  on('editTextBtn', () => openTextSheet(selected()[0]));
  on('resetCropBtn', actResetCrop);
  on('deselBtn', () => { sel.clear(); multi = false; updatePanel(); draw(); });
  window.addEventListener('keydown', (e) => {
    if (document.activeElement && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) return;
    if ((e.key === 'Delete' || e.key === 'Backspace') && sel.size) actDelete();
    if ((e.metaKey || e.ctrlKey) && e.key === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
  });
}
