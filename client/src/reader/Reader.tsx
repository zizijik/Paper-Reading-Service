import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { Annotation, DocMeta, DocStructure, OutlineNode, Precision, Range } from '../../../shared/types';
import { api, store, uuid } from '../api';
import { buildModel, itemRangesToSentenceRanges, mergeRects, sectionTitle, sentenceRangeRects, textOffsetWithin, pageText, sentencePage, type DocModel } from '../docmodel';
import { DocSync } from '../sync';
import { PdfPane, loadItems, type PaneHandle } from './PdfPane';
import { TransPane } from './TransPane';
import { COLORS, COLOR_NAME, GlossaryPanel, HighlightsPanel, OutlinePanel, SummaryPanel } from './Panels';
import { DataNotice } from '../DataNotice';

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

type PanelTab = 'toc' | 'summary' | 'hl' | 'gloss';
interface Prefs { ratio: number; orient: 'auto' | 'row' | 'col'; zoom: number; fontSize: number; syncScroll: boolean; tab: PanelTab; sideOpen: boolean; tocOpen: boolean }
const DEFAULT_PREFS: Prefs = { ratio: 0.5, orient: 'auto', zoom: 1, fontSize: 17, syncScroll: true, tab: 'summary', sideOpen: true, tocOpen: true };

interface Sel { from: 'source' | 'target'; ranges: Range[]; keep: boolean; x: number; y: number; bottom: number }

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

