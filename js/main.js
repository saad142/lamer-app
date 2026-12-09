// Start: load settings, then open an empty A4 page. Templates, custom size and saved work
// are all chosen from the tool bar on the right.
import { initEditor, openDoc, newDoc } from './editor.js';

async function init() {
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
