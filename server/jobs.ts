// Document processing pipeline and the background job scheduler.
import fs from 'node:fs';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { db, now, bumpRev, tx } from './db.ts';
import { config, llmConfigured } from './config.ts';
import { extract, PdfPasswordError, PdfInvalidError } from './pdf/extract.ts';
import { analyze } from './pdf/layout.ts';
import * as llm from './llm.ts';
import { extractiveSummary } from './extractive.ts';
import type { Annotation, Block, DocStructure, OutlineNode, Sentence, SectionSummary, SummaryCategory, SummaryItem } from '../shared/types.ts';

export const originalPath = (id: string) => path.join(config.dataDir, 'originals', `${id}.pdf`);

function setStatus(docId: string, status: string, progress: string | null, error: string | null = null) {
  db.prepare('UPDATE docs SET status = ?, progress = ?, error = ?, updated_at = ? WHERE id = ?').run(status, progress, error, now(), docId);
}

// ---------------- structure cache ----------------
const structCache = new Map<string, { st: DocStructure; sById: Map<string, Sentence>; bById: Map<string, Block> }>();
export function getStructure(docId: string) {
  let c = structCache.get(docId);
  if (!c) {
    const row = db.prepare('SELECT json FROM doc_structure WHERE doc_id = ?').get(docId) as { json: string } | undefined;
    if (!row) return null;
    const st = JSON.parse(row.json) as DocStructure;
    c = { st, sById: new Map(st.sentences.map((s) => [s.id, s])), bById: new Map(st.blocks.map((b) => [b.id, b])) };
    structCache.set(docId, c);
    if (structCache.size > 20) structCache.delete(structCache.keys().next().value!);
  }
  return c;
}
export function dropCaches(docId: string) { structCache.delete(docId); focus.delete(docId); }

// ---------------- parsing ----------------
export async function processDoc(docId: string, password?: string) {
  setStatus(docId, 'parsing', 'PDF 여는 중');
  try {
    const data = new Uint8Array(fs.readFileSync(originalPath(docId)));
    const ex = await extract(data, password, (stage, msg) => setStatus(docId, stage, msg), config.ocrLangs);
    setStatus(docId, 'parsing', '문서 구조 분석 중');
    const st = analyze(ex.pages, ex.bookmarks);
    if (!st.sentences.length) {
      setStatus(docId, 'failed', null, 'no_text');
      return;
    }
    const sById = new Map(st.sentences.map((s) => [s.id, s]));
    const titleBlock = st.blocks.find((b) => b.type === 'title');
    const fname = (db.prepare('SELECT filename FROM docs WHERE id = ?').get(docId) as any)?.filename ?? 'document.pdf';
    const title = (titleBlock ? titleBlock.sids.map((x) => sById.get(x)!.text).join(' ') : '') || ex.title || fname.replace(/\.pdf$/i, '');
    tx(() => {
      db.prepare('DELETE FROM doc_structure WHERE doc_id = ?').run(docId);
      db.prepare('DELETE FROM page_items WHERE doc_id = ?').run(docId);
      db.prepare('DELETE FROM chunks WHERE doc_id = ?').run(docId);
      db.prepare('DELETE FROM summaries WHERE doc_id = ?').run(docId);
      db.prepare('DELETE FROM doc_tasks WHERE doc_id = ?').run(docId);
      db.prepare('INSERT INTO doc_structure (doc_id, json) VALUES (?, ?)').run(docId, JSON.stringify(st));
      const ins = db.prepare('INSERT INTO page_items (doc_id, page, json) VALUES (?, ?, ?)');
      for (const p of ex.pages) ins.run(docId, p.n, JSON.stringify(p.items.map(({ id, x, y, w, h, str, fs, conf }) => ({ id, x: r2(x), y: r2(y), w: r2(w), h: r2(h), str, fs, ...(conf !== undefined ? { conf } : {}) }))));
      createChunks(docId, st, sById);
      createSummaryRows(docId, st);
      db.prepare("INSERT INTO doc_tasks (doc_id, kind, status) VALUES (?, 'glossary', 'pending')").run(docId);
      db.prepare('UPDATE docs SET title = ?, pages = ?, kind = ?, status = ?, progress = NULL, error = NULL, updated_at = ? WHERE id = ?').run(title.slice(0, 300), ex.numPages, st.kind, 'ready', now(), docId);
    });
    structCache.delete(docId);
  } catch (e: any) {
    if (e instanceof PdfPasswordError) { db.prepare('UPDATE docs SET locked = 1 WHERE id = ?').run(docId); setStatus(docId, 'password_required', null, e.incorrect ? 'incorrect_password' : null); return; }
    if (e instanceof PdfInvalidError) { setStatus(docId, 'failed', null, 'invalid_pdf'); return; }
    console.error('processDoc failed', e);
    setStatus(docId, 'failed', null, 'processing_error: ' + String(e?.message ?? e).slice(0, 200));
  }
}
const r2 = (v: number) => Math.round(v * 100) / 100;

