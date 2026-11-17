import express, { type Request, type Response, type NextFunction } from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config, llmConfigured, engineLabel } from './config.ts';
import { modelState, modelError } from './localmt.ts';
import { db, now, bumpRev, tx } from './db.ts';
import { requireAuth, register, login, logout, type AuthedRequest } from './auth.ts';
import { processDoc, originalPath, getStructure, setFocus, startScheduler, dropCaches } from './jobs.ts';
import { openPdf, PdfPasswordError } from './pdf/extract.ts';
import * as llm from './llm.ts';
import type { Annotation, DocMeta, Range, TranslationsPayload } from '../shared/types.ts';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 'loopback');
app.use(express.json({ limit: '2mb' }));
app.use((_req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'same-origin'); next(); });

const api = express.Router();
api.get('/health', (_req, res) => { res.json({ ok: true }); });
api.get('/config', (_req, res) => {
  res.json({ llmConfigured: llmConfigured(), mock: config.llmMode === 'mock', engine: config.llmMode, engineLabel: engineLabel(), localModel: { state: modelState, error: modelError }, model: config.llmMode === 'anthropic' ? config.model : config.llmMode, ocrLangs: config.ocrLangs, maxUploadMb: config.maxUploadMb, allowRegistration: config.allowRegistration });
});
api.post('/auth/register', register);
api.post('/auth/login', login);
api.post('/auth/logout', logout);
api.get('/auth/me', requireAuth, (req, res) => { res.json({ email: (req as AuthedRequest).email }); });

api.use('/docs', requireAuth);
const uid = (req: Request) => (req as AuthedRequest).userId;

function ownDoc(req: Request, res: Response): any | null {
  const d = db.prepare('SELECT * FROM docs WHERE id = ? AND user_id = ?').get(String(req.params.id), uid(req));
  if (!d) { res.status(404).json({ error: 'not_found', message: '문서를 찾을 수 없습니다.' }); return null; }
  return d;
}
function meta(d: any): DocMeta {
  const counts = db.prepare("SELECT status, COUNT(*) n FROM chunks WHERE doc_id = ? GROUP BY status").all(d.id) as any[];
  const by = Object.fromEntries(counts.map((c) => [c.status, c.n]));
  const total = counts.reduce((s, c) => s + c.n, 0);
  return {
    id: d.id, title: d.title, filename: d.filename, size: d.size, pages: d.pages, status: d.status, progress: d.progress, error: d.error,
    kind: d.kind, createdAt: d.created_at, updatedAt: d.updated_at, locked: !!d.locked, claimed: d.engine_pref === 'claude-code',
    trans: { total, done: by.done ?? 0, failed: by.failed ?? 0, running: by.running ?? 0 },
  };
}

api.get('/docs', (req, res) => {
  const rows = db.prepare('SELECT * FROM docs WHERE user_id = ? ORDER BY updated_at DESC').all(uid(req));
  res.json(rows.map(meta));
});

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.maxUploadMb * 1024 * 1024, files: 1 } });
api.post('/docs', (req, res, next) => {
  upload.single('file')(req, res, (err: any) => {
    if (err?.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'too_large', message: `파일이 ${config.maxUploadMb}MB를 초과합니다.` });
    if (err) return next(err);
    const f = req.file;
    if (!f) return res.status(400).json({ error: 'no_file', message: 'PDF 파일이 없습니다.' });
    if (f.buffer.subarray(0, 1024).indexOf('%PDF-') < 0) return res.status(415).json({ error: 'not_pdf', message: 'PDF 파일이 아닙니다.' });
    const id = crypto.randomUUID();
    const sha = crypto.createHash('sha256').update(f.buffer).digest('hex');
    // original stored once, never modified (read-only file)
    fs.writeFileSync(originalPath(id), f.buffer, { flag: 'wx' });
    try { fs.chmodSync(originalPath(id), 0o444); } catch { /* best effort on Windows */ }
    const name = Buffer.from(f.originalname, 'latin1').toString('utf8');
    db.prepare("INSERT INTO docs (id, user_id, title, filename, size, sha256, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'uploaded', ?, ?)")
      .run(id, uid(req), name.replace(/\.pdf$/i, ''), name, f.size, sha, now(), now());
    processDoc(id);
    res.status(201).json(meta(db.prepare('SELECT * FROM docs WHERE id = ?').get(id)));
  });
});

api.get('/docs/:id', (req, res) => { const d = ownDoc(req, res); if (d) res.json(meta(d)); });

