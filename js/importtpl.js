// Import an Illustrator or VectorCraft (phone app) PDF as a template, in the browser.
// Illustrator saves its own data inside the PDF (AIPrivateData). From it we read:
//  - cyan guides (paths made into guides)  -> beads / bars (cells)
//  - printed frames (art around each design) -> frame assets
//  - the la mer logo -> logo position
// Same logic as tools/ai-extract/make-assets.mjs (used for the built-in templates).
import { uid, putBlob } from './store.js?v=20261223-1650';
import { rememberBytes } from './pdfutil.js?v=20261223-1650';

const { PDFDocument, PDFName, PDFDict, PDFRawStream, decodePDFRawStream } = window.PDFLib;
const MM = 72 / 25.4;
const r2 = (v) => Math.round(v * 100) / 100;
const mm = (v) => Math.round((v / MM) * 100) / 100;
const latin1 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 8192) s += String.fromCharCode.apply(null, u8.subarray(i, i + 8192)); return s; };

// ---------------------------------------------------------------- read the Illustrator data
function aiTextFromDoc(d) {
  // Illustrator keeps: /Private << /AIMetaData .. /AIPDFPrivateData1 .. N >>  (older files: AIPrivateData1..N)
  let priv = null, prefix = null;
  for (const [, obj] of d.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFDict)) continue;
    if (obj.get(PDFName.of('AIPDFPrivateData1'))) { priv = obj; prefix = 'AIPDFPrivateData'; break; }
    if (obj.get(PDFName.of('AIPrivateData1'))) { priv = obj; prefix = 'AIPrivateData'; break; }
  }
  if (!priv) return null;
  const read = (ref) => { const s = ref && d.context.lookup(ref); return s instanceof PDFRawStream ? latin1(decodePDFRawStream(s).decode()) : ''; };
  const parts = [read(priv.get(PDFName.of('AIMetaData')))];
  for (let i = 1; ; i++) {
    const ref = priv.get(PDFName.of(prefix + i));
    if (!ref) break;
    parts.push(read(ref));
  }
  const all = parts.join('');
  const k = all.indexOf('%!PS-Adobe');
  return k < 0 ? null : all.slice(k);
}

