// Translation / review / summary engine running in the page, using Claude through the `sample`
// capability (the viewer's own Claude usage). Started by an explicit click; runs the queue in order,
// at most two requests at a time, and stops on any error (never retries in a loop).
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { Annotation, Block, DocStructure, Fix, OutlineNode, SectionSummary, Sentence, SummaryCategory, SummaryItem } from '../../shared/types';
import { type Ctx, setDoc, sub, updateDoc, paperRef } from './store';
import { renderBlob } from './parse';
import { sampleErrorText } from './cl';

export type Tier = 'complex' | 'default';

export interface ChunkDef { id: string; order: number; section: string | null; title: string; sids: string[] }

export function chunkDefs(st: DocStructure): ChunkDef[] {
  const sById = new Map(st.sentences.map((s) => [s.id, s]));
  const nodes = new Map<string, OutlineNode>(); const walk = (ns: OutlineNode[]) => ns.forEach((n) => { nodes.set(n.id, n); walk(n.children); }); walk(st.outline);
  const out: ChunkDef[] = []; let cur: string[] = []; let chars = 0; let sec: string | null | undefined;
  const flush = () => { if (cur.length) out.push({ id: `c${out.length + 1}`, order: out.length + 1, section: sec ?? null, title: sec ? nodes.get(sec)?.title ?? '' : '앞부분', sids: cur }); cur = []; chars = 0; };
  for (const b of st.blocks) {
    if (!b.translatable) continue;
    if (b.section !== sec) { flush(); sec = b.section; }
    for (const id of b.sids) { const t = sById.get(id)!.text; if (cur.length && (chars + t.length > 3500 || cur.length >= 35)) flush(); cur.push(id); chars += t.length; }
  }
  flush();
  return out;
}

export function summaryTargets(st: DocStructure) {
  const total = st.sentences.length;
  const out: { node: OutlineNode; sids: string[] }[] = [];
  const bySec = new Map<string | null, Block[]>(); st.blocks.forEach((b) => { if (!bySec.has(b.section)) bySec.set(b.section, []); bySec.get(b.section)!.push(b); });
  const collect = (n: OutlineNode): string[] => [...(bySec.get(n.id) ?? []).filter((b) => b.translatable && b.type !== 'heading' && b.type !== 'title').flatMap((b) => b.sids), ...n.children.flatMap(collect)];
  const walk = (ns: OutlineNode[]) => ns.forEach((n) => { const sids = collect(n); if (sids.length >= 2 && sids.length <= total * 0.6) out.push({ node: n, sids }); walk(n.children); });
  walk(st.outline);
  return out;
}

const NUM_RE = /\d+(?:[.,]\d+)*/g;
const CITE_RE = /\[[\d,\s–-]+\]/g;
const reEsc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Words of `keep` that occur in the source text (case-insensitive, whole word). */
export function keepIn(src: string, keep: string[]): string[] {
  return keep.filter((k) => k.trim() && new RegExp(`(^|[^A-Za-z0-9])${reEsc(k.trim())}($|[^A-Za-z0-9])`, 'i').test(src));
}
export function checkPreserved(src: string, ko: string, keep: string[] = []): string[] {
  const flags: string[] = []; const kon = ko.replace(/\s+/g, '');
  const lost = keepIn(src, keep).filter((k) => !ko.toLowerCase().includes(k.trim().toLowerCase()));
  if (lost.length) flags.push(`keep_mismatch:${lost.join(',')}`);
  const nums = [...new Set(src.match(NUM_RE) || [])].filter((n) => !kon.includes(n));
  if (nums.length) flags.push(`number_mismatch:${nums.join(',')}`);
  const cites = [...new Set(src.match(CITE_RE) || [])].filter((c) => !kon.includes(c.replace(/\s+/g, '')));
  if (cites.length) flags.push(`citation_mismatch:${cites.join(',')}`);
  return flags;
}
const normNum = (s: string) => s.replace(/[\s,]/g, '').replace(/[−–—]/g, '-').replace(/×/g, 'x');

