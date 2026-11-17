import { useEffect, useRef, useState } from 'react';
import type { Annotation, GlossaryEntry, OutlineNode, SectionSummary, SummaryCategory, Translation } from '../../../shared/types';
import { type DocModel, pageText, sentencePage } from '../docmodel';

const CAT: Record<SummaryCategory, string> = { purpose: '목적', method: '방법', condition: '조건', result: '결과', limitation: '한계' };
const CAT_ORDER: SummaryCategory[] = ['purpose', 'method', 'condition', 'result', 'limitation'];
export const COLORS = ['yellow', 'green', 'blue', 'pink'] as const;
export const COLOR_NAME: Record<string, string> = { yellow: '노랑', green: '초록', blue: '파랑', pink: '분홍' };
export const PRECISION: Record<string, string> = { phrase: '구절 대응', sentence: '문장 대응', expanded: '문장으로 확장됨', needs_review: '대응 확인 필요' };

// ---------------- outline ----------------
export function OutlinePanel({ model, currentSection, summaries, onGo }: { model: DocModel; currentSection: string | null; summaries: SectionSummary[]; onGo(n: OutlineNode): void }) {
  const has = new Set(summaries.filter((s) => s.status === 'done').map((s) => s.node));
  const render = (ns: OutlineNode[]) => (
    <ul className="toc">
      {ns.map((n) => (
        <li key={n.id}>
          <button type="button" className={`toc-item${n.id === currentSection ? ' current' : ''}`} style={{ paddingLeft: 8 + (n.level - 1) * 14 }} onClick={() => onGo(n)} aria-current={n.id === currentSection ? 'location' : undefined}>
            <span className="toc-title">{n.title}</span>
            <span className="toc-meta">{pageText(model, n.page).replace('PDF ', 'p.')}{has.has(n.id) ? ' · 요약' : ''}</span>
          </button>
          {n.children.length > 0 && render(n.children)}
        </li>
      ))}
    </ul>
  );
  return (
    <div className="panel-body">
      {model.st.outline.length ? render(model.st.outline) : <p className="muted">목차(outline)를 찾지 못했습니다. 본문에서 제목 계층을 인식하지 못한 문서입니다.</p>}
      <p className="fine">{model.st.outline[0]?.source === 'bookmark' ? '출처: PDF 북마크' : '출처: 본문 제목 분석(추정)'}</p>
      <details className="notes">
        <summary>문서 처리 결과와 한계</summary>
        <ul>{model.st.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>
        <p className="fine">유형: {model.st.kind === 'text' ? '텍스트 PDF' : model.st.kind === 'scanned' ? '스캔 PDF(OCR)' : '텍스트+스캔 혼합'} · {model.st.pages.length}쪽 · 문장 {model.st.sentences.length}개</p>
      </details>
    </div>
  );
}

// ---------------- summaries ----------------
/** Heading of an outline node as the paper shows it: translated title (when available), original, level, page range. */
function nodeHeading(model: DocModel, trans: Map<string, Translation> | undefined, id: string) {
  const n = model.nodeById.get(id);
  if (!n) return { ko: id, en: '', level: 1, pages: '' };
  const b = n.block ? model.bById.get(n.block) : null;
  const ko = b && trans ? b.sids.map((s) => trans.get(s)?.text).filter(Boolean).join(' ') : '';
  const idx = model.flatNodes.indexOf(n);
  const next = model.flatNodes.slice(idx + 1).find((x) => x.level <= n.level);
  const p1 = n.page, p2 = next ? Math.max(p1, next.page) : model.st.pages.length;
  return { ko: ko || n.title, en: ko ? n.title : '', level: n.level, pages: p1 === p2 ? `p.${p1}` : `p.${p1}–${p2}` };
}

export function SummaryPanel({ model, summaries, configured, focusNode, onEvidence, onRetry, trans }: {
  model: DocModel; summaries: SectionSummary[]; configured: boolean; focusNode: string | null;
  onEvidence(sid: string): void; onRetry(node: string): void; trans?: Map<string, Translation>;
}) {
  const minLevel = Math.min(...model.flatNodes.filter((n) => summaries.some((s) => s.node === n.id)).map((n) => n.level), 9);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focusNode) return;
    box.current?.querySelector(`[data-node="${focusNode}"]`)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, [focusNode]);
  if (!summaries.length) return <div className="panel-body"><p className="muted">요약할 절이 없습니다.</p></div>;
  return (
    <div className="panel-body" ref={box}>
      {!configured && <p className="pane-msg warn">요약 서비스가 설정되지 않아 요약을 만들 수 없습니다.</p>}
      <p className="fine">요약은 해당 절의 원문 문장만 근거로 생성됩니다. 각 항목의 쪽 번호를 누르면 근거 원문으로 이동합니다. “앱 해석”은 원문에 직접 쓰인 내용이 아닙니다.</p>
      {summaries.map((s) => {
        const overall = s.node === '__overall__';
        const h = overall ? null : nodeHeading(model, trans, s.node);
        const indent = h ? Math.max(0, h.level - minLevel) * 14 : 0;
        return (
          <section key={s.node} className={`sum${s.node === focusNode ? ' focus' : ''}${overall ? ' sum-overall' : ''}`} data-node={s.node} style={{ marginLeft: indent }}>
            {overall
              ? <h3>논문 전체 요약</h3>
              : <h3 className={`sum-h lv${Math.min(3, (h!.level - minLevel) + 1)}`}><span>{h!.ko}</span>{h!.en && <span className="sum-en" lang="en">{h!.en}</span>}<span className="sum-pages">{h!.pages}</span></h3>}
            {s.engine === 'claude-code' && s.status === 'done' && <p className="fine">Claude Code가 이 절의 원문 문장만 근거로 작성했습니다. 앱이 근거 문장 id와 수치를 원문에서 다시 확인했습니다.</p>}
            {s.status === 'done' && s.keyPoints && s.keyPoints.length > 0 && (
              <div className="keypoints"><h4>핵심 내용</h4><ol>{s.keyPoints.map((k, i) => <li key={i}>{k.text} {k.evidence.map((sid) => <button key={sid} type="button" className="ev" onClick={() => onEvidence(sid)}>{pageText(model, sentencePage(model, sid))}</button>)}{!k.evidence.length && <span className="warn-tag">근거 없음</span>}</li>)}</ol></div>
            )}
            {s.status === 'done' && s.keyNumbers && s.keyNumbers.length > 0 && (
              <div className="keynums"><h4>주요 수치</h4><table><thead><tr><th>항목</th><th>값</th><th>적용 조건</th><th>근거</th></tr></thead><tbody>{s.keyNumbers.map((n, i) => <tr key={i}><td>{n.label}</td><td><b>{n.value}</b>{n.unit ? ` ${n.unit}` : ''}{!n.verified && <span className="warn-tag">원문 확인 필요</span>}</td><td>{n.condition || '원문에 명시되지 않음'}</td><td><button type="button" className="ev" onClick={() => onEvidence(n.sid)}>{pageText(model, sentencePage(model, n.sid)).replace(/^PDF (\d+)쪽/, 'p.$1')}</button></td></tr>)}</tbody></table></div>
            )}
            {s.engine === 'extractive' && s.status === 'done' && <p className="fine">추출 요약: 저자의 문장을 규칙으로 골라 항목별로 분류했습니다(문장 내용은 저자 서술의 번역, 항목 분류는 앱의 판단). 수치의 적용 조건은 근거 문장에서 확인하세요.</p>}
            {s.status !== 'done' && (
              <p className={`sum-status ${s.status}`}>
                {s.status === 'pending' ? '요약 대기 중' : s.status === 'running' ? '요약 생성 중…' : `요약 실패: ${s.error ?? ''}`}
                {s.status === 'failed' && <button type="button" className="link-btn" onClick={() => onRetry(s.node)}>다시 시도</button>}
              </p>
            )}
            {s.status === 'done' && CAT_ORDER.map((cat) => {
              const items = s.items.filter((i) => i.category === cat);
              return (
                <div key={cat} className="sum-cat">
                  <h4>{CAT[cat]}</h4>
                  {!items.length && <p className="not-stated">원문에 명시되지 않음</p>}
                  {items.map((it, k) => (
                    <div key={k} className={`sum-item ${it.kind}`}>
                      <p><span className={`kind ${it.kind}`}>{it.kind === 'interpretation' ? '앱 해석' : '저자 주장'}</span>{it.text}</p>
                      {it.numbers.length > 0 && (
                        <ul className="nums">
                          {it.numbers.map((n, j) => (
                            <li key={j}>
                              <b>{n.value}</b>{n.unit ? ` ${n.unit}` : ''} — 적용 조건: {n.condition || '원문에 명시되지 않음'}
                              {' '}<button type="button" className="ev" onClick={() => onEvidence(n.sid)}>{pageText(model, sentencePage(model, n.sid))}</button>
                              {!n.verified && <span className="warn-tag">원문에서 값 확인 필요</span>}
                            </li>
                          ))}
                        </ul>
                      )}
                      {it.calculation && (
                        <div className="calc">
                          <div>앱 계산: <code>{it.calculation.formula}</code> = <b>{it.calculation.result}</b></div>
                          <div>사용한 원문 값: {it.calculation.inputs.map((i, j) => (
                            <span key={j}>{j ? ', ' : ''}{i.value} <button type="button" className="ev" onClick={() => onEvidence(i.sid)}>{pageText(model, sentencePage(model, i.sid))}</button>{!i.verified && <span className="warn-tag">확인 필요</span>}</span>
                          ))}</div>
                        </div>
                      )}
                      <div className="evs">근거: {it.evidence.length ? it.evidence.map((sid) => (
                        <button key={sid} type="button" className="ev" onClick={() => onEvidence(sid)} title={model.sById.get(sid)?.text}>{pageText(model, sentencePage(model, sid))}</button>
                      )) : <span className="warn-tag">근거 없음</span>}</div>
                      {it.warnings.map((w, j) => <p key={j} className="warn-line">{w}</p>)}
                    </div>
                  ))}
                </div>
              );
            })}
          </section>
        );
      })}
    </div>
  );
}