function parseAI(txt) {
  const lines = txt.split(/\r\n|\r|\n/); const paths = []; let cur = null;
  let compound = 0, cid = 0, evenodd = false, inLayer = false, fill = 'none', stroke = 'none', sw = 1, inText = false;
  const hdr = {}; for (const l of lines.slice(0, 60)) { const m = l.match(/^%(%?\w+):\s*(.*)$/); if (m) hdr[m[1]] = m[2]; }
  for (const raw of lines) {
    const l = raw.trim();
    if (l.startsWith('%AI5_BeginLayer')) { inLayer = true; continue; }
    if (l.startsWith('%AI5_EndLayer')) { inLayer = false; continue; }
    if (!l || l[0] === '%') continue;
    const tk = l.split(/\s+/); const op = tk[tk.length - 1]; const a = tk.slice(0, -1);
    if (l === '*u') { compound++; if (compound === 1) cid++; continue; }
    if (l === '*U') { compound = Math.max(0, compound - 1); continue; }
    if (op === 'XR' && a.length === 1) { evenodd = a[0] === '1'; continue; }
    if (op === 'To') { inText = true; continue; } if (op === 'TO') { inText = false; continue; }
    if (inText) continue;
    if (op === 'k' && a.length === 4) { fill = 'cmyk(' + a.join(',') + ')'; continue; }
    if (op === 'K' && a.length === 4) { stroke = 'cmyk(' + a.join(',') + ')'; continue; }
    if (op === 'Xa' && a.length === 3) { fill = 'rgb(' + a.join(',') + ')'; continue; }
    if (op === 'XA' && a.length === 3) { stroke = 'rgb(' + a.join(',') + ')'; continue; }
    if ((op === 'x' || op === 'X') && a.length >= 6) { const c = 'cmyk(' + a.slice(0, 4).join(',') + ')'; if (op === 'x') fill = c; else stroke = c; continue; }
    if (op === 'g' && a.length === 1) { fill = 'gray(' + a[0] + ')'; continue; }
    if (op === 'G' && a.length === 1) { stroke = 'gray(' + a[0] + ')'; continue; }
    if (op === 'w' && a.length === 1) { sw = +a[0]; continue; }
    if (op === 'w' && tk.includes('j')) { sw = +tk[tk.indexOf('w') - 1]; continue; }
    if (op === 'XR') { const i = tk.indexOf('w'); if (i > 0) sw = +tk[i - 1]; continue; }
    const pt = (x, y) => cur.pts.push([+x, +y]);
    if (op === 'm' && a.length === 2) { if (!cur) cur = { pts: [], d: [] }; pt(a[0], a[1]); cur.d.push(['M', +a[0], +a[1]]); continue; }
    if (/^[lL]$/.test(op) && a.length === 2) { if (cur) { pt(a[0], a[1]); cur.d.push(['L', +a[0], +a[1]]); } continue; }
    if (/^[cC]$/.test(op) && a.length === 6) { if (cur) { pt(a[0], a[1]); pt(a[2], a[3]); pt(a[4], a[5]); cur.d.push(['C', ...a.map(Number)]); } continue; }
    if (/^[vVyY]$/.test(op) && a.length === 4) {
      if (cur) { const last = cur.pts[cur.pts.length - 1]; pt(a[0], a[1]); pt(a[2], a[3]);
        cur.d.push(/[vV]/.test(op) ? ['C', last[0], last[1], +a[0], +a[1], +a[2], +a[3]] : ['C', +a[0], +a[1], +a[2], +a[3], +a[2], +a[3]]); }
      continue;
    }
    if (/^[sSfFbBnN]$/.test(op) || (op === '*' && /^\(\w\)$/.test(a[0] || ''))) {
      if (!cur) continue; if (!inLayer) { cur = null; continue; }
      let o = op, guide = false; if (op === '*') { o = a[0][1]; guide = true; }
      const xs = cur.pts.map((p) => p[0]), ys = cur.pts.map((p) => p[1]);
      paths.push({ guide, compound: compound ? cid : 0, evenodd, op: o, stroke: /[sSbB]/.test(o) ? stroke : null, fill: /[fFbB]/.test(o) ? fill : null, sw,
        d: cur.d, closed: /[sbfn]/.test(o), x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys), n: cur.pts.length });
      cur = null;
    }
  }
  return { hdr, paths };
}

