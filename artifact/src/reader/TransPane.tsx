// Korean translation pane, rendered per block in reading order with sentence spans
// (data-sid) so sync, selection and highlights work at sentence/character level.
import { forwardRef, memo, useEffect, useImperativeHandle, useMemo, useRef } from 'react';
import type { Annotation, Block, ChunkInfo, Fix, Translation } from '../../../shared/types';
import type { DocModel } from '../docmodel';
import type { PaneHandle } from './PdfPane';
import { FixView } from './FixView';

interface Props {
  model: DocModel;
  trans: Map<string, Translation>;
  transVersion: number;
  chunks: ChunkInfo[];
  configured: boolean;
  mock: boolean;
  engine: string;
  claimed: boolean;
  fixes: Fix[];
  annotations: Annotation[];
  activeSid: string | null;
  flashSid: string | null;
  fontSize: number;
  onSentenceClick(sid: string): void;
  onIssue(sid: string): void;
  onRetryChunk(id: string): void;
  onScrolled(): void;
}

const KEEP_LABEL: Record<string, string> = { equation: '수식 · 원문 유지', table: '표 본문 · 원문 유지', reference: '참고문헌 · 원문 유지', authors: '저자·소속 · 원문 유지', other: '원문 유지' };

export const TransPane = forwardRef<PaneHandle, Props>(function TransPane(props, ref) {
  const box = useRef<HTMLDivElement>(null);
  const { model } = props;
  const chunkBySid = useMemo(() => {
    const m = new Map<string, ChunkInfo>();
    props.chunks.forEach((c) => c.sids.forEach((s) => m.set(s, c)));
    return m;
  }, [props.chunks]);
  const fixMap = useMemo(() => new Map(props.fixes.map((f) => [`${f.target}:${f.id}`, f])), [props.fixes]);
  const engines = useMemo(() => { const m: Record<string, number> = {}; props.trans.forEach((t) => { const e = t.engine ?? '?'; m[e] = (m[e] ?? 0) + 1; }); return m; }, [props.trans, props.transVersion]);
  const annBySid = useMemo(() => {
    const m = new Map<string, { a: Annotation; start: number; end: number }[]>();
    for (const a of props.annotations) {
      if (a.deleted) continue;
      for (const r of a.tgt) { if (!m.has(r.sid)) m.set(r.sid, []); m.get(r.sid)!.push({ a, start: r.start, end: r.end }); }
    }
    return m;
  }, [props.annotations]);

  useEffect(() => {
    const el = box.current!;
    let raf = 0;
    const on = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => props.onScrolled()); };
    el.addEventListener('scroll', on, { passive: true });
    return () => { el.removeEventListener('scroll', on); cancelAnimationFrame(raf); };
  }, [props.onScrolled]);

  const findEl = (sid: string): HTMLElement | null => {
    const el = box.current; if (!el) return null;
    return el.querySelector(`[data-sid="${sid}"]`) as HTMLElement | null
      ?? el.querySelector(`[data-block="${model.sById.get(sid)?.block}"]`) as HTMLElement | null;
  };

  useImperativeHandle(ref, () => ({
    el: () => box.current,
    scrollToSid(sid, opts) {
      const el = box.current; if (!el) return;
      const go = (smooth: boolean) => {
        const t = findEl(sid); if (!t) return;
        const d = t.getBoundingClientRect().top - el.getBoundingClientRect().top - (opts?.atY ?? el.clientHeight * 0.3);
        el.scrollTo({ top: el.scrollTop + d, behavior: smooth ? 'smooth' : 'auto' });
      };
      go(!!opts?.smooth);
      // content-visibility may have estimated sizes of off-screen blocks; correct as they get laid out
      if (!opts?.smooth) { let n = 0; const again = () => { go(false); if (++n < 4) requestAnimationFrame(again); }; requestAnimationFrame(again); }
    },
    offsetOf(sid) { const el = box.current; const t = findEl(sid); return el && t ? t.getBoundingClientRect().top - el.getBoundingClientRect().top : null; },
    anchorSid() {
      const el = box.current; if (!el) return null;
      const line = el.getBoundingClientRect().top + el.clientHeight * 0.3;
      const nodes = el.querySelectorAll<HTMLElement>('[data-sid]');
      let lo = 0, hi = nodes.length - 1, ans = -1;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (nodes[mid].getBoundingClientRect().bottom >= line) { ans = mid; hi = mid - 1; } else lo = mid + 1; }
      return ans >= 0 ? nodes[ans].dataset.sid ?? null : nodes.length ? nodes[nodes.length - 1].dataset.sid ?? null : null;
    },
  }), [model]);

  const onClick = (e: React.MouseEvent) => {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    const t = (e.target as HTMLElement).closest('[data-sid]') as HTMLElement | null;
    if (t?.dataset.sid) props.onSentenceClick(t.dataset.sid);
  };

  return (
    <div className="trans-scroll" ref={box} data-pane="target" tabIndex={0} aria-label="한국어 번역" style={{ ['--tfs' as any]: `${props.fontSize}px` }}>
      {props.mock && <div className="mock-banner" role="note">테스트용 모의 번역 모드입니다. 아래 문장은 실제 번역이 아니며 원문 앞에 표시만 붙인 것입니다.</div>}
      {(engines['claude-code'] ?? 0) > 0 && <div className="pane-msg info" role="note">Claude Code(스킬)가 번역한 문장 {engines['claude-code']}개{Object.entries(engines).filter(([e]) => e !== 'claude-code').map(([e, n]) => `, ${e === 'local' ? '로컬 모델' : e === 'anthropic' ? 'Claude API' : e} ${n}개`).join('')}. 수식·표는 Claude가 PDF를 보고 재구성한 경우 '검수 재구성'으로 함께 표시합니다.</div>}
      {props.claimed && !(engines['claude-code'] ?? 0) && <div className="pane-msg info" role="status">이 논문은 Claude Code 번역용으로 예약되어 있습니다. Claude Code에서 <code>/paper-translate</code>를 실행하면 읽는 위치부터 번역됩니다.</div>}
      {props.engine === 'local' && !props.claimed && (engines['local'] ?? 0) > 0 && <div className="pane-msg info" role="note">API 없이 이 서버에서 실행되는 로컬 번역 모델(NLLB-200)로 번역합니다. 전문용어·어순이 부자연스러울 수 있으니 ‘확인’ 표시가 붙은 문장은 원문과 대조하세요. 문서 내용은 외부로 전송되지 않습니다.</div>}
      {!props.configured && <div className="pane-msg warn" role="status">번역 서비스가 서버에 설정되지 않아 번역을 진행할 수 없습니다. 설정 방법은 README의 “외부 서비스 설정”을 참고하세요. 원문은 왼쪽에서 계속 읽을 수 있습니다.</div>}
      <article className="trans-doc" onClick={onClick}>
        {model.st.blocks.map((b) => (
          <BlockView key={b.id} b={b} model={model} trans={props.trans} v={props.transVersion} chunkBySid={chunkBySid} configured={props.configured} claimed={props.claimed} fixMap={fixMap}
            ann={annBySid} activeSid={props.activeSid} flashSid={props.flashSid} onIssue={props.onIssue} onRetry={props.onRetryChunk} />
        ))}
      </article>
    </div>
  );
});

