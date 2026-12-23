// Start: load settings, then open an empty A4 page. Templates, custom size and saved work
// are all chosen from the tool bar on the right.
import { initEditor, openDoc, newDoc } from './editor.js?v=20261223-1650';

// The phone may keep old files after an update. tools/deploy.sh writes the version in index.html
// and in version.json: if they differ, open the new version (new address = nothing old is reused).
async function updated() {
  const mine = document.documentElement.dataset.v;
  if (!mine) return false; // local copy
  try {
    const late = new Promise((r) => setTimeout(r, 3000));
    const res = await Promise.race([fetch('version.json?t=' + Date.now(), { cache: 'no-store' }), late]);
    const v = res && res.ok && (await res.json()).v;
    if (!v || v === mine || sessionStorage.getItem('lamer.upd') === v) return false;
    sessionStorage.setItem('lamer.upd', v); // try each version once, never loop
    location.replace('./?v=' + v);
    return true;
  } catch { return false; }
}

async function init() {
  if (await updated()) return;
  let CFG;
  try {
    const [tpl, lib] = await Promise.all([
      fetch('templates.json', { cache: 'no-cache' }).then((r) => r.json()),
      fetch('library/library.json').then((r) => r.json()),
    ]);
    CFG = { ...tpl, library: lib };
  } catch {
    document.body.innerHTML = '<p style="padding:20px">لازم الصفحة تتفتح من سيرفر (مش file://). اقرا docs/how-to-use.md</p>';
    return;
  }
  initEditor(CFG);
  openDoc(newDoc(), CFG);
}
init();
