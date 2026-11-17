// Layout analysis: positioned text items -> reading-ordered blocks, sentences and outline.
// Pure functions (no I/O) so they can be unit-tested with synthetic items.
import type { Block, BlockType, DocStructure, OutlineNode, PageInfo, Rect, Sentence, Seg, TextItem } from '../../shared/types.ts';
import { splitSentences } from './segment.ts';

export interface RawItem extends TextItem { page: number; bold: boolean; math: boolean }
export interface RawPage { n: number; w: number; h: number; items: RawItem[]; scanned: boolean; ocrConf?: number; label: string | null }
export interface Bookmark { title: string; page: number | null; y: number | null; children: Bookmark[] }

interface Line {
  page: number; region: number; col: 0 | 1 | 2; items: RawItem[]; cells: RawItem[][];
  x0: number; x1: number; y0: number; y1: number; fs: number; text: string;
  bold: boolean; math: boolean; table: boolean; colLeft: number; colRight: number;
}
interface Piece { item: RawItem; s: number; e: number; ts: number }
interface ProtoBlock { lines: Line[]; type: BlockType; level?: number; merged?: 'page' | 'column' }

const CAPTION_RE = /^(fig\.?|figure|table|tab\.|scheme|algorithm|chart|plate)\s*[0-9IVX]+[a-z]?\s*[.:|—–-](\s|$)/i;
const REFS_RE = /^((\d+|[IVX]+)\.?\s*)?(references|bibliography|works cited|literature cited|reference list)$/i;
const KNOWN_HEAD_RE = /^((\d+|[IVX]+|[A-Z])\.?\s*)?(abstract|introduction|background|related work|methods?|materials and methods|experimental( section| methods)?|results( and discussion)?|discussion|conclusions?|summary|acknowledg(e)?ments?|appendix( [A-Z])?|references|bibliography|nomenclature|keywords|limitations|future work)$/i;
// "2.1. Specimen preparation", "IV. RESULTS" — a short numbered title without sentence punctuation
const NUM_HEAD_RE = /^((\d+(\.\d+){0,3})\.?|[IVX]+\.)\s+[A-Z][A-Za-z0-9 ,:&()\-–—/']{1,70}$/;
const TERMINAL_RE =/[.!?:;]["'”’)\]]*$/;
export const OCR_UNCERTAIN = 80; // word confidence (0-100) below which a sentence is marked 'needs check'
const PAGE_NUM_RE = /^(page\s*)?(\d{1,4})(\s*(of|\/)\s*\d{1,4})?$/i;

const median = (a: number[]) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const pct = (a: number[], p: number) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.max(0, Math.floor(s.length * p)))]; };
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9À-￿]+/g, '');

function trimRange(str: string): [number, number] {
  let s = 0, e = str.length;
  while (s < e && /\s/.test(str[s])) s++;
  while (e > s && /\s/.test(str[e - 1])) e--;
  return [s, e];
}

