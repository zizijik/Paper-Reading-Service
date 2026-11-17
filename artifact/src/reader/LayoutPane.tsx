// "논문 배치" translation view: every PDF page is drawn as in the original (figures, equations, tables,
// rules), and each translated paragraph is placed over the area where its source paragraph sits,
// with the font size fitted to that area. Uses the same page geometry as the PDF pane, so scroll sync
// and "show counterpart" land on exactly the same place on the same page.
import { forwardRef, memo, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import type { Annotation, ChunkInfo, PageInfo, Rect, Translation } from '../../../shared/types';
import type { DocModel } from '../docmodel';
import { type PaneHandle, paneScale } from './PdfPane';
import { renderMarks } from './TransPane';

const GAP = 12;
const DPR = () => Math.min(2, window.devicePixelRatio || 1);

interface Group { key: string; block: string; type: string; sids: string[]; box: Rect; fs: number }

/** Split each translatable block into per-page, per-column groups with a bounding box. */
function buildGroups(m: DocModel): Map<number, Group[]> {
  const out = new Map<number, Group[]>();
  for (const b of m.st.blocks) {
    if (!b.translatable) continue;
    let cur: { page: number; sids: string[]; boxes: Rect[] } | null = null;
    const flush = () => {
      if (!cur || !cur.boxes.length) return;
      const x0 = Math.min(...cur.boxes.map((r) => r.x)), y0 = Math.min(...cur.boxes.map((r) => r.y));
      const x1 = Math.max(...cur.boxes.map((r) => r.x + r.w)), y1 = Math.max(...cur.boxes.map((r) => r.y + r.h));
      const hs = cur.boxes.map((r) => r.h).sort((a, c) => a - c);
      const g: Group = { key: `${b.id}:${cur.page}:${cur.sids[0]}`, block: b.id, type: b.type, sids: cur.sids, box: { page: cur.page, x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, fs: hs[Math.floor(hs.length / 2)] || 10 };
      if (!out.has(cur.page)) out.set(cur.page, []);
      out.get(cur.page)!.push(g);
    };
    for (const sid of b.sids) {
      const s = m.sById.get(sid)!; const first = s.boxes[0]; if (!first) continue;
      const pg = m.st.pages[first.page - 1];
      const half = (r: Rect) => (r.x + r.w / 2 < pg.w / 2 ? 0 : 1);
      // keep the sentence's boxes on its first page and, on two-column pages, in its first column
      const own = s.boxes.filter((r) => r.page === first.page && (pg.columns !== 2 || r.w > pg.w * 0.6 || first.w > pg.w * 0.6 || half(r) === half(first)));
      // a new group when the sentence starts on another page or in another column (x ranges do not overlap, or it moves back up)
      const prevBoxes = cur?.boxes ?? [];
      const px0 = Math.min(...prevBoxes.map((r) => r.x)), px1 = Math.max(...prevBoxes.map((r) => r.x + r.w)), py1 = Math.max(...prevBoxes.map((r) => r.y + r.h));
      const sameCol = cur && cur.page === first.page && first.x < px1 && first.x + first.w > px0 && first.y > py1 - first.h * 2.5;
      if (!sameCol) { flush(); cur = { page: first.page, sids: [], boxes: [] }; }
      cur!.sids.push(sid);
      // boxes on the group's page that stay in the group's column
      for (const r of own) cur!.boxes.push(r);
    }
    flush();
  }
  return out;
}

interface Props {
  model: DocModel; pdf: PDFDocumentProxy | null; zoom: number;
  trans: Map<string, Translation>; transVersion: number; chunks: ChunkInfo[];
  annotations: Annotation[]; activeSid: string | null; flashSid: string | null;
  onSentenceClick(sid: string): void; onIssue(sid: string): void; onScrolled(): void;
}

export const LayoutPane = forwardRef<PaneHandle, Props>(function LayoutPane(props, ref) {
  const { model, zoom } = props;
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  const [view, setView] = useState({ top: 0, h: 800 });
  const pages = model.st.pages;
  const maxW = Math.max(...pages.map((p) => p.w));
  const scale = paneScale(model, width, zoom);
  const tops = useMemo(() => { const t: number[] = []; let y = GAP; for (const p of pages) { t.push(y); y += p.h * scale + GAP; } t.push(y); return t; }, [pages, scale]);
  const groups = useMemo(() => buildGroups(model), [model]);
  const chunkBySid = useMemo(() => { const m = new Map<string, ChunkInfo>(); props.chunks.forEach((c) => c.sids.forEach((s) => m.set(s, c))); return m; }, [props.chunks]);
  const annBySid = useMemo(() => {
    const m = new Map<string, { a: Annotation; start: number; end: number }[]>();
    for (const a of props.annotations) { if (a.deleted) continue; for (const r of a.tgt) { if (!m.has(r.sid)) m.set(r.sid, []); m.get(r.sid)!.push({ a, start: r.start, end: r.end }); } }
    return m;
  }, [props.annotations]);

  useLayoutEffect(() => {
    const el = box.current!;
    const ro = new ResizeObserver(() => { setWidth(el.clientWidth); setView({ top: el.scrollTop, h: el.clientHeight }); });
    ro.observe(el); return () => ro.disconnect();
  }, []);
  useEffect(() => {
    const el = box.current!; let raf = 0;
    const on = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => { setView({ top: el.scrollTop, h: el.clientHeight }); props.onScrolled(); }); };
    el.addEventListener('scroll', on, { passive: true });
    return () => { el.removeEventListener('scroll', on); cancelAnimationFrame(raf); };
  }, [props.onScrolled]);

  const pageAt = (y: number) => { let lo = 0, hi = pages.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (tops[mid] <= y) lo = mid; else hi = mid - 1; } return lo; };

  // same geometry as the PDF pane → same scroll/anchor logic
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
      const y = el.scrollTop + el.clientHeight * 0.3; const pi = pageAt(y); const page = pages[pi]; if (!page) return null;
      const py = (y - tops[pi]) / scale; const px = (el.scrollLeft + el.clientWidth / 2 - 8) / scale;
      let best: string | null = null; let bestD = Infinity; let bestOrder = Infinity;
      for (const c of model.pageSents.get(page.n) ?? []) for (const r of c.boxes) {
        const dy = py < r.y ? r.y - py : py > r.y + r.h ? py - (r.y + r.h) : 0;
        const dx = px < r.x ? r.x - px : px > r.x + r.w ? px - (r.x + r.w) : 0;
        const d = dy * 3 + dx * 0.2;
        if (d < bestD - 0.01 || (Math.abs(d - bestD) <= 0.01 && c.order < bestOrder)) { bestD = d; best = c.sid; bestOrder = c.order; }
      }
      if (!best) for (let k = pi; k >= 0 && !best; k--) { const l = model.pageSents.get(pages[k].n); if (l?.length) best = l[l.length - 1].sid; }
      return best;
    },
  }), [model, tops, scale, pages, maxW]);

  const first = Math.max(0, pageAt(view.top - view.h * 0.5));
  const last = Math.min(pages.length - 1, pageAt(view.top + view.h * 1.5));

  const onClick = (e: React.MouseEvent) => {
    const sel = window.getSelection(); if (sel && !sel.isCollapsed) return;
    const t = (e.target as HTMLElement).closest('[data-sid]') as HTMLElement | null;
    if (t?.dataset.sid) props.onSentenceClick(t.dataset.sid);
  };
  const onDbl = (e: React.MouseEvent) => {
    const t = (e.target as HTMLElement).closest('[data-sid]') as HTMLElement | null;
    const sid = t?.dataset.sid; if (!sid) return;
    const tr = props.trans.get(sid);
    if ((tr && (tr.flags.length || tr.note)) || model.sById.get(sid)?.uncertain) props.onIssue(sid);
  };

  return (
    <div className="pdf-scroll layout-scroll" ref={box} data-pane="target" tabIndex={0} aria-label="한국어 번역(논문 배치)" onClick={onClick} onDoubleClick={onDbl}>
      <div className="pdf-stack" style={{ height: tops[pages.length], width: maxW * scale + 16 }}>
        {pages.map((p, i) => (
          <div key={p.n} className="pdf-page" style={{ top: tops[i], width: p.w * scale, height: p.h * scale }} data-page={p.n}>
            {i >= first && i <= last
              ? <LayoutPage pdf={props.pdf} info={p} scale={scale} groups={groups.get(p.n) ?? []} model={model} trans={props.trans} v={props.transVersion}
                  chunkBySid={chunkBySid} ann={annBySid} activeSid={props.activeSid} flashSid={props.flashSid} />
              : <div className="page-ph">{p.n}</div>}
            <div className="page-no" aria-hidden>{p.printed && p.printed !== String(p.n) ? `PDF ${p.n} · 인쇄 ${p.printed}` : `${p.n}`}</div>
          </div>
        ))}
      </div>
    </div>
  );
});

