// PDF helpers: load sources, rasterise for the screen, recolour (vector), English text -> vector,
// and the final vector A4 export.
import * as pdfjsLib from '../lib/pdf.min.mjs';
import { getBlob } from './store.js?v=20261223-1650';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('../lib/pdf.worker.min.mjs', import.meta.url).href;
export { pdfjsLib };
const { PDFDocument, PDFName, PDFArray, PDFRef, decodePDFRawStream, pushGraphicsState, popGraphicsState,
  concatTransformationMatrix, drawObject, moveTo, lineTo, appendBezierCurve, closePath, clip, endPath } = window.PDFLib;

export const MM = 72 / 25.4;
const r2 = (v) => Math.round(v * 100) / 100;

// ---------------------------------------------------------------- bytes
const bytesCache = new Map();
// src: 'assets/x.pdf' (url in the app) or 'blob:<id>' (saved on the phone)
export async function loadBytes(src) {
  if (bytesCache.has(src)) return bytesCache.get(src);
  let b;
  if (src.startsWith('blob:')) b = await getBlob(src.slice(5));
  else { const r = await fetch(src, { cache: 'no-cache' }); if (!r.ok) throw new Error('مش لاقي ' + src); b = new Uint8Array(await r.arrayBuffer()); }
  if (!b) throw new Error('الملف مش موجود على الجهاز: ' + src);
  bytesCache.set(src, b);
  return b;
}
export const rememberBytes = (src, b) => bytesCache.set(src, b);

const pdfjsCache = new Map();
export async function pdfjsDoc(src) {
  if (!pdfjsCache.has(src)) pdfjsCache.set(src, loadBytes(src).then((b) => pdfjsLib.getDocument({ data: b.slice() }).promise));
  return pdfjsCache.get(src);
}

// ---------------------------------------------------------------- screen rasters
// returns a canvas with the PDF region rendered at ~pxWidth (transparent background)
const rasterCache = new Map();
export async function rasterPdf(src, pageIndex, crop, pxWidth, color) {
  const bucket = Math.min(2400, Math.max(64, 2 ** Math.ceil(Math.log2(pxWidth))));
  const key = `${src}|${pageIndex}|${crop ? [crop.x0, crop.y0, crop.x1, crop.y1].join(',') : ''}|${bucket}|${color || ''}`;
  if (rasterCache.has(key)) return rasterCache.get(key);
  const p = (async () => {
    const doc = await pdfjsDoc(src);
    const page = await doc.getPage(pageIndex + 1);
    const v = page.view;
    const c = crop || { x0: v[0], y0: v[1], x1: v[2], y1: v[3] };
    const scale = bucket / (c.x1 - c.x0);
    const cv = document.createElement('canvas');
    cv.width = Math.max(1, Math.round((c.x1 - c.x0) * scale));
    cv.height = Math.max(1, Math.round((c.y1 - c.y0) * scale));
    const vp = page.getViewport({ scale, offsetX: -(c.x0 - v[0]) * scale, offsetY: -(v[3] - c.y1) * scale });
    await page.render({ canvasContext: cv.getContext('2d'), viewport: vp, background: 'rgba(0,0,0,0)' }).promise;
    if (color) { // tint for the screen (export recolours the vectors)
      const g = cv.getContext('2d');
      g.globalCompositeOperation = 'source-in';
      g.fillStyle = color;
      g.fillRect(0, 0, cv.width, cv.height);
    }
    return cv;
  })();
  rasterCache.set(key, p);
  if (rasterCache.size > 300) rasterCache.delete(rasterCache.keys().next().value);
  return p;
}

