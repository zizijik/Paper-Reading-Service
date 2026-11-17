// Command-line bridge for the Claude Code skill (/paper-translate).
// Runs on the same machine as the server and works directly on its database, so no login or API key is needed.
// Usage: npx tsx server/cli.ts <command> [args]   (run from the paper-reader folder)
import fs from 'node:fs';
import { db, now, bumpRev, tx } from './db.ts';
import { getStructure, originalPath, saveTranslations, saveSummary, summaryInput, listSummaryTargets } from './jobs.ts';
import type { DocStructure, OutlineNode } from '../shared/types.ts';

const [cmd, ...args] = process.argv.slice(2);
const out = (v: unknown) => process.stdout.write(JSON.stringify(v, null, 1) + '\n');
const fail = (msg: string): never => { process.stderr.write(`오류: ${msg}\n`); process.exit(1); };
const flag = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? (args[i + 1] ?? '') : null; };
const readJson = (p: string) => { try { return JSON.parse(fs.readFileSync(p === '-' ? 0 : p, 'utf8')); } catch (e: any) { return fail(`JSON 파일을 읽지 못했습니다 (${p}): ${e.message}`); } };

function doc(idOrPrefix: string | undefined) {
  if (!idOrPrefix) fail('문서 id(또는 앞부분)를 지정하세요. `list`로 확인할 수 있습니다.');
  const rows = db.prepare("SELECT * FROM docs WHERE id LIKE ? || '%'").all(idOrPrefix!) as any[];
  if (rows.length !== 1) fail(rows.length ? `id가 여러 문서와 일치합니다: ${rows.map((r) => r.id).join(', ')}` : `문서를 찾을 수 없습니다: ${idOrPrefix}`);
  const d = rows[0];
  if (d.status !== 'ready') fail(`문서가 아직 읽기 가능 상태가 아닙니다 (상태: ${d.status}${d.error ? ', ' + d.error : ''}).`);
  return { d, c: getStructure(d.id)! };
}
const pageLabel = (st: DocStructure, page: number) => { const p = st.pages[page - 1]; const pr = p?.printed ?? p?.label; return pr && pr !== String(page) ? `PDF ${page} (인쇄 ${pr})` : `PDF ${page}`; };
const sentPage = (c: ReturnType<typeof getStructure>, sid: string) => { const s = c!.sById.get(sid)!; return s.boxes[0]?.page ?? c!.bById.get(s.block)!.page; };
const fixesOf = (docId: string) => new Map((db.prepare("SELECT id, text FROM fixes WHERE doc_id = ? AND target = 'sentence'").all(docId) as any[]).map((f) => [f.id, f.text]));
const engineCounts = (docId: string) => Object.fromEntries((db.prepare('SELECT COALESCE(engine, \'?\') e, COUNT(*) n FROM translations WHERE doc_id = ? GROUP BY e').all(docId) as any[]).map((r) => [r.e, r.n]));
const translatableIds = (c: NonNullable<ReturnType<typeof getStructure>>) => c.st.sentences.filter((s) => c.bById.get(s.block)?.translatable).map((s) => s.id);