api.post('/docs/:id/unlock', async (req, res) => {
  const d = ownDoc(req, res); if (!d) return;
  const pw = String(req.body?.password ?? '');
  try { const doc = await openPdf(new Uint8Array(fs.readFileSync(originalPath(d.id))), pw); await doc.destroy(); }
  catch (e) { if (e instanceof PdfPasswordError) return res.status(400).json({ error: 'incorrect_password', message: '비밀번호가 올바르지 않습니다.' }); throw e; }
  processDoc(d.id, pw); // password is used for this parse only and never stored
  res.json({ ok: true });
});

api.delete('/docs/:id', (req, res) => {
  const d = ownDoc(req, res); if (!d) return;
  db.prepare('DELETE FROM docs WHERE id = ?').run(d.id); // cascades to all derived data
  try { fs.chmodSync(originalPath(d.id), 0o666); fs.unlinkSync(originalPath(d.id)); } catch { /* already gone */ }
  dropCaches(d.id);
  res.json({ ok: true });
});

api.get('/docs/:id/file', (req, res) => {
  const d = ownDoc(req, res); if (!d) return;
  res.setHeader('Content-Type', 'application/pdf');
  // revalidate every time (ETag): a deleted document must not linger in the browser cache
  res.setHeader('Cache-Control', 'private, no-cache');
  res.sendFile(originalPath(d.id));
});

api.get('/docs/:id/structure', (req, res) => {
  const d = ownDoc(req, res); if (!d) return;
  const row = db.prepare('SELECT json FROM doc_structure WHERE doc_id = ?').get(d.id) as any;
  if (!row) return res.status(409).json({ error: 'not_ready', message: '문서 처리가 끝나지 않았습니다.' });
  res.setHeader('Cache-Control', 'private, no-cache');
  res.type('json').send(row.json);
});

api.get('/docs/:id/pages/:n/items', (req, res) => {
  const d = ownDoc(req, res); if (!d) return;
  const row = db.prepare('SELECT json FROM page_items WHERE doc_id = ? AND page = ?').get(d.id, Number(req.params.n)) as any;
  if (!row) return res.status(404).json({ error: 'not_found' });
  res.setHeader('Cache-Control', 'private, no-cache');
  res.type('json').send(row.json);
});

api.get('/docs/:id/translations', (req, res) => {
  const d = ownDoc(req, res); if (!d) return;
  const since = Number(req.query.since ?? 0);
  const translations = (db.prepare('SELECT sid, text, version, flags, note, rev, engine FROM translations WHERE doc_id = ? AND rev > ?').all(d.id, since) as any[])
    .map((t) => ({ ...t, flags: JSON.parse(t.flags) }));
  const chunks = (db.prepare('SELECT id, ord, section, title, sids, status, error, attempts FROM chunks WHERE doc_id = ? ORDER BY ord').all(d.id) as any[])
    .map((c) => ({ id: c.id, order: c.ord, section: c.section, title: c.title, sids: JSON.parse(c.sids), status: c.status, error: c.error, attempts: c.attempts }));
  const glossary = db.prepare('SELECT term, ko FROM glossary WHERE doc_id = ? ORDER BY term').all(d.id) as any[];
  const fixes = db.prepare('SELECT target, id, kind, text, note FROM fixes WHERE doc_id = ?').all(d.id) as any[];
  const claimed = d.engine_pref === 'claude-code';
  const body: TranslationsPayload = { rev: d.rev, configured: llmConfigured() || claimed, mock: config.llmMode === 'mock', engine: config.llmMode, claimed, translations, chunks, glossary, fixes };
  res.json(body);
});

api.post('/docs/:id/focus', (req, res) => {
  const d = ownDoc(req, res); if (!d) return;
  const c = getStructure(d.id);
  const s = c?.sById.get(String(req.body?.sid));
  if (s) setFocus(d.id, s.order);
  res.json({ ok: true });
});

api.post('/docs/:id/chunks/:cid/retry', (req, res) => {
  const d = ownDoc(req, res); if (!d) return;
  // also used for "re-translate": a done chunk is queued again; highlights are re-anchored afterwards
  db.prepare("UPDATE chunks SET status = 'pending', error = NULL, attempts = 0, updated_at = ? WHERE doc_id = ? AND id = ? AND status != 'running'").run(now(), d.id, String(req.params.cid));
  bumpRev(d.id); res.json({ ok: true });
});
api.post('/docs/:id/retry-failed', (req, res) => {
  const d = ownDoc(req, res); if (!d) return;
  db.prepare("UPDATE chunks SET status = 'pending', error = NULL, attempts = 0 WHERE doc_id = ? AND status = 'failed'").run(d.id);
  db.prepare("UPDATE summaries SET status = 'pending', error = NULL WHERE doc_id = ? AND status = 'failed'").run(d.id);
  db.prepare("UPDATE doc_tasks SET status = 'pending', error = NULL WHERE doc_id = ? AND status = 'failed'").run(d.id);
  bumpRev(d.id); res.json({ ok: true });
});
api.post('/docs/:id/reprocess', (req, res) => {
  const d = ownDoc(req, res); if (!d) return;
  if (d.locked) return res.status(400).json({ error: 'locked', message: '비밀번호가 필요한 문서입니다.' });
  dropCaches(d.id); processDoc(d.id); res.json({ ok: true });
});