export function Reader({ docId, onBack }: { docId: string; onBack(): void }) {
  const [meta, setMeta] = useState<DocMeta | null>(null);
  const [model, setModel] = useState<DocModel | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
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

  const sync = useMemo(() => new DocSync(docId), [docId]);
  useSyncExternalStore(sync.subscribe, sync.getVersion);
  useEffect(() => { sync.start(); return () => sync.stop(); }, [sync]);

  const pdfRef = useRef<PaneHandle>(null);
  const trRef = useRef<PaneHandle>(null);
  const wide = useWide(1180);
  const vp = useViewport();
  const orient = prefs.orient === 'auto' ? (vp.w > vp.h && vp.w >= 700 ? 'row' : 'col') : prefs.orient;

  // ---- load document ----
  useEffect(() => {
    let on = true;
    (async () => {
      try {
        const m = await api<DocMeta>(`/docs/${docId}`);
        if (!on) return; setMeta(m);
        if (m.status !== 'ready') { setLoadErr(m.status === 'failed' ? '이 문서는 처리에 실패했습니다. 목록에서 상태를 확인하세요.' : '문서를 아직 처리하는 중입니다. 목록에서 진행 상태를 확인하세요.'); return; }
        const st = await api<DocStructure>(`/docs/${docId}/structure`);
        if (on) setModel(buildModel(st));
      } catch (e: any) { if (on) setLoadErr(e.message); }
    })();
    return () => { on = false; };
  }, [docId]);

  useEffect(() => {
    if (!model) return;
    let task: any; let destroyed = false;
    const pwKey = `pr-pw:${docId}`;
    task = pdfjsLib.getDocument({ url: `/api/docs/${docId}/file`, withCredentials: true, password: sessionStorage.getItem(pwKey) ?? undefined, disableAutoFetch: true });
    task.onPassword = (update: (pw: string) => void, reason: number) => {
      setPwPrompt({ cb: (pw) => { sessionStorage.setItem(pwKey, pw); setPwPrompt(null); update(pw); }, wrong: reason === 2 });
    };
    task.promise.then((d: PDFDocumentProxy) => { if (!destroyed) setPdf(d); }).catch((e: any) => { if (!destroyed) setPdfErr(`원본 PDF를 표시하지 못했습니다: ${e?.message ?? e}`); });
    return () => { destroyed = true; task?.destroy?.(); };
  }, [model, docId]);

  // ---- reading position: restore (newest of local vs server) ----
  const restored = useRef(false);
  useEffect(() => {
    if (!model || !pdf || restored.current) return;
    restored.current = true;
    (async () => {
      const local = store.get<{ sid: string | null; updatedAt: number }>(`pos:${docId}`, { sid: null, updatedAt: 0 });
      let remote = { sid: null as string | null, updatedAt: 0 };
      try { remote = await api(`/docs/${docId}/state`); } catch { /* offline: local only */ }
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
        api(`/docs/${docId}/state`, { method: 'PUT', body: p }).catch(() => { /* retried on next scroll; local copy kept */ });
      }, 1500);
      clearTimeout(focusTimer.current);
      focusTimer.current = window.setTimeout(() => { api(`/docs/${docId}/focus`, { body: { sid } }).catch(() => {}); }, 1200);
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
  useEffect(() => { const t = setTimeout(restoreAnchor, 200); return () => clearTimeout(t); }, [prefs.zoom, prefs.fontSize, orient, prefs.ratio]);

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
    const other = from === 'source' ? trRef.current : pdfRef.current;
    const now = Date.now();
    ignoreUntil.current[from === 'source' ? 'target' : 'source'] = now + 700;
    other?.scrollToSid(sid, { smooth: true });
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
        while (start < end && /s/.test(text[start] ?? '')) start++;
        while (end > start && /s/.test(text[end - 1] ?? '')) end--;
        return { ...r, start, end };
      }).filter((r) => r.end > r.start);
      if (!ranges.length) { setSel(null); return; }
      const r = range.getBoundingClientRect();
      setSel({ from: keep ? 'source' : pane, ranges, keep, x: r.left + r.width / 2, y: r.top, bottom: r.bottom });
    };
    const on = () => { clearTimeout(t); t = window.setTimeout(read, 280); };
    document.addEventListener('selectionchange', on);
    return () => { document.removeEventListener('selectionchange', on); clearTimeout(t); };
  }, [model, sync]);

  const quoteOf = (side: 'source' | 'target', rs: Range[]) => rs.map((r) => {
    const text = side === 'source' || model!.bById.get(model!.sById.get(r.sid)!.block)!.translatable === false ? model!.sById.get(r.sid)!.text : sync.trans.get(r.sid)?.text ?? '';
    return text.slice(r.start, r.end);
  }).join(' … ');

  const createAnnotation = async (color: string, style: 'highlight' | 'underline', openNote = false) => {
    if (!sel || !model) return;
    const s = sel; setSel(null); window.getSelection()?.removeAllRanges();
    setBusy(true);
    try {
      let src: Range[] = []; let tgt: Range[] = []; const versions: Record<string, number> = {};
      let precision: Precision = 'sentence'; let reason: string | null = null;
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
        try {
          const res = await api<{ src: Range[]; tgt: Range[]; tgtVersions: Record<string, number>; precision: Precision; reason: string | null }>(`/docs/${docId}/align`, { body: { from: s.from, ranges: s.ranges.filter((r) => model.bById.get(model.sById.get(r.sid)!.block)!.translatable) } });
          const keepSrc = src.filter((r) => !model.bById.get(model.sById.get(r.sid)!.block)!.translatable);
          src = [...keepSrc, ...res.src]; tgt = [...keepSrc, ...res.tgt];
          Object.assign(versions, res.tgtVersions); precision = res.precision; reason = res.reason;
        } catch { reasons.add('대응 구절 확인에 실패해 문장 단위로 확장했습니다.'); }
      } else if (needServer) reasons.add(sync.configured ? '오프라인 상태라 대응 범위를 문장 단위로 확장했습니다.' : '구절 정렬 서비스가 설정되지 않아 문장 단위로 확장했습니다.');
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

  if (loadErr) return <div className="center-msg"><p role="alert">{loadErr}</p><button type="button" className="btn" onClick={onBack}>논문 목록으로</button></div>;
  if (!model || !meta) return <div className="center-msg"><p>문서를 불러오는 중…</p></div>;

  const annotations = [...sync.ann.values()];
  const live = annotations.filter((a) => !a.deleted);
  const done = sync.chunks.filter((c) => c.status === 'done').length;
  const failed = sync.chunks.filter((c) => c.status === 'failed').length;
  const running = sync.chunks.some((c) => c.status === 'running');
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
      ? <SummaryPanel model={model} summaries={sync.summaries} configured={sync.configured} focusNode={focusNode} onEvidence={goEvidence} onRetry={(n) => sync.retrySummary(n)} />
      : t === 'hl'
        ? <HighlightsPanel key={noteFocus ?? ''} model={model} annotations={annotations} trans={sync.trans} canUndo={undoN > 0}
            onGo={(a) => goEvidence(a.src[0]?.sid ?? a.tgt[0]?.sid)} onUpdate={updateAnn} onDelete={(a) => updateAnn(a, { deleted: true })} onUndo={doUndo} />
        : <GlossaryPanel glossary={sync.glossary} />;

  const syncLabel = { synced: '동기화됨', syncing: '동기화 중', offline: `오프라인${sync.dirty.size ? ` · 저장 대기 ${sync.dirty.size}` : ''}`, error: '동기화 실패' }[sync.state];
  const issue = issueSid ? { s: model.sById.get(issueSid)!, t: sync.trans.get(issueSid) } : null;
  const issueFix = issueSid ? sync.fixes.find((f) => f.target === 'sentence' && f.id === issueSid) : undefined;

  return (
    <div className={`reader ${wide ? 'wide' : 'narrow'}`}>
      <header className="topbar">
        <button type="button" className="icon-btn" onClick={onBack} aria-label="논문 목록으로">‹ 목록</button>
        <div className="doc-title" title={meta.title}>{meta.title}</div>
        <div className="tstatus" aria-live="polite">
          {sync.configured ? <>번역 {done}/{sync.chunks.length}{running ? ' · 진행 중' : ''}</> : '번역 미설정'}
          {failed > 0 && <> · <span className="bad">실패 {failed}</span> <button type="button" className="link-btn" onClick={() => sync.retryFailed()}>재시도</button></>}
        </div>
        <span className={`sync-dot s-${sync.state}`} title={sync.lastError ?? syncLabel} role="status">{syncLabel}</span>
        <button type="button" className={`icon-btn toggle${prefs.syncScroll ? ' on' : ''}`} aria-pressed={prefs.syncScroll} onClick={() => setPrefs({ syncScroll: !prefs.syncScroll })} title="원문과 번역 스크롤 연동">{prefs.syncScroll ? '연동 켬' : '연동 끔'}</button>
        <div className="menu-wrap">
          <button type="button" className="icon-btn" aria-expanded={viewMenu} onClick={() => setViewMenu(!viewMenu)}>보기</button>
          {viewMenu && (
            <div className="menu" role="dialog" aria-label="보기 설정">
              <label>화면 분할
                <select value={prefs.orient} onChange={(e) => setPrefs({ orient: e.target.value as Prefs['orient'] })}>
                  <option value="auto">자동 (가로: 좌우, 세로: 상하)</option><option value="row">좌우</option><option value="col">상하</option>
                </select>
              </label>
              <label>분할 비율 <input type="range" min={20} max={80} value={Math.round(prefs.ratio * 100)} onChange={(e) => setPrefs({ ratio: +e.target.value / 100 })} /></label>
              <div className="stepper">원문 확대
                <button type="button" onClick={() => setPrefs({ zoom: Math.max(0.5, +(prefs.zoom - 0.15).toFixed(2)) })} aria-label="원문 축소">−</button>
                <span>{Math.round(prefs.zoom * 100)}%</span>
                <button type="button" onClick={() => setPrefs({ zoom: Math.min(4, +(prefs.zoom + 0.15).toFixed(2)) })} aria-label="원문 확대">+</button>
              </div>
              <div className="stepper">번역 글자
                <button type="button" onClick={() => setPrefs({ fontSize: Math.max(12, prefs.fontSize - 1) })} aria-label="번역 글자 작게">−</button>
                <span>{prefs.fontSize}px</span>
                <button type="button" onClick={() => setPrefs({ fontSize: Math.min(28, prefs.fontSize + 1) })} aria-label="번역 글자 크게">+</button>
              </div>
              <button type="button" className="link-btn" onClick={() => { setNotice(true); setViewMenu(false); }}>데이터 처리 안내</button>
            </div>
          )}
        </div>
        {wide
          ? <button type="button" className="icon-btn" onClick={() => setPrefs({ sideOpen: !prefs.sideOpen })} aria-pressed={prefs.sideOpen}>패널</button>
          : <button type="button" className="icon-btn" onClick={() => setDrawer(true)} aria-haspopup="dialog">목차·요약</button>}
      </header>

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
            <div className="pane-label">원문</div>
            <PdfPane ref={pdfRef} docId={docId} model={model} pdf={pdf} pdfError={pdfErr} zoom={prefs.zoom} annotations={annotations}
              activeSid={activeSid} flashSid={flashSid} onSentenceClick={onPdfClick} onScrolled={onPdfScrolled} />
          </section>
          <Divider orient={orient} ratio={prefs.ratio} onChange={(r) => setPrefs({ ratio: r })} box={splitBox} />
          <section className="pane pane-tr" onWheel={markUser('target')} onTouchStart={markUser('target')} onPointerDown={markUser('target')} onKeyDown={markUser('target')}>
            <div className="pane-label">번역{activeSid ? <span className="crumb"> · {sectionTitle(model, activeSid)}</span> : null}</div>
            <TransPane ref={trRef} model={model} trans={sync.trans} transVersion={sync.version} chunks={sync.chunks} configured={sync.configured} mock={sync.mock} engine={sync.engine} claimed={sync.claimed} fixes={sync.fixes}
              annotations={annotations} activeSid={activeSid} flashSid={flashSid} fontSize={prefs.fontSize}
              onSentenceClick={onTrClick} onIssue={setIssueSid} onRetryChunk={(id) => sync.retryChunk(id)} onScrolled={onTrScrolled} />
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