switch (cmd) {
  case 'list': {
    const rows = db.prepare('SELECT d.*, u.email FROM docs d JOIN users u ON u.id = d.user_id ORDER BY d.updated_at DESC').all() as any[];
    out(rows.map((d) => {
      const c = d.status === 'ready' ? getStructure(d.id) : null;
      return { id: d.id, title: d.title, owner: d.email, file: d.filename, status: d.status, pages: d.pages, kind: d.kind, claimed: d.engine_pref === 'claude-code',
        sentences_to_translate: c ? translatableIds(c).length : null, translated_by: engineCounts(d.id) };
    }));
    break;
  }
  case 'info': {
    const { d, c } = doc(args[0]);
    const tree = (ns: OutlineNode[]): unknown[] => ns.map((n) => ({ id: n.id, title: n.title, level: n.level, page: n.page, children: tree(n.children) }));
    out({
      id: d.id, title: d.title, file: d.filename, pdf_path: originalPath(d.id), pages: c.st.pages.map((p) => ({ n: p.n, printed: p.printed, scanned: p.scanned, columns: p.columns })),
      kind: c.st.kind, processing_notes: c.st.notes, outline: tree(c.st.outline), outline_source: c.st.outline[0]?.source ?? null,
      sentences_to_translate: translatableIds(c).length, translated_by: engineCounts(d.id), claimed: d.engine_pref === 'claude-code',
      summary_targets: [{ node: '__overall__', title: '전체 요약' }, ...listSummaryTargets(d.id)],
    });
    break;
  }
  case 'claim': case 'release': {
    const { d } = doc(args[0]);
    db.prepare('UPDATE docs SET engine_pref = ? WHERE id = ?').run(cmd === 'claim' ? 'claude-code' : 'auto', d.id);
    bumpRev(d.id);
    out({ ok: true, claimed: cmd === 'claim', note: cmd === 'claim' ? '백그라운드(로컬/API) 번역·요약을 이 문서에서 멈췄습니다.' : '백그라운드 엔진이 남은 번역·요약을 이어서 처리합니다.' });
    break;
  }
  case 'issues': {
    // structure-review candidates: places where text extraction most often breaks
    const { d, c } = doc(args[0]);
    const fixes = new Set((db.prepare('SELECT target || \':\' || id k FROM fixes WHERE doc_id = ?').all(d.id) as any[]).map((r) => r.k));
    const items: unknown[] = [];
    for (const b of c.st.blocks) {
      const text = b.sids.map((x) => c.sById.get(x)!.text).join(' ');
      const reasons: string[] = [];
      if (b.type === 'equation') reasons.push('수식: 위첨자·아래첨자·분수가 평탄화됐을 수 있음');
      if (b.type === 'table') reasons.push('표: 셀 경계·병합 셀 확인 필요');
      if (b.merged) reasons.push(`${b.merged === 'page' ? '페이지' : '단'}를 넘어 이어 붙인 문단: 연결이 맞는지 확인`);
      const unc = b.sids.filter((x) => c.sById.get(x)!.uncertain);
      if (unc.length) reasons.push(`OCR 신뢰도 낮은 문장 ${unc.length}개`);
      if (b.type === 'paragraph' && text.length < 40 && !/[.!?:]$/.test(text)) reasons.push('짧은 조각: 읽기 순서가 끊겼거나 그림 속 글자일 수 있음');
      if (/[^\x00-\x7F -ɏͰ-Ͽ -⋿가-힣]/.test(text) && b.type !== 'equation') reasons.push('특수 문자 포함');
      if (!reasons.length) continue;
      items.push({ block: b.id, type: b.type, pages: b.pages.map((p) => pageLabel(c.st, p)), pdf_pages: b.pages, reasons, already_fixed: fixes.has(`block:${b.id}`) || b.sids.some((x) => fixes.has(`sentence:${x}`)),
        sentences: b.sids.map((x) => ({ id: x, text: c.sById.get(x)!.text, ocr_uncertain: !!c.sById.get(x)!.uncertain })) });
    }
    out({ pdf_path: originalPath(d.id), count: items.length, items });
    break;
  }
  case 'render': {
    // PNG of a page, or of the region around a block (much smaller), for visual checking with the Read tool
    const { d, c } = doc(args[0]);
    const target = args[1] ?? fail('쪽 번호(예: 3) 또는 블록 id(예: b12)를 지정하세요.');
    const scale = Number(flag('scale') ?? 2.5);
    const { openPdf } = await import('./pdf/extract.ts');
    const { createCanvas } = await import('@napi-rs/canvas');
    const pdf = await openPdf(new Uint8Array(fs.readFileSync(originalPath(d.id))), flag('password') ?? undefined);
    let pageNo: number; let crop: { x: number; y: number; w: number; h: number } | null = null;
    if (/^b\d+$/.test(target)) {
      const b = c.bById.get(target) ?? fail(`블록이 없습니다: ${target}`);
      const boxes = b.sids.flatMap((x) => c.sById.get(x)!.boxes).filter((r) => r.page === b.page);
      pageNo = b.page;
      const pw = c.st.pages[pageNo - 1].w;
      const y0 = Math.max(0, Math.min(...boxes.map((r) => r.y)) - 30), y1 = Math.max(...boxes.map((r) => r.y + r.h)) + 30;
      const x0 = Math.max(0, Math.min(...boxes.map((r) => r.x)) - 40), x1 = Math.min(pw, Math.max(...boxes.map((r) => r.x + r.w)) + 40);
      crop = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    } else pageNo = Number(target);
    const page = await pdf.getPage(pageNo);
    const vp = page.getViewport({ scale });
    const canvas = createCanvas(Math.ceil(vp.width), Math.ceil(vp.height));
    const ctx = canvas.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, canvas, viewport: vp }).promise;
    let outCanvas = canvas;
    if (crop) {
      const cc = createCanvas(Math.ceil(crop.w * scale), Math.ceil(crop.h * scale));
      cc.getContext('2d').drawImage(canvas, crop.x * scale, crop.y * scale, crop.w * scale, crop.h * scale, 0, 0, cc.width, cc.height);
      outCanvas = cc;
    }
    const dir = `${process.env.DATA_DIR ?? 'data'}/skill-work/${d.id.slice(0, 8)}`;
    fs.mkdirSync(dir, { recursive: true });
    const file = `${dir}/${/^b\d+$/.test(target) ? target : 'page' + pageNo}.png`;
    fs.writeFileSync(file, outCanvas.toBuffer('image/png'));
    await pdf.destroy();
    out({ image: (await import('node:path')).resolve(file), page: pageNo, width: outCanvas.width, height: outCanvas.height });
    break;
  }
  case 'fix': {
    const { d, c } = doc(args[0]);
    const list = readJson(args[1]) as { target: 'block' | 'sentence'; id: string; kind: string; text: string; note?: string }[];
    const bad: string[] = [];
    tx(() => {
      for (const f of list) {
        const ok = f.target === 'block' ? c.bById.has(f.id) : f.target === 'sentence' ? c.sById.has(f.id) : false;
        if (!ok || !f.text?.trim()) { bad.push(`${f.target}:${f.id}`); continue; }
        db.prepare('INSERT OR REPLACE INTO fixes (doc_id, target, id, kind, text, note, rev) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(d.id, f.target, f.id, ['equation', 'table', 'ocr', 'order', 'other'].includes(f.kind) ? f.kind : 'other', f.text.trim(), f.note ?? null, bumpRev(d.id));
      }
    });
    out({ saved: list.length - bad.length, rejected: bad });
    break;
  }
  case 'excerpt': {
    // material for building the glossary: title, abstract, headings, captions, opening text
    const { c } = doc(args[0]);
    const parts: string[] = [];
    for (const b of c.st.blocks) {
      if (!['title', 'abstract', 'heading', 'caption', 'paragraph'].includes(b.type)) continue;
      parts.push(`[${b.type}] ${b.sids.map((x) => c.sById.get(x)!.text).join(' ')}`);
      if (parts.join('\n').length > 20000) break;
    }
    process.stdout.write(parts.join('\n') + '\n');
    break;
  }
  case 'glossary': {
    const { d } = doc(args[0]);
    if (args[1]) {
      const list = readJson(args[1]) as { term: string; ko: string }[];
      const ins = db.prepare('INSERT OR REPLACE INTO glossary (doc_id, term, ko) VALUES (?, ?, ?)');
      tx(() => { for (const g of list) if (g.term?.trim() && g.ko?.trim()) ins.run(d.id, g.term.trim(), g.ko.trim()); bumpRev(d.id); });
    }
    out(db.prepare('SELECT term, ko FROM glossary WHERE doc_id = ? ORDER BY term').all(d.id));
    break;
  }
  case 'next': {
    // next batch of sentences to translate, starting from the reader's current position
    const { d, c } = doc(args[0]);
    const limit = Number(flag('limit') ?? 40), maxChars = Number(flag('chars') ?? 7000);
    const all = args.includes('--all');
    const done = new Set((db.prepare(`SELECT sid FROM translations WHERE doc_id = ? ${all ? '' : "AND engine = 'claude-code'"}`).all(d.id) as any[]).map((r) => r.sid));
    const ids = translatableIds(c);
    const todo = ids.filter((x) => !done.has(x));
    if (!todo.length) { out({ remaining: 0, sentences: [], note: '번역할 문장이 없습니다.' }); break; }
    const pos = db.prepare('SELECT sid FROM reading_state WHERE doc_id = ? ORDER BY updated_at DESC LIMIT 1').get(d.id) as any;
    const posOrder = pos?.sid ? c.sById.get(pos.sid)?.order ?? 0 : 0;
    // start at the first untranslated sentence of the section being read, else the first untranslated one
    let startIdx = todo.findIndex((x) => c.sById.get(x)!.order >= posOrder);
    if (startIdx < 0) startIdx = 0;
    const startSec = c.bById.get(c.sById.get(todo[startIdx])!.block)!.section;
    const firstOfSec = todo.findIndex((x) => c.bById.get(c.sById.get(x)!.block)!.section === startSec);
    if (firstOfSec >= 0 && firstOfSec < startIdx) startIdx = firstOfSec;
    const fixes = fixesOf(d.id);
    const secTitle = (id: string | null) => { if (!id) return '앞부분'; const find = (ns: OutlineNode[]): string | null => { for (const n of ns) { if (n.id === id) return n.title; const r = find(n.children); if (r) return r; } return null; }; return find(c.st.outline) ?? ''; };
    const batch: unknown[] = []; let chars = 0;
    for (let i = startIdx; i < todo.length && batch.length < limit; i++) {
      const s = c.sById.get(todo[i])!; const b = c.bById.get(s.block)!;
      const text = fixes.get(s.id) ?? s.text;
      if (batch.length && chars + text.length > maxChars) break;
      batch.push({ id: s.id, kind: b.type, level: b.level, section: secTitle(b.section), page: pageLabel(c.st, sentPage(c, s.id)), text, ...(fixes.has(s.id) ? { source_corrected: true } : {}), ...(s.uncertain && !fixes.has(s.id) ? { ocr_uncertain: true } : {}) });
      chars += text.length;
    }
    const firstOrder = c.sById.get((batch[0] as any).id)!.order;
    const before = c.st.sentences.filter((s) => s.order < firstOrder && s.order >= firstOrder - 3).map((s) => s.text).join(' ');
    out({
      doc: d.id, paper_title: d.title,
      remaining_after_this_batch: todo.length - batch.length, preceding_context: before,
      glossary: db.prepare('SELECT term, ko FROM glossary WHERE doc_id = ? ORDER BY term').all(d.id), sentences: batch,
    });
    break;
  }
  case 'save': {
    const { d, c } = doc(args[0]);
    const data = readJson(args[1]) as { translations: { id: string; ko: string; uncertain?: boolean; note?: string }[]; new_terms?: { term: string; ko: string }[] };
    if (!Array.isArray(data.translations)) fail('{ "translations": [{ "id", "ko", "uncertain"?, "note"? }], "new_terms"?: [...] } 형식이어야 합니다.');
    const r = saveTranslations(d.id, data.translations, 'claude-code', data.new_terms ?? []);
    const fixes = fixesOf(d.id);
    out({
      saved: r.saved, rejected_ids: r.unknown,
      check: r.flagged.filter((f) => f.flags.some((x) => !x.startsWith('model_uncertain'))).map((f) => ({ id: f.sid, flags: f.flags, source: fixes.get(f.sid) ?? c.sById.get(f.sid)!.text, ko: data.translations.find((t) => t.id === f.sid)?.ko })),
      remaining: translatableIds(c).filter((x) => !(db.prepare("SELECT 1 FROM translations WHERE doc_id = ? AND sid = ? AND engine = 'claude-code'").get(d.id, x))).length,
    });
    break;
  }
  case 'targets': {
    const { d } = doc(args[0]);
    const st = new Map((db.prepare('SELECT node, status, json FROM summaries WHERE doc_id = ?').all(d.id) as any[]).map((r) => [r.node, r]));
    out([{ node: '__overall__', title: '전체 요약' }, ...listSummaryTargets(d.id)].map((t) => {
      const r = st.get(t.node) as any; return { ...t, status: r?.status ?? 'none', engine: r?.json ? JSON.parse(r.json).engine ?? null : null };
    }));
    break;
  }
  case 'section': {
    const { d, c } = doc(args[0]);
    const node = args[1] ?? fail('절 id(node)를 지정하세요. `targets`로 확인할 수 있습니다.');
    const input = summaryInput(d.id, node) ?? fail(`요약 대상이 아닌 절입니다: ${node}`);
    const tr = new Map((db.prepare('SELECT sid, text FROM translations WHERE doc_id = ?').all(d.id) as any[]).map((t) => [t.sid, t.text]));
    const fixes = fixesOf(d.id);
    out({ node, title: input.title, overall: input.overall, sentences: input.sids.map((id) => ({ id, page: pageLabel(c.st, sentPage(c, id)), text: fixes.get(id) ?? c.sById.get(id)!.text, ko: tr.get(id) ?? null })) });
    break;
  }
  case 'save-summary': {
    const { d } = doc(args[0]);
    const node = args[1] ?? fail('절 id(node)를 지정하세요.');
    const data = readJson(args[2]);
    if (!Array.isArray(data.items)) fail('{ "items": [...], "missing": [...], "keyPoints"?: [...], "keyNumbers"?: [...] } 형식이어야 합니다.');
    out(saveSummary(d.id, node, { items: data.items, missing: data.missing ?? [], keyPoints: data.keyPoints, keyNumbers: data.keyNumbers }, 'claude-code'));
    break;
  }
  case 'status': {
    const { d, c } = doc(args[0]);
    const ids = translatableIds(c);
    const cc = (db.prepare("SELECT COUNT(*) n FROM translations WHERE doc_id = ? AND engine = 'claude-code'").get(d.id) as any).n;
    out({ title: d.title, claimed: d.engine_pref === 'claude-code', translated_by_claude_code: `${cc}/${ids.length}`, translated_by: engineCounts(d.id),
      summaries: db.prepare('SELECT node, status FROM summaries WHERE doc_id = ? ORDER BY ord').all(d.id), fixes: (db.prepare('SELECT COUNT(*) n FROM fixes WHERE doc_id = ?').get(d.id) as any).n, updated: now() });
    break;
  }
  default:
    process.stdout.write(`사용법: npx tsx server/cli.ts <명령>
  list                         문서 목록
  info <doc>                   제목, PDF 경로, 페이지, 목차, 요약 대상
  claim|release <doc>          Claude Code 전용으로 예약(백그라운드 엔진 중지) / 해제
  issues <doc>                 구조 검수 후보(수식·표·OCR·이어 붙인 문단 등)
  fix <doc> <fixes.json>       검수 결과 저장 [{target, id, kind, text, note}]
  excerpt <doc>                용어집 작성용 발췌
  glossary <doc> [terms.json]  용어집 보기 / 추가 [{term, ko}]
  next <doc> [--limit 40] [--chars 7000] [--all]   다음 번역 묶음(읽는 위치부터)
  save <doc> <trans.json>      번역 저장 {translations:[{id,ko,uncertain,note}], new_terms}
  targets <doc>                요약 대상 절 목록과 상태
  section <doc> <node>         절의 문장(원문·번역)
  save-summary <doc> <node> <summary.json>   요약 저장(근거·수치 검증)
  status <doc>                 진행 상황
`);
}