// auto-crop: bounding box of ink on a page, in PDF points
export async function inkBox(src, pageIndex) {
  const doc = await pdfjsDoc(src);
  const page = await doc.getPage(pageIndex + 1);
  const v = page.view;
  const scale = 1200 / Math.max(v[2] - v[0], v[3] - v[1]);
  const vp = page.getViewport({ scale });
  const cv = document.createElement('canvas');
  cv.width = Math.round(vp.width); cv.height = Math.round(vp.height);
  const g = cv.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, cv.width, cv.height);
  await page.render({ canvasContext: g, viewport: vp }).promise;
  const d = g.getImageData(0, 0, cv.width, cv.height).data;
  let x0 = cv.width, y0 = cv.height, x1 = -1, y1 = -1;
  for (let y = 0; y < cv.height; y++) for (let x = 0; x < cv.width; x++) {
    const i = (y * cv.width + x) * 4;
    if (d[i] + d[i + 1] + d[i + 2] < 720) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < 0) return { x0: v[0], y0: v[1], x1: v[2], y1: v[3] };
  const pad = 3;
  return { x0: v[0] + Math.max(0, x0 - pad) / scale, x1: v[0] + Math.min(cv.width, x1 + pad) / scale,
    y1: v[3] - Math.max(0, y0 - pad) / scale, y0: v[3] - Math.min(cv.height, y1 + pad) / scale };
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
  return 0.3 * r + 0.59 * g + 0.11 * b < 0.97; // everything except white
}
function recolorContent(txt, colorOp) {
  const num = '[-+]?(?:\\d+\\.?\\d*|\\.\\d+)';
  const re = new RegExp(`((?:${num}\\s+){1,4})(scn|SCN|sc|SC|rg|RG|g|G|k|K)(?=[\\s\\[\\]/<>()%]|$)`, 'g');
  const need = { g: 1, G: 1, rg: 3, RG: 3, k: 4, K: 4 };
  return txt.replace(re, (m, nums, op) => {
    const all = nums.trim().split(/\s+/);
    const n = need[op] || all.length;
    if (all.length < n) return m;
    if (!isDark(all.slice(-n).map(Number))) return m;
    const keep = all.slice(0, all.length - n).join(' ');
    return (keep ? keep + ' ' : '') + colorOp + (op === op.toUpperCase() ? ' K' : ' k') + ' ';
  });
}
export const hexToRgb = (hex) => { const n = parseInt(hex.slice(1), 16); return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]; };
export function rgbToCmyk([r, g, b]) {
  const k = 1 - Math.max(r, g, b);
  if (k >= 1) return [0, 0, 0, 1];
  return [(1 - r - k) / (1 - k), (1 - g - k) / (1 - k), (1 - b - k) / (1 - k), k];
}
async function loadForEmbed(src, cmyk) {
  const d = await PDFDocument.load(await loadBytes(src), { ignoreEncryption: true });
  if (cmyk) {
    const colorOp = cmyk.map((v) => +(+v).toFixed(4)).join(' ');
    for (const page of d.getPages()) {
      const contents = page.node.get(PDFName.of('Contents'));
      if (!contents) continue;
      const refs = contents instanceof PDFArray ? contents.asArray() : [contents];
      for (const ref of refs) {
        const stream = d.context.lookup(ref);
        const ns = d.context.flateStream(fromLatin1(recolorContent(toLatin1(decodePDFRawStream(stream).decode()), colorOp)));
        if (ref instanceof PDFRef) d.context.assign(ref, ns); else page.node.set(PDFName.of('Contents'), d.context.register(ns));
      }
    }
  }
  return d;
}

// ---------------------------------------------------------------- English text -> vector PDF
export function textToPdfContent(font, text, align = 'center') {
  const size = 100;
  const lines = text.replace(/\r/g, '').split('\n').map((l) => l.trim());
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  const lineH = ((font.ascender - font.descender) / font.unitsPerEm) * size;
  const widths = lines.map((l) => font.getAdvanceWidth(l, size));
  const maxW = Math.max(...widths, 1);
  const paths = lines.map((l, i) => {
    const x = align === 'center' ? (maxW - widths[i]) / 2 : align === 'right' ? maxW - widths[i] : 0;
    return font.getPath(l, x, i * lineH + (font.ascender / font.unitsPerEm) * size, size);
  });
  let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
  for (const p of paths) { const b = p.getBoundingBox(); if (b.x1 === b.x2) continue; bx0 = Math.min(bx0, b.x1); by0 = Math.min(by0, b.y1); bx1 = Math.max(bx1, b.x2); by1 = Math.max(by1, b.y2); }
  if (!isFinite(bx0)) return null;
  const pad = 2, W = bx1 - bx0 + 2 * pad, H = by1 - by0 + 2 * pad;
  const X = (x) => r2(x - bx0 + pad), Y = (y) => r2(by1 - y + pad);
  const ops = ['0 g'];
  for (const p of paths) {
    let cx = 0, cy = 0;
    for (const c of p.commands) {
      if (c.type === 'M') { ops.push(`${X(c.x)} ${Y(c.y)} m`); cx = c.x; cy = c.y; }
      else if (c.type === 'L') { ops.push(`${X(c.x)} ${Y(c.y)} l`); cx = c.x; cy = c.y; }
      else if (c.type === 'C') { ops.push(`${X(c.x1)} ${Y(c.y1)} ${X(c.x2)} ${Y(c.y2)} ${X(c.x)} ${Y(c.y)} c`); cx = c.x; cy = c.y; }
      else if (c.type === 'Q') {
        ops.push(`${X(cx + (2 / 3) * (c.x1 - cx))} ${Y(cy + (2 / 3) * (c.y1 - cy))} ${X(c.x + (2 / 3) * (c.x1 - c.x))} ${Y(c.y + (2 / 3) * (c.y1 - c.y))} ${X(c.x)} ${Y(c.y)} c`);
        cx = c.x; cy = c.y;
      } else if (c.type === 'Z') ops.push('h');
    }
  }
  ops.push('f');
  return { content: ops.join('\n'), W, H };
}
export async function contentToPdfBytes({ content, W, H }) {
  const d = await PDFDocument.create();
  const page = d.addPage([W, H]);
  page.node.set(PDFName.of('Contents'), d.context.register(d.context.flateStream(content)));
  return d.save();
}