const TRANSLATE_RULES = `You are a professional translator of scientific and engineering papers into Korean.
Translate every given sentence completely and faithfully into natural, formal academic Korean (평서문 "~다" 체).
Hard rules:
- Never omit, shorten, summarise, merge, split or add content. Exactly one output per input id.
- Preserve exactly: all numbers, signs, ranges, units (no conversion or rounding), variables and symbols (k_eff, R_b, φ, ΔT), superscript/subscript notation as written (10^4, R_b), equation numbers, citation markers ([3], [1, 2], (Smith et al., 2020)), and figure/table/equation/section numbers. Translate only the labels: Fig. 1 → 그림 1, Table 2 → 표 2, Eq. (2) → 식 (2), Section 5 → 5절.
- Keep the authors' certainty and causality exactly (may, suggest, is consistent with, attribute part of, cannot be excluded stay hedged). Never turn correlation into cause or a hypothesis into a conclusion. Never add experimental conditions or material properties.
- Proper nouns stay exactly as written in the source (Latin letters), never translated or transliterated into Hangul: names of people, institutions, universities, companies, products and brands, software and instruments, named models/methods/laws/equations (Fourier law → Fourier 법칙, Weibull distribution → Weibull 분포), datasets, journals, standards (ASTM D638) and acronyms (FEM, DFT, XRD). Translate only the generic words around them ("ANSYS software" → "ANSYS 소프트웨어"; "Smith et al." stays "Smith et al.").
- Every term in keep_original must appear in ko exactly as written (same spelling) wherever it occurs in the source sentence.
- Use the glossary translations consistently. For an important technical term not in the glossary, write "한국어(원어)" only at its first occurrence in this batch and list it in new_terms. Do not add parentheses to glossary terms.
- Headings: keep the section number, translate the title ("2.1. Specimen preparation" → "2.1. 시편 준비"); standard names: 초록, 서론, 재료 및 방법, 결과, 고찰, 결론, 참고문헌.
- A sentence marked ocr_uncertain or that is garbled or ambiguous: translate only what is there, set "uncertain": true and explain briefly in Korean in "note". Otherwise note is "".
- Use the preceding context only to resolve references; never move content between sentences.
Reply with ONLY this JSON: {"translations":[{"id":"s1","ko":"…","uncertain":false,"note":""}],"new_terms":[{"term":"…","ko":"…"}]}`;

const GLOSSARY_RULES = `From this excerpt of a scientific paper (title, abstract, headings, captions, opening text), list 20-60 key technical terms (multi-word terms allowed) with the standard Korean term used in Korean academic writing of that field. No general words, numbers, or proper nouns (names of people, institutions, products, software, named laws/models, acronyms): those stay in the original and must not be listed. Do not coin new words: if no standard Korean term exists, use the transliteration common in the field.
Reply with ONLY JSON: {"terms":[{"term":"strain amplitude","ko":"변형률 진폭"}]}`;

const SUMMARY_RULES = `Write a faithful Korean summary of one section of a scientific paper, grounded ONLY in the given sentences (no outside knowledge, no assumed conditions or material properties).
- Items by category: purpose (목적), method (방법), condition (실험·해석 조건), result (결과), limitation (한계). Include a category only if the section states it; list absent categories in "missing".
- Every item cites 1-4 supporting sentence ids in "evidence" (ids from the input only).
- kind "author_claim" when restating what the authors state; "interpretation" only when going beyond an explicit statement, phrased cautiously ("~로 볼 수 있다").
- Keep the authors' hedging.
- For each number mentioned add {"value" exactly as written in the source, "unit" (or ""), "condition": the condition/range it applies to as stated (or "원문에 명시되지 않음"), "sid"}.
- Avoid computing new values; if a derived value is truly useful put it in "calculations" [{"formula","inputs":[{"value","sid"}],"result"}].
- "text": concise Korean, 1-2 sentences, symbols and numbers unchanged.`;
const SUMMARY_SHAPE = `Reply with ONLY JSON: {"items":[{"category":"result","text":"…","kind":"author_claim","evidence":["s12"],"numbers":[{"value":"18","unit":"%","condition":"…","sid":"s12"}],"calculations":[]}],"missing":["limitation"]}`;
const OVERALL_EXTRA = `This is the OVERALL summary of the whole paper (the input holds the paper's sentences). Also add "keyPoints": 3-5 main points [{"text","evidence":[ids]}] and "keyNumbers": the paper's most important values [{"label","value","unit","condition","sid"}] — values exactly as written in the cited sentence.`;

