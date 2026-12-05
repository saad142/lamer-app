// Saves projects, uploaded files and imported templates on the phone (IndexedDB).
// Nothing is uploaded anywhere.
const DB_NAME = 'lamer';
const DB_VER = 1;
let dbp = null;

function db() {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('projects')) d.createObjectStore('projects', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('blobs')) d.createObjectStore('blobs');
        if (!d.objectStoreNames.contains('templates')) d.createObjectStore('templates', { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbp;
}

async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const s = t.objectStore(store);
    let out;
    Promise.resolve(fn(s)).then((r) => (out = r));
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
  });
}
const wrap = (req) => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });

export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

// projects
export const listProjects = () => tx('projects', 'readonly', (s) => wrap(s.getAll())).then((a) => (a || []).sort((x, y) => y.updated - x.updated));
export const getProject = (id) => tx('projects', 'readonly', (s) => wrap(s.get(id)));
export const saveProject = (p) => tx('projects', 'readwrite', (s) => { p.updated = Date.now(); s.put(p); });
export const deleteProject = (id) => tx('projects', 'readwrite', (s) => s.delete(id));

// blobs (Uint8Array)
export const putBlob = (id, bytes) => tx('blobs', 'readwrite', (s) => s.put(bytes, id));
export const getBlob = (id) => tx('blobs', 'readonly', (s) => wrap(s.get(id)));
export const deleteBlob = (id) => tx('blobs', 'readwrite', (s) => s.delete(id));

// imported templates
export const listTemplates = () => tx('templates', 'readonly', (s) => wrap(s.getAll())).then((a) => a || []);
export const saveTemplate = (t) => tx('templates', 'readwrite', (s) => s.put(t));
export const deleteTemplate = (id) => tx('templates', 'readwrite', (s) => s.delete(id));
