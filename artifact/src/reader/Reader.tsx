import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, useLayoutEffect } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { Annotation, OutlineNode, Precision, Range } from '../../../shared/types';
import { local as store, uuid } from '../cl';
import { buildModel, itemRangesToSentenceRanges, mergeRects, sectionTitle, sentenceRangeRects, textOffsetWithin, pageText, sentencePage, type DocModel } from '../docmodel';
import { DocStore } from '../docstore';
import { Engine, type Tier } from '../engine';
import { type Ctx, type PaperMeta, loadStructure, loadItems as loadStoreItems } from '../store';
import { PdfPane, loadItems, setItemLoader, type PaneHandle, autoZoom } from './PdfPane';
import { TransPane } from './TransPane';
import { LayoutPane } from './LayoutPane';
import { COLORS, COLOR_NAME, GlossaryPanel, HighlightsPanel, OutlinePanel, SummaryPanel } from './Panels';
import { DataNotice } from '../DataNotice';

type PanelTab = 'toc' | 'summary' | 'hl' | 'gloss';
interface Prefs { ratio: number; orient: 'auto' | 'row' | 'col'; /** page zoom vs fit-to-width; 0 = automatic (readable text) */ zoom2: number; fontSize: number; syncScroll: boolean; tab: PanelTab; sideOpen: boolean; tocOpen: boolean; trView: 'auto' | 'layout' | 'flow' }
const DEFAULT_PREFS: Prefs = { ratio: 0.5, orient: 'auto', zoom2: 0, fontSize: 17, syncScroll: true, tab: 'summary', sideOpen: true, tocOpen: false, trView: 'auto' };

interface Sel { from: 'source' | 'target'; ranges: Range[]; keep: boolean; text: string; x: number; y: number; bottom: number }

function useWide(min: number) {
  const q = `(min-width: ${min}px)`;
  const [m, setM] = useState(() => window.matchMedia(q).matches);
  useEffect(() => { const mq = window.matchMedia(q); const f = () => setM(mq.matches); mq.addEventListener('change', f); return () => mq.removeEventListener('change', f); }, [q]);
  return m;
}
function useViewport() {
  const [v, setV] = useState({ w: window.innerWidth, h: window.innerHeight });
  useEffect(() => { const f = () => setV({ w: window.innerWidth, h: window.innerHeight }); window.addEventListener('resize', f); window.addEventListener('orientationchange', f); return () => { window.removeEventListener('resize', f); window.removeEventListener('orientationchange', f); }; }, []);
  return v;
}

/** Loads the stored structure, then shows the reader. */
export function Reader({ ctx, meta, onBack }: { ctx: Ctx; meta: PaperMeta; onBack(): void }) {
  const [model, setModel] = useState<DocModel | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let on = true;
    setItemLoader((id, page) => loadStoreItems(ctx, id, page));
    loadStructure(ctx, meta.id, meta.structPieces).then((st) => { if (on) setModel(buildModel(st)); }).catch((e) => { if (on) setErr(String(e?.message ?? e)); });
    return () => { on = false; };
  }, [ctx, meta.id, meta.structPieces]);
  if (err) return <div className="center-msg"><p role="alert">{err}</p><button type="button" className="btn" onClick={onBack}>논문 목록으로</button></div>;
  if (!model) return <div className="center-msg"><p>논문을 불러오는 중…</p></div>;
  return <ReaderInner ctx={ctx} meta={meta} model={model} onBack={onBack} />;
}