const FIX_PROMPT = `Each image is a crop of a scientific paper page showing one equation or one table (in the order given below). For each, transcribe it faithfully:
- equation → LaTeX of exactly what is printed (keep the equation number, e.g. "... \\qquad (2)")
- table → a Markdown table reproducing every row and column as printed (header row first); note merged cells in "note".
If a crop is unreadable or not an equation/table, return "text": "" for it. Do not invent content.
Reply with ONLY JSON: {"items":[{"block":"b12","kind":"equation","text":"…","note":""}]}`;

export interface EngineStatus { running: boolean; phase: string; done: number; total: number; error: string | null; tier: Tier; stepSince: number; received: number; inflight: Record<string, { since: number; chars: number }> }

export class Engine {
  status: EngineStatus = { running: false, phase: '', done: 0, total: 0, error: null, tier: 'complex', stepSince: 0, received: 0, inflight: {} };
  focusOrder = 0;
  private ctl: AbortController | null = null;
  private listeners = new Set<() => void>();
  constructor(private c: Ctx, private paperId: string, private st: DocStructure, private title: string,
    private getState: () => { translated: Set<string>; doneChunks: Set<string>; glossary: { term: string; ko: string }[]; keep: string[]; fixes: Fix[]; summaries: Set<string>; trVersion: (sid: string) => number; annotations: Annotation[]; translations: Map<string, { text: string }> },
    private getPdf: () => PDFDocumentProxy | null) {}

  subscribe(fn: () => void) { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  private emit() { this.status = { ...this.status, inflight: { ...this.status.inflight } }; this.listeners.forEach((f) => f()); }
  private lastEmit = 0;
  private live = (key?: string) => ({ text }: { text: string }) => {
    this.status.received = text.length;
    if (key && this.status.inflight[key]) this.status.inflight[key].chars = text.length;
    const t = Date.now(); if (t - this.lastEmit > 400) { this.lastEmit = t; this.emit(); }
  };
  private phase(p: string) { this.status.phase = p; this.status.stepSince = Date.now(); this.status.received = 0; this.emit(); }
  stop() { this.ctl?.abort(); }

  get sById() { return new Map(this.st.sentences.map((s) => [s.id, s])); }

  /** Run everything still missing: glossary → equation/table review → translation (from the reading position) → summaries. */
  async run(tier: Tier, opts: { review?: boolean; summaries?: boolean } = {}) {
    if (this.status.running) return;
    if (!this.c.sample) { this.status.error = 'Claude 요청을 사용할 수 없는 화면입니다(Claude 앱이나 claude.ai에서 열어 주세요).'; this.emit(); return; }
    this.ctl = new AbortController();
    const signal = this.ctl.signal;
    this.status = { running: true, phase: '준비 중', done: 0, total: 0, error: null, tier, stepSince: Date.now(), received: 0, inflight: {} }; this.emit();
    try {
      const s = this.getState();
      // order: a quick glossary, then translation (what the reader is waiting for), then equation/table review, then summaries
      if (!s.glossary.length) { this.phase('용어집 만드는 중'); await this.glossary(signal); }
      await this.translateAll(tier, signal);
      if (opts.review !== false) await this.review(signal);
      if (opts.summaries !== false) await this.summarizeAll(tier, signal);
      this.status.phase = '완료';
    } catch (e: any) {
      this.status.error = e?.code ? sampleErrorText(e) : String(e?.message ?? e);
      if (e?.code === 'cancelled') this.status.error = null;
      this.status.phase = e?.code === 'cancelled' ? '중지됨' : '멈춤';
    } finally { this.status.running = false; this.ctl = null; this.emit(); }
  }

  private async glossary(signal: AbortSignal) {
    const parts: string[] = [];
    for (const b of this.st.blocks) {
      if (!['title', 'abstract', 'heading', 'caption', 'paragraph'].includes(b.type)) continue;
      parts.push(`[${b.type}] ${b.sids.map((x) => this.sById.get(x)!.text).join(' ')}`);
      if (parts.join('\n').length > 15000) break;
    }
    const out: any = await this.c.sample.json(`${GLOSSARY_RULES}\n\n${parts.join('\n')}`, { modelTier: 'default', signal, onText: this.live() });
    const terms = (Array.isArray(out?.terms) ? out.terms : []).filter((t: any) => t?.term && t?.ko).map((t: any) => ({ term: String(t.term).trim(), ko: String(t.ko).trim() }));
    await setDoc(sub(this.c, this.paperId, 'meta').doc('glossary'), { terms });
  }

  /** Equations and tables: crop the page region and have Claude transcribe it (LaTeX / Markdown table). */
  private async review(signal: AbortSignal) {
    const pdf = this.getPdf();
    const caps = await this.c.sample.limits().catch(() => null);
    if (!pdf || !caps?.images) return;
    const have = new Set(this.getState().fixes.map((f) => `${f.target}:${f.id}`));
    const blocks = this.st.blocks.filter((b) => (b.type === 'equation' || b.type === 'table') && !have.has(`block:${b.id}`));
    if (!blocks.length) return;
    const per = Math.max(1, Math.min(caps.images.maxCount ?? 4, 6));
    const fixes: Fix[] = [...this.getState().fixes];
    for (let i = 0; i < blocks.length; i += per) {
      const group = blocks.slice(i, i + per);
      this.phase(`수식·표 재구성 ${Math.min(i + per, blocks.length)}/${blocks.length}`);
      const imgs: Blob[] = [];
      for (const b of group) {
        const boxes = b.sids.flatMap((x) => this.sById.get(x)!.boxes).filter((r) => r.page === b.page);
        const pg = this.st.pages[b.page - 1];
        const y0 = Math.max(0, Math.min(...boxes.map((r) => r.y)) - 14), y1 = Math.min(pg.h, Math.max(...boxes.map((r) => r.y + r.h)) + 14);
        const x0 = Math.max(0, Math.min(...boxes.map((r) => r.x)) - 24), x1 = Math.min(pg.w, Math.max(...boxes.map((r) => r.x + r.w)) + 24);
        imgs.push(await renderBlob(pdf, b.page, 900, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }));
      }
      const list = group.map((b, k) => `${k + 1}. block ${b.id} (${b.type}); extracted text: ${b.sids.map((x) => this.sById.get(x)!.text).join(' ')}`).join('\n');
      const out: any = await this.c.sample.json(`${FIX_PROMPT}\n\n${list}`, { images: imgs, modelTier: 'default', signal, onText: this.live() });
      for (const it of Array.isArray(out?.items) ? out.items : []) {
        const b = group.find((g) => g.id === it?.block);
        if (!b || !String(it.text ?? '').trim()) continue;
        fixes.push({ target: 'block', id: b.id, kind: b.type === 'table' ? 'table' : 'equation', text: String(it.text).trim(), note: it.note ? String(it.note) : null });
      }
      await setDoc(sub(this.c, this.paperId, 'meta').doc('fixes'), { list: JSON.stringify(fixes) });
    }
  }