// ---------------------------------------------------------------- read VectorCraft data
// VectorCraft keeps its own document as a JSON file attached to the PDF; guides are paths with
// "guide": true. Convert it to the same path list that parseAI gives (y up, points).
function vectorCraftDoc(d) {
  for (const [, o] of d.context.enumerateIndirectObjects()) {
    if (!(o instanceof PDFRawStream) || o.dict.get(PDFName.of('Type'))?.toString() !== '/EmbeddedFile') continue;
    try {
      const j = JSON.parse(new TextDecoder().decode(decodePDFRawStream(o).decode()));
      if (j.format === 'vectorcraft' && j.document) return j.document;
    } catch { /* another kind of attachment */ }
  }
  return null;
}
function parseVectorCraft(vc) {
  const paths = []; let cid = 0;
  const color = (paint) => {
    const c = paint?.type === 'solid' && paint.color;
    if (!c) return null;
    if (c.model === 'cmyk') return `cmyk(${[c.c, c.m, c.y, c.k].join(',')})`;
    if (c.model === 'rgb') return `rgb(${[c.r, c.g, c.b].join(',')})`;
    return null;
  };
  const paintOf = (o) => {
    const items = o.appearance?.items || [];
    const st = items.find((i) => i.kind === 'stroke' && color(i.paint));
    return { fill: color(items.find((i) => i.kind === 'fill')?.paint), stroke: st ? color(st.paint) : null, sw: st?.width || 1 };
  };
  const addPath = (o, compound, inherited) => {
    let { fill, stroke, sw } = paintOf(o);
    if (!fill && !stroke && inherited) ({ fill, stroke, sw } = inherited);
    const subs = o.kind.path.subpaths.filter((s) => s.anchors.length > 1);
    const c = compound || (subs.length > 1 ? ++cid : 0);
    for (const s of subs) {
      const P = (q) => [q[0], -q[1]];
      const pts = [P(s.anchors[0].p)], d = [['M', ...pts[0]]];
      const n = s.anchors.length;
      for (let i = 1; i < n + (s.closed ? 1 : 0); i++) {
        const a = s.anchors[i - 1], b = s.anchors[i % n], e = P(b.p);
        if (!a.out && !b.in) { if (i < n) { pts.push(e); d.push(['L', ...e]); } continue; } // closing line: 'h' draws it
        // like Illustrator, a missing handle is not counted as a point (findLogo looks at the count)
        if (a.out) pts.push(P(a.out)); if (b.in) pts.push(P(b.in)); pts.push(e);
        d.push(['C', ...P(a.out || a.p), ...P(b.in || b.p), ...e]);
      }
      const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
      paths.push({ guide: !!o.kind.guide, compound: c, evenodd: false, op: fill ? (stroke ? 'b' : 'f') : stroke ? 's' : 'n', fill, stroke, sw,
        d, closed: !!s.closed, x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys), n: pts.length });
    }
  };
  const walk = (o, compound, inherited) => {
    if (!o?.kind || o.hidden === true || o.visible === false) return;
    if (o.kind.path) addPath(o, compound, inherited);
    const isC = o.kind.type === 'compound';
    for (const c of o.kind.children || []) walk(c, isC ? compound || cidFor(o) : compound, isC ? paintOf(o) : inherited);
  };
  const ids = new Map();
  const cidFor = (o) => { if (!ids.has(o)) ids.set(o, ++cid); return ids.get(o); };
  for (const l of vc.layers || []) walk(l, 0, null);
  return { paths, boards: (vc.artboards || []).map(({ rect: r }) => [r.x0, -r.y1, r.x1, -r.y0]) };
}

function artboards(t, hdr) {
  const re = /%_(-?[\d.]+) (-?[\d.]+) \/RealPointRelToROrigin/g; const pts = []; let m;
  while ((m = re.exec(t))) pts.push([+m[1], +m[2]]);
  const abs = []; for (let i = 0; i + 1 < pts.length; i += 2) { const [a, b] = [pts[i], pts[i + 1]]; abs.push([Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])]); }
  const ok = abs.filter((r) => r[2] - r[0] > 100 && r[3] - r[1] > 100);
  return ok.length ? ok : [(hdr.AI3_Cropmarks || '0 0 595.28 841.89').split(' ').map(Number)];
}

