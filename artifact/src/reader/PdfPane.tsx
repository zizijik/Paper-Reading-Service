// Original PDF pane. Only pages near the viewport get a canvas + text layer (virtualised),
// so long papers stay light on mobile memory.
import { forwardRef, memo, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import type { Annotation, PageInfo, Rect, TextItem } from '../../../shared/types';
import { type DocModel, measure, sentenceRangeRects } from '../docmodel';

export interface PaneHandle {
  /** atY: put the sentence this many px below the pane's top (default: 30% of the pane height). */
  scrollToSid(sid: string, opts?: { smooth?: boolean; atY?: number }): void;
  anchorSid(): string | null;
  /** Current distance (px) of the sentence's first line from the pane's top, if laid out. */
  offsetOf?(sid: string): number | null;
  el(): HTMLElement | null;
}

/** Typical body-text line height of the paper in PDF points (median sentence-box height). */
const bodyCache = new WeakMap<object, number>();
export function bodyLine(model: DocModel): number {
  const hit = bodyCache.get(model.st); if (hit) return hit;
  const hs = model.st.sentences.flatMap((s) => s.boxes.map((b) => b.h)).filter((h) => h > 3 && h < 40).sort((a, b) => a - b);
  const v = hs.length ? hs[Math.floor(hs.length / 2)] : 10;
  bodyCache.set(model.st, v); return v;
}
export const READ_PX = 13; // auto zoom aims for body text at least this many CSS px tall
/** Zoom factor (relative to fit-to-width) that makes body text readable: 1 … 2.2 (about one column wide). */
export function autoZoom(model: DocModel, width: number): number {
  const maxW = Math.max(...model.st.pages.map((p) => p.w));
  const fit = Math.max(0.05, (width - 16) / maxW);
  return Math.min(2.2, Math.max(1, READ_PX / (bodyLine(model) * fit)));
}
/** zoom <= 0 means automatic. */
export function paneScale(model: DocModel, width: number, zoom: number): number {
  const maxW = Math.max(...model.st.pages.map((p) => p.w));
  return Math.max(0.2, ((width - 16) / maxW) * (zoom > 0 ? zoom : autoZoom(model, width)));
}

type Items = (TextItem & { page: number })[];
// The page's text items come from the artifact store (set by the reader).
let itemLoader: ((docId: string, page: number) => Promise<Items>) | null = null;
export function setItemLoader(f: (docId: string, page: number) => Promise<Items>) { itemLoader = f; }
export function loadItems(docId: string, page: number): Promise<Items> {
  if (!itemLoader) return Promise.reject(new Error('no item loader'));
  return itemLoader(docId, page);
}
export type { TextItem };

const GAP = 12;
const TK = 2; // text-layer internal scale (PDF pt x 2)
const DPR = () => Math.min(2, window.devicePixelRatio || 1);

interface Props {
  docId: string;
  model: DocModel;
  pdf: PDFDocumentProxy | null;
  pdfError: string | null;
  zoom: number;
  annotations: Annotation[];
  activeSid: string | null;
  flashSid: string | null;
  onSentenceClick(sid: string): void;
  onScrolled(): void;
}

export const PdfPane = forwardRef<PaneHandle, Props>(function PdfPane(props, ref) {
  const { model, zoom } = props;
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  const [view, setView] = useState({ top: 0, h: 800 });
  const pages = model.st.pages;
  const maxW = Math.max(...pages.map((p) => p.w));
  const scale = paneScale(model, width, zoom);
  const tops = useMemo(() => {
    const t: number[] = []; let y = GAP;
    for (const p of pages) { t.push(y); y += p.h * scale + GAP; }
    t.push(y);
    return t;
  }, [pages, scale]);

  useLayoutEffect(() => {
    const el = box.current!;
    const ro = new ResizeObserver(() => { setWidth(el.clientWidth); setView({ top: el.scrollTop, h: el.clientHeight }); });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const el = box.current!;
    let raf = 0;
    const on = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => { setView({ top: el.scrollTop, h: el.clientHeight }); props.onScrolled(); }); };
    el.addEventListener('scroll', on, { passive: true });
    return () => { el.removeEventListener('scroll', on); cancelAnimationFrame(raf); };
  }, [props.onScrolled]);

  const pageAt = (y: number) => { let lo = 0, hi = pages.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (tops[mid] <= y) lo = mid; else hi = mid - 1; } return lo; };

  useImperativeHandle(ref, () => ({
    el: () => box.current,
    scrollToSid(sid, opts) {
      const el = box.current; const s = model.sById.get(sid); if (!el || !s) return;
      const b = s.boxes[0]; if (!b) return;
      const top = tops[b.page - 1] + b.y * scale - (opts?.atY ?? el.clientHeight * 0.3);
      const contentW = maxW * scale + 16;
      const left = contentW > el.clientWidth ? Math.max(0, b.x * scale - 24) : el.scrollLeft;
      el.scrollTo({ top: Math.max(0, top), left, behavior: opts?.smooth ? 'smooth' : 'auto' });
    },
    offsetOf(sid) { const el = box.current; const b = model.sById.get(sid)?.boxes[0]; return el && b ? tops[b.page - 1] + b.y * scale - el.scrollTop : null; },
    anchorSid() {
      const el = box.current; if (!el) return null;
      const y = el.scrollTop + el.clientHeight * 0.3;
      const pi = pageAt(y);
      const page = pages[pi]; if (!page) return null;
      const py = (y - tops[pi]) / scale;
      const px = (el.scrollLeft + el.clientWidth / 2 - 8) / scale;
      const cands = model.pageSents.get(page.n) ?? [];
      let best: string | null = null; let bestD = Infinity; let bestOrder = Infinity;
      for (const c of cands) for (const r of c.boxes) {
        const dy = py < r.y ? r.y - py : py > r.y + r.h ? py - (r.y + r.h) : 0;
        const dx = px < r.x ? r.x - px : px > r.x + r.w ? px - (r.x + r.w) : 0;
        const d = dy * 3 + dx * 0.2;
        if (d < bestD - 0.01 || (Math.abs(d - bestD) <= 0.01 && c.order < bestOrder)) { bestD = d; best = c.sid; bestOrder = c.order; }
      }
      if (!best) { // page without text: nearest sentence before it
        for (let k = pi; k >= 0 && !best; k--) { const l = model.pageSents.get(pages[k].n); if (l?.length) best = l[l.length - 1].sid; }
      }
      return best;
    },
  }), [model, tops, scale, pages, maxW]);

  const first = Math.max(0, pageAt(view.top - view.h * 0.5));
  const last = Math.min(pages.length - 1, pageAt(view.top + view.h * 1.5));

  // annotations grouped by page (source side)
  const annByPage = useMemo(() => {
    const m = new Map<number, Annotation[]>();
    for (const a of props.annotations) {
      if (a.deleted) continue;
      const ps = new Set<number>();
      for (const r of a.src) for (const g of model.sById.get(r.sid)?.segs ?? []) ps.add(g.page);
      ps.forEach((p) => { if (!m.has(p)) m.set(p, []); m.get(p)!.push(a); });
    }
    return m;
  }, [props.annotations, model]);

  return (
    <div className="pdf-scroll" ref={box} data-pane="source" tabIndex={0} aria-label="원문 PDF">
      <div className="pdf-stack" style={{ height: tops[pages.length], width: maxW * scale + 16 }}>
        {props.pdfError && <div className="pane-msg error" role="alert">{props.pdfError}</div>}
        {pages.map((p, i) => (
          <div key={p.n} className="pdf-page" style={{ top: tops[i], width: p.w * scale, height: p.h * scale }} data-page={p.n}>
            {i >= first && i <= last ? (
              <PdfPage docId={props.docId} model={model} pdf={props.pdf} info={p} scale={scale}
                annotations={annByPage.get(p.n) ?? []} activeSid={props.activeSid} flashSid={props.flashSid}
                onSentenceClick={props.onSentenceClick} />
            ) : <div className="page-ph">{p.n}</div>}
            <div className="page-no" aria-hidden>{p.printed && p.printed !== String(p.n) ? `PDF ${p.n} · 인쇄 ${p.printed}` : `${p.n}`}{p.scanned ? ' · OCR' : ''}</div>
          </div>
        ))}
      </div>
    </div>
  );
});