  private queue(): ChunkDef[] {
    const defs = chunkDefs(this.st);
    const done = this.getState().doneChunks;
    const f = this.focusOrder;
    const sBy = this.sById;
    return defs.filter((d) => !done.has(d.id)).sort((a, b) => {
      const pa = prio(a), pb = prio(b); return pa - pb;
    });
    function prio(d: ChunkDef) { const first = sBy.get(d.sids[0])!.order, last = sBy.get(d.sids[d.sids.length - 1])!.order; if (f >= first && f <= last) return -1e9; return first >= f ? first - f : 1e6 + (f - first); }
  }

  private async translateAll(tier: Tier, signal: AbortSignal) {
    const total = chunkDefs(this.st).length;
    let q = this.queue();
    this.status.total = total; this.status.done = total - q.length; this.emit();
    // two at a time; re-prioritise after each so jumps in the reading position are honoured
    const worker = async () => {
      for (;;) {
        if (signal.aborted) return;
        q = this.queue().filter((d) => !this.inflight.has(d.id));
        const d = q[0]; if (!d) return;
        this.inflight.add(d.id); this.status.inflight[d.id] = { since: Date.now(), chars: 0 };
        try { this.phase(`번역 중 · ${d.title || '앞부분'}`); await this.translateChunk(d, tier, signal); }
        finally { this.inflight.delete(d.id); delete this.status.inflight[d.id]; this.emit(); }
        this.status.done = total - this.queue().length; this.emit();
      }
    };
    await Promise.all([worker(), worker()]);
  }
  private inflight = new Set<string>();