function nodeTitleMap(st: DocStructure) {
  const m = new Map<string, OutlineNode>();
  const walk = (ns: OutlineNode[]) => ns.forEach((n) => { m.set(n.id, n); walk(n.children); });
  walk(st.outline);
  return m;
}

function createChunks(docId: string, st: DocStructure, sById: Map<string, Sentence>) {
  const nodes = nodeTitleMap(st);
  const ins = db.prepare("INSERT INTO chunks (doc_id, id, ord, section, title, sids, status, attempts, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?)");
  let cur: string[] = []; let chars = 0; let sec: string | null | undefined; let n = 0;
  const flush = () => {
    if (!cur.length) return;
    n++; ins.run(docId, `c${n}`, n, sec ?? null, sec ? nodes.get(sec)?.title ?? '' : '앞부분', JSON.stringify(cur), now());
    cur = []; chars = 0;
  };
  for (const b of st.blocks) {
    if (!b.translatable) continue;
    if (b.section !== sec) { flush(); sec = b.section; }
    for (const id of b.sids) {
      const t = sById.get(id)!.text;
      if (cur.length && (chars + t.length > 2800 || cur.length >= 30)) flush();
      cur.push(id); chars += t.length;
    }
  }
  flush();
}

function summaryTargets(st: DocStructure) {
  const total = st.sentences.length;
  const out: { node: OutlineNode; sids: string[] }[] = [];
  const blocksBySec = new Map<string | null, Block[]>();
  st.blocks.forEach((b) => { if (!blocksBySec.has(b.section)) blocksBySec.set(b.section, []); blocksBySec.get(b.section)!.push(b); });
  const collect = (n: OutlineNode): string[] => [
    ...(blocksBySec.get(n.id) ?? []).filter((b) => b.translatable && b.type !== 'heading' && b.type !== 'title').flatMap((b) => b.sids),
    ...n.children.flatMap(collect),
  ];
  const walk = (ns: OutlineNode[]) => ns.forEach((n) => {
    const sids = collect(n);
    if (sids.length >= 2 && sids.length <= total * 0.6) out.push({ node: n, sids });
    walk(n.children);
  });
  walk(st.outline);
  return out;
}

function createSummaryRows(docId: string, st: DocStructure) {
  const ins = db.prepare("INSERT INTO summaries (doc_id, node, ord, status, updated_at) VALUES (?, ?, ?, 'pending', ?)");
  ins.run(docId, '__overall__', 0, now());
  summaryTargets(st).forEach((t, i) => ins.run(docId, t.node.id, i + 1, now()));
}

// ---------------- scheduler ----------------
const focus = new Map<string, { order: number; t: number }>();
export function setFocus(docId: string, order: number) { focus.set(docId, { order, t: now() }); }