function ReaderInner({ ctx, meta, model, onBack }: { ctx: Ctx; meta: PaperMeta; model: DocModel; onBack(): void }) {
  const docId = meta.id;
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [pdfErr, setPdfErr] = useState<string | null>(null);
  const [pwPrompt, setPwPrompt] = useState<{ cb: (pw: string) => void; wrong: boolean } | null>(null);
  const [prefs, setPrefsState] = useState<Prefs>(() => ({ ...DEFAULT_PREFS, ...store.get<Partial<Prefs>>('prefs', {}) }));
  const setPrefs = (p: Partial<Prefs>) => setPrefsState((cur) => { const n = { ...cur, ...p }; store.set('prefs', n); return n; });
  const [activeSid, setActiveSid] = useState<string | null>(null);
  const [flashSid, setFlashSid] = useState<string | null>(null);
  const [sel, setSel] = useState<Sel | null>(null);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [issueSid, setIssueSid] = useState<string | null>(null);
  const [drawer, setDrawer] = useState(false);
  const [viewMenu, setViewMenu] = useState(false);
  const [notice, setNotice] = useState(false);
  const [focusNode, setFocusNode] = useState<string | null>(null);
  const [curSection, setCurSection] = useState<string | null>(null);
  const [noteFocus, setNoteFocus] = useState<string | null>(null);
  const undo = useRef<{ before: Annotation | null; after: Annotation }[]>([]);
  const [undoN, setUndoN] = useState(0);

  const sync = useMemo(() => new DocStore(ctx, docId, model.st), [ctx, docId, model]);
  useSyncExternalStore(sync.subscribe, sync.getVersion);
  useEffect(() => { sync.start(); return () => sync.stop(); }, [sync]);
  const pdfHolder = useRef<PDFDocumentProxy | null>(null);
  const engine = useMemo(() => { const e = new Engine(ctx, docId, model.st, meta.title, () => sync.engineState(), () => pdfHolder.current); sync.engineRef = e; return e; }, [ctx, docId, model, sync, meta.title]);
  const engineStatus = useSyncExternalStore(useCallback((f: () => void) => engine.subscribe(f), [engine]), () => engine.status);
  const [tier, setTierState] = useState<Tier>(() => store.get<Tier>('tier', 'complex'));
  const setTier = (t: Tier) => { setTierState(t); store.set('tier', t); };
  useEffect(() => () => engine.stop(), [engine]);
  // refresh the elapsed-time display once a second while Claude is working
  const [, tick] = useState(0);
  useEffect(() => { if (!engineStatus.running) return; const t = setInterval(() => tick((x) => x + 1), 1000); return () => clearInterval(t); }, [engineStatus.running]);

  const pdfRef = useRef<PaneHandle>(null);
  const trRef = useRef<PaneHandle>(null);
  const wide = useWide(1180);
  const vp = useViewport();
  // side by side (left/right) by default; only a very narrow screen (phone held upright) stacks top/bottom
  const orient = prefs.orient === 'auto' ? (vp.w >= 520 ? 'row' : 'col') : prefs.orient;
  // "논문 배치" by default; on a narrow translation pane (phones) the fitted text would be too small, so paragraphs
  const sideW = (wide && prefs.sideOpen ? 360 : 0) + (wide ? (prefs.tocOpen ? 300 : 28) : 0);
  const trPaneW = orient === 'row' ? (vp.w - sideW) * (1 - prefs.ratio) : vp.w - sideW;
  // measured width of the original pane (the panes compute their own scale from it)
  const [srcW, setSrcW] = useState(0);
  useLayoutEffect(() => {
    const el = document.querySelector<HTMLElement>('.pane-src .pdf-scroll'); if (!el) return;
    const ro = new ResizeObserver(() => setSrcW(el.clientWidth)); ro.observe(el); setSrcW(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  const srcPaneW = srcW || (orient === 'row' ? (vp.w - sideW) * prefs.ratio : vp.w - sideW);
  // the page zoom actually in effect (automatic = body text about READ_PX px)
  const zoomNow = prefs.zoom2 > 0 ? prefs.zoom2 : autoZoom(model, srcPaneW);
  const zoomRef = useRef(zoomNow); zoomRef.current = zoomNow;
  const setZoom = (z: number) => setPrefs({ zoom2: Math.min(4, Math.max(0.5, +z.toFixed(3))) });
  const stepZoom = (dir: 1 | -1) => setZoom(dir > 0 ? zoomRef.current * 1.15 : zoomRef.current / 1.15);
  const zoomCtl = (
    <span className="zoom-ctl" role="group" aria-label="페이지 크기">
      <button type="button" onClick={() => stepZoom(-1)} aria-label="작게 보기">−</button>
      <button type="button" className="zoom-val" onClick={() => setPrefs({ zoom2: 0 })} title="자동 크기(본문 글자가 읽기 좋은 크기)로" aria-label="자동 크기">{prefs.zoom2 ? `${Math.round(zoomNow * 100)}%` : '자동'}</button>
      <button type="button" onClick={() => stepZoom(1)} aria-label="크게 보기">+</button>
    </span>
  );
  const fontCtl = (
    <span className="zoom-ctl" role="group" aria-label="번역 글자 크기">
      <button type="button" onClick={() => setPrefs({ fontSize: Math.max(12, prefs.fontSize - 1) })} aria-label="번역 글자 작게">가−</button>
      <span className="zoom-val">{prefs.fontSize}px</span>
      <button type="button" onClick={() => setPrefs({ fontSize: Math.min(32, prefs.fontSize + 1) })} aria-label="번역 글자 크게">가+</button>
    </span>
  );
  // Ctrl/⌘ + wheel and two-finger pinch zoom both panes together
  useEffect(() => {
    const el = splitBox.current; if (!el) return;
    let raf = 0; let pending = 0;
    const apply = (z: number) => { pending = z; if (!raf) raf = requestAnimationFrame(() => { raf = 0; setZoom(pending); }); };
    const onWheel = (e: WheelEvent) => { if (!(e.ctrlKey || e.metaKey)) return; e.preventDefault(); apply((pending && raf ? pending : zoomRef.current) * Math.exp(-e.deltaY * 0.0025)); };
    let pinch: { d: number; z: number } | null = null;
    const dist = (t: TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const onStart = (e: TouchEvent) => { if (e.touches.length === 2) pinch = { d: dist(e.touches), z: zoomRef.current }; };
    const onMove = (e: TouchEvent) => { if (!pinch || e.touches.length !== 2) return; e.preventDefault(); apply(pinch.z * dist(e.touches) / pinch.d); };
    const onEnd = (e: TouchEvent) => { if (e.touches.length < 2) pinch = null; };
    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('touchstart', onStart, { passive: true });
    el.addEventListener('touchmove', onMove, { passive: false });
    el.addEventListener('touchend', onEnd); el.addEventListener('touchcancel', onEnd);
    return () => { cancelAnimationFrame(raf); el.removeEventListener('wheel', onWheel); el.removeEventListener('touchstart', onStart); el.removeEventListener('touchmove', onMove); el.removeEventListener('touchend', onEnd); el.removeEventListener('touchcancel', onEnd); };
  }, [model]);
  const trView: 'layout' | 'flow' = prefs.trView === 'auto' ? (trPaneW >= 440 ? 'layout' : 'flow') : prefs.trView;

  useEffect(() => {
    let task: any; let destroyed = false;
    const pwKey = `pr-pw:${docId}`;
    let pw: string | undefined; try { pw = sessionStorage.getItem(pwKey) ?? undefined; } catch { pw = undefined; }
    task = pdfjsLib.getDocument({ url: meta.assetUrl, password: pw });
    task.onPassword = (update: (pw: string) => void, reason: number) => {
      setPwPrompt({ cb: (p) => { try { sessionStorage.setItem(pwKey, p); } catch { /* ignore */ } setPwPrompt(null); update(p); }, wrong: reason === 2 });
    };
    task.promise.then((d: PDFDocumentProxy) => { if (!destroyed) { pdfHolder.current = d; setPdf(d); } }).catch((e: any) => { if (!destroyed) setPdfErr(`원본 PDF를 표시하지 못했습니다: ${e?.message ?? e}`); });
    return () => { destroyed = true; pdfHolder.current = null; task?.destroy?.(); };
  }, [docId, meta.assetUrl]);

  // ---- reading position: restore (newest of local vs server) ----
  const restored = useRef(false);
  useEffect(() => {
    if (!model || !pdf || restored.current) return;
    restored.current = true;
    (async () => {
      const local = store.get<{ sid: string | null; updatedAt: number }>(`pos:${docId}`, { sid: null, updatedAt: 0 });
      let remote = { sid: null as string | null, updatedAt: 0 };
      try { remote = await sync.loadState(); } catch { /* offline: local only */ }
      const pos = remote.updatedAt > local.updatedAt ? remote : local;
      const sid = pos.sid && model.sById.has(pos.sid) ? pos.sid : null;
      if (sid) {
        lastAnchor.current = sid;
        setActiveSid(sid);
        if (remote.updatedAt > local.updatedAt && remote.sid) setToast('다른 기기에서 마지막으로 읽은 위치로 이동했습니다.');
        // fonts, fit-width scaling and lazily laid-out blocks settle over the first second: re-apply until stable,
        // unless the reader has started scrolling
        const t0 = Date.now();
        for (const ms of [120, 450, 1000, 1800]) setTimeout(() => {
          if (lastUser.current.source > t0 || lastUser.current.target > t0) return;
          ignoreUntil.current = { source: Date.now() + 300, target: Date.now() + 300 };
          pdfRef.current?.scrollToSid(sid); trRef.current?.scrollToSid(sid);
        }, ms);
      }
    })();
  }, [model, pdf, docId]);

  // ---- scroll sync ----
  const lastUser = useRef({ source: 0, target: 0 });
  const ignoreUntil = useRef({ source: 0, target: 0 });
  const lastAnchor = useRef<string | null>(null);
  const savePos = useRef<number>(0);
  const focusTimer = useRef<number>(0);
  const markUser = (p: 'source' | 'target') => () => { lastUser.current[p] = Date.now(); };

  const onScrolled = useCallback((pane: 'source' | 'target') => {
    const t = Date.now();
    if (t < ignoreUntil.current[pane]) return;
    if (t - lastUser.current[pane] > 1200) return; // not a user scroll
    const me = pane === 'source' ? pdfRef.current : trRef.current;
    const other = pane === 'source' ? trRef.current : pdfRef.current;
    const sid = me?.anchorSid(); if (!sid || !model) return;
    if (sid !== lastAnchor.current) {
      lastAnchor.current = sid;
      if (prefs.syncScroll && other) { ignoreUntil.current[pane === 'source' ? 'target' : 'source'] = t + 300; other.scrollToSid(sid); }
      const b = model.bById.get(model.sById.get(sid)!.block); setCurSection(b?.section ?? null);
      clearTimeout(savePos.current);
      savePos.current = window.setTimeout(() => {
        const p = { sid, updatedAt: Date.now() };
        store.set(`pos:${docId}`, p);
        sync.saveState(p);
      }, 1500);
      // translate from where the reader is
      engine.focusOrder = model.sById.get(sid)?.order ?? 0;
      clearTimeout(focusTimer.current);
    }
  }, [model, prefs.syncScroll, docId]);
  const onPdfScrolled = useCallback(() => onScrolled('source'), [onScrolled]);
  const onTrScrolled = useCallback(() => onScrolled('target'), [onScrolled]);

  // keep the reading position through zoom, resize, rotation and split changes
  const splitBox = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = splitBox.current; if (!el) return;
    let t = 0;
    let last = `${el.clientWidth}x${el.clientHeight}`;
    const ro = new ResizeObserver(() => {
      const size = `${el.clientWidth}x${el.clientHeight}`;
      if (size === last) return; // observe() fires once initially; only react to real size changes
      last = size;
      clearTimeout(t); t = window.setTimeout(() => restoreAnchor(), 140);
    });
    ro.observe(el);
    return () => { ro.disconnect(); clearTimeout(t); };
  }, [model]);
  const restoreAnchor = () => {
    const sid = lastAnchor.current; if (!sid) return;
    const now = Date.now();
    ignoreUntil.current = { source: now + 400, target: now + 400 };
    pdfRef.current?.scrollToSid(sid); trRef.current?.scrollToSid(sid);
  };
  useEffect(() => { const t = setTimeout(restoreAnchor, 200); return () => clearTimeout(t); }, [prefs.zoom2, prefs.fontSize, orient, prefs.ratio, trView]);

  const goSid = useCallback((sid: string, opts: { flash?: boolean; both?: boolean } = {}) => {
    const now = Date.now();
    ignoreUntil.current = { source: now + 700, target: now + 700 };
    lastAnchor.current = sid;
    setActiveSid(sid);
    pdfRef.current?.scrollToSid(sid, { smooth: true });
    trRef.current?.scrollToSid(sid, { smooth: true });
    if (opts.flash !== false) { setFlashSid(sid); setTimeout(() => setFlashSid((f) => (f === sid ? null : f)), 1600); }
  }, []);

  // clicking a sentence on one side shows its counterpart on the other side
  const onSentenceClick = useCallback((from: 'source' | 'target') => (sid: string) => {
    setActiveSid(sid);
    lastAnchor.current = sid;
    const me = from === 'source' ? pdfRef.current : trRef.current;
    const other = from === 'source' ? trRef.current : pdfRef.current;
    const now = Date.now();
    ignoreUntil.current[from === 'source' ? 'target' : 'source'] = now + 700;
    // put the counterpart at the same height as the sentence that was clicked
    const y = me?.offsetOf?.(sid);
    other?.scrollToSid(sid, { smooth: true, atY: y != null && y >= 0 ? y : undefined });
    setFlashSid(sid); setTimeout(() => setFlashSid((f) => (f === sid ? null : f)), 1400);
  }, []);
  const onPdfClick = useMemo(() => onSentenceClick('source'), [onSentenceClick]);
  const onTrClick = useMemo(() => onSentenceClick('target'), [onSentenceClick]);

  // ---- selection -> highlight ----
  useEffect(() => {
    if (!model) return;
    let t = 0;
    const read = () => {
      const s = window.getSelection();
      if (!s || s.isCollapsed || !s.rangeCount) { setSel(null); return; }
      const range = s.getRangeAt(0);
      const anc = range.commonAncestorContainer;
      const el = (anc.nodeType === 1 ? anc as Element : anc.parentElement)?.closest('[data-pane]') as HTMLElement | null;
      if (!el) { setSel(null); return; }
      const pane = el.dataset.pane as 'source' | 'target';
      let ranges: Range[] = []; let keep = false;
      if (pane === 'source') {
        const parts: { item: string; start: number; end: number }[] = [];
        el.querySelectorAll<HTMLElement>('.text-layer span[data-item]').forEach((sp) => {
          if (!range.intersectsNode(sp)) return;
          const len = sp.textContent?.length ?? 0;
          const start = sp.contains(range.startContainer) ? textOffsetWithin(sp, range.startContainer, range.startOffset) : 0;
          const end = sp.contains(range.endContainer) ? textOffsetWithin(sp, range.endContainer, range.endOffset) : len;
          if (end > start) parts.push({ item: sp.dataset.item!, start, end });
        });
        ranges = itemRangesToSentenceRanges(model, parts);
      } else {
        const els = [...el.querySelectorAll<HTMLElement>('[data-sid]')].filter((x) => !x.classList.contains('anchor') && !x.classList.contains('sent-pending') && range.intersectsNode(x));
        keep = els.length > 0 && els.every((x) => !!x.closest('.keep'));
        for (const x of els) {
          const sid = x.dataset.sid!;
          const text = keep ? model.sById.get(sid)!.text : sync.trans.get(sid)?.text ?? '';
          const len = text.length;
          const start = x.contains(range.startContainer) ? textOffsetWithin(x, range.startContainer, range.startOffset) : 0;
          const end = x.contains(range.endContainer) ? textOffsetWithin(x, range.endContainer, range.endOffset) : len;
          const e2 = Math.min(end, len), s2 = Math.min(start, e2);
          if (e2 > s2 && text.slice(s2, e2).trim()) ranges.push({ sid, start: s2, end: e2 });
        }
      }
      ranges = ranges.map((r) => {
        const text = (pane === 'source' || keep) ? model.sById.get(r.sid)!.text : sync.trans.get(r.sid)?.text ?? '';
        let { start, end } = r;
        while (start < end && /\s/.test(text[start] ?? '')) start++;
        while (end > start && /\s/.test(text[end - 1] ?? '')) end--;
        return { ...r, start, end };
      }).filter((r) => r.end > r.start);
      if (!ranges.length) { setSel(null); return; }
      const r = range.getBoundingClientRect();
      setSel({ from: keep ? 'source' : pane, ranges, keep, text: s.toString().replace(/\s+/g, ' ').trim(), x: r.left + r.width / 2, y: r.top, bottom: r.bottom });
    };
    const on = () => { clearTimeout(t); t = window.setTimeout(read, 280); };
    document.addEventListener('selectionchange', on);
    return () => { document.removeEventListener('selectionchange', on); clearTimeout(t); };
  }, [model, sync]);

  const quoteOf = (side: 'source' | 'target', rs: Range[]) => rs.map((r) => {
    const text = side === 'source' || model!.bById.get(model!.sById.get(r.sid)!.block)!.translatable === false ? model!.sById.get(r.sid)!.text : sync.trans.get(r.sid)?.text ?? '';
    return text.slice(r.start, r.end);
  }).join(' … ');

  const addKeep = (raw: string) => {
    const t = raw.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9.)]+$/g, '');
    setSel(null); window.getSelection()?.removeAllRanges();
    if (!t) return;
    sync.setKeep([...sync.keep, t]).then(() => {
      const n = sync.keepStale().length;
      setToast(n ? `“${t}”은(는) 원문 그대로 둡니다. 이미 번역된 ${n}개 구간은 용어 탭에서 다시 번역할 수 있습니다.` : `“${t}”은(는) 이제 원문 그대로 둡니다.`);
    });
  };
  const retranslateKeep = async () => {
    const n = await sync.retranslateKeep((d, t) => setToast(d < t ? `원문 유지 단어가 든 구간 다시 번역 중… (${d}/${t})` : `${t}개 구간을 다시 번역했습니다.`));
    if (!n) setToast('다시 번역할 구간이 없습니다.');
  };
  const createAnnotation = async (color: string, style: 'highlight' | 'underline', openNote = false) => {
    if (!sel || !model) return;
    const s = sel; setSel(null); window.getSelection()?.removeAllRanges();
    setBusy(true);
    try {
      let src: Range[] = []; let tgt: Range[] = []; const versions: Record<string, number> = {};
      let precision = 'sentence' as Precision; let reason: string | null = null;
      const reasons = new Set<string>();
      const worse = (p: Precision) => { const rk = { phrase: 0, sentence: 1, expanded: 2, needs_review: 3 }; if (rk[p] > rk[precision]) precision = p; };
      let needServer = false;
      for (const r of s.ranges) {
        const srcText = model.sById.get(r.sid)!.text;
        const tr = sync.trans.get(r.sid);
        const translatable = model.bById.get(model.sById.get(r.sid)!.block)!.translatable;
        if (s.keep || !translatable) { // shown in original on both sides: identical range
          const q = srcText.slice(r.start, r.end);
          src.push({ ...r, q }); tgt.push({ ...r, q }); continue;
        }
        const mine = s.from === 'source' ? srcText : tr?.text ?? '';
        const whole = r.end - r.start >= mine.trim().length * 0.95;
        const mr: Range = whole ? { sid: r.sid, start: 0, end: mine.length, q: mine, whole: true } : { ...r, q: mine.slice(r.start, r.end) };
        (s.from === 'source' ? src : tgt).push(mr);
        if (!tr) { worse('expanded'); reasons.add('아직 번역되지 않은 문장이 있어, 번역이 생성되면 문장 단위로 연결됩니다.'); continue; }
        versions[r.sid] = tr.version;
        const other = s.from === 'source' ? tr.text : srcText;
        if (!whole) needServer = true;
        (s.from === 'source' ? tgt : src).push({ sid: r.sid, start: 0, end: other.length, q: other, whole: true });
        if (!whole) worse('expanded');
      }
      if (needServer && sync.configured && navigator.onLine) {
        // ask Claude for the counterpart of each partial selection; keep it only if found verbatim
        let anyPhrase = false; let allMapped = true;
        for (const r of s.ranges) {
          const srcText = model.sById.get(r.sid)!.text; const tr = sync.trans.get(r.sid);
          if (!tr || !model.bById.get(model.sById.get(r.sid)!.block)!.translatable) continue;
          const mine = s.from === 'source' ? srcText : tr.text;
          if (r.end - r.start >= mine.trim().length * 0.95) continue;
          const other = s.from === 'source' ? tr.text : srcText;
          try {
            const m = await engine.align(s.from === 'source' ? 'source_to_korean' : 'korean_to_source', srcText, tr.text, mine.slice(r.start, r.end));
            if (!m) { allMapped = false; continue; }
            let idx = -1; for (let k = 0; k < Math.max(1, m.occurrence); k++) idx = other.indexOf(m.match, idx + 1);
            if (idx < 0) { allMapped = false; continue; }
            const list = s.from === 'source' ? tgt : src;
            const i = list.findIndex((x) => x.sid === r.sid && x.whole);
            if (i >= 0) list[i] = { sid: r.sid, start: idx, end: idx + m.match.length, q: m.match };
            anyPhrase = true;
            if (m.low) reasons.add('대응 구절이 근사적으로만 일치합니다.');
          } catch { allMapped = false; reasons.add('대응 구절 확인에 실패해 문장 단위로 확장했습니다.'); }
        }
        if (anyPhrase && allMapped && precision === 'expanded' && ![...reasons].some((x) => x.includes('번역되지 않은'))) precision = 'phrase';
      } else if (needServer) reasons.add(sync.configured ? '오프라인 상태라 대응 범위를 문장 단위로 확장했습니다.' : 'Claude 요청을 쓸 수 없는 화면이라 문장 단위로 확장했습니다.');
      if (!reason && reasons.size) reason = [...reasons].join(' ');
      if (precision === 'expanded' && !reason) reason = '선택한 구절의 정확한 대응을 찾지 못해 문장 전체로 확장했습니다.';
      // source PDF rectangles (for the record and as a fallback before items load)
      const pages = new Set<number>(); src.forEach((r) => model.sById.get(r.sid)?.segs.forEach((g) => pages.add(g.page)));
      const items = new Map<string, any>();
      for (const p of pages) { try { (await loadItems(docId, p)).forEach((i) => items.set(i.id, i)); } catch { /* fall back to sentence boxes */ } }
      let rects = mergeRects(src.flatMap((r) => sentenceRangeRects(model, r, items)));
      if (!rects.length) rects = src.flatMap((r) => model.sById.get(r.sid)?.boxes ?? []);
      const nowT = Date.now();
      const a: Annotation = {
        id: uuid(), color, style, origin: s.from, src, tgt,
        srcQuote: quoteOf('source', src), tgtQuote: tgt.map((r) => r.q ?? '').join(' … '),
        tgtVersions: versions, precision, reason, note: '', rects, deleted: false, createdAt: nowT, updatedAt: nowT,
      };
      sync.upsert(a);
      undo.current.push({ before: null, after: a }); setUndoN(undo.current.length);
      if (precision === 'expanded' || precision === 'needs_review') setToast(`반대쪽에는 문장 단위로 표시했습니다. ${reason ?? ''}`);
      if (openNote) { setPrefs({ tab: 'hl', sideOpen: true }); if (!wide) setDrawer(true); setNoteFocus(a.id); }
    } finally { setBusy(false); }
  };

  const updateAnn = (a: Annotation, patch: Partial<Annotation>) => {
    const after = { ...a, ...patch, updatedAt: Date.now() };
    undo.current.push({ before: a, after }); setUndoN(undo.current.length);
    sync.upsert(after);
  };
  const doUndo = useCallback(() => {
    const u = undo.current.pop(); setUndoN(undo.current.length);
    if (!u) return;
    const cur = sync.ann.get(u.after.id);
    if (!u.before) sync.upsert({ ...(cur ?? u.after), deleted: true, updatedAt: Date.now() });
    else sync.upsert({ ...u.before, updatedAt: Date.now() });
    setToast('실행 취소했습니다.');
  }, [sync]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !e.shiftKey && tag !== 'TEXTAREA' && tag !== 'INPUT') { e.preventDefault(); doUndo(); }
      if (e.key === 'Escape') { setSel(null); setDrawer(false); setViewMenu(false); setIssueSid(null); }
    };
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k);
  }, [doUndo]);

  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(null), 5000); return () => clearTimeout(t); }, [toast]);

  const annotations = [...sync.ann.values()];
  const live = annotations.filter((a) => !a.deleted);
  const done = sync.chunks.filter((c) => c.status === 'done').length;
  const allDone = done === sync.chunks.length && sync.summaries.every((s) => s.status === 'done');
  const startEngine = () => { engine.run(tier); setViewMenu(false); };
  // sections Claude is working on right now show as "번역 중" (not "대기 중")
  const chunksView = sync.chunks.map((c) => (engineStatus.inflight[c.id] && c.status !== 'done' ? { ...c, status: 'running' as const } : c));
  const goNode = (n: OutlineNode) => {
    const b = n.block ? model.bById.get(n.block) : null;
    const sid = b?.sids[0] ?? model.st.sentences.find((s) => sentencePage(model, s.id) >= n.page)?.id;
    if (sid) goSid(sid);
    setFocusNode(n.id);
    if (!wide) setDrawer(false);
  };
  const goEvidence = (sid: string) => { goSid(sid); if (!wide) setDrawer(false); };

  const panelTabs = (tabs: PanelTab[]) => (
    <div className="tabs" role="tablist">
      {tabs.map((t) => (
        <button key={t} type="button" role="tab" aria-selected={prefs.tab === t} className={prefs.tab === t ? 'on' : ''} onClick={() => setPrefs({ tab: t })}>
          {{ toc: '목차', summary: '요약', hl: `표시 ${live.length || ''}`, gloss: '용어' }[t]}
        </button>
      ))}
    </div>
  );
  const panelContent = (t: PanelTab) => t === 'toc'
    ? <OutlinePanel model={model} currentSection={curSection} summaries={sync.summaries} onGo={goNode} />
    : t === 'summary'
      ? <SummaryPanel model={model} summaries={sync.summaries} configured={sync.configured} focusNode={focusNode} onEvidence={goEvidence} onRetry={(n) => sync.retrySummary(n)} trans={sync.trans} />
      : t === 'hl'
        ? <HighlightsPanel key={noteFocus ?? ''} model={model} annotations={annotations} trans={sync.trans} canUndo={undoN > 0}
            onGo={(a) => goEvidence(a.src[0]?.sid ?? a.tgt[0]?.sid)} onUpdate={updateAnn} onDelete={(a) => updateAnn(a, { deleted: true })} onUndo={doUndo} />
        : <GlossaryPanel glossary={sync.glossary} keep={sync.keep} configured={sync.configured} stale={sync.keepStale().length}
            onKeep={(t) => sync.setKeep(t)} onRetranslate={retranslateKeep} />;

  const syncLabel = { synced: '동기화됨', syncing: '동기화 중', offline: `오프라인${sync.dirty.size ? ` · 저장 대기 ${sync.dirty.size}` : ''}`, error: '동기화 실패' }[sync.state];
  const issue = issueSid ? { s: model.sById.get(issueSid)!, t: sync.trans.get(issueSid) } : null;
  const issueFix = issueSid ? sync.fixes.find((f) => f.target === 'sentence' && f.id === issueSid) : undefined;

  return (
    <div className={`reader ${wide ? 'wide' : 'narrow'}`}>
      <header className="topbar">
        <button type="button" className="icon-btn" onClick={onBack} aria-label="논문 목록으로">‹ 목록</button>
        <div className="doc-title" title={meta.title}>{meta.title}</div>
        <div className="tstatus" aria-live="polite">
          {engineStatus.running
            ? <>{engineStatus.phase}{engineStatus.total ? ` (${engineStatus.done}/${engineStatus.total} 구간)` : ''} · {Math.round((Date.now() - engineStatus.stepSince) / 1000)}초 · {engineStatus.received ? `응답 ${engineStatus.received.toLocaleString()}자 수신` : 'Claude 응답 기다리는 중'}</>
            : <>번역 {done}/{sync.chunks.length} 구간</>}
          {engineStatus.error && <span className="bad" title={engineStatus.error}> · 멈춤</span>}
        </div>
        {sync.configured && (engineStatus.running
          ? <button type="button" className="icon-btn toggle on" onClick={() => engine.stop()}>중지</button>
          : !allDone && <button type="button" className="btn small" onClick={startEngine}>{done > 0 || engineStatus.error ? '이어서 번역' : '번역 시작'}</button>)}
        <span className={`sync-dot s-${sync.state}`} title={sync.lastError ?? syncLabel} role="status">{syncLabel}</span>
        <button type="button" className={`icon-btn toggle${prefs.syncScroll ? ' on' : ''}`} aria-pressed={prefs.syncScroll} onClick={() => setPrefs({ syncScroll: !prefs.syncScroll })} title="원문과 번역 스크롤 연동">{prefs.syncScroll ? '연동 켬' : '연동 끔'}</button>
        <button type="button" className="icon-btn" onClick={() => setPrefs({ orient: orient === 'row' ? 'col' : 'row' })}
          title="원문·번역 배치 바꾸기" aria-label={orient === 'row' ? '위아래로 배치' : '좌우로 배치'}>{orient === 'row' ? '좌우 ⇄' : '상하 ⇅'}</button>
        <div className="menu-wrap">
          <button type="button" className="icon-btn" aria-expanded={viewMenu} onClick={() => setViewMenu(!viewMenu)}>보기</button>
          {viewMenu && (
            <div className="menu" role="dialog" aria-label="보기 설정">
              <label>화면 분할
                <select value={prefs.orient} onChange={(e) => setPrefs({ orient: e.target.value as Prefs['orient'] })}>
                  <option value="auto">자동 (좌우, 폭 520px 미만만 상하)</option><option value="row">좌우</option><option value="col">상하</option>
                </select>
              </label>
              <label>분할 비율 <input type="range" min={20} max={80} value={Math.round(prefs.ratio * 100)} onChange={(e) => setPrefs({ ratio: +e.target.value / 100 })} /></label>
              <div className="stepper">원문 확대
                <button type="button" onClick={() => stepZoom(-1)} aria-label="원문 축소">−</button>
                <button type="button" className="zoom-val" onClick={() => setPrefs({ zoom2: 0 })} title="자동 크기(본문 글자가 읽기 좋은 크기)로">{prefs.zoom2 ? `${Math.round(zoomNow * 100)}%` : `자동 ${Math.round(zoomNow * 100)}%`}</button>
                <button type="button" onClick={() => stepZoom(1)} aria-label="원문 확대">+</button>
              </div>
              <div className="stepper">번역 글자
                <button type="button" onClick={() => setPrefs({ fontSize: Math.max(12, prefs.fontSize - 1) })} aria-label="번역 글자 작게">−</button>
                <span>{prefs.fontSize}px</span>
                <button type="button" onClick={() => setPrefs({ fontSize: Math.min(28, prefs.fontSize + 1) })} aria-label="번역 글자 크게">+</button>
              </div>
              <label>번역 보기
                <select value={prefs.trView} onChange={(e) => setPrefs({ trView: e.target.value as Prefs['trView'] })}>
                  <option value="auto">자동 (넓으면 논문 배치, 좁으면 문단)</option><option value="layout">논문 배치 (원문과 같은 자리)</option><option value="flow">문단 보기 (읽기 편한 글자 크기)</option>
                </select>
              </label>
              <label>번역·요약 품질
                <select value={tier} onChange={(e) => setTier(e.target.value as Tier)}>
                  <option value="complex">최고 품질 (느림, 사용량 많음)</option><option value="default">균형</option>
                </select>
              </label>
              <button type="button" className="link-btn" onClick={() => { setNotice(true); setViewMenu(false); }}>데이터 처리 안내</button>
            </div>
          )}
        </div>
        {wide
          ? <button type="button" className="icon-btn" onClick={() => setPrefs({ sideOpen: !prefs.sideOpen })} aria-pressed={prefs.sideOpen}>패널</button>
          : <button type="button" className="icon-btn" onClick={() => setDrawer(true)} aria-haspopup="dialog">목차·요약</button>}
      </header>
      {engineStatus.error && <div className="engine-msg bad" role="alert">{engineStatus.error} {sync.configured && <button type="button" className="link-btn" onClick={startEngine}>이어서 번역</button>}</div>}
      {!engineStatus.running && !engineStatus.error && done === 0 && sync.configured && (
        <div className="engine-msg" role="note">“번역 시작”을 누르면 Claude가 읽고 있는 부분부터 번역하고, 수식·표를 재구성하고, 절별 요약을 만듭니다. 처음 한 번 Claude 사용 허용을 묻고, 사용량은 내 Claude 요금제에서 차감됩니다.</div>
      )}
      {!sync.configured && <div className="engine-msg bad" role="note">이 화면에서는 Claude 요청을 쓸 수 없어 번역을 진행할 수 없습니다. Claude 앱이나 claude.ai에서 열어 주세요.</div>}

      <div className="reader-body">
        {wide && prefs.tocOpen && (
          <aside className="side left" aria-label="목차">
            <div className="side-head"><span>목차</span><button type="button" className="link-btn" onClick={() => setPrefs({ tocOpen: false })}>접기</button></div>
            {panelContent('toc')}
          </aside>
        )}
        {wide && !prefs.tocOpen && <button type="button" className="side-reopen" onClick={() => setPrefs({ tocOpen: true })} aria-label="목차 펼치기">목차</button>}
        <div className={`split ${orient}`} ref={splitBox} style={{ ['--ratio' as any]: prefs.ratio }}>
          <section className="pane pane-src" onWheel={markUser('source')} onTouchStart={markUser('source')} onPointerDown={markUser('source')} onKeyDown={markUser('source')}>
            <div className="pane-label"><span>원문</span>{zoomCtl}</div>
            <PdfPane ref={pdfRef} docId={docId} model={model} pdf={pdf} pdfError={pdfErr} zoom={prefs.zoom2} annotations={annotations}
              activeSid={activeSid} flashSid={flashSid} onSentenceClick={onPdfClick} onScrolled={onPdfScrolled} />
          </section>
          <Divider orient={orient} ratio={prefs.ratio} onChange={(r) => setPrefs({ ratio: r })} box={splitBox} />
          <section className="pane pane-tr" onWheel={markUser('target')} onTouchStart={markUser('target')} onPointerDown={markUser('target')} onKeyDown={markUser('target')}>
            <div className="pane-label">
              <span>번역 · {trView === 'layout' ? '논문 배치' : '문단 보기'}</span>
              <button type="button" className="label-switch" onClick={() => setPrefs({ trView: trView === 'layout' ? 'flow' : 'layout' })}>{trView === 'layout' ? '문단 보기로' : '논문 배치로'}</button>
              {trView === 'layout' ? zoomCtl : fontCtl}
              {activeSid ? <span className="crumb"> · {sectionTitle(model, activeSid)}</span> : null}
            </div>
            {trView === 'layout'
              ? <LayoutPane ref={trRef} model={model} pdf={pdf} zoom={prefs.zoom2} trans={sync.trans} transVersion={sync.version} chunks={chunksView}
                  annotations={annotations} activeSid={activeSid} flashSid={flashSid} onSentenceClick={onTrClick} onIssue={setIssueSid} onScrolled={onTrScrolled} />
              : <TransPane ref={trRef} model={model} trans={sync.trans} transVersion={sync.version} chunks={chunksView} configured={sync.configured} mock={sync.mock} engine={sync.engine} claimed={sync.claimed} fixes={sync.fixes}
                  annotations={annotations} activeSid={activeSid} flashSid={flashSid} fontSize={prefs.fontSize}
                  onSentenceClick={onTrClick} onIssue={setIssueSid} onRetryChunk={(id) => sync.retryChunk(id)} onScrolled={onTrScrolled} />}
          </section>
        </div>
        {wide && prefs.sideOpen && (
          <aside className="side right" aria-label="요약과 표시 목록">
            {panelTabs(['summary', 'hl', 'gloss'])}
            {panelContent(prefs.tab === 'toc' ? 'summary' : prefs.tab)}
          </aside>
        )}
      </div>

      {!wide && drawer && (
        <div className="drawer-wrap" onClick={() => setDrawer(false)}>
          <div className="drawer" role="dialog" aria-modal="true" aria-label="목차와 요약" onClick={(e) => e.stopPropagation()}>
            <div className="drawer-head">{panelTabs(['toc', 'summary', 'hl', 'gloss'])}<button type="button" className="icon-btn" onClick={() => setDrawer(false)} aria-label="닫기">닫기</button></div>
            {panelContent(prefs.tab)}
          </div>
        </div>
      )}

      {sel && !busy && (
        <div className="selbar" role="toolbar" aria-label="선택한 구절 표시"
          style={vp.w < 700 || matchMedia('(pointer: coarse)').matches ? undefined : { left: Math.min(Math.max(8, sel.x - 170), vp.w - 348), top: sel.y > 70 ? sel.y - 56 : sel.bottom + 10, position: 'fixed' }}
          data-touch={vp.w < 700 || matchMedia('(pointer: coarse)').matches ? '1' : undefined}>
          {COLORS.map((c) => <button key={c} type="button" className={`swatch s-${c}`} aria-label={`${COLOR_NAME[c]} 하이라이트`} onClick={() => createAnnotation(c, 'highlight')} />)}
          <button type="button" className="btn small" onClick={() => createAnnotation('blue', 'underline')}>밑줄</button>
          <button type="button" className="btn small" onClick={() => createAnnotation('yellow', 'highlight', true)}>메모</button>
          {sel.from === 'source' && !sel.keep && sel.text.length >= 2 && sel.text.length <= 60 && /[A-Za-z]/.test(sel.text) && (
            <button type="button" className="btn small" title="이 단어를 번역하지 않고 원문 그대로 둡니다" onClick={() => addKeep(sel.text)}>원문 유지</button>)}
          <button type="button" className="btn small ghost" onClick={() => { setSel(null); window.getSelection()?.removeAllRanges(); }}>취소</button>
        </div>
      )}
      {busy && <div className="selbar" data-touch="1" role="status">반대쪽 대응 구절을 찾는 중…</div>}
      {toast && <div className="toast" role="status" onClick={() => setToast(null)}>{toast}</div>}

      {issue && (
        <div className="drawer-wrap center" onClick={() => setIssueSid(null)}>
          <div className="dialog" role="dialog" aria-modal="true" aria-label="번역 확인 필요" onClick={(e) => e.stopPropagation()}>
            <h3>원문과 대조가 필요한 문장</h3>
            <ul className="issues">
              {issue.s.uncertain && !issueFix && <li>스캔 문서의 OCR 인식 신뢰도가 낮은 단어가 포함되어 있습니다. 원문 이미지를 직접 확인하세요.</li>}
              {issueFix && <li>Claude가 PDF를 보고 원문 인식을 고쳤습니다{issueFix.note ? `: ${issueFix.note}` : '.'} 번역은 고친 원문을 기준으로 했습니다.</li>}
              {issue.t?.flags.map((f, i) => <li key={i}>{flagText(f)}</li>)}
              {issue.t?.note && <li>번역 메모: {issue.t.note}</li>}
            </ul>
            <p className="orig" lang="en">{issue.s.text}</p>
            {issueFix && <p className="orig fixed" lang="en"><span className="fix-label">검수 수정 원문 </span>{issueFix.text}</p>}
            {issue.t && <p className="ko">{issue.t.text}</p>}
            <p className="fine">{pageText(model, sentencePage(model, issue.s.id))}</p>
            <div className="row-end">
              <button type="button" className="btn" onClick={() => { goSid(issue.s.id); setIssueSid(null); }}>원문 위치 보기</button>
              {sync.configured && <button type="button" className="btn ghost" onClick={() => { const c = sync.chunks.find((x) => x.sids.includes(issue.s.id)); if (c) sync.retryChunk(c.id); setIssueSid(null); setToast('이 구간을 다시 번역합니다. 기존 표시는 새 번역에 다시 연결하고, 불확실하면 “대응 확인 필요”로 표시합니다.'); }}>이 구간 다시 번역</button>}
              <button type="button" className="btn ghost" onClick={() => setIssueSid(null)}>닫기</button>
            </div>
          </div>
        </div>
      )}
      {pwPrompt && <PasswordDialog wrong={pwPrompt.wrong} onSubmit={pwPrompt.cb} onCancel={() => { setPwPrompt(null); setPdfErr('비밀번호가 없어 원본 PDF를 표시하지 않았습니다. 번역은 계속 읽을 수 있습니다.'); }} />}
      {notice && <DataNotice onClose={() => setNotice(false)} />}
    </div>
  );
}