  async translateChunk(d: ChunkDef, tier: Tier, signal?: AbortSignal) {
    const sBy = this.sById; const s = this.getState();
    const fixes = new Map(s.fixes.filter((f) => f.target === 'sentence').map((f) => [f.id, f.text]));
    const sents = d.sids.map((id) => sBy.get(id)!);
    const firstOrder = sents[0].order;
    const before = this.st.sentences.filter((x) => x.order < firstOrder && x.order >= firstOrder - 3).map((x) => x.text).join(' ');
    const bById = new Map(this.st.blocks.map((b) => [b.id, b]));
    const input = {
      paper_title: this.title, section: d.title, preceding_context: before,
      glossary: s.glossary.filter((g) => !s.keep.some((k) => k.trim().toLowerCase() === g.term.toLowerCase())).slice(0, 250),
      keep_original: keepIn(sents.map((x) => fixes.get(x.id) ?? x.text).join(' '), s.keep),
      sentences: sents.map((x) => ({ id: x.id, kind: bById.get(x.block)!.type, text: fixes.get(x.id) ?? x.text, ...(x.uncertain && !fixes.has(x.id) ? { ocr_uncertain: true } : {}) })),
    };
    const ref = sub(this.c, this.paperId, 'tr').doc(d.id);
    const out: any = await this.c.sample.json(`${TRANSLATE_RULES}\n\nINPUT:\n${JSON.stringify(input)}`, { modelTier: tier, signal, cache: false, onText: this.live(d.id) });
    const byId = new Map<string, any>((Array.isArray(out?.translations) ? out.translations : []).map((t: any) => [String(t?.id), t]));
    const items: Record<string, unknown> = {}; const missing: string[] = []; const changed: { sid: string; version: number; text: string }[] = [];
    for (const x of sents) {
      const t = byId.get(x.id); const ko = String(t?.ko ?? '').trim();
      if (!ko) { missing.push(x.id); continue; }
      const flags = checkPreserved(fixes.get(x.id) ?? x.text, ko, s.keep);
      if (t.uncertain) flags.push('model_uncertain');
      if (x.uncertain && !fixes.has(x.id)) flags.push('ocr_uncertain');
      const v = s.trVersion(x.id) + 1;
      items[x.id] = { text: ko, v, flags, note: t.note ? String(t.note) : null };
      changed.push({ sid: x.id, version: v, text: ko });
    }
    await setDoc(ref, { id: d.id, order: d.order, section: d.section, title: d.title, sids: d.sids, status: missing.length ? 'failed' : 'done', error: missing.length ? `${missing.length}개 문장이 응답에서 빠졌습니다. 다시 시도하세요.` : null, items, engine: 'claude', tier, updatedAt: Date.now() });
    const terms = (Array.isArray(out?.new_terms) ? out.new_terms : []).filter((t: any) => t?.term && t?.ko);
    if (terms.length) {
      const merged = [...s.glossary]; for (const t of terms) if (!merged.some((g) => g.term.toLowerCase() === String(t.term).toLowerCase())) merged.push({ term: String(t.term), ko: String(t.ko) });
      await setDoc(sub(this.c, this.paperId, 'meta').doc('glossary'), { terms: merged });
    }
    await this.reanchor(changed);
    await updateDoc(paperRef(this.c, this.paperId), { translated: this.getState().translated.size + changed.length, updatedAt: Date.now() }).catch(() => {});
    if (missing.length) throw Object.assign(new Error(`${missing.length}개 문장이 응답에서 빠져 이 구간을 멈췄습니다. “이어서 번역”으로 다시 시도하세요.`));
  }

  private async summarizeAll(tier: Tier, signal: AbortSignal) {
    const targets = [{ node: '__overall__' }, ...summaryTargets(this.st).map((t) => ({ node: t.node.id }))];
    const have = this.getState().summaries;
    const todo = targets.filter((t) => !have.has(t.node));
    // sections first, overall last (it benefits from nothing but reads best after the rest exists)
    todo.sort((a, b) => (a.node === '__overall__' ? 1 : 0) - (b.node === '__overall__' ? 1 : 0));
    for (const [i, t] of todo.entries()) {
      if (signal.aborted) return;
      this.phase(`요약 ${i + 1}/${todo.length}`);
      await this.summarize(t.node, tier, signal);
    }
  }