type Task = { kind: 'glossary' | 'chunk' | 'summary'; docId: string; id: string };
const running = new Map<string, Task>();
const key = (t: Task) => `${t.kind}:${t.docId}:${t.id}`;

export function resetRunning() {
  db.exec("UPDATE chunks SET status = 'pending' WHERE status = 'running'");
  db.exec("UPDATE summaries SET status = 'pending' WHERE status = 'running'");
  db.exec("UPDATE doc_tasks SET status = 'pending' WHERE status = 'running'");
}

function pick(): Task | null {
  const g = db.prepare("SELECT t.doc_id FROM doc_tasks t JOIN docs d ON d.id = t.doc_id WHERE t.kind = 'glossary' AND t.status = 'pending' AND COALESCE(d.engine_pref, 'auto') != 'claude-code' LIMIT 1").get() as any;
  if (g && !running.has(`glossary:${g.doc_id}:g`)) return { kind: 'glossary', docId: g.doc_id, id: 'g' };
  const runningSummaries = [...running.values()].filter((t) => t.kind === 'summary').length;
  const runningChunks = [...running.values()].filter((t) => t.kind === 'chunk').length;
  const chunk = () => {
    const rows = db.prepare(`SELECT c.doc_id, c.id, c.ord, c.sids FROM chunks c JOIN docs d ON d.id = c.doc_id
      WHERE c.status = 'pending' AND d.status = 'ready' AND COALESCE(d.engine_pref, 'auto') != 'claude-code'
      AND NOT EXISTS (SELECT 1 FROM doc_tasks t WHERE t.doc_id = c.doc_id AND t.kind = 'glossary' AND t.status IN ('pending','running'))`).all() as any[];
    const cands = rows.filter((r) => !running.has(`chunk:${r.doc_id}:${r.id}`));
    if (!cands.length) return null;
    // most recently focused document first; inside it the chunk at/after the reading position first
    cands.sort((a, b) => {
      const fa = focus.get(a.doc_id)?.t ?? 0, fb = focus.get(b.doc_id)?.t ?? 0;
      if (fa !== fb) return fb - fa;
      const pa = prio(a), pb = prio(b);
      return pa - pb;
    });
    return { kind: 'chunk' as const, docId: cands[0].doc_id, id: cands[0].id };
  };
  const summary = () => {
    const rows = db.prepare(`SELECT s.doc_id, s.node FROM summaries s JOIN docs d ON d.id = s.doc_id WHERE s.status = 'pending' AND d.status = 'ready' AND COALESCE(d.engine_pref, 'auto') != 'claude-code'
      ${config.llmMode === 'local' ? "AND NOT EXISTS (SELECT 1 FROM chunks c WHERE c.doc_id = s.doc_id AND c.status IN ('pending','running'))" : ''} ORDER BY s.ord`).all() as any[];
    const r = rows.find((x) => !running.has(`summary:${x.doc_id}:${x.node}`));
    return r ? { kind: 'summary' as const, docId: r.doc_id, id: r.node } : null;
  };
  if (runningSummaries < 1 && (runningChunks >= 1 || config.concurrency === 1)) { const s = summary(); if (s) return s; }
  return chunk() ?? summary();
}
function prio(r: { doc_id: string; ord: number; sids: string }) {
  const f = focus.get(r.doc_id);
  if (!f) return r.ord;
  const c = getStructure(r.doc_id); if (!c) return r.ord;
  const ids = JSON.parse(r.sids) as string[];
  const first = c.sById.get(ids[0])?.order ?? 0, last = c.sById.get(ids[ids.length - 1])?.order ?? 0;
  if (f.order >= first && f.order <= last) return -1e9;
  return first >= f.order ? first - f.order : 1e6 + (f.order - first);
}

export function startScheduler() {
  resetRunning();
  setInterval(() => {
    if (!llmConfigured()) return;
    while (running.size < config.concurrency) {
      const t = pick(); if (!t) break;
      running.set(key(t), t);
      run(t).finally(() => running.delete(key(t)));
    }
  }, 600);
}