function colorOps(c, stroke) {
  if (!c) return '';
  let m = c.match(/cmyk\(([^)]*)\)/); if (m) return m[1].split(',').map((v) => +(+v).toFixed(4)).join(' ') + (stroke ? ' K' : ' k');
  m = c.match(/gray\(([^)]*)\)/); if (m) return `${+m[1]} ${stroke ? 'G' : 'g'}`;
  m = c.match(/rgb\(([^)]*)\)/); if (m) return m[1].split(',').join(' ') + (stroke ? ' RG' : ' rg');
  return '';
}
function toContent(paths, ox, oy) {
  const out = [];
  const seg = (d) => d.map((s) => { const p = s.slice(1).map((v, i) => r2(i % 2 === 0 ? v - ox : v - oy)); return `${p.join(' ')} ${s[0] === 'M' ? 'm' : s[0] === 'L' ? 'l' : 'c'}`; }).join('\n');
  const groups = [];
  for (const p of paths) { const l = groups[groups.length - 1]; if (p.compound && l && l.c === p.compound) l.items.push(p); else groups.push({ c: p.compound, items: [p] }); }
  for (const g of groups) {
    const p0 = g.items[g.items.length - 1];
    const fill = g.items.find((p) => p.fill)?.fill, stroke = g.items.find((p) => p.stroke)?.stroke;
    if (!fill && !stroke) continue;
    out.push('q');
    if (fill) out.push(colorOps(fill, false));
    if (stroke) out.push(colorOps(stroke, true), `${p0.sw || 1} w`);
    out.push(g.items.map((p) => seg(p.d) + (p.closed ? '\nh' : '')).join('\n'));
    const eo = g.c || p0.evenodd;
    out.push(fill && stroke ? (eo ? 'B*' : 'B') : fill ? (eo ? 'f*' : 'f') : 'S');
    out.push('Q');
  }
  return out.join('\n');
}
async function assetPdf(paths, [x0, y0, x1, y1]) {
  const d = await PDFDocument.create();
  const page = d.addPage([x1 - x0, y1 - y0]);
  page.node.set(PDFName.of('Contents'), d.context.register(d.context.flateStream(toContent(paths, x0, y0))));
  return d.save();
}
function findLogo(paths) {
  const cres = paths.find((p) => !p.guide && p.n === 34 && Math.abs((p.x1 - p.x0) / (p.y1 - p.y0) - 0.81) < 0.06);
  if (!cres) return null;
  const s = (cres.y1 - cres.y0) / (4.92 * MM);
  const w = 8.69 * s * MM, h = 7.42 * s * MM, cx = (cres.x0 + cres.x1) / 2, pad = 1.5 * s * MM;
  const box = [cx - w / 2 - pad, cres.y1 - h - pad, cx + w / 2 + pad, cres.y1 + 1];
  const items = paths.filter((p) => !p.guide && (p.x1 - p.x0) < 6 * s * MM && p.x0 >= box[0] && p.x1 <= box[2] && p.y0 >= box[1] && p.y1 <= box[3]);
  return { items, bb: [Math.min(...items.map((p) => p.x0)), Math.min(...items.map((p) => p.y0)), Math.max(...items.map((p) => p.x1)), Math.max(...items.map((p) => p.y1))] };
}
function clusters(ps) {
  const tol = 1 * MM;
  let comps = ps.map((p) => ({ x0: p.x0, x1: p.x1, y0: p.y0, y1: p.y1, items: [p] }));
  let merged = true;
  while (merged) {
    merged = false;
    outer: for (let i = 0; i < comps.length; i++) for (let j = i + 1; j < comps.length; j++) {
      const a = comps[i], b = comps[j];
      if (a.x0 - tol <= b.x1 && b.x0 - tol <= a.x1 && a.y0 - tol <= b.y1 && b.y0 - tol <= a.y1) {
        Object.assign(a, { x0: Math.min(a.x0, b.x0), x1: Math.max(a.x1, b.x1), y0: Math.min(a.y0, b.y0), y1: Math.max(a.y1, b.y1) });
        a.items.push(...b.items); comps.splice(j, 1); merged = true; break outer;
      }
    }
  }
  return comps.filter((c) => c.x1 - c.x0 > 8 * MM && c.y1 - c.y0 > 8 * MM);
}
function guideSvg(p, c) {
  const P = (x, y) => `${mm(x - c.x0)} ${mm(c.y1 - y)}`;
  return p.d.map((s) => (s[0] === 'M' ? `M${P(s[1], s[2])}` : s[0] === 'L' ? `L${P(s[1], s[2])}` : `C${P(s[1], s[2])} ${P(s[3], s[4])} ${P(s[5], s[6])}`)).join(' ') + (p.closed ? ' Z' : '');
}

