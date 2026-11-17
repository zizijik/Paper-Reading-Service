// API smoke test: node tests/api-smoke.mjs http://localhost:3901 <pdf>
import fs from 'node:fs';
const base = process.argv[2]; const file = process.argv[3];
let cookie = '';
async function call(method, p, body, raw) {
  const r = await fetch(base + p, { method, headers: { cookie, ...(raw ? {} : { 'content-type': 'application/json' }) }, body: raw ?? (body ? JSON.stringify(body) : undefined) });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  if (!r.ok) console.log('  !', method, p, r.status, j);
  return j;
}
const email = `t${Date.now()}@example.test`;
await call('POST', '/api/auth/register', { email, password: 'test-password-1' });
console.log('me', await call('GET', '/api/auth/me'));
const fd = new FormData(); fd.append('file', new Blob([fs.readFileSync(file)], { type: 'application/pdf' }), 'paper.pdf');
const doc = await call('POST', '/api/docs', null, fd);
console.log('uploaded', doc.id, doc.status);
for (let i = 0; i < 60; i++) { const d = await call('GET', `/api/docs/${doc.id}`); if (['ready', 'failed', 'password_required'].includes(d.status)) { console.log('status', d.status, d.error ?? '', d.kind); break; } await new Promise((r) => setTimeout(r, 500)); }
const st = await call('GET', `/api/docs/${doc.id}/structure`);
console.log('structure blocks', st.blocks?.length, 'sentences', st.sentences?.length);
await call('POST', `/api/docs/${doc.id}/focus`, { sid: st.sentences[20].id });
for (let i = 0; i < 40; i++) { const t = await call('GET', `/api/docs/${doc.id}/translations`); const done = t.chunks.filter((c) => c.status === 'done').length; if (done === t.chunks.length) { console.log('translations', t.translations.length, 'chunks', done, '/', t.chunks.length, 'sample', t.translations[0]?.text.slice(0, 50), t.translations[0]?.flags); break; } await new Promise((r) => setTimeout(r, 500)); }
const al = await call('POST', `/api/docs/${doc.id}/align`, { from: 'source', ranges: [{ sid: st.sentences[5].id, start: 3, end: 15 }] });
console.log('align', al.precision, al.reason, al.tgt?.[0]?.whole);
const ann = { id: 'a1', color: 'yellow', style: 'highlight', origin: 'source', src: al.src, tgt: al.tgt, srcQuote: 'x', tgtQuote: 'y', tgtVersions: al.tgtVersions, precision: al.precision, reason: al.reason, note: 'memo', rects: [], deleted: false, createdAt: Date.now(), updatedAt: Date.now() };
console.log('ann post', (await call('POST', `/api/docs/${doc.id}/annotations`, { items: [ann] })).result);
console.log('ann get', (await call('GET', `/api/docs/${doc.id}/annotations`)).items.length);
await call('PUT', `/api/docs/${doc.id}/state`, { sid: st.sentences[10].id, updatedAt: Date.now() });
console.log('state', await call('GET', `/api/docs/${doc.id}/state`));
for (let i = 0; i < 40; i++) { const s = await call('GET', `/api/docs/${doc.id}/summaries`); if (s.every((x) => x.status === 'done' || x.status === 'failed')) { console.log('summaries', s.length, s.map((x) => x.status).join(','), JSON.stringify(s[1]?.items?.[0]).slice(0, 160)); break; } await new Promise((r) => setTimeout(r, 500)); }
console.log('delete', await call('DELETE', `/api/docs/${doc.id}`), 'list', (await call('GET', '/api/docs')).length);