const LayoutPage = memo(function LayoutPage(props: {
  pdf: PDFDocumentProxy | null; info: PageInfo; scale: number; groups: Group[]; model: DocModel; trans: Map<string, Translation>; v: number;
  chunkBySid: Map<string, ChunkInfo>; ann: Map<string, { a: Annotation; start: number; end: number }[]>; activeSid: string | null; flashSid: string | null;
}) {
  const { info, scale } = props;
  const canvas = useRef<HTMLCanvasElement>(null);
  const [renderScale, setRenderScale] = useState(scale);
  useEffect(() => { const t = setTimeout(() => setRenderScale(scale), 160); return () => clearTimeout(t); }, [scale]);
  useEffect(() => {
    const pdf = props.pdf; const c = canvas.current; if (!pdf || !c) return;
    let task: RenderTask | null = null; let cancelled = false;
    (async () => {
      const page = await pdf.getPage(info.n); if (cancelled) return;
      const vp = page.getViewport({ scale: renderScale * DPR() });
      c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
      task = page.render({ canvasContext: c.getContext('2d')!, canvas: c, viewport: vp } as any);
      try { await task.promise; } catch { /* cancelled */ }
    })();
    return () => { cancelled = true; task?.cancel(); };
  }, [props.pdf, info.n, renderScale]);
  useEffect(() => () => { const c = canvas.current; if (c) { c.width = 0; c.height = 0; } }, []);

  return (
    <>
      <canvas ref={canvas} className="pdf-canvas" style={{ width: info.w * scale, height: info.h * scale }} aria-hidden />
      <div className="lay-layer">
        {props.groups.map((g) => {
          const done = g.sids.filter((s) => props.trans.has(s));
          const pad = 1.5;
          const style = { left: (g.box.x - pad) * scale, top: (g.box.y - pad) * scale, width: (g.box.w + pad * 2) * scale, height: (g.box.h + pad * 2) * scale };
          if (!done.length) {
            const c = props.chunkBySid.get(g.sids[0]);
            return (
              <div key={g.key} className={`lay-pending${c?.status === 'running' ? ' running' : ''}`} style={style}>
                {g.sids.map((sid) => <span key={sid} data-sid={sid} className="anchor" />)}
                <span className="lay-tag">{c?.status === 'running' ? '번역 중…' : c?.status === 'failed' ? '번역 실패' : '번역 대기'}</span>
              </div>
            );
          }
          return (
            <FitText key={g.key} style={style} maxPx={g.fs * scale * (g.type === 'title' || g.type === 'heading' ? 1 : 0.98)} bold={g.type === 'title' || g.type === 'heading'} center={g.type === 'title'} dep={`${props.v}:${scale}`}>
              {g.sids.map((sid) => {
                const t = props.trans.get(sid);
                if (!t) return <span key={sid} data-sid={sid} className="sent-pending" lang="en">{props.model.sById.get(sid)!.text} </span>;
                const flagged = t.flags.length > 0 || !!t.note || !!props.model.sById.get(sid)?.uncertain;
                return <span key={sid}><span data-sid={sid} className={`sent${sid === props.activeSid ? ' active' : ''}${sid === props.flashSid ? ' flash' : ''}${flagged ? ' sent-flag' : ''}`} title={flagged ? '확인 필요: 더블클릭하면 원문과 대조합니다' : undefined}>{renderMarks(t.text, props.ann.get(sid))}</span> </span>;
              })}
            </FitText>
          );
        })}
      </div>
    </>
  );
});

/** A box whose text shrinks until it fits the source paragraph's area (never below a readable minimum). */
function FitText({ style, maxPx, bold, center, dep, children }: { style: React.CSSProperties; maxPx: number; bold?: boolean; center?: boolean; dep: string; children: React.ReactNode }) {
  const el = useRef<HTMLDivElement>(null);
  const [fs, setFs] = useState(maxPx);
  const [over, setOver] = useState(false);
  useLayoutEffect(() => {
    const d = el.current; if (!d) return;
    const minPx = Math.max(5, maxPx * 0.45);
    let lo = minPx, hi = Math.max(minPx, maxPx), best = lo;
    for (let k = 0; k < 9; k++) {
      const mid = (lo + hi) / 2;
      d.style.fontSize = `${mid}px`;
      if (d.scrollHeight <= d.clientHeight + 1) { best = mid; lo = mid; } else hi = mid;
    }
    d.style.fontSize = `${best}px`;
    setFs(best);
    setOver(d.scrollHeight > d.clientHeight + 1);
  }, [maxPx, dep]);
  return <div ref={el} className={`lay-text${bold ? ' bold' : ''}${center ? ' center' : ''}${over ? ' over' : ''}`} style={{ ...style, fontSize: fs }}>{children}</div>;
}