// ---------------------------------------------------------------- build a template
export async function importTemplate(bytes, name) {
  const d = await PDFDocument.load(bytes, { ignoreEncryption: true });
  const t = aiTextFromDoc(d);
  const pages = [];
  const saveAsset = async (b) => { const id = 'tpl-' + uid(); await putBlob(id, b); rememberBytes('blob:' + id, b); return 'blob:' + id; };

  const vc = t ? null : vectorCraftDoc(d);

  if (!t && !vc) {
    // not an Illustrator / VectorCraft file: the whole page becomes the background, no beads
    const out = await PDFDocument.create();
    const [p] = await out.copyPages(d, [0]);
    out.addPage(p);
    const src = await saveAsset(await out.save());
    const { width, height } = d.getPage(0).getSize();
    const w = r2(width / MM), h = r2(height / MM);
    pages.push({ w, h, designs: { A: { w, h, frame: src, textBox: { x: w * 0.2, y: h * 0.2, w: w * 0.6, h: h * 0.6 } } }, positions: [[0, 0, 'A']], items: [] });
    return { id: 'u-' + uid(), name, user: true, flip: true, pages, note: 'no-ai' };
  }

  let paths, boards;
  if (vc) ({ paths, boards } = parseVectorCraft(vc));
  else { const ai = parseAI(t); paths = ai.paths; boards = artboards(t, ai.hdr); }
  for (const ab of boards) {
    const inAB = (p) => p.x0 >= ab[0] - 1 && p.x1 <= ab[2] + 1 && p.y0 >= ab[1] - 1 && p.y1 <= ab[3] + 1;
    const W = ab[2] - ab[0], H = ab[3] - ab[1];
    const on = paths.filter((p) => inAB(p) && !(p.guide && ((p.x1 - p.x0) < 1 || (p.y1 - p.y0) < 1)) && p.op !== 'n' && !((p.x1 - p.x0) > W * 0.95 && (p.y1 - p.y0) > H * 0.95));
    const guides = on.filter((p) => p.guide && p.x1 - p.x0 > 8 * MM);
    let cells;
    if (guides.length) {
      cells = guides.map((g) => ({ x0: g.x0, x1: g.x1, y0: g.y0, y1: g.y1, guide: g,
        items: on.filter((p) => !p.guide && p.x0 >= g.x0 - 1 && p.x1 <= g.x1 + 1 && p.y0 >= g.y0 - 1 && p.y1 <= g.y1 + 1) }));
    } else cells = clusters(on.filter((p) => !p.guide));
    if (!cells.length) continue;
    cells.sort((a, b) => b.y1 - a.y1 || a.x0 - b.x0);
    const designs = {}, positions = [];
    for (const c of cells) {
      const w = mm(c.x1 - c.x0), h = mm(c.y1 - c.y0);
      const lg = findLogo(c.items);
      const art = c.guide ? [] : c.items.filter((p) => !(lg && lg.items.includes(p)));
      const sig = `${Math.round(w)}x${Math.round(h)}:${art.length}`;
      let key = Object.keys(designs).find((k) => designs[k]._sig === sig);
      if (!key) {
        key = String.fromCharCode(65 + Object.keys(designs).length);
        const ds = { _sig: sig, w, h, textBox: { x: r2(w * 0.18), y: r2(h * 0.18), w: r2(w * 0.64), h: r2(h * 0.56) } };
        if (art.length) ds.frame = await saveAsset(await assetPdf(art, [c.x0, c.y0, c.x1, c.y1]));
        if (c.guide) ds.guide = guideSvg(c.guide, c);
        if (lg) ds.logo = { x: mm(lg.bb[0] - c.x0), y: mm(c.y1 - lg.bb[3]), w: mm(lg.bb[2] - lg.bb[0]), h: mm(lg.bb[3] - lg.bb[1]) };
        designs[key] = ds;
      }
      positions.push([mm(c.x0 - ab[0]), mm(ab[3] - c.y1), key]);
    }
    Object.values(designs).forEach((x) => delete x._sig);
    pages.push({ w: mm(W), h: mm(H), designs, positions, items: [] });
  }
  if (!pages.length) throw new Error('مش لاقي أشكال أو guides في الملف ده.');
  return { id: 'u-' + uid(), name, user: true, flip: true, pages };
}