const BlockView = memo(function BlockView({ b, model, trans, chunkBySid, configured, claimed, fixMap, ann, activeSid, flashSid, onIssue, onRetry }: {
  b: Block; model: DocModel; trans: Map<string, Translation>; v: number; chunkBySid: Map<string, ChunkInfo>; configured: boolean; claimed: boolean; fixMap: Map<string, Fix>;
  ann: Map<string, { a: Annotation; start: number; end: number }[]>; activeSid: string | null; flashSid: string | null;
  onIssue(sid: string): void; onRetry(id: string): void;
}) {
  const cls = (sid: string) => `sent${sid === activeSid ? ' active' : ''}${sid === flashSid ? ' flash' : ''}`;
  if (!b.translatable) {
    return (
      <div className={`blk keep keep-${b.type}`} data-block={b.id}>
        <div className="keep-label">{KEEP_LABEL[b.type] ?? '원문 유지'}{fixMap.has(`block:${b.id}`) ? ' · 아래는 PDF 추출 텍스트' : ''}</div>
        {fixMap.has(`block:${b.id}`) && <div className="fix-box"><div className="fix-label">검수 재구성 (Claude가 PDF를 보고 작성{fixMap.get(`block:${b.id}`)!.note ? ` · ${fixMap.get(`block:${b.id}`)!.note}` : ''})</div><FixView fix={fixMap.get(`block:${b.id}`)!} /></div>}
        <div className="keep-body" lang="en">
          {b.sids.map((sid) => <span key={sid} className="sent-wrap"><span data-sid={sid} className={cls(sid)}>{renderMarks(model.sById.get(sid)!.text, ann.get(sid))}</span>{b.type === 'table' ? <br /> : ' '}</span>)}
        </div>
      </div>
    );
  }
  const done = b.sids.filter((s) => trans.has(s));
  if (!done.length) {
    const c = chunkBySid.get(b.sids[0]);
    return (
      <div className={`blk pending pending-${b.type}`} data-block={b.id}>
        {b.sids.map((sid) => <span key={sid} data-sid={sid} className="anchor" />)}
        <PendingNote c={c} configured={configured} claimed={claimed} onRetry={onRetry} />
      </div>
    );
  }
  const body = b.sids.map((sid) => {
    const t = trans.get(sid);
    if (!t) return <span key={sid} data-sid={sid} className="sent-pending">(번역 대기) </span>;
    const s = model.sById.get(sid)!;
    const issues = t.flags.length > 0 || (s.uncertain && !fixMap.has(`sentence:${sid}`)) || fixMap.has(`sentence:${sid}`) || !!t.note;
    return (
      <span key={sid} className="sent-wrap">
        <span data-sid={sid} className={cls(sid)}>{renderMarks(t.text, ann.get(sid))}</span>
        {issues && <button type="button" className="issue" onClick={(e) => { e.stopPropagation(); onIssue(sid); }} aria-label="확인 필요: 원문과 대조">확인</button>}
        {' '}
      </span>
    );
  });
  const c = chunkBySid.get(b.sids.find((s) => !trans.has(s)) ?? '');
  const partial = done.length < b.sids.length ? <PendingNote c={c} configured={configured} claimed={claimed} onRetry={onRetry} inline /> : null;
  if (b.type === 'title') return <h1 className="blk t-title" data-block={b.id}>{body}</h1>;
  if (b.type === 'heading') {
    const L = Math.min(4, (b.level ?? 1) + 1);
    const H = (`h${L}`) as 'h2';
    return <H className={`blk t-head lv${b.level ?? 1}`} data-block={b.id}>{body}{partial}</H>;
  }
  return (
    <p className={`blk t-${b.type}`} data-block={b.id}>
      {b.type === 'caption' && <span className="cap-tag" aria-hidden>캡션</span>}
      {b.type === 'abstract' && <span className="cap-tag" aria-hidden>초록</span>}
      {body}{partial}
    </p>
  );
});

