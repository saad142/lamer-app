// Home screen: templates library, my projects, import a PDF template, custom size.
import { listProjects, getProject, saveProject, deleteProject, listTemplates, saveTemplate, deleteTemplate, uid } from './store.js';
import { initEditor, openDoc, addPageFromTemplate, closeSheets, openSheet } from './editor.js';
import { importTemplate } from './importtpl.js';

const $ = (id) => document.getElementById(id);
const r2 = (v) => Math.round(v * 100) / 100;
let CFG = null;

// a template page -> editor page (logos of the template become repeated items)
function pageFromTemplate(tp, flip) {
  const pg = JSON.parse(JSON.stringify(tp));
  pg.flip = flip !== false;
  pg.items = [];
  for (const [key, d] of Object.entries(pg.designs)) {
    if (!d.logo) continue;
    pg.items.push({ id: uid(), kind: 'logo', name: 'لوجو la mer', src: CFG.logoFile, aspect: d.logo.h / d.logo.w, w: d.logo.w,
      cx: r2(d.logo.x + d.logo.w / 2 - d.w / 2), cy: r2(d.logo.y + d.logo.h / 2 - d.h / 2), rot: 0, repeat: true, repeatKey: key });
  }
  return pg;
}
function newDoc(prod) {
  const d = new Date();
  return { id: uid(), name: `${prod.name} ${d.getDate()}/${d.getMonth() + 1}`, mirror: false, product: prod.id,
    pages: prod.pages.map((p) => pageFromTemplate(p, prod.flip)) };
}

function customProduct() {
  const w = +$('cW').value * 10, h = +$('cH').value * 10, gap = +$('cGap').value || 0;
  const count = Math.max(0, Math.floor(+$('cCount').value || 0));
  const shape = $('cShape').value, withLogo = $('cLogo').value === '1';
  const PW = 210, PH = 297, margin = 8; // default page margin (mm)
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

const info = (p) => p.pages.map((pg) => {
  const ds = [...new Set(pg.positions.map((x) => x[2]))].map((k) => pg.designs[k]);
  return `${pg.positions.length} × ${ds.map((d) => `${Math.round(d.w)}×${Math.round(d.h)}`).join('/')} مم`;
}).join(' + ');

async function allProducts() {
  return [...CFG.products, ...(await listTemplates())];
}

async function renderHome() {
  $('editor').hidden = true; $('home').hidden = false;
  closeSheets();
  // projects
  const projects = await listProjects();
  const pl = $('projectList');
  pl.innerHTML = projects.length ? '' : '<p class="hint">لسه مفيش شغل محفوظ.</p>';
  for (const p of projects) {
    const row = document.createElement('div');
    row.className = 'row card2';
    const when = new Date(p.updated).toLocaleString('ar-EG', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    row.innerHTML = `<div class="grow"><b></b><small>${p.pages.length} صفحة · ${when}</small></div>
      <button class="btn small primary">فتح</button><button class="btn small ghost" title="نسخة">⧉</button><button class="btn small ghost" title="مسح">🗑</button>`;
    row.querySelector('b').textContent = p.name;
    const [open, dup, del] = row.querySelectorAll('button');
    open.onclick = async () => openDoc(await getProject(p.id), CFG, renderHome);
    dup.onclick = async () => { const c = JSON.parse(JSON.stringify(await getProject(p.id))); c.id = uid(); c.name += ' (نسخة)'; await saveProject(c); renderHome(); };
    del.onclick = async () => { if (confirm(`تمسح «${p.name}»؟`)) { await deleteProject(p.id); renderHome(); } };
    pl.appendChild(row);
  }
  // templates
  const prods = await allProducts();
  const tl = $('templateList');
  tl.innerHTML = '';
  for (const p of prods) {
    const b = document.createElement('div');
    b.className = 'tplCard';
    b.innerHTML = `<button class="tplMain"><b></b><small>${info(p)}</small></button>${p.user ? '<button class="tplDel" title="مسح">✕</button>' : ''}`;
    b.querySelector('b').textContent = (p.user ? '⭐ ' : '') + p.name;
    b.querySelector('.tplMain').onclick = async () => { const d = newDoc(p); await saveProject(d); openDoc(d, CFG, renderHome); };
    if (p.user) b.querySelector('.tplDel').onclick = async () => { if (confirm(`تمسح القالب «${p.name}»؟`)) { await deleteTemplate(p.id); renderHome(); } };
    tl.appendChild(b);
  }
  // add-page sheet (inside the editor)
  const ap = $('addPageList');
  ap.innerHTML = '';
  for (const p of prods) p.pages.forEach((tp, i) => {
    const b = document.createElement('button');
    b.className = 'btn ghost listBtn';
    b.textContent = p.name + (p.pages.length > 1 ? ` (صفحة ${i + 1})` : '');
    b.onclick = () => { addPageFromTemplate(pageFromTemplate(tp, p.flip)); closeSheets(); };
    ap.appendChild(b);
  });
}

async function init() {
  try {
    const [tpl, lib] = await Promise.all([fetch('templates.json', { cache: 'no-cache' }).then((r) => r.json()), fetch('library/library.json').then((r) => r.json())]);
    CFG = { ...tpl, library: lib };
  } catch {
    document.body.innerHTML = '<p style="padding:20px">لازم الصفحة تتفتح من سيرفر (مش file://). اقرا docs/how-to-use.md</p>';
    return;
  }
  initEditor(CFG);
  $('importBtn').onclick = () => $('importFile').click();
  $('importFile').onchange = async (e) => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    const name = prompt('اسم القالب', f.name.replace(/\.pdf$/i, ''));
    if (!name) return;
    try {
      $('importBtn').disabled = true; $('importBtn').textContent = '⏳ بيتقري…';
      const t = await importTemplate(new Uint8Array(await f.arrayBuffer()), name);
      await saveTemplate(t);
      alert(t.note === 'no-ai' ? 'اتضاف ✔️ (الملف مش من Illustrator، فالصفحة كلها خلفية)' : `اتضاف ✔️ ${info(t)}`);
      renderHome();
    } catch (er) { console.error(er); alert('مقدرتش أقرا الملف: ' + er.message); }
    finally { $('importBtn').disabled = false; $('importBtn').textContent = '📥 ضيف قالب من PDF'; }
  };
  $('customGo').onclick = async () => {
    const p = customProduct();
    if (!p) { alert('المقاس ده مش بيدخل في ورقة A4.'); return; }
    const d = newDoc(p); await saveProject(d); openDoc(d, CFG, renderHome);
  };
  ['cW', 'cH', 'cGap', 'cCount', 'cShape'].forEach((id) => $(id).addEventListener('input', () => { const p = customProduct(); $('customInfo').textContent = p ? `${p.pages[0].positions.length} في الورقة` : 'مش بيدخل في A4'; }));
  $('customInfo').textContent = `${customProduct().pages[0].positions.length} في الورقة`;
  window.lamerOpenSheet = openSheet; // debugging helper
  renderHome();
}
init();