function transient(e: unknown) {
  return e instanceof Anthropic.RateLimitError || e instanceof Anthropic.InternalServerError || e instanceof Anthropic.APIConnectionError || (e instanceof Anthropic.APIError && (e.status ?? 0) >= 500);
}
function errMsg(e: any) {
  if (e instanceof Anthropic.AuthenticationError) return 'API 키 인증에 실패했습니다(서버 설정 확인 필요).';
  if (e instanceof Anthropic.RateLimitError) return '요청 한도를 초과했습니다. 잠시 후 다시 시도합니다.';
  if (e instanceof Anthropic.APIError) return `번역 서비스 오류 (${e.status ?? '연결'})`;
  if (config.llmMode === 'local' && /fetch|ENOTFOUND|network|download/i.test(String(e?.message))) return '로컬 번역 모델을 내려받지 못했습니다(최초 1회 인터넷 연결 필요). 연결 후 다시 시도하세요.';
  return String(e?.message ?? e).slice(0, 300);
}

async function run(t: Task) {
  if (!db.prepare('SELECT 1 FROM docs WHERE id = ?').get(t.docId) || !getStructure(t.docId)) return; // deleted meanwhile
  try {
    if (t.kind === 'glossary') await runGlossary(t.docId);
    else if (t.kind === 'chunk') await runChunk(t.docId, t.id);
    else await runSummary(t.docId, t.id);
  } catch (e) {
    console.error(`[task ${key(t)}]`, errMsg(e));
  }
}

async function runGlossary(docId: string) {
  db.prepare("UPDATE doc_tasks SET status = 'running' WHERE doc_id = ? AND kind = 'glossary'").run(docId);
  const c = getStructure(docId)!;
  try {
    const doc = db.prepare('SELECT title FROM docs WHERE id = ?').get(docId) as any;
    const parts: string[] = [];
    for (const b of c.st.blocks) {
      if (!['title', 'abstract', 'heading', 'paragraph', 'caption'].includes(b.type)) continue;
      parts.push(b.sids.map((x) => c.sById.get(x)!.text).join(' '));
      if (parts.join('\n').length > 9000) break;
    }
    const out = await llm.buildGlossary({ title: doc.title, text: parts.join('\n') });
    const ins = db.prepare('INSERT OR IGNORE INTO glossary (doc_id, term, ko) VALUES (?, ?, ?)');
    tx(() => { for (const g of out.terms) if (g.term && g.ko) ins.run(docId, g.term.trim(), g.ko.trim()); bumpRev(docId); });
    db.prepare("UPDATE doc_tasks SET status = 'done', error = NULL WHERE doc_id = ? AND kind = 'glossary'").run(docId);
  } catch (e) {
    // translation can proceed without a glossary; record the failure
    db.prepare("UPDATE doc_tasks SET status = 'failed', error = ? WHERE doc_id = ? AND kind = 'glossary'").run(errMsg(e), docId);
    throw e;
  }
}

const NUM_RE = /\d+(?:[.,]\d+)*/g;
const CITE_RE = /\[[\d,\s–-]+\]/g;
export function checkPreserved(src: string, ko: string): string[] {
  const flags: string[] = [];
  const kon = ko.replace(/\s+/g, '');
  const nums = [...new Set(src.match(NUM_RE) || [])].filter((n) => !kon.includes(n));
  if (nums.length) flags.push(`number_mismatch:${nums.join(',')}`);
  const cites = [...new Set(src.match(CITE_RE) || [])].filter((c) => !kon.includes(c.replace(/\s+/g, '')));
  if (cites.length) flags.push(`citation_mismatch:${cites.join(',')}`);
  return flags;
}

