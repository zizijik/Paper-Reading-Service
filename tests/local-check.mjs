// Runs one paper through the API-free local engine and prints translations, flags, alignment and summaries.
// Usage: node tests/local-check.mjs http://localhost:3902 tests/fixtures/out/paper-2col-bookmarks.pdf
import fs from 'node:fs';
const [base, file] = process.argv.slice(2);
let cookie = '';
async function call(method, p, body, raw) {
  const r = await fetch(base + p, { method, headers: { cookie, ...(raw ? {} : { 'content-type': 'application/json' }) }, body: raw ?? (body ? JSON.stringify(body) : undefined) });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  return r.json();
}
await call('POST', '/api/auth/register', { email: `local${Date.now()}@example.test`, password: 'local-check-123' });
console.log('config', JSON.stringify(await call('GET', '/api/config')));
const fd = new FormData(); fd.append('file', new Blob([fs.readFileSync(file)], { type: 'application/pdf' }), 'paper.pdf');
const doc = await call('POST', '/api/docs', null, fd);
let d; do { await new Promise((r) => setTimeout(r, 500)); d = await call('GET', `/api/docs/${doc.id}`); } while (!['ready', 'failed'].includes(d.status));
const st = await call('GET', `/api/docs/${doc.id}/structure`);
const t0 = Date.now(); let t;
for (;;) {
  t = await call('GET', `/api/docs/${doc.id}/translations`);
  const done = t.chunks.filter((c) => c.status === 'done' || c.status === 'failed').length;
  if (done === t.chunks.length) break;
  await new Promise((r) => setTimeout(r, 5000));
}
const nSent = t.translations.length;
console.log(`translated ${nSent} sentences in ${Math.round((Date.now() - t0) / 1000)} s; failed chunks: ${t.chunks.filter((c) => c.status === 'failed').length}`);
const byId = new Map(t.translations.map((x) => [x.sid, x]));
for (const s of st.sentences.slice(0, 200)) {
  const x = byId.get(s.id); if (!x) continue;
  console.log(`${s.id} ${x.flags.length ? '[' + x.flags.join(';') + '] ' : ''}${s.text}\n     → ${x.text}`);
}
const s5 = st.sentences.find((s) => s.text.startsWith('Fitting Eq.'));
const s6 = st.sentences.find((s) => s.text.includes('interfacial debonding, although'));
for (const [s, a, b] of [[s5, 'R_b = 2.1 × 10^−8', null], [s6, 'interfacial debonding', null]]) {
  const st0 = s.text.indexOf(a);
  console.log('align', JSON.stringify(a), '→', JSON.stringify(await call('POST', `/api/docs/${doc.id}/align`, { from: 'source', ranges: [{ sid: s.id, start: st0, end: st0 + a.length }] }).then((r) => ({ precision: r.precision, tgt: r.tgt.map((x) => x.q), reason: r.reason }))));
}
let sums; for (let i = 0; i < 60; i++) { sums = await call('GET', `/api/docs/${doc.id}/summaries`); if (sums.every((x) => x.status === 'done' || x.status === 'failed')) break; await new Promise((r) => setTimeout(r, 1000)); }
for (const s of sums.slice(0, 3)) console.log('summary', s.node, s.engine, 'missing=', s.missing.join(','), '\n ', s.items.map((i) => `${i.category}: ${i.text.slice(0, 70)} [${i.evidence}] ${i.numbers.map((n) => n.value + n.unit).join(',')}`).join('\n  '));