const PdfPage = memo(function PdfPage(props: {
  docId: string; model: DocModel; pdf: PDFDocumentProxy | null; info: PageInfo; scale: number;
  annotations: Annotation[]; activeSid: string | null; flashSid: string | null; onSentenceClick(sid: string): void;
}) {
  const { info, scale, model } = props;
  const canvas = useRef<HTMLCanvasElement>(null);
  const [items, setItems] = useState<Items | null>(null);
  const [renderScale, setRenderScale] = useState(scale);

  useEffect(() => { let on = true; loadItems(props.docId, info.n).then((it) => { if (on) setItems(it); }).catch(() => {}); return () => { on = false; }; }, [props.docId, info.n]);
  // debounce re-rendering while zooming; CSS stretches the old bitmap meanwhile
  useEffect(() => { const t = setTimeout(() => setRenderScale(scale), 160); return () => clearTimeout(t); }, [scale]);

  useEffect(() => {
    const pdf = props.pdf; const c = canvas.current; if (!pdf || !c) return;
    let task: RenderTask | null = null; let cancelled = false;
    (async () => {
      const page = await pdf.getPage(info.n);
      if (cancelled) return;
      const vp = page.getViewport({ scale: renderScale * DPR() });
      c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
      task = page.render({ canvasContext: c.getContext('2d')!, canvas: c, viewport: vp });
      try { await task.promise; } catch { /* cancelled */ }
    })();
    return () => { cancelled = true; task?.cancel(); };
  }, [props.pdf, info.n, renderScale]);
  // release bitmap memory when the page leaves the window
  useEffect(() => () => { const c = canvas.current; if (c) { c.width = 0; c.height = 0; } }, []);

  const itemsById = useMemo(() => new Map((items ?? []).map((i) => [i.id, i])), [items]);
  const rects = useMemo(() => {
    const out: { id: string; color: string; style: string; r: Rect; precision: string; expanded: boolean }[] = [];
    for (const a of props.annotations) {
      let rs: Rect[] = [];
      if (items) for (const r of a.src) rs.push(...sentenceRangeRects(model, r, itemsById));
      else rs = a.rects;
      rs.filter((r) => r.page === info.n).forEach((r) => out.push({ id: a.id, color: a.color, style: a.style, r, precision: a.precision, expanded: a.origin === 'target' && (a.precision === 'expanded' || a.precision === 'needs_review') }));
    }
    return out;
  }, [props.annotations, items, itemsById, model, info.n]);

  const active = (sid: string | null) => (sid ? model.sById.get(sid)?.boxes.filter((b) => b.page === info.n) ?? [] : []);

  const onClick = (e: React.MouseEvent) => {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    const t = e.target as HTMLElement;
    const id = t.dataset.item; if (!id) return;
    let off = 0;
    const doc: any = document;
    const pos = doc.caretPositionFromPoint?.(e.clientX, e.clientY);
    if (pos) off = pos.offset; else { const r = doc.caretRangeFromPoint?.(e.clientX, e.clientY); if (r) off = r.startOffset; }
    const segs = model.itemSegs.get(id) ?? [];
    const g = segs.find((x) => off >= x.s && off <= x.e) ?? segs[0];
    if (g) props.onSentenceClick(g.sid);
  };

  return (
    <>
      <canvas ref={canvas} className="pdf-canvas" style={{ width: info.w * scale, height: info.h * scale }} aria-hidden />
      <div className="hl-layer" aria-hidden>
        {rects.map((x, k) => (
          <div key={x.id + k} className={`hl hl-${x.color} hl-${x.style} ${x.precision === 'needs_review' ? 'hl-review' : ''} ${x.expanded ? 'hl-expanded' : ''}`} data-ann={x.id}
            style={{ left: x.r.x * scale, top: x.r.y * scale, width: x.r.w * scale, height: x.r.h * scale }} />
        ))}
        {active(props.activeSid).map((b, k) => <div key={'a' + k} className="active-box" style={{ left: b.x * scale - 2, top: b.y * scale - 2, width: b.w * scale + 4, height: b.h * scale + 4 }} />)}
        {props.flashSid && props.flashSid !== props.activeSid && active(props.flashSid).map((b, k) => <div key={'f' + k} className="flash-box" style={{ left: b.x * scale, top: b.y * scale, width: b.w * scale, height: b.h * scale }} />)}
      </div>
      {/* The text layer is laid out in PDF units (x K) and scaled as a whole. Per-span vertical
          scaling breaks Chrome's selection hit-testing (it uses untransformed boxes that overlap
          the next line), and tiny real font sizes get clamped by minimum-font-size settings. */}
      <div className="text-layer" onClick={onClick} style={{ width: info.w * TK, height: info.h * TK, transform: `scale(${scale / TK})` }}>
        {(items ?? []).map((it) => {
          const fs = it.h * TK;
          const sx = (it.w * TK) / (measure(it.str, fs) || 1);
          return <span key={it.id} data-item={it.id} className={it.conf !== undefined && it.conf < 80 ? 'ocr-low' : undefined}
            style={{ left: it.x * TK, top: it.y * TK, fontSize: fs, transform: `scaleX(${sx})` }}>{it.str}</span>;
        })}
      </div>
    </>
  );
});
