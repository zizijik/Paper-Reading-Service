// Client-side indexes over the server's document structure and helpers that map between
// PDF text items, sentence character ranges and PDF rectangles.
import type { Block, DocStructure, OutlineNode, Range, Rect, Sentence, TextItem } from '../../shared/types';

export interface DocModel {
  st: DocStructure;
  sById: Map<string, Sentence>;
  bById: Map<string, Block>;
  nodeById: Map<string, OutlineNode>;
  flatNodes: OutlineNode[];
  /** item id -> list of sentence segments that use it */
  itemSegs: Map<string, { sid: string; s: number; e: number; ts: number }[]>;
  /** page -> sentences with boxes on that page (for position lookups) */
  pageSents: Map<number, { sid: string; order: number; boxes: Rect[] }[]>;
}

export function buildModel(st: DocStructure): DocModel {
  const sById = new Map(st.sentences.map((s) => [s.id, s]));
  const bById = new Map(st.blocks.map((b) => [b.id, b]));
  const nodeById = new Map<string, OutlineNode>();
  const flatNodes: OutlineNode[] = [];
  const walk = (ns: OutlineNode[]) => ns.forEach((n) => { nodeById.set(n.id, n); flatNodes.push(n); walk(n.children); });
  walk(st.outline);
  const itemSegs = new Map<string, { sid: string; s: number; e: number; ts: number }[]>();
  const pageSents = new Map<number, { sid: string; order: number; boxes: Rect[] }[]>();
  for (const s of st.sentences) {
    for (const g of s.segs) {
      if (!itemSegs.has(g.item)) itemSegs.set(g.item, []);
      itemSegs.get(g.item)!.push({ sid: s.id, s: g.s, e: g.e, ts: g.ts });
    }
    const byPage = new Map<number, Rect[]>();
    s.boxes.forEach((b) => { if (!byPage.has(b.page)) byPage.set(b.page, []); byPage.get(b.page)!.push(b); });
    for (const [p, boxes] of byPage) { if (!pageSents.has(p)) pageSents.set(p, []); pageSents.get(p)!.push({ sid: s.id, order: s.order, boxes }); }
  }
  return { st, sById, bById, nodeById, flatNodes, itemSegs, pageSents };
}

/** Convert character ranges within PDF items into sentence ranges. */
export function itemRangesToSentenceRanges(m: DocModel, parts: { item: string; start: number; end: number }[]): Range[] {
  const acc = new Map<string, { start: number; end: number }>();
  for (const p of parts) {
    for (const g of m.itemSegs.get(p.item) ?? []) {
      const a = Math.max(p.start, g.s), b = Math.min(p.end, g.e);
      if (b <= a) continue;
      const rs = g.ts + (a - g.s), re = g.ts + (b - g.s);
      const cur = acc.get(g.sid);
      acc.set(g.sid, cur ? { start: Math.min(cur.start, rs), end: Math.max(cur.end, re) } : { start: rs, end: re });
    }
  }
  return [...acc.entries()].map(([sid, r]) => ({ sid, ...r })).sort((a, b) => m.sById.get(a.sid)!.order - m.sById.get(b.sid)!.order);
}

// Text measurement used to place character sub-ranges inside a PDF item (proportional to glyph widths).
const mctx = typeof document !== 'undefined' ? document.createElement('canvas').getContext('2d') : null;
export function measure(str: string, fontPx = 10) {
  if (!mctx) return str.length * fontPx * 0.5;
  mctx.font = `${fontPx}px "Times New Roman", serif`;
  return mctx.measureText(str).width;
}

/** PDF-space rectangles covering a sentence range. Needs the page's items. */
export function sentenceRangeRects(m: DocModel, r: Range, itemsById: Map<string, TextItem & { page: number }>): Rect[] {
  const s = m.sById.get(r.sid); if (!s) return [];
  const out: Rect[] = [];
  for (const g of s.segs) {
    const segLen = g.e - g.s;
    const a = Math.max(r.start, g.ts), b = Math.min(r.end, g.ts + segLen);
    if (b <= a) continue;
    const it = itemsById.get(g.item);
    if (!it) { // items of that page not loaded yet: fall back to the sentence line boxes
      continue;
    }
    const is = g.s + (a - g.ts), ie = g.s + (b - g.ts);
    const full = measure(it.str) || 1;
    const x0 = it.x + (it.w * measure(it.str.slice(0, is))) / full;
    const x1 = it.x + (it.w * measure(it.str.slice(0, ie))) / full;
    out.push({ page: g.page, x: x0, y: it.y, w: Math.max(1, x1 - x0), h: it.h });
  }
  return mergeRects(out);
}

export function mergeRects(rs: Rect[]): Rect[] {
  const out: Rect[] = [];
  for (const r of rs) {
    const last = out[out.length - 1];
    if (last && last.page === r.page && Math.abs(last.y - r.y) < r.h * 0.5 && r.x <= last.x + last.w + r.h * 0.6 && r.x >= last.x - 1) {
      const x1 = Math.max(last.x + last.w, r.x + r.w); last.w = x1 - last.x; last.h = Math.max(last.h, r.h); last.y = Math.min(last.y, r.y);
    } else out.push({ ...r });
  }
  return out;
}

export function pageText(m: DocModel, page: number) {
  const p = m.st.pages[page - 1];
  const printed = p?.printed ?? p?.label;
  return printed && printed !== String(page) ? `PDF ${page}쪽 (인쇄 ${printed}쪽)` : `PDF ${page}쪽`;
}

export function sentencePage(m: DocModel, sid: string) {
  const s = m.sById.get(sid);
  return s?.boxes[0]?.page ?? (s ? m.bById.get(s.block)?.page ?? 1 : 1);
}

/** The outline node path for a block's section (for breadcrumbs). */
export function sectionTitle(m: DocModel, sid: string) {
  const s = m.sById.get(sid); if (!s) return '';
  const b = m.bById.get(s.block); if (!b?.section) return '';
  return m.nodeById.get(b.section)?.title ?? '';
}

/** Character offset of (node, offset) within container's text content. */
export function textOffsetWithin(container: Node, node: Node, offset: number): number {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let pos = 0;
  if (node.nodeType !== Node.TEXT_NODE) {
    // offset counts child nodes: start of `node` + text length of the children before `offset`
    let n = walker.nextNode();
    while (n && !node.contains(n)) { pos += (n.textContent ?? '').length; n = walker.nextNode(); }
    for (const k of Array.from(node.childNodes).slice(0, offset)) pos += (k.textContent ?? '').length;
    return pos;
  }
  let n = walker.nextNode();
  while (n) {
    if (n === node) return pos + offset;
    pos += (n.textContent ?? '').length;
    n = walker.nextNode();
  }
  return pos;
}