  async summarize(node: string, tier: Tier, signal?: AbortSignal) {
    const overall = node === '__overall__';
    const sBy = this.sById; const bById = new Map(this.st.blocks.map((b) => [b.id, b]));
    let sids: string[]; let title: string;
    if (overall) {
      const all = this.st.blocks.filter((b) => b.translatable && !['title', 'heading'].includes(b.type)).flatMap((b) => b.sids);
      const chars = all.reduce((n, id) => n + sBy.get(id)!.text.length, 0);
      sids = chars < 120_000 ? all : this.st.blocks.filter((b) => b.translatable && !['title', 'heading'].includes(b.type)).flatMap((b) => (b.type === 'abstract' ? b.sids : [b.sids[0], b.sids[b.sids.length - 1]])).filter((v, i, a) => a.indexOf(v) === i);
      title = '전체 논문';
    } else {
      const t = summaryTargets(this.st).find((x) => x.node.id === node); if (!t) return;
      sids = t.sids; title = t.node.title;
    }
    const pageOf = (id: string) => { const x = sBy.get(id)!; const p = x.boxes[0]?.page ?? bById.get(x.block)!.page; const pi = this.st.pages[p - 1]; const pr = pi?.printed ?? pi?.label; return pr && pr !== String(p) ? `PDF ${p} (인쇄 ${pr})` : `PDF ${p}`; };
    const input = { paper_title: this.title, section: title, sentences: sids.map((id) => ({ id, page: pageOf(id), text: sBy.get(id)!.text })) };
    const out: any = await this.c.sample.json(`${SUMMARY_RULES}\n${overall ? OVERALL_EXTRA + '\n' : ''}${SUMMARY_SHAPE}\n\nINPUT:\n${JSON.stringify(input)}`, { modelTier: tier, signal, cache: false, onText: this.live() });
    const allowed = new Set(sids);
    if (overall) this.st.sentences.forEach((x) => allowed.add(x.id));
    const verify = (value: string, sid: string) => { const x = sBy.get(sid); return !!x && allowed.has(sid) && normNum(x.text).includes(normNum(String(value))); };
    const items: SummaryItem[] = (Array.isArray(out?.items) ? out.items : []).map((it: any) => {
      const warnings: string[] = [];
      const ev0: string[] = (Array.isArray(it.evidence) ? it.evidence : []).map(String);
      const evidence = ev0.filter((e) => allowed.has(e));
      if (evidence.length < ev0.length) warnings.push('일부 근거 id가 해당 절에 없어 제외했습니다.');
      if (!evidence.length) warnings.push('근거 문장을 확인하지 못했습니다. 이 항목은 신뢰하지 마세요.');
      const numbers = (Array.isArray(it.numbers) ? it.numbers : []).map((n: any) => ({ value: String(n.value ?? ''), unit: String(n.unit ?? ''), condition: String(n.condition ?? ''), sid: String(n.sid ?? ''), verified: verify(n.value, n.sid) }));
      if (numbers.some((n: any) => !n.verified)) warnings.push('일부 수치를 인용 문장에서 찾지 못했습니다(확인 필요).');
      const calc = Array.isArray(it.calculations) ? it.calculations[0] : null;
      const calculation = calc ? { formula: String(calc.formula ?? ''), result: String(calc.result ?? ''), inputs: (calc.inputs ?? []).map((i: any) => ({ value: String(i.value), sid: String(i.sid), verified: verify(i.value, i.sid) })) } : null;
      if (calculation) warnings.push('앱이 계산한 값입니다. 원문에 직접 제시된 값이 아닙니다.');
      const cat = ['purpose', 'method', 'condition', 'result', 'limitation'].includes(it.category) ? it.category : 'result';
      return { category: cat as SummaryCategory, text: String(it.text ?? ''), kind: it.kind === 'interpretation' ? 'interpretation' : 'author_claim', evidence, numbers, calculation, warnings };
    });
    const present = new Set(items.map((i) => i.category));
    const missing = (['purpose', 'method', 'condition', 'result', 'limitation'] as SummaryCategory[]).filter((k) => !present.has(k));
    const keyPoints = overall && Array.isArray(out?.keyPoints) ? out.keyPoints.map((k: any) => ({ text: String(k.text ?? ''), evidence: (k.evidence ?? []).map(String).filter((e: string) => allowed.has(e)) })) : undefined;
    const keyNumbers = overall && Array.isArray(out?.keyNumbers) ? out.keyNumbers.map((k: any) => ({ label: String(k.label ?? ''), value: String(k.value ?? ''), unit: String(k.unit ?? ''), condition: String(k.condition ?? ''), sid: String(k.sid ?? ''), verified: verify(k.value, k.sid) })) : undefined;
    const sum: SectionSummary = { node, status: 'done', error: null, items, missing, engine: 'claude-code', keyPoints, keyNumbers, updatedAt: Date.now() };
    await setDoc(sub(this.c, this.paperId, 'sum').doc(node), { node, json: JSON.stringify(sum), updatedAt: Date.now() });
  }