// ---------- line building ----------
// 1) chain items horizontally (keeps super/subscripts with their line, keeps columns apart)
function buildChains(items: RawItem[]): Frag[] {
  const sorted = [...items].sort((a, b) => a.x - b.x || a.y - b.y);
  const chains: { items: RawItem[]; x1: number; ry0: number; ry1: number; refLen: number }[] = [];
  for (const it of sorted) {
    const fs = Math.max(it.fs, 4);
    let best: (typeof chains)[number] | null = null; let bestOv = 0;
    for (const c of chains) {
      const gap = it.x - c.x1;
      if (gap > Math.max(1.0 * fs, 5) || gap < -0.6 * fs) continue;
      const ov = Math.min(c.ry1, it.y + it.h) - Math.max(c.ry0, it.y);
      const need = 0.4 * Math.min(it.h, c.ry1 - c.ry0);
      if (ov >= need && ov > bestOv) { best = c; bestOv = ov; }
    }
    if (best) {
      best.items.push(it); best.x1 = Math.max(best.x1, it.x + it.w);
      const l = it.str.trim().length;
      if (l > best.refLen && it.h >= (best.ry1 - best.ry0) * 0.9) { best.ry0 = it.y; best.ry1 = it.y + it.h; best.refLen = l; }
    } else chains.push({ items: [it], x1: it.x + it.w, ry0: it.y, ry1: it.y + it.h, refLen: it.str.trim().length });
  }
  return chains.map((c) => mkFrag(c.items, c.ry0, c.ry1));
}
// 2) group chains into horizontal bands (same visual line across the page)
function bandsFromFrags(frags: Frag[]): Frag[][] {
  const sorted = [...frags].sort((a, b) => (a.ry0 + a.ry1) / 2 - (b.ry0 + b.ry1) / 2);
  const bands: { ry0: number; ry1: number; frags: Frag[] }[] = [];
  for (const f of sorted) {
    const b = bands[bands.length - 1];
    if (b) {
      const ov = Math.min(b.ry1, f.ry1) - Math.max(b.ry0, f.ry0);
      if (ov >= 0.5 * Math.min(f.ry1 - f.ry0, b.ry1 - b.ry0)) { b.frags.push(f); continue; }
    }
    bands.push({ ry0: f.ry0, ry1: f.ry1, frags: [f] });
  }
  return bands.map((b) => b.frags.sort((a, c) => a.x0 - c.x0));
}
interface Frag { items: RawItem[]; x0: number; x1: number; y0: number; y1: number; ry0: number; ry1: number }
function mkFrag(items: RawItem[], ry0?: number, ry1?: number): Frag {
  items.sort((a, b) => a.x - b.x);
  const y0 = Math.min(...items.map((i) => i.y)), y1 = Math.max(...items.map((i) => i.y + i.h));
  return { items, x0: Math.min(...items.map((i) => i.x)), x1: Math.max(...items.map((i) => i.x + i.w)), y0, y1, ry0: ry0 ?? y0, ry1: ry1 ?? y1 };
}

function joinItems(items: RawItem[]): string {
  let t = '';
  let prev: RawItem | null = null;
  let base: RawItem | null = null;
  for (const it of items) {
    const [s, e] = trimRange(it.str);
    const piece = it.str.slice(s, e);
    if (prev && needSpace(prev, it)) t += ' ';
    if (base && it.conf === undefined) t += scriptMark(base, it);
    t += piece; prev = it;
    if (!base || it.fs >= base.fs * 0.9) base = it;
  }
  return t;
}
/** '^' for a raised smaller run (superscript), '_' for a lowered one (subscript); keeps 10^4 from reading as 104. */
function scriptMark(base: RawItem, it: RawItem): string {
  if (it.fs >= base.fs * 0.85) return '';
  const bb = base.y + base.h, ib = it.y + it.h;
  if (ib < bb - 0.25 * base.fs) return '^';
  if (ib > bb + 0.1 * base.fs) return '_';
  return '';
}
function needSpace(a: RawItem, b: RawItem) {
  const gap = b.x - (a.x + a.w);
  if (/\s$/.test(a.str) || /^\s/.test(b.str)) return true;
  return gap > 0.12 * Math.max(a.fs, b.fs);
}

function mainFs(items: RawItem[]) {
  // font size of the item carrying the most characters (ignores super/subscripts)
  let best = items[0]; let bl = -1;
  for (const it of items) { const l = it.str.trim().length; if (l > bl) { bl = l; best = it; } }
  return best?.fs ?? 10;
}

function isMathText(t: string, items: RawItem[]) {
  const total = items.reduce((s, i) => s + i.str.trim().length, 0) || 1;
  const mathChars = items.filter((i) => i.math).reduce((s, i) => s + i.str.trim().length, 0);
  const sym = (t.replace(/ \| /g, ' ').match(/[=+−×·÷∑∏∫∂∇≤≥≈≠∝∞√±∈∉⊂⊆∪∩→←↔⇒^_αβγδεζηθλμνξπρστφχψωΓΔΘΛΞΠΣΦΨΩ″′]/g) || []).length;
  const words = (t.match(/[A-Za-z]{3,}/g) || []).length;
  const eqNum = /\(\s*\d{1,3}[a-z]?\s*\)\s*$/.test(t);
  if (mathChars / total > 0.4) return true;
  if (eqNum && /[=≈≤≥∝]/.test(t) && words <= 6) return true;
  return sym >= 3 && words <= 1 && t.length < 160;
}