async function runChunk(docId: string, chunkId: string) {
  const row = db.prepare('SELECT * FROM chunks WHERE doc_id = ? AND id = ?').get(docId, chunkId) as any;
  if (!row) return;
  db.prepare("UPDATE chunks SET status = 'running', attempts = attempts + 1, updated_at = ? WHERE doc_id = ? AND id = ?").run(now(), docId, chunkId);
  bumpRev(docId);
  const c = getStructure(docId)!;
  const sids = JSON.parse(row.sids) as string[];
  const sents = sids.map((id) => c.sById.get(id)!);
  const firstOrder = sents[0].order;
  const before = c.st.sentences.filter((s) => s.order < firstOrder && s.order >= firstOrder - 2).map((s) => s.text).join(' ');
  const glossary = db.prepare('SELECT term, ko FROM glossary WHERE doc_id = ? ORDER BY term').all(docId) as any[];
  const doc = db.prepare('SELECT title FROM docs WHERE id = ?').get(docId) as any;
  try {
    const out = await llm.translateBatch({
      title: doc.title, section: row.title, glossary: glossary.slice(0, 200), before,
      sentences: sents.map((s) => ({ id: s.id, type: c.bById.get(s.block)!.type, text: s.text, uncertainSource: s.uncertain })),
    });
    const mine = out.translations.filter((x) => sids.includes(x.id) && x.ko.trim());
    const missing = sids.filter((id) => !mine.some((x) => x.id === id));
    saveTranslations(docId, mine, config.llmMode, out.new_terms);
    db.prepare('UPDATE chunks SET status = ?, error = ?, updated_at = ? WHERE doc_id = ? AND id = ?')
      .run(missing.length ? 'failed' : 'done', missing.length ? `응답에서 ${missing.length}개 문장이 누락되었습니다. 재시도하세요.` : null, now(), docId, chunkId);
    bumpRev(docId);
  } catch (e) {
    const retry = transient(e) && row.attempts + 1 < 3;
    db.prepare('UPDATE chunks SET status = ?, error = ?, updated_at = ? WHERE doc_id = ? AND id = ?').run(retry ? 'pending' : 'failed', errMsg(e), now(), docId, chunkId);
    bumpRev(docId);
    throw e;
  }
}

/**
 * Store translations (from any engine), with the same checks for every engine: unknown ids are rejected,
 * numbers/citations missing from the Korean are flagged, OCR-uncertain sources are flagged,
 * chunks whose sentences are all translated are marked done, and highlights are re-anchored.
 */