// ---------------- highlights ----------------
export function HighlightsPanel({ model, annotations, trans, canUndo, onGo, onUpdate, onDelete, onUndo }: {
  model: DocModel; annotations: Annotation[]; trans: Map<string, Translation>; canUndo: boolean;
  onGo(a: Annotation): void; onUpdate(a: Annotation, patch: Partial<Annotation>): void; onDelete(a: Annotation): void; onUndo(): void;
}) {
  const list = annotations.filter((a) => !a.deleted).sort((a, b) => (model.sById.get(a.src[0]?.sid ?? a.tgt[0]?.sid)?.order ?? 0) - (model.sById.get(b.src[0]?.sid ?? b.tgt[0]?.sid)?.order ?? 0));
  return (
    <div className="panel-body">
      <div className="row-between"><span className="muted">{list.length}개 표시</span><button type="button" className="btn small" onClick={onUndo} disabled={!canUndo}>실행 취소</button></div>
      {!list.length && <p className="muted">원문이나 번역에서 문장을 드래그하거나 길게 눌러 선택하면 색 표시와 메모를 추가할 수 있습니다.</p>}
      {list.map((a) => {
        const sid = a.src[0]?.sid ?? a.tgt[0]?.sid;
        return (
          <div key={a.id} className={`hl-card c-${a.color}`}>
            <button type="button" className="hl-quote" onClick={() => onGo(a)} title="원문 위치로 이동">
              <span className="q-src" lang="en">{a.srcQuote || '(원문 범위 없음)'}</span>
              <span className="q-tgt">{a.tgtQuote || '(번역 대기)'}</span>
            </button>
            <div className="hl-meta">
              <span>{sid ? pageText(model, sentencePage(model, sid)) : ''}</span>
              <span className={`prec p-${a.precision}`} title={a.reason ?? ''}>{PRECISION[a.precision]}</span>
              <span>{a.style === 'underline' ? '밑줄' : '하이라이트'} · {a.origin === 'source' ? '원문에서 표시' : '번역에서 표시'}</span>
            </div>
            {a.reason && <p className="fine">{a.reason}</p>}
            <NoteEditor value={a.note} onSave={(note) => onUpdate(a, { note })} />
            <div className="hl-actions">
              {COLORS.map((c) => <button key={c} type="button" className={`swatch s-${c}${a.color === c ? ' on' : ''}`} aria-label={`${COLOR_NAME[c]}으로 변경`} aria-pressed={a.color === c} onClick={() => onUpdate(a, { color: c })} />)}
              <button type="button" className="btn small" onClick={() => onUpdate(a, { style: a.style === 'underline' ? 'highlight' : 'underline' })}>{a.style === 'underline' ? '하이라이트로' : '밑줄로'}</button>
              <button type="button" className="btn small danger" onClick={() => onDelete(a)}>삭제</button>
            </div>
          </div>
        );
      })}
      {void trans}
    </div>
  );
}