// ---------------------------------------------------------------- geometry
// SVG path (M L C Z, mm) -> list of commands
export function parseSvgPath(d) {
  const t = d.match(/[MLCZmlcz]|-?\d*\.?\d+(?:e-?\d+)?/g) || [];
  const out = []; let i = 0, cmd = null;
  while (i < t.length) {
    if (/[MLCZ]/i.test(t[i])) cmd = t[i++].toUpperCase();
    if (cmd === 'Z') { out.push(['Z']); cmd = null; continue; }
    const n = cmd === 'C' ? 6 : 2;
    out.push([cmd, ...t.slice(i, i + n).map(Number)]); i += n;
    if (cmd === 'M') cmd = 'L';
  }
  return out;
}

// 2x3 matrices [a,b,c,d,e,f]
export const mul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
export const T = (x, y) => [1, 0, 0, 1, x, y];
export const S = (x, y) => [x, 0, 0, y, 0, 0];
export const R = (deg) => { const a = (deg * Math.PI) / 180; return [Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), 0, 0]; };

// ---------------------------------------------------------------- export
// instances: [{item, cx, cy (mm page), flipH, clip: {d, ox, oy} | null}] per page, built by the editor
export async function exportPdf(doc, pagesInstances, colorsCmyk) {
  const out = await PDFDocument.create();
  out.setTitle(doc.name || '');
  out.setCreator('la mer sheet maker');
  const embCache = new Map();
  async function embedSrc(src, pageIndex, crop, cmyk) {
    const key = `${src}|${pageIndex}|${crop ? [crop.x0, crop.y0, crop.x1, crop.y1].join(',') : ''}|${cmyk ? cmyk.join(',') : ''}`;
    if (!embCache.has(key)) {
      embCache.set(key, (async () => {
        const d = await loadForEmbed(src, cmyk);
        const p = d.getPage(pageIndex || 0);
        return out.embedPage(p, crop ? { left: crop.x0, bottom: crop.y0, right: crop.x1, top: crop.y1 } : undefined);
      })());
    }
    return embCache.get(key);
  }
  const imgCache = new Map();
  async function embedImg(src) {
    if (!imgCache.has(src)) imgCache.set(src, (async () => {
      const b = await loadBytes(src);
      return b[0] === 0x89 && b[1] === 0x50 ? out.embedPng(b) : out.embedJpg(b);
    })());
    return imgCache.get(src);
  }

  for (let pi = 0; pi < doc.pages.length; pi++) {
    const pg = doc.pages[pi];
    const PH = pg.h;
    const page = out.addPage([pg.w * MM, PH * MM]);
    const ops = [];
    const put = (name, m) => ops.push(pushGraphicsState(), concatTransformationMatrix(...m), drawObject(name), popGraphicsState());
    // frames (not mirrored, except designs marked flipFrame, e.g. the flowers photo)
    for (const [px, py, key] of pg.positions) {
      const d = pg.designs[key];
      if (!d.frame) continue;
      const e = await embedSrc(d.frame, 0, null, null);
      const name = page.node.newXObject('F', e.ref);
      const fx = d.flipFrame && doc.mirror && pg.flip !== false, sx = (d.w * MM) / e.width;
      put(name, [fx ? -sx : sx, 0, 0, (d.h * MM) / e.height, (fx ? px + d.w : px) * MM, (PH - py - d.h) * MM]);
    }
    for (const ins of pagesInstances[pi]) {
      const it = ins.item;
      const W = it.w * MM, H = it.w * it.aspect * MM;
      // page point of the centre (PDF y up), rotation (screen clockwise = PDF clockwise -> negative)
      // canvas: T(c)·R(rot)·S(flip)  ->  PDF (y up): T(c')·R(-rot)·S(flip)
      const base = mul(mul(T(ins.cx * MM, (PH - ins.cy) * MM), R(-ins.rot)), S(ins.flipH ? -1 : 1, ins.flipV ? -1 : 1));
      const clipIt = ins.clip && !ins.clip.page;
      if (clipIt) {
        ops.push(pushGraphicsState());
        for (const c of parseSvgPath(ins.clip.d)) {
          const P = (x, y) => [(ins.clip.ox + x) * MM, (PH - ins.clip.oy - y) * MM];
          if (c[0] === 'M') ops.push(moveTo(...P(c[1], c[2])));
          else if (c[0] === 'L') ops.push(lineTo(...P(c[1], c[2])));
          else if (c[0] === 'C') ops.push(appendBezierCurve(...P(c[1], c[2]), ...P(c[3], c[4]), ...P(c[5], c[6])));
          else ops.push(closePath());
        }
        ops.push(clip(), endPath());
      }
      if (it.kind === 'image') {
        const img = await embedImg(it.src);
        const name = page.node.newXObject('I', img.ref);
        put(name, mul(base, mul(S(W, H), T(-0.5, -0.5))));
      } else {
        const cmyk = it.color ? colorsCmyk(it.color) : null;
        const e = await embedSrc(it.src, it.page || 0, it.crop || null, cmyk);
        const name = page.node.newXObject('X', e.ref);
        put(name, mul(base, mul(S(W / e.width, H / e.height), T(-e.width / 2, -e.height / 2))));
      }
      if (clipIt) ops.push(popGraphicsState());
    }
    page.pushOperators(...ops);
  }
  return out.save();
}