function flagText(f: string) {
  const [k, v] = f.split(':');
  if (k === 'number_mismatch') return `원문의 수치 ${v} 이(가) 번역문에서 그대로 확인되지 않습니다.`;
  if (k === 'keep_mismatch') return `원문 그대로 두기로 한 ${v} 이(가) 번역문에 그대로 남아 있지 않습니다.`;
  if (k === 'citation_mismatch') return `인용 번호 ${v} 이(가) 번역문에서 확인되지 않습니다.`;
  if (k === 'model_uncertain') return '번역 과정에서 원문 해석이 불확실하다고 표시되었습니다.';
  if (k === 'ocr_uncertain') return 'OCR 인식이 불확실한 원문을 번역했습니다.';
  return f;
}

function Divider({ orient, ratio, onChange, box }: { orient: string; ratio: number; onChange(r: number): void; box: React.RefObject<HTMLDivElement | null> }) {
  const drag = (e: React.PointerEvent) => {
    const el = box.current; if (!el) return;
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    const rect = el.getBoundingClientRect();
    const move = (ev: PointerEvent) => {
      const r = orient === 'row' ? (ev.clientX - rect.left) / rect.width : (ev.clientY - rect.top) / rect.height;
      onChange(Math.min(0.8, Math.max(0.2, Math.round(r * 100) / 100)));
    };
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  };
  return (
    <div className="divider" role="separator" aria-orientation={orient === 'row' ? 'vertical' : 'horizontal'} aria-valuemin={20} aria-valuemax={80} aria-valuenow={Math.round(ratio * 100)} aria-label="원문·번역 분할 비율"
      tabIndex={0} onPointerDown={drag}
      onKeyDown={(e) => { const d = (e.key === 'ArrowRight' || e.key === 'ArrowDown') ? 0.05 : (e.key === 'ArrowLeft' || e.key === 'ArrowUp') ? -0.05 : 0; if (d) { e.preventDefault(); onChange(Math.min(0.8, Math.max(0.2, +(ratio + d).toFixed(2)))); } }}>
      <span />
    </div>
  );
}

function PasswordDialog({ wrong, onSubmit, onCancel }: { wrong: boolean; onSubmit(pw: string): void; onCancel(): void }) {
  const [pw, setPw] = useState('');
  return (
    <div className="drawer-wrap center">
      <form className="dialog" onSubmit={(e) => { e.preventDefault(); onSubmit(pw); }}>
        <h3>비밀번호로 보호된 PDF</h3>
        <p>{wrong ? '비밀번호가 올바르지 않습니다. 다시 입력하세요.' : '원본을 표시하려면 PDF 비밀번호를 입력하세요. 비밀번호는 이 탭에만 임시로 보관되고 서버에 저장되지 않습니다.'}</p>
        <input type="password" autoFocus value={pw} onChange={(e) => setPw(e.target.value)} aria-label="PDF 비밀번호" />
        <div className="row-end"><button type="submit" className="btn">열기</button><button type="button" className="btn ghost" onClick={onCancel}>취소</button></div>
      </form>
    </div>
  );
}