function NoteEditor({ value, onSave }: { value: string; onSave(v: string): void }) {
  const [v, setV] = useState(value);
  const [dirty, setDirty] = useState(false);
  useEffect(() => { if (!dirty) setV(value); }, [value, dirty]);
  useEffect(() => { if (!dirty) return; const t = setTimeout(() => { onSave(v); setDirty(false); }, 800); return () => clearTimeout(t); }, [v, dirty]);
  return <textarea className="note" placeholder="메모 추가" value={v} rows={v ? 3 : 1} onChange={(e) => { setV(e.target.value); setDirty(true); }} onBlur={() => { if (dirty) { onSave(v); setDirty(false); } }} aria-label="메모" />;
}

export function GlossaryPanel({ glossary, keep, configured, stale, onKeep, onRetranslate }: {
  glossary: GlossaryEntry[]; keep: string[]; configured: boolean; stale: number;
  onKeep(terms: string[]): void; onRetranslate(): Promise<void>;
}) {
  const [draft, setDraft] = useState('');
  const [running, setRunning] = useState(false);
  const isKept = (t: string) => keep.some((k) => k.toLowerCase() === t.toLowerCase());
  const add = () => { const t = draft.trim(); if (!t) return; onKeep([...keep, t]); setDraft(''); };
  return (
    <div className="panel-body">
      <h3 className="keep-h">원문 그대로 둘 단어</h3>
      <p className="fine">사람·기관·제품·소프트웨어 이름, 법칙·모델 이름, 약어 같은 고유명사는 기본으로 원문 철자를 유지합니다. 여기 추가한 단어는 번역할 때마다 반드시 원문 그대로 남기고, 번역문에 그대로 없으면 확인 필요로 표시합니다. 원문에서 단어를 선택한 뒤 “원문 유지”를 눌러도 추가됩니다.</p>
      <form className="keep-add" onSubmit={(e) => { e.preventDefault(); add(); }}>
        <input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="예: Ti-6Al-4V, COMSOL" aria-label="원문 유지 단어" lang="en" />
        <button type="submit" className="btn small" disabled={!draft.trim()}>추가</button>
      </form>
      {keep.length > 0 && (
        <ul className="keep-list">{keep.map((k) => (
          <li key={k}><span lang="en">{k}</span><button type="button" className="link-btn" aria-label={`${k} 목록에서 빼기`} onClick={() => onKeep(keep.filter((x) => x !== k))}>빼기</button></li>
        ))}</ul>
      )}
      {stale > 0 && configured && (
        <p className="keep-stale">이미 번역된 {stale}개 구간에 이 단어들이 원문 그대로 남아 있지 않습니다.
          <button type="button" className="btn small" disabled={running} onClick={async () => { setRunning(true); try { await onRetranslate(); } finally { setRunning(false); } }}>{running ? '다시 번역 중…' : `${stale}개 구간 다시 번역`}</button></p>
      )}
      <h3 className="keep-h">용어집</h3>
      <p className="fine">번역에 일관되게 적용되는 문서별 용어집입니다(번역 서비스가 생성). 번역하지 않을 용어는 “원문 유지”를 누르세요.</p>
      {!glossary.length && <p className="muted">아직 용어가 없습니다.</p>}
      <dl className="gloss">{glossary.map((g) => (
        <div key={g.term} className={isKept(g.term) ? 'kept' : undefined}><dt lang="en">{g.term}</dt>
          <dd>{isKept(g.term) ? <><span lang="en">{g.term}</span> <span className="muted">(원문 유지)</span></> : g.ko}
            {!isKept(g.term) && <button type="button" className="link-btn" onClick={() => onKeep([...keep, g.term])}>원문 유지</button>}</dd></div>
      ))}</dl>
    </div>
  );
}