api.get('/docs/:id/summaries', (req, res) => {
  const d = ownDoc(req, res); if (!d) return;
  const rows = db.prepare('SELECT node, status, error, json, updated_at FROM summaries WHERE doc_id = ? ORDER BY ord').all(d.id) as any[];
  res.json(rows.map((r) => r.json && r.status === 'done' ? JSON.parse(r.json) : { node: r.node, status: r.status, error: r.error, items: [], missing: [], updatedAt: r.updated_at }));
});
api.post('/docs/:id/summaries/:node/retry', (req, res) => {
  const d = ownDoc(req, res); if (!d) return;
  db.prepare("UPDATE summaries SET status = 'pending', error = NULL WHERE doc_id = ? AND node = ? AND status != 'running'").run(d.id, String(req.params.node));
  bumpRev(d.id); res.json({ ok: true });
});

// ---- alignment between source and translation ranges ----
api.post('/docs/:id/align', async (req, res) => {
  const d = ownDoc(req, res); if (!d) return;
  const c = getStructure(d.id); if (!c) return res.status(409).json({ error: 'not_ready' });
  const from = req.body?.from === 'target' ? 'target' : 'source';
  const ranges = (req.body?.ranges ?? []) as Range[];
  const trans = new Map((db.prepare('SELECT sid, text, version FROM translations WHERE doc_id = ?').all(d.id) as any[]).map((t) => [t.sid, t]));
  const src: Range[] = []; const tgt: Range[] = []; const versions: Record<string, number> = {};
  let precision: 'phrase' | 'sentence' | 'expanded' | 'needs_review' = 'sentence';
  const reasons = new Set<string>();
  const worsen = (p: typeof precision) => { const rank = { phrase: 0, sentence: 1, expanded: 2, needs_review: 3 }; if (rank[p] > rank[precision]) precision = p; };
  let anyPhrase = false;
  for (const r of ranges) {
    const s = c.sById.get(r.sid); const t = trans.get(r.sid);
    if (!s) continue;
    const mine = from === 'source' ? s.text : t?.text ?? '';
    const start = Math.max(0, Math.min(r.start, mine.length)), end = Math.max(start, Math.min(r.end, mine.length));
    if (end <= start) continue;
    const whole = end - start >= mine.trim().length * 0.95;
    const mineRange: Range = { sid: r.sid, start: whole ? 0 : start, end: whole ? mine.length : end, q: whole ? mine : mine.slice(start, end), whole };
    (from === 'source' ? src : tgt).push(mineRange);
    if (!t) { reasons.add('아직 번역되지 않은 문장이 있어 번역이 생성되면 문장 단위로 연결됩니다.'); worsen('expanded'); continue; }
    versions[r.sid] = t.version;
    const other = from === 'source' ? t.text : s.text;
    const wholeOther: Range = { sid: r.sid, start: 0, end: other.length, q: other, whole: true };
    if (whole) { (from === 'source' ? tgt : src).push(wholeOther); continue; }
    let mapped: Range | null = null;
    if (llmConfigured()) {
      try {
        const out = await llm.alignPhrase({ direction: from === 'source' ? 'source_to_korean' : 'korean_to_source', source: s.text, korean: t.text, selected: mine.slice(start, end), selectedStart: start });
        if (out.confidence !== 'none' && out.match.trim()) {
          let idx = -1; for (let k = 0; k < Math.max(1, out.occurrence); k++) idx = other.indexOf(out.match, idx + 1);
          if (idx >= 0) { mapped = { sid: r.sid, start: idx, end: idx + out.match.length, q: out.match }; if (out.confidence === 'low') reasons.add('대응 구절이 근사적으로만 일치합니다.'); }
        }
      } catch { reasons.add('구절 정렬 요청이 실패해 문장 단위로 확장했습니다.'); }
    } else reasons.add('구절 정렬 서비스가 설정되지 않아 문장 단위로 확장했습니다.');
    if (mapped) { (from === 'source' ? tgt : src).push(mapped); anyPhrase = true; }
    else { (from === 'source' ? tgt : src).push(wholeOther); worsen('expanded'); if (!reasons.size) reasons.add('선택한 구절의 정확한 대응 범위를 찾지 못해 해당 문장 전체로 확장했습니다.'); }
  }
  if (anyPhrase && precision === 'sentence') precision = 'phrase';
  res.json({ src, tgt, tgtVersions: versions, precision, reason: reasons.size ? [...reasons].join(' ') : null });
});