export function saveTranslations(docId: string, items: { id: string; ko: string; uncertain?: boolean; note?: string }[], engine: string, newTerms: { term: string; ko: string }[] = []) {
  const c = getStructure(docId);
  if (!c) throw new Error('문서 구조가 없습니다(처리가 끝나지 않았거나 삭제됨).');
  const unknown: string[] = []; const flagged: { sid: string; flags: string[] }[] = [];
  const changed: { sid: string; version: number; text: string }[] = [];
  tx(() => {
    const prevQ = db.prepare('SELECT version FROM translations WHERE doc_id = ? AND sid = ?');
    const up = db.prepare('INSERT OR REPLACE INTO translations (doc_id, sid, text, version, flags, note, rev, engine) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const fixQ = db.prepare("SELECT text FROM fixes WHERE doc_id = ? AND target = 'sentence' AND id = ?");
    for (const t of items) {
      const s = c.sById.get(t.id);
      const ko = (t.ko ?? '').trim();
      if (!s || !c.bById.get(s.block)?.translatable || !ko) { unknown.push(t.id); continue; }
      // a reviewed (corrected) source reading is what the translation should preserve
      const src = (fixQ.get(docId, s.id) as any)?.text ?? s.text;
      const flags = checkPreserved(src, ko);
      if (t.uncertain) flags.push('model_uncertain');
      if (s.uncertain && !(fixQ.get(docId, s.id) as any)) flags.push('ocr_uncertain');
      // never let the background engine overwrite a Claude Code (skill) translation
      if (engine !== 'claude-code' && (db.prepare('SELECT engine FROM translations WHERE doc_id = ? AND sid = ?').get(docId, s.id) as any)?.engine === 'claude-code') continue;
      const version = ((prevQ.get(docId, s.id) as any)?.version ?? 0) + 1;
      up.run(docId, s.id, ko, version, JSON.stringify(flags), t.note || null, bumpRev(docId), engine);
      changed.push({ sid: s.id, version, text: ko });
      if (flags.length) flagged.push({ sid: s.id, flags });
    }
    const ins = db.prepare('INSERT OR REPLACE INTO glossary (doc_id, term, ko) VALUES (?, ?, ?)');
    for (const g of newTerms) if (g.term?.trim() && g.ko?.trim()) ins.run(docId, g.term.trim(), g.ko.trim());
    // chunks fully covered by translations are done
    const have = new Set((db.prepare('SELECT sid FROM translations WHERE doc_id = ?').all(docId) as any[]).map((r) => r.sid));
    for (const ch of db.prepare("SELECT id, sids FROM chunks WHERE doc_id = ? AND status != 'done'").all(docId) as any[]) {
      if ((JSON.parse(ch.sids) as string[]).every((x) => have.has(x))) db.prepare("UPDATE chunks SET status = 'done', error = NULL, updated_at = ? WHERE doc_id = ? AND id = ?").run(now(), docId, ch.id);
    }
    reanchorAnnotations(docId, changed);
    bumpRev(docId);
  });
  return { saved: changed.length, unknown, flagged };
}

/** The sentences a summary of `node` is built from (node '__overall__' = whole paper). */
export function summaryInput(docId: string, node: string) {
  const c = getStructure(docId)!;
  const overall = node === '__overall__';
  if (overall) {
    const all = c.st.blocks.filter((b) => b.translatable && !['title', 'heading'].includes(b.type)).flatMap((b) => b.sids);
    const chars = all.reduce((s, id) => s + c.sById.get(id)!.text.length, 0);
    const sids = chars < 80_000 ? all : c.st.blocks.filter((b) => b.translatable && !['title', 'heading'].includes(b.type))
      .flatMap((b) => (b.type === 'abstract' ? b.sids : [b.sids[0], b.sids[b.sids.length - 1]])).filter((v, i, a) => a.indexOf(v) === i);
    return { sids, title: '전체 논문', overall };
  }
  const t = summaryTargets(c.st).find((x) => x.node.id === node);
  return t ? { sids: t.sids, title: t.node.title, overall } : null;
}
export function listSummaryTargets(docId: string) {
  const c = getStructure(docId)!;
  return summaryTargets(c.st).map((t) => ({ node: t.node.id, title: t.node.title, level: t.node.level, sentences: t.sids.length }));
}

type RawSummary = llm.SumOut & { keyPoints?: { text: string; evidence: string[] }[]; keyNumbers?: { label: string; value: string; unit: string; condition: string; sid: string }[] };
/** Validate a summary against its section's sentences (evidence ids, numbers found verbatim) and store it. */
export function saveSummary(docId: string, node: string, out: RawSummary, engine: SectionSummary['engine']) {
  const c = getStructure(docId)!;
  const input = summaryInput(docId, node);
  if (!input) throw new Error(`요약 대상이 아닌 절입니다: ${node}`);
  const allowed = new Set(input.sids);
  // the overall summary may cite any sentence of the paper
  if (input.overall) c.st.sentences.forEach((s) => { if (c.bById.get(s.block)?.translatable) allowed.add(s.id); });
  const verify = (value: string, sid: string) => { const s = c.sById.get(sid); return !!s && allowed.has(sid) && normNum(s.text).includes(normNum(value)); };
  const items: SummaryItem[] = (out.items ?? []).map((it) => {
    const warnings: string[] = [];
    const evidence = (it.evidence ?? []).filter((e) => allowed.has(e));
    if (evidence.length < (it.evidence ?? []).length) warnings.push('일부 근거 id가 해당 절에 없어 제외했습니다.');
    if (!evidence.length) warnings.push('근거 문장을 확인하지 못했습니다. 이 항목은 신뢰하지 마세요.');
    const numbers = (it.numbers ?? []).map((n) => ({ ...n, verified: verify(n.value, n.sid) }));
    if (numbers.some((n) => !n.verified)) warnings.push('일부 수치를 인용 문장에서 찾지 못했습니다(확인 필요).');
    const calc = it.calculations?.[0];
    const calculation = calc ? { formula: calc.formula, result: calc.result, inputs: calc.inputs.map((i) => ({ ...i, verified: verify(i.value, i.sid) })) } : null;
    if (calculation) warnings.push('앱이 계산한 값입니다. 원문에 직접 제시된 값이 아닙니다.');
    return { category: it.category as SummaryCategory, text: it.text, kind: it.kind === 'interpretation' ? 'interpretation' : 'author_claim', evidence, numbers, calculation, warnings };
  });
  const present = new Set(items.map((i) => i.category));
  const missing = (['purpose', 'method', 'condition', 'result', 'limitation'] as SummaryCategory[]).filter((k) => !present.has(k));
  const keyPoints = out.keyPoints?.map((k) => ({ text: k.text, evidence: (k.evidence ?? []).filter((e) => allowed.has(e)) }));
  const keyNumbers = out.keyNumbers?.map((k) => ({ ...k, verified: verify(k.value, k.sid) }));
  const sum: SectionSummary = { node, status: 'done', error: null, items, missing, engine, keyPoints, keyNumbers, updatedAt: now() };
  if (!db.prepare('SELECT 1 FROM summaries WHERE doc_id = ? AND node = ?').get(docId, node)) db.prepare("INSERT INTO summaries (doc_id, node, ord, status, updated_at) VALUES (?, ?, 999, 'done', ?)").run(docId, node, now());
  db.prepare("UPDATE summaries SET status = 'done', error = NULL, json = ?, rev = ?, updated_at = ? WHERE doc_id = ? AND node = ?").run(JSON.stringify(sum), bumpRev(docId), now(), docId, node);
  const warn = items.flatMap((i, k) => i.warnings.filter((w) => !w.startsWith('앱이 계산')).map((w) => `item ${k}: ${w}`))
    .concat((keyNumbers ?? []).filter((n) => !n.verified).map((n) => `keyNumber ${n.label}: 값 ${n.value}을(를) ${n.sid}에서 찾지 못함`))
    .concat((keyPoints ?? []).filter((k) => !k.evidence.length).map((k) => `keyPoint "${k.text.slice(0, 20)}…": 근거 없음`));
  return { items: items.length, missing, warnings: warn };
}

/** After (re)translation, keep highlights attached to the same meaning or flag them for review. */
function reanchorAnnotations(docId: string, changed: { sid: string; version: number; text: string }[]) {
  if (!changed.length) return;
  const bySid = new Map(changed.map((c) => [c.sid, c]));
  const rows = db.prepare('SELECT id, json FROM annotations WHERE doc_id = ?').all(docId) as any[];
  const up = db.prepare('UPDATE annotations SET json = ?, updated_at = ?, rev = ? WHERE doc_id = ? AND id = ?');
  for (const r of rows) {
    const a = JSON.parse(r.json) as Annotation;
    if (a.deleted) continue;
    let touched = false;
    for (const rg of a.tgt) {
      const ch = bySid.get(rg.sid);
      if (!ch || a.tgtVersions[rg.sid] === ch.version) continue;
      touched = true;
      if (rg.whole) { rg.start = 0; rg.end = ch.text.length; rg.q = ch.text; }
      else {
        const q = rg.q ?? '';
        const i = q ? ch.text.indexOf(q) : -1;
        const unique = i >= 0 && ch.text.indexOf(q, i + 1) < 0;
        if (unique) { rg.start = i; rg.end = i + q.length; }
        else {
          rg.start = 0; rg.end = ch.text.length; rg.whole = true; rg.q = ch.text;
          a.precision = 'needs_review';
          a.reason = '번역이 다시 생성되어 기존 대응 구절을 찾지 못했습니다. 문장 전체로 표시했으니 위치를 확인하세요.';
        }
      }
      a.tgtVersions[rg.sid] = ch.version;
    }
    // highlight made before this sentence had a translation: attach at sentence level
    for (const sr of a.src) {
      const ch = bySid.get(sr.sid);
      if (!ch || a.tgt.some((x) => x.sid === sr.sid)) continue;
      a.tgt.push({ sid: sr.sid, start: 0, end: ch.text.length, q: ch.text, whole: true });
      a.tgtVersions[sr.sid] = ch.version; touched = true;
      if (!sr.whole && a.precision !== 'needs_review') { a.precision = 'expanded'; a.reason = '하이라이트 이후 생성된 번역에 문장 단위로 연결했습니다.'; }
    }
    if (touched && !a.deleted) {
      a.tgtQuote = a.tgt.map((x) => x.q ?? '').join(' … ');
      a.updatedAt = now();
      const rev = bumpRev(docId);
      a.rev = rev;
      up.run(JSON.stringify(a), a.updatedAt, rev, docId, a.id);
    }
  }
}

function pageLabel(st: DocStructure, page: number) {
  const p = st.pages[page - 1];
  const printed = p?.printed ?? p?.label;
  return printed && printed !== String(page) ? `PDF ${page}쪽 (인쇄 ${printed}쪽)` : `PDF ${page}쪽`;
}

const normNum = (s: string) => s.replace(/[\s,]/g, '').replace(/[−–—]/g, '-').replace(/×/g, 'x');

async function runSummary(docId: string, node: string) {
  db.prepare("UPDATE summaries SET status = 'running', updated_at = ? WHERE doc_id = ? AND node = ?").run(now(), docId, node);
  bumpRev(docId);
  const c = getStructure(docId)!;
  const doc = db.prepare('SELECT title FROM docs WHERE id = ?').get(docId) as any;
  try {
    const input = summaryInput(docId, node);
    if (!input) { db.prepare('DELETE FROM summaries WHERE doc_id = ? AND node = ?').run(docId, node); return; }
    const { sids, title: sectionTitle, overall } = input;
    if (config.llmMode === 'local') {
      const tr = new Map((db.prepare('SELECT sid, text FROM translations WHERE doc_id = ?').all(docId) as any[]).map((t) => [t.sid, t.text]));
      const ex = extractiveSummary(sids.map((id) => ({ id, text: c.sById.get(id)!.text, ko: tr.get(id) ?? null })), overall ? 3 : 2);
      const sum: SectionSummary = { node, status: 'done', error: null, items: ex.items, missing: ex.missing, engine: 'extractive', updatedAt: now() };
      db.prepare("UPDATE summaries SET status = 'done', error = NULL, json = ?, rev = ?, updated_at = ? WHERE doc_id = ? AND node = ?").run(JSON.stringify(sum), bumpRev(docId), now(), docId, node);
      return;
    }
    const out = await llm.summarize({
      title: doc.title, section: sectionTitle, overall,
      sentences: sids.map((id) => { const s = c.sById.get(id)!; return { id, page: pageLabel(c.st, s.boxes[0]?.page ?? c.bById.get(s.block)!.page), text: s.text }; }),
    });
    saveSummary(docId, node, out, 'llm');
  } catch (e) {
    db.prepare("UPDATE summaries SET status = 'failed', error = ?, rev = ?, updated_at = ? WHERE doc_id = ? AND node = ?").run(errMsg(e), bumpRev(docId), now(), docId, node);
    throw e;
  }
}