  /** Phrase-level counterpart of a selection; verified against the other text, else null (caller expands). */
  async align(direction: 'source_to_korean' | 'korean_to_source', source: string, korean: string, selected: string): Promise<{ match: string; occurrence: number; low: boolean } | null> {
    if (!this.c.sample) return null;
    const other = direction === 'source_to_korean' ? korean : source;
    if (other.includes(selected.trim())) return { match: selected.trim(), occurrence: 1, low: false };
    const out: any = await this.c.sample.json(`Align a selected phrase between an English sentence and its Korean translation. Return in "match" the shortest contiguous substring of the OTHER sentence expressing the same meaning as the selected phrase, copied character-for-character. "occurrence" = which occurrence (1-based). If there is no clear contiguous counterpart, return match "" and confidence "none"; "low" if only approximate.
Reply with ONLY JSON: {"match":"…","occurrence":1,"confidence":"high|low|none"}
${JSON.stringify({ direction, source, korean, selected })}`, { modelTier: 'quick' });
    if (!out || out.confidence === 'none' || !String(out.match ?? '').trim()) return null;
    if (!other.includes(String(out.match))) return null;
    return { match: String(out.match), occurrence: Number(out.occurrence) || 1, low: out.confidence === 'low' };
  }

  /** After (re)translation keep highlights on the same meaning, or flag them for review. */
  private async reanchor(changed: { sid: string; version: number; text: string }[]) {
    if (!changed.length) return;
    const by = new Map(changed.map((c) => [c.sid, c]));
    for (const a0 of this.getState().annotations) {
      if (a0.deleted) continue;
      const a: Annotation = JSON.parse(JSON.stringify(a0)); let touched = false;
      for (const rg of a.tgt) {
        const ch = by.get(rg.sid); if (!ch || a.tgtVersions[rg.sid] === ch.version) continue;
        if (!this.st.blocks.find((b) => b.sids.includes(rg.sid))?.translatable) continue;
        touched = true;
        if (rg.whole) { rg.start = 0; rg.end = ch.text.length; rg.q = ch.text; }
        else {
          const q = rg.q ?? ''; const i = q ? ch.text.indexOf(q) : -1;
          if (i >= 0 && ch.text.indexOf(q, i + 1) < 0) { rg.start = i; rg.end = i + q.length; }
          else { rg.start = 0; rg.end = ch.text.length; rg.whole = true; rg.q = ch.text; a.precision = 'needs_review'; a.reason = '번역이 다시 생성되어 기존 대응 구절을 찾지 못했습니다. 문장 전체로 표시했으니 위치를 확인하세요.'; }
        }
        a.tgtVersions[rg.sid] = ch.version;
      }
      for (const sr of a.src) {
        const ch = by.get(sr.sid); if (!ch || a.tgt.some((x) => x.sid === sr.sid)) continue;
        a.tgt.push({ sid: sr.sid, start: 0, end: ch.text.length, q: ch.text, whole: true }); a.tgtVersions[sr.sid] = ch.version; touched = true;
        if (!sr.whole && a.precision !== 'needs_review') { a.precision = 'expanded'; a.reason = '하이라이트 이후 생성된 번역에 문장 단위로 연결했습니다.'; }
      }
      if (touched) { a.tgtQuote = a.tgt.map((x) => x.q ?? '').join(' … '); a.updatedAt = Date.now(); await setDoc(sub(this.c, this.paperId, 'ann').doc(a.id), { json: JSON.stringify(a), updatedAt: a.updatedAt }); }
    }
  }
}

export type { Sentence };