function PendingNote({ c, configured, claimed, onRetry, inline }: { c?: ChunkInfo; configured: boolean; claimed?: boolean; onRetry(id: string): void; inline?: boolean }) {
  let text = '번역 대기 중';
  if (claimed) text = 'Claude Code 번역 대기 중';
  else if (!configured) text = '번역 서비스 미설정';
  else if (c?.status === 'running') text = 'Claude가 번역하는 중…';
  else if (c?.status === 'failed') text = '이 구간의 번역에 실패했습니다';
  return (
    <span className={`pending-note ${c?.status ?? ''} ${inline ? 'inline' : ''}`}>
      {text}{c?.status === 'failed' && c.error ? ` — ${c.error}` : ''}
      {c?.status === 'failed' && <button type="button" className="link-btn" onClick={(e) => { e.stopPropagation(); onRetry(c.id); }}>다시 시도</button>}
    </span>
  );
}

export function renderMarks(text: string, marks?: { a: Annotation; start: number; end: number }[]) {
  if (!marks?.length) return text;
  const cuts = new Set<number>([0, text.length]);
  marks.forEach((m) => { cuts.add(Math.max(0, Math.min(text.length, m.start))); cuts.add(Math.max(0, Math.min(text.length, m.end))); });
  const pts = [...cuts].sort((a, b) => a - b);
  const out: React.ReactNode[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const s = pts[i], e = pts[i + 1];
    const seg = text.slice(s, e);
    const cover = marks.filter((m) => m.start <= s && m.end >= e).sort((x, y) => x.a.createdAt - y.a.createdAt);
    const top = cover[cover.length - 1];
    if (!top) { out.push(seg); continue; }
    // hatch only the counterpart side: the side the reader selected shows exactly what they chose
    const exp = (top.a.precision === 'expanded' || top.a.precision === 'needs_review') && top.a.origin === 'source';
    out.push(<mark key={s} data-ann={top.a.id} className={`mk hl-${top.a.color} hl-${top.a.style}${exp ? ' mk-expanded' : ''}${top.a.precision === 'needs_review' ? ' mk-review' : ''}${top.a.note ? ' mk-note' : ''}`}
      title={exp ? '정확한 대응 구절이 아니라 문장 단위로 확장된 표시입니다' : undefined}>{seg}</mark>);
  }
  return out;
}
