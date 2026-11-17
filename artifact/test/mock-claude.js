// TEST ONLY — a stand-in for the Claude artifact runtime (window.claude) so the page can be exercised
// locally with Playwright. Never published. Fake Claude answers are visibly labelled 〔모의〕.
(() => {
  const store = new Map(); // path -> data
  const listeners = new Set(); // {kind:'doc'|'query', path, filters, cb}
  const persistKey = 'mockdb';
  try { const raw = localStorage.getItem(persistKey); if (raw) for (const [k, v] of JSON.parse(raw)) store.set(k, v); } catch {}
  const persist = () => { try { localStorage.setItem(persistKey, JSON.stringify([...store])); } catch {} };
  const snapDoc = (path) => ({ id: path.split('/').pop(), exists: store.has(path), data: () => (store.has(path) ? JSON.parse(JSON.stringify(store.get(path))) : undefined), metadata: { fromCache: false, hasPendingWrites: false } });
  const inCol = (col, path) => path.startsWith(col + '/') && path.slice(col.length + 1).split('/').length === 1;
  const runQuery = (col, filters) => [...store.keys()].filter((p) => inCol(col, p)).sort().filter((p) => filters.every(([f, op, v]) => op === '==' ? store.get(p)[f] === v : true)).map(snapDoc);
  const notify = () => { for (const l of listeners) l.fire(); persist(); };
  const docRef = (path) => ({
    id: path.split('/').pop(), path,
    get: async () => snapDoc(path),
    set: async (d) => { store.set(path, JSON.parse(JSON.stringify(d))); notify(); },
    update: async (d) => { if (!store.has(path)) throw { code: 'invalid_argument' }; store.set(path, { ...store.get(path), ...JSON.parse(JSON.stringify(d)) }); notify(); },
    delete: async () => { store.delete(path); notify(); },
    collection: (name) => colRef(path + '/' + name),
    onSnapshot: (cb) => { const l = { fire: () => setTimeout(() => cb(snapDoc(path))) }; listeners.add(l); l.fire(); return () => listeners.delete(l); },
  });
  const query = (col, filters) => ({
    where: (f, op, v) => query(col, [...filters, [f, op, v]]), orderBy: () => query(col, filters), limit: () => query(col, filters),
    get: async () => { const docs = runQuery(col, filters); return { docs, size: docs.length, empty: !docs.length, docChanges: () => docs.map((d) => ({ type: 'added', doc: d })), metadata: { fromCache: false } }; },
    onSnapshot: (cb) => {
      let prev = new Map();
      const l = { fire: () => setTimeout(() => {
        const docs = runQuery(col, filters); const now = new Map(docs.map((d) => [d.id, JSON.stringify(d.data())]));
        const changes = [];
        for (const d of docs) { if (!prev.has(d.id)) changes.push({ type: 'added', doc: d }); else if (prev.get(d.id) !== now.get(d.id)) changes.push({ type: 'modified', doc: d }); }
        for (const id of prev.keys()) if (!now.has(id)) changes.push({ type: 'removed', doc: { id, exists: false, data: () => undefined, metadata: {} } });
        prev = now;
        cb({ docs, size: docs.length, empty: !docs.length, docChanges: () => changes, metadata: { fromCache: false, hasPendingWrites: false } });
      }) };
      listeners.add(l); l.fire(); return () => listeners.delete(l);
    },
  });
  const colRef = (path) => ({ ...query(path, []), path, doc: (id) => docRef(path + '/' + (id ?? Math.random().toString(36).slice(2))), add: async (d) => { const r = docRef(path + '/' + Math.random().toString(36).slice(2)); await r.set(d); return r; } });
  const db = { doc: docRef, collection: colRef };

  const blobs = new Map();
  const assets = { upload: async (b) => { const id = Math.random().toString(16).slice(2).padEnd(32, '0'); await fetch('/_blob/' + id, { method: 'PUT', body: b }); blobs.set(id, true); return { id, url: '/_blob/' + id, sizeBytes: b.size, contentType: b.type }; }, list: async () => ({ assets: [] }), delete: async () => ({}) };
  const user = { id: async () => 'devuser', me: async () => ({ id: 'devuser' }), isOwner: () => true, canEdit: () => true };

  window.__sampleCalls = [];
  const sample = async (input) => ({ text: '〔모의〕', truncated: false, modelTierApplied: 'default' });
  sample.limits = async () => ({ maxPromptBytes: 262144, images: { maxCount: 5, maxInputBytes: 20e6, mediaTypes: ['image/png'] }, modelTiers: ['default', 'complex', 'quick'] });
  sample.json = async (input, opts = {}) => {
    window.__sampleCalls.push({ input: String(input).slice(0, 200), images: opts.images ? (opts.images.length ?? 1) : 0, tier: opts.modelTier });
    await new Promise((r) => setTimeout(r, window.__mockDelay ?? 150));
    if (opts.signal?.aborted) throw { code: 'cancelled', message: 'cancelled' };
    const s = String(input);
    const data = s.includes('INPUT:') ? JSON.parse(s.slice(s.indexOf('INPUT:') + 6)) : null;
    if (s.startsWith('From this excerpt')) return { terms: [{ term: 'thermal conductivity', ko: '열전도도' }] };
    if (s.startsWith('Each image is a crop')) { const ids = [...s.matchAll(/block (b\d+) \((\w+)\)/g)]; return { items: ids.map((m) => ({ block: m[1], kind: m[2], text: m[2] === 'table' ? '| a | b |\n|---|---|\n| 1 | 2 |' : 'k = q \\qquad (1)', note: '' })) }; }
    if (s.startsWith('You are an OCR engine')) return { lines: [{ t: '〔모의 OCR〕 Mock scanned line one.', b: [100, 100, 900, 120] }, { t: 'Second ⟦unclear⟧ line of the page.', b: [100, 130, 900, 150] }] };
    if (s.startsWith('You are a professional translator')) {
      window.__lastKeep = data.keep_original;
      // test hook: imitate a translator that renders a proper noun in Hangul
      const drop = window.__mockDrop;
      return { translations: data.sentences.map((x) => ({ id: x.id, ko: `〔모의〕 ${drop ? x.text.split(drop).join('에폭시') : x.text}`, uncertain: false, note: '' })), new_terms: [] };
    }
    if (s.startsWith('Write a faithful Korean summary')) { const f = data.sentences[0]; return { items: f ? [{ category: 'result', text: `〔모의 요약〕 ${f.text.slice(0, 40)}`, kind: 'author_claim', evidence: [f.id], numbers: [], calculations: [] }] : [], missing: ['purpose'], keyPoints: f ? [{ text: '〔모의〕 핵심', evidence: [f.id] }] : undefined, keyNumbers: [] }; }
    if (s.startsWith('Align a selected phrase')) return { match: '', occurrence: 1, confidence: 'none' };
    return {};
  };

  const caps = { db, assets, user, sample };
  window.claude = { use: async (name) => caps[name] ?? null };
  window.__mockStore = store;
})();