// ---------- main analysis ----------
export function analyze(pages: RawPage[], bookmarks: Bookmark[]): DocStructure {
  const notes: string[] = [];
  const allItems = pages.flatMap((p) => p.items);
  // Body font size: char-weighted mode (0.5pt bins)
  const fsHist = new Map<number, number>();
  for (const it of allItems) { const k = Math.round(it.fs * 2) / 2; fsHist.set(k, (fsHist.get(k) || 0) + it.str.trim().length); }
  const bodyFs = [...fsHist.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 10;

  // 1) bands & frags per page
  const pageFrags = pages.map((p) => bandsFromFrags(buildChains(p.items)).map((frags) => ({ band: frags.flatMap((f) => f.items), frags })));

  // 2) header / footer detection
  const zoneKey = (txt: string) => txt.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
  const keyCount = new Map<string, Set<number>>();
  const zoneBands = pages.map((p, pi) => pageFrags[pi].filter(({ frags }) => {
    const y0 = Math.min(...frags.map((f) => f.y0)), y1 = Math.max(...frags.map((f) => f.y1));
    return y1 < p.h * 0.085 || y0 > p.h * 0.915;
  }));
  zoneBands.forEach((bands, pi) => bands.forEach(({ band }) => {
    const k = zoneKey(joinItems(band));
    if (!keyCount.has(k)) keyCount.set(k, new Set()); keyCount.get(k)!.add(pi);
  }));
  const minRepeat = Math.max(2, Math.ceil(pages.length * 0.4));
  const removed = new Set<RawItem>();
  const pageNumCands: { pi: number; num: number }[] = [];
  let hfCount = 0;
  zoneBands.forEach((bands, pi) => bands.forEach(({ band, frags }) => {
    const txt = joinItems(band).trim();
    const repeated = (keyCount.get(zoneKey(txt))?.size ?? 0) >= minRepeat;
    const fragTexts = frags.map((f) => joinItems(f.items).trim());
    const numFrag = fragTexts.find((t) => PAGE_NUM_RE.test(t));
    if (repeated || PAGE_NUM_RE.test(txt) || numFrag) {
      band.forEach((i) => removed.add(i)); hfCount++;
      for (const t of fragTexts) { const m = t.match(PAGE_NUM_RE); if (m) pageNumCands.push({ pi, num: +m[2] }); }
      const edge = txt.match(/^(\d{1,4})\s|\s(\d{1,4})$/);
      if (edge && !numFrag) pageNumCands.push({ pi, num: +(edge[1] || edge[2]) });
    }
  }));
  if (hfCount) notes.push(`머리말·꼬리말 ${hfCount}줄을 읽기 흐름에서 제외했습니다.`);
  // printed page numbers: most common (num - pageIndex) offset
  const offCount = new Map<number, number>();
  for (const c of pageNumCands) offCount.set(c.num - c.pi, (offCount.get(c.num - c.pi) || 0) + 1);
  const bestOff = [...offCount.entries()].sort((a, b) => b[1] - a[1])[0];
  const printed = new Map<number, string>();
  if (bestOff && bestOff[1] >= Math.min(2, pages.length)) for (const c of pageNumCands) if (c.num - c.pi === bestOff[0]) printed.set(c.pi, String(c.num));

  // 3) columns & lines per page
  let regionSeq = 0;
  const pageInfos: PageInfo[] = [];
  const allLines: Line[] = [];
  pages.forEach((p, pi) => {
    const bands = pageFrags[pi].map(({ frags }) => frags.map((f) => ({ ...f, items: f.items.filter((i) => !removed.has(i)) })).filter((f) => f.items.length).map((f) => mkFrag(f.items, f.ry0, f.ry1))).filter((fr) => fr.length);
    const frags = bands.flat();
    let gutter: number | null = null;
    if (frags.length >= 8) {
      let best = Infinity, bestX = 0;
      for (let x = p.w * 0.3; x <= p.w * 0.7; x += 2) {
        const c = frags.filter((f) => f.x0 < x && f.x1 > x).length;
        if (c < best || (c === best && Math.abs(x - p.w / 2) < Math.abs(bestX - p.w / 2))) { best = c; bestX = x; }
      }
      const left = frags.filter((f) => f.x1 <= bestX + 1).length;
      const right = frags.filter((f) => f.x0 >= bestX - 1).length;
      if (left >= 4 && right >= 4 && best <= 0.3 * frags.length) gutter = bestX;
    }
    pageInfos.push({ n: p.n, w: p.w, h: p.h, label: p.label, printed: printed.get(pi) ?? null, scanned: p.scanned, ocrConf: p.ocrConf, columns: gutter ? 2 : 1 });
    const lines: Line[] = [];
    for (const band of bands) {
      const groups: Record<0 | 1 | 2, Frag[]> = { 0: [], 1: [], 2: [] };
      if (gutter === null) groups[1] = band;
      else if (band.some((f) => f.x0 < gutter! - 1 && f.x1 > gutter! + 1)) groups[0] = band;
      else for (const f of band) (f.x1 <= gutter + 1 ? groups[1] : groups[2]).push(f);
      for (const col of [0, 1, 2] as const) {
        const fr = groups[col]; if (!fr.length) continue;
        const items = fr.flatMap((f) => f.items);
        const text = fr.map((f) => joinItems(f.items)).join(fr.length >= 3 ? ' | ' : ' ');
        const boldChars = items.filter((i) => i.bold).reduce((s, i) => s + i.str.trim().length, 0);
        const chars = items.reduce((s, i) => s + i.str.trim().length, 0) || 1;
        lines.push({
          page: p.n, region: 0, col, items, cells: fr.map((f) => f.items),
          x0: Math.min(...fr.map((f) => f.x0)), x1: Math.max(...fr.map((f) => f.x1)),
          y0: Math.min(...fr.map((f) => f.y0)), y1: Math.max(...fr.map((f) => f.y1)),
          fs: mainFs(items), text, bold: boldChars / chars > 0.7, math: !(fr.length >= 3) && isMathText(text, items),
          table: fr.length >= 3 && fr.filter((f) => joinItems(f.items).length <= 30).length >= fr.length - 1,
          colLeft: 0, colRight: p.w,
        });
      }
    }
    // reading order
    lines.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
    const ordered: Line[] = [];
    if (gutter === null) { const r = ++regionSeq; lines.forEach((l) => { l.region = r; ordered.push(l); }); }
    else {
      let pend: Line[] = [];
      const flush = () => {
        for (const c of [1, 2] as const) { const r = ++regionSeq; pend.filter((l) => l.col === c).forEach((l) => { l.region = r; ordered.push(l); }); }
        pend = [];
      };
      let fullRegion = 0;
      for (const l of lines) {
        if (l.col === 0) { if (pend.length || !fullRegion) { flush(); fullRegion = ++regionSeq; } l.region = fullRegion; ordered.push(l); }
        else {
          // a short last line of a full-width paragraph sits on one side of the gutter only
          const last = ordered[ordered.length - 1];
          if (fullRegion && !pend.length && last && last.region === fullRegion && l.col === 1 && l.y0 - last.y1 < 0.6 * l.fs && Math.abs(l.fs - last.fs) < 0.5 && Math.abs(l.x0 - last.x0) < 2) {
            l.col = 0; l.region = fullRegion; ordered.push(l); continue;
          }
          pend.push(l); fullRegion = 0;
        }
      }
      flush();
    }
    // table rows must come in runs (or sit next to a "Table N" caption); otherwise it is a
    // justified text line with wide word gaps
    ordered.forEach((l, i) => {
      if (!l.table) return;
      const near = (o?: Line) => !!o && o.region === l.region && (o.table || /^(table|tab\.)\s*[0-9IVX]/i.test(o.text));
      if (!near(ordered[i - 1]) && !near(ordered[i + 1])) {
        l.table = false; l.cells = [l.items]; l.text = joinItems(l.items); l.math = isMathText(l.text, l.items);
      }
    });
    // column edges per region
    const byRegion = new Map<number, Line[]>();
    ordered.forEach((l) => { if (!byRegion.has(l.region)) byRegion.set(l.region, []); byRegion.get(l.region)!.push(l); });
    for (const ls of byRegion.values()) {
      const L = pct(ls.map((l) => l.x0), 0.1), R = pct(ls.map((l) => l.x1), 0.9);
      ls.forEach((l) => { l.colLeft = L; l.colRight = R; });
    }
    // merge consecutive full-width (col 0) regions so centered title lines form one flow
    allLines.push(...ordered);
  });
  const twoCol = pageInfos.filter((p) => p.columns === 2).map((p) => p.n);
  if (twoCol.length) notes.push(`2단 편집을 감지한 페이지: ${twoCol.join(', ')} (왼쪽 단 → 오른쪽 단 순서로 복원)`);
  const scannedPages = pageInfos.filter((p) => p.scanned).map((p) => p.n);

  // 4) line gaps statistics
  const gaps: number[] = [];
  for (let i = 1; i < allLines.length; i++) {
    const a = allLines[i - 1], b = allLines[i];
    if (a.region === b.region && Math.abs(a.fs - b.fs) < 0.5) gaps.push(b.y0 - a.y1);
  }
  const medGap = Math.max(0, median(gaps.filter((g) => g > -2 && g < bodyFs * 2)));

  // 5) group lines into proto blocks
  const isOcr = (l: Line) => l.items[0]?.conf !== undefined;
  const headingLike = (l: Line) => !l.table && ((isOcr(l) ? (l.fs >= bodyFs * 1.3 && l.text.length < 100 && !/[=]/.test(l.text) && /[A-Za-z]{3,}/.test(l.text)) : (l.bold || l.fs >= bodyFs * 1.12)) || NUM_HEAD_RE.test(l.text) || KNOWN_HEAD_RE.test(l.text.replace(/[.:]$/, '').trim())) && l.text.length < 130 && !CAPTION_RE.test(l.text) && !l.math && (!TERMINAL_RE.test(l.text) || /^(\d+(\.\d+)*|[IVX]+|[A-Z])\.?$/.test(l.text.trim()) || /^(\d+(\.\d+)*|[IVX]+|[A-Z])\.\s+\S.*[^.]$/.test(l.text) || KNOWN_HEAD_RE.test(l.text.replace(/[.:]$/, '').trim()));
  const protos: ProtoBlock[] = [];
  let inRefs = false;
  let cur: Line[] = [];
  const flushCur = () => { if (cur.length) protos.push({ lines: cur, type: 'paragraph' }); cur = []; };
  for (let i = 0; i < allLines.length; i++) {
    const b = allLines[i];
    const a = cur[cur.length - 1];
    let brk = !a;
    if (a) {
      const sameFlow = a.region === b.region && a.page === b.page;
      const gap = b.y0 - a.y1;
      if (!sameFlow) brk = true;
      else if (gap > medGap + 0.45 * Math.max(a.fs, b.fs)) brk = true;
      else if (Math.abs(b.fs - a.fs) > (isOcr(a) ? 0.2 : 0.12) * Math.max(a.fs, b.fs)) brk = true;
      else if (headingLike(a) && !headingLike(b)) brk = true;
      else if (headingLike(b) && !headingLike(a)) brk = true;
      else if (CAPTION_RE.test(b.text)) brk = true;
      else if (a.math !== b.math || a.table !== b.table) brk = true;
      else if (b.math && a.math && /\(\s*\d{1,3}[a-z]?\s*\)\s*$/.test(a.text)) brk = true;
      else if (inRefs) brk = /^(\[\d+\]|\d+\.\s)/.test(b.text.trim());
      else if (TERMINAL_RE.test(a.text) && a.x1 < a.colRight - 1.5 * a.fs) brk = true;
      else if (TERMINAL_RE.test(a.text) && b.x0 > b.colLeft + 0.6 * b.fs && b.x0 - a.x0 > 0.6 * b.fs) brk = true;
    }
    if (brk) flushCur();
    cur.push(b);
    if (headingLike(b) && REFS_RE.test(b.text.trim())) inRefs = true;
  }
  flushCur();

  // 6) classify
  const blockText = (pb: ProtoBlock) => pb.lines.map((l) => l.text).join(' ');
  let titleDone = false; let titlePage = -1; let seenHeadingOrAbstract = false; inRefs = false; let inAbstract = false;
  const headFs = new Set<number>();
  for (const pb of protos) {
    const t = blockText(pb).trim();
    const l0 = pb.lines[0];
    const fs = l0.fs;
    const page = pages.find((p) => p.n === l0.page)!;
    const isHeading = pb.lines.length <= 3 && pb.lines.every(headingLike) && t.length <= 160;
    if (!titleDone && l0.page <= pages[0].n + 1 && fs >= bodyFs * 1.25 && l0.y0 < page.h * 0.45 && !seenHeadingOrAbstract) { pb.type = 'title'; titleDone = true; titlePage = l0.page; continue; }
    if (isHeading && REFS_RE.test(t)) { pb.type = 'heading'; inRefs = true; inAbstract = false; seenHeadingOrAbstract = true; continue; }
    if (inRefs) {
      if (isHeading && KNOWN_HEAD_RE.test(t) && !REFS_RE.test(t)) { inRefs = false; } else { pb.type = 'reference'; continue; }
    }
    if (isHeading) {
      pb.type = 'heading'; seenHeadingOrAbstract = true;
      inAbstract = /^abstract$/i.test(t.replace(/[.:—–-]+$/, '').trim());
      headFs.add(Math.round(fs * 2) / 2);
      continue;
    }
    if (/^abstract\b/i.test(t) || inAbstract) { pb.type = 'abstract'; seenHeadingOrAbstract = true; continue; }
    if (CAPTION_RE.test(t)) { pb.type = 'caption'; continue; }
    if (pb.lines.every((l) => l.math)) { pb.type = 'equation'; continue; }
    if (pb.lines.filter((l) => l.table).length >= Math.ceil(pb.lines.length / 2)) { pb.type = 'table'; continue; }
    if (titleDone && !seenHeadingOrAbstract && l0.page === titlePage) { pb.type = 'authors'; continue; }
    if (fs <= bodyFs * 0.85 && l0.y0 > page.h * 0.7) { pb.type = 'footnote'; continue; }
    if (fs <= bodyFs * 0.85 && /^(\*|†|‡|\d{1,2}\s)/.test(t)) { pb.type = 'footnote'; continue; }
    pb.type = 'paragraph';
  }
  // heading levels
  const fsRank = [...headFs].sort((a, b) => b - a);
  for (const pb of protos) {
    if (pb.type !== 'heading') continue;
    const t = blockText(pb).trim();
    const m = t.match(/^(\d+(?:\.\d+)*)\.?\s/);
    if (m) pb.level = Math.min(4, m[1].split('.').length);
    else if (/^[IVX]+\.\s/.test(t)) pb.level = 1;
    else if (/^[A-Z]\.\s/.test(t)) pb.level = 2;
    else if (KNOWN_HEAD_RE.test(t)) pb.level = 1;
    else pb.level = Math.min(4, fsRank.indexOf(Math.round(pb.lines[0].fs * 2) / 2) + 1 || 2);
  }

  // 7) merge paragraphs continued across columns / pages
  const merged: ProtoBlock[] = [];
  const isPara = (pb: ProtoBlock) => pb.type === 'paragraph' || pb.type === 'abstract';
  let mergeCount = 0;
  for (let i = 0; i < protos.length; i++) {
    const pb = protos[i];
    if (isPara(pb)) {
      // find the last paragraph in merged that ended a flow without terminal punctuation
      const prevIdx = merged.length - 1;
      let k = prevIdx;
      while (k >= 0 && ['caption', 'table', 'equation', 'footnote'].includes(merged[k].type) && merged[k].lines[0].region !== pb.lines[0].region) k--;
      const prev = k >= 0 ? merged[k] : null;
      if (prev && isPara(prev) && prev.type === pb.type) {
        const pl = prev.lines[prev.lines.length - 1], nl = pb.lines[0];
        const flowChange = pl.region !== nl.region;
        const pageChange = pl.page !== nl.page;
        // only the first block of the new flow may continue
        const firstOfFlow = !merged.slice(k + 1).some((m) => m.lines[0].region === nl.region) && !protos.slice(0, i).some((q) => q !== prev && q.lines[0].region === nl.region && q.lines[0].y0 < nl.y0);
        if (flowChange && firstOfFlow && !TERMINAL_RE.test(pl.text.trim()) && !(nl.x0 > nl.colLeft + 0.6 * nl.fs && /^[A-Z]/.test(nl.text))) {
          prev.lines.push(...pb.lines); prev.merged = pageChange ? 'page' : 'column'; mergeCount++;
          // move floats that sat between into place after the merged paragraph (already after it)
          continue;
        }
      }
    }
    merged.push(pb);
  }
  if (mergeCount) notes.push(`단·페이지를 넘어 이어지는 문단 ${mergeCount}개를 하나로 연결했습니다.`);

  // 8) build blocks & sentences
  const blocks: Block[] = [];
  const sentences: Sentence[] = [];
  let bid = 0, sid = 0;
  for (const pb of merged) {
    const { text, pieces } = buildText(pb.lines, pb.type === 'table');
    if (!text.trim()) continue;
    const id = `b${++bid}`;
    const translatable = ['title', 'heading', 'abstract', 'paragraph', 'caption', 'footnote'].includes(pb.type);
    const ranges: [number, number][] = ['paragraph', 'abstract', 'caption', 'footnote'].includes(pb.type) ? splitSentences(text) : [trimRange(text)];
    const sids: string[] = [];
    for (const [rs, re] of ranges) {
      const segs: Seg[] = [];
      for (const p of pieces) {
        const pe = p.ts + (p.e - p.s);
        const a = Math.max(rs, p.ts), b = Math.min(re, pe);
        if (b > a) segs.push({ item: p.item.id, page: p.item.page, s: p.s + (a - p.ts), e: p.s + (b - p.ts), ts: a - rs });
      }
      const s: Sentence = { id: `s${++sid}`, block: id, text: text.slice(rs, re), segs, boxes: boxesFor(segs, pieces), order: sid };
      if (segs.some((g) => { const it = pieces.find((p) => p.item.id === g.item)?.item; return it?.conf !== undefined && it.conf < OCR_UNCERTAIN; })) s.uncertain = true;
      sentences.push(s); sids.push(s.id);
    }
    const pagesOf = [...new Set(pb.lines.map((l) => l.page))];
    blocks.push({ id, type: pb.type, level: pb.level, page: pagesOf[0], pages: pagesOf, section: null, sids, translatable, merged: pb.merged });
  }

  // 9) outline
  const sentById = new Map(sentences.map((s) => [s.id, s]));
  const blockTop = (b: Block) => { const s = sentById.get(b.sids[0]); const bx = s?.boxes[0]; return bx ? { page: bx.page, y: bx.y } : { page: b.page, y: 0 }; };
  const blockStr = (b: Block) => b.sids.map((x) => sentById.get(x)!.text).join(' ');
  let nid = 0;
  let outline: OutlineNode[] = [];
  const flatNodes: OutlineNode[] = [];
  if (bookmarks.length) {
    const used = new Set<string>();
    const conv = (bm: Bookmark, level: number): OutlineNode => {
      let anchor: Block | null = null;
      const nt = norm(bm.title);
      if (bm.page) {
        const cands = blocks.filter((b) => b.pages.includes(bm.page!) && !used.has(b.id));
        anchor = cands.find((b) => ['heading', 'title'].includes(b.type) && (norm(blockStr(b)).startsWith(nt.slice(0, 24)) || nt.startsWith(norm(blockStr(b)).slice(0, 24)))) ?? null;
        if (!anchor) anchor = cands.filter((b) => { const t = blockTop(b); return t.page === bm.page && (bm.y === null || t.y >= bm.y - 6); }).sort((a, b) => blockTop(a).y - blockTop(b).y)[0] ?? null;
      }
      if (anchor) used.add(anchor.id);
      const node: OutlineNode = { id: `o${++nid}`, title: bm.title.trim(), level, block: anchor?.id ?? null, page: bm.page ?? (anchor?.page ?? 1), source: 'bookmark', children: [] };
      flatNodes.push(node);
      node.children = bm.children.map((c) => conv(c, level + 1));
      return node;
    };
    outline = bookmarks.map((b) => conv(b, 1));
    notes.push('PDF 북마크(목차)를 기준으로 outline을 구성했습니다.');
  } else {
    const stack: OutlineNode[] = [];
    const abs = blocks.find((b) => b.type === 'abstract');
    const firstHead = blocks.find((b) => b.type === 'heading');
    const mk = (b: Block, title: string, level: number) => {
      const node: OutlineNode = { id: `o${++nid}`, title, level, block: b.id, page: b.page, source: 'heading', children: [] };
      while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
      if (stack.length) stack[stack.length - 1].children.push(node); else outline.push(node);
      stack.push(node); flatNodes.push(node);
    };
    if (abs && (!firstHead || blocks.indexOf(abs) < blocks.indexOf(firstHead)) && !/^abstract$/i.test(firstHead ? blockStr(firstHead) : '')) mk(abs, 'Abstract', 1);
    for (const b of blocks) if (b.type === 'heading') mk(b, blockStr(b), b.level ?? 1);
    notes.push(blocks.some((b) => b.type === 'heading') ? 'PDF 북마크가 없어 본문 제목(글꼴·번호 체계)으로 outline을 추정했습니다. 계층은 확인이 필요할 수 있습니다.' : '제목 계층을 찾지 못해 outline이 비어 있습니다.');
  }
  // 10) section assignment by anchor order
  const blockIdx = new Map(blocks.map((b, i) => [b.id, i]));
  const anchors = flatNodes.filter((n) => n.block).sort((a, b) => blockIdx.get(a.block!)! - blockIdx.get(b.block!)! || b.level - a.level);
  let ai = 0; let curSec: string | null = null;
  blocks.forEach((b, i) => {
    while (ai < anchors.length && blockIdx.get(anchors[ai].block!)! <= i) { curSec = anchors[ai].id; ai++; }
    b.section = curSec;
  });

  const kind = scannedPages.length === 0 ? 'text' : scannedPages.length === pages.length ? 'scanned' : 'mixed';
  if (scannedPages.length) notes.push(`스캔(이미지) 페이지 ${scannedPages.join(', ')}는 OCR로 인식했습니다. 신뢰도가 낮은 문장은 '확인 필요'로 표시됩니다.`);
  if (blocks.some((b) => b.type === 'equation')) notes.push('수식은 텍스트 레이어 기준으로 추출되어 위첨자·아래첨자·분수 구조가 평탄화될 수 있습니다. 수식은 번역하지 않고 원문을 유지합니다.');
  if (blocks.some((b) => b.type === 'table')) notes.push('표 본문은 셀을 " | "로 구분해 원문 그대로 유지합니다(표 캡션은 번역). 병합 셀 구조는 보존되지 않습니다.');
  return { pages: pageInfos, blocks, sentences, outline, kind, notes };
}

function buildText(lines: Line[], table: boolean): { text: string; pieces: Piece[] } {
  let text = '';
  const pieces: Piece[] = [];
  lines.forEach((line, li) => {
    if (li > 0) {
      const last = pieces[pieces.length - 1];
      const firstNext = line.items.find((i) => i.str.trim());
      const nextStr = firstNext ? firstNext.str.trim() : '';
      if (!table && last && /[A-Za-z]-$/.test(text) && /^[a-z]/.test(nextStr)) {
        // de-hyphenate: drop the trailing hyphen from the mapping and the text
        text = text.slice(0, -1); last.e -= 1;
      } else if (!table && /[A-Za-z][–—/]$/.test(text) && /^[A-Za-z]/.test(nextStr)) {
        // a compound broken at a dash or slash ('fatigue–' + 'conductivity'): join without a space
      } else text += table ? '\n' : ' ';
    }
    line.cells.forEach((cell, ci) => {
      if (ci > 0) text += line.cells.length >= 3 ? ' | ' : ' ';
      let prev: RawItem | null = null;
      let base: RawItem | null = null;
      for (const it of cell) {
        const [s, e] = trimRange(it.str);
        if (e <= s) continue;
        if (prev && needSpace(prev, it)) text += ' ';
        if (base && it.conf === undefined) text += scriptMark(base, it);
        pieces.push({ item: it, s, e, ts: text.length });
        text += it.str.slice(s, e); prev = it;
        if (!base || it.fs >= base.fs * 0.9) base = it;
      }
    });
  });
  return { text, pieces };
}

function boxesFor(segs: Seg[], pieces: Piece[]): Rect[] {
  const out: Rect[] = [];
  for (const g of segs) {
    const it = pieces.find((p) => p.item.id === g.item)?.item; if (!it) continue;
    const L = it.str.length || 1;
    const x = it.x + (it.w * g.s) / L, w = (it.w * (g.e - g.s)) / L;
    const last = out[out.length - 1];
    if (last && last.page === it.page && Math.abs(last.y - it.y) < it.h * 0.6 && x >= last.x - 1) {
      const x1 = Math.max(last.x + last.w, x + w); last.y = Math.min(last.y, it.y); last.h = Math.max(last.h, it.h); last.w = x1 - last.x;
    } else out.push({ page: it.page, x, y: it.y, w, h: it.h });
  }
  return out;
}