// ---- annotations (last-writer-wins per annotation) ----
api.get('/docs/:id/annotations', (req, res) => {
  const d = ownDoc(req, res); if (!d) return;
  const since = Number(req.query.since ?? 0);
  const rows = db.prepare('SELECT json, rev FROM annotations WHERE doc_id = ? AND rev > ? ORDER BY rev').all(d.id, since) as any[];
  res.json({ rev: d.rev, items: rows.map((r) => ({ ...JSON.parse(r.json), rev: r.rev })) });
});
api.post('/docs/:id/annotations', (req, res) => {
  const d = ownDoc(req, res); if (!d) return;
  const items = (req.body?.items ?? []) as Annotation[];
  const result: { id: string; rev: number; accepted: boolean }[] = [];
  tx(() => {
    const get = db.prepare('SELECT json, updated_at, rev FROM annotations WHERE doc_id = ? AND id = ?');
    const put = db.prepare('INSERT OR REPLACE INTO annotations (doc_id, id, json, updated_at, rev) VALUES (?, ?, ?, ?, ?)');
    for (const a of items.slice(0, 500)) {
      if (!a || typeof a.id !== 'string' || a.id.length > 64) continue;
      const cur = get.get(d.id, a.id) as any;
      if (cur && cur.updated_at > a.updatedAt) { result.push({ id: a.id, rev: cur.rev, accepted: false }); continue; }
      const clean: Annotation = {
        id: a.id, color: String(a.color).slice(0, 16), style: a.style === 'underline' ? 'underline' : 'highlight', origin: a.origin === 'target' ? 'target' : 'source',
        src: a.src ?? [], tgt: a.tgt ?? [], srcQuote: String(a.srcQuote ?? '').slice(0, 5000), tgtQuote: String(a.tgtQuote ?? '').slice(0, 5000),
        tgtVersions: a.tgtVersions ?? {}, precision: a.precision, reason: a.reason ?? null, note: String(a.note ?? '').slice(0, 20000),
        rects: (a.rects ?? []).slice(0, 200), deleted: !!a.deleted, createdAt: Number(a.createdAt) || now(), updatedAt: Number(a.updatedAt) || now(),
      };
      const rev = bumpRev(d.id);
      put.run(d.id, a.id, JSON.stringify(clean), clean.updatedAt, rev);
      result.push({ id: a.id, rev, accepted: true });
    }
  });
  res.json({ rev: (db.prepare('SELECT rev FROM docs WHERE id = ?').get(d.id) as any).rev, result });
});

// ---- reading position ----
api.get('/docs/:id/state', (req, res) => {
  const d = ownDoc(req, res); if (!d) return;
  const row = db.prepare('SELECT sid, updated_at FROM reading_state WHERE doc_id = ? AND user_id = ?').get(d.id, uid(req)) as any;
  res.json(row ? { sid: row.sid, updatedAt: row.updated_at } : { sid: null, updatedAt: 0 });
});
api.put('/docs/:id/state', (req, res) => {
  const d = ownDoc(req, res); if (!d) return;
  const sid = req.body?.sid ? String(req.body.sid).slice(0, 32) : null;
  const t = Number(req.body?.updatedAt) || now();
  const cur = db.prepare('SELECT updated_at FROM reading_state WHERE doc_id = ? AND user_id = ?').get(d.id, uid(req)) as any;
  if (!cur || cur.updated_at <= t) db.prepare('INSERT OR REPLACE INTO reading_state (doc_id, user_id, sid, updated_at) VALUES (?, ?, ?, ?)').run(d.id, uid(req), sid, t);
  res.json({ ok: true });
});

app.use('/api', api);

// static client (production build)
const dist = path.resolve('dist');
if (fs.existsSync(dist)) {
  app.use(express.static(dist, { index: false, maxAge: '1h' }));
  app.get(/^(?!\/api\/).*/, (_req, res) => { res.sendFile(path.join(dist, 'index.html')); });
}

app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  console.error(err);
  res.status(500).json({ error: 'server_error', message: '서버 오류가 발생했습니다.' });
});

startScheduler();
app.listen(config.port, config.host, () => {
  console.log(`Paper reader server on http://${config.host}:${config.port}  (engine: ${engineLabel()}${llmConfigured() ? '' : ' — NOT CONFIGURED'})`);
});
