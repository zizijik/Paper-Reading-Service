import { useCallback, useEffect, useRef, useState } from 'react';
import type { DocMeta } from '../../shared/types';
import { api, store, uploadPdf } from './api';
import { DataNotice } from './DataNotice';

const ERR: Record<string, string> = {
  no_text: '텍스트를 추출하지 못했습니다. 페이지에 글자가 없거나 OCR 결과가 비어 있습니다.',
  invalid_pdf: 'PDF를 열 수 없습니다. 손상된 파일이거나 PDF 형식이 아닙니다.',
  incorrect_password: '비밀번호가 올바르지 않습니다.',
};
const STATUS: Record<string, string> = { uploaded: '대기 중', parsing: '구조 분석 중', ocr: 'OCR 처리 중', ready: '읽기 가능', failed: '처리 실패', password_required: '비밀번호 필요' };

export function Library({ email, onOpen, onLogout }: { email: string; onOpen(id: string): void; onLogout(): void }) {
  const [docs, setDocs] = useState<DocMeta[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [uploads, setUploads] = useState<{ name: string; pct: number; error?: string }[]>([]);
  const [over, setOver] = useState(false);
  const [notice, setNotice] = useState(false);
  const [cfg, setCfg] = useState<any>(null);
  const input = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try { setDocs(await api<DocMeta[]>('/docs')); setErr(null); } catch (e: any) { setErr(e.message); }
  }, []);
  useEffect(() => { load(); api('/config').then(setCfg).catch(() => {}); }, [load]);
  useEffect(() => {
    const busy = docs?.some((d) => ['uploaded', 'parsing', 'ocr'].includes(d.status) || (d.status === 'ready' && d.trans.done + d.trans.failed < d.trans.total));
    const t = setTimeout(load, busy ? 2000 : 15000);
    return () => clearTimeout(t);
  }, [docs, load]);

  const addFiles = async (files: FileList | File[]) => {
    for (const f of Array.from(files)) {
      if (!/\.pdf$/i.test(f.name) && f.type !== 'application/pdf') { setUploads((u) => [...u, { name: f.name, pct: 0, error: 'PDF 파일만 올릴 수 있습니다.' }]); continue; }
      if (cfg && f.size > cfg.maxUploadMb * 1024 * 1024) { setUploads((u) => [...u, { name: f.name, pct: 0, error: `파일이 ${cfg.maxUploadMb}MB를 초과합니다.` }]); continue; }
      setUploads((u) => [...u, { name: f.name, pct: 0 }]);
      try {
        await uploadPdf(f, (pct) => setUploads((u) => u.map((x) => (x.name === f.name && !x.error ? { ...x, pct } : x))));
        setUploads((u) => u.filter((x) => x.name !== f.name));
        load();
      } catch (e: any) {
        setUploads((u) => u.map((x) => (x.name === f.name ? { ...x, error: `업로드 실패: ${e.message}` } : x)));
      }
    }
  };

  const remove = async (d: DocMeta) => {
    if (!confirm(`“${d.title}”과 번역·요약·하이라이트·메모를 모두 삭제합니다. 되돌릴 수 없습니다.`)) return;
    try { await api(`/docs/${d.id}`, { method: 'DELETE' }); ['ann', 'outbox', 'pos'].forEach((k) => store.del(`${k}:${d.id}`)); load(); } catch (e: any) { setErr(e.message); }
  };

  return (
    <div className="library">
      <header className="lib-head">
        <h1>논문 대조 읽기</h1>
        <div className="lib-user"><span>{email}</span><button type="button" className="link-btn" onClick={() => setNotice(true)}>데이터 처리 안내</button><button type="button" className="link-btn" onClick={onLogout}>로그아웃</button></div>
      </header>
      {cfg && !cfg.llmConfigured && <p className="pane-msg warn">번역·요약 서비스가 서버에 설정되지 않았습니다. 업로드와 원문 읽기·하이라이트는 가능하지만 번역과 요약은 생성되지 않습니다.</p>}
      {cfg?.engine === 'local' && <p className="pane-msg info">번역 엔진: {cfg.engineLabel}. API 키 없이 동작하며 문서 내용이 외부로 나가지 않습니다. CPU에서 문장당 수 초가 걸리므로 읽고 있는 부분부터 순서대로 번역합니다.{cfg.localModel?.state === 'error' ? ` 모델 오류: ${cfg.localModel.error}` : ''}</p>}
      {cfg?.mock && <p className="mock-banner">테스트용 모의 번역 모드로 실행 중입니다. 번역·요약 결과는 실제 결과가 아닙니다.</p>}
      <div className={`drop${over ? ' over' : ''}`} onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
        onDrop={(e) => { e.preventDefault(); setOver(false); addFiles(e.dataTransfer.files); }}>
        <p className="drop-main">논문 PDF를 여기에 놓거나</p>
        <button type="button" className="btn" onClick={() => input.current?.click()}>파일 선택</button>
        <input ref={input} type="file" accept="application/pdf,.pdf" multiple hidden onChange={(e) => { if (e.target.files) addFiles(e.target.files); e.target.value = ''; }} />
        <p className="fine">텍스트 PDF와 스캔 PDF 모두 가능합니다. 스캔 PDF는 OCR로 처리하며 시간이 더 걸립니다. 최대 {cfg?.maxUploadMb ?? 80}MB.</p>
      </div>
      {uploads.map((u) => (
        <div key={u.name} className={`upload-row${u.error ? ' error' : ''}`} role="status">
          <span>{u.name}</span>{u.error ? <><span>{u.error}</span><button type="button" className="link-btn" onClick={() => setUploads((x) => x.filter((y) => y !== u))}>닫기</button></> : <progress max={100} value={u.pct} aria-label="업로드 진행률" />}
        </div>
      ))}
      {err && <p className="pane-msg error" role="alert">{err}</p>}
      <h2 className="lib-sub">내 논문</h2>
      {docs && !docs.length && <p className="muted">아직 올린 논문이 없습니다. PDF를 올리면 구조 분석 후 바로 읽을 수 있습니다.</p>}
      <ul className="doc-list">
        {docs?.map((d) => <DocRow key={d.id} d={d} onOpen={onOpen} onRemove={remove} onChanged={load} />)}
      </ul>
      {notice && <DataNotice onClose={() => setNotice(false)} />}
    </div>
  );
}

function DocRow({ d, onOpen, onRemove, onChanged }: { d: DocMeta; onOpen(id: string): void; onRemove(d: DocMeta): void; onChanged(): void }) {
  const [pw, setPw] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const ready = d.status === 'ready';
  const unlock = async (e: React.FormEvent) => {
    e.preventDefault();
    try { await api(`/docs/${d.id}/unlock`, { body: { password: pw } }); sessionStorage.setItem(`pr-pw:${d.id}`, pw); setMsg(null); onChanged(); }
    catch (er: any) { setMsg(er.message); }
  };
  const errText = d.error ? (ERR[d.error] ?? (d.error.startsWith('processing_error') ? `처리 중 오류: ${d.error.slice(18)}` : d.error)) : null;
  return (
    <li className={`doc-row st-${d.status}`}>
      <div className="doc-main">
        {ready ? <button type="button" className="doc-open" onClick={() => onOpen(d.id)}>{d.title}</button> : <span className="doc-open dim">{d.title}</span>}
        <div className="doc-meta">
          <span className={`chip c-${d.status}`}>{STATUS[d.status] ?? d.status}</span>
          {d.progress && <span>{d.progress}</span>}
          {d.pages > 0 && <span>{d.pages}쪽</span>}
          {d.claimed && <span className="chip c-claude">Claude Code 번역</span>}
          {d.kind && <span>{d.kind === 'scanned' ? '스캔(OCR)' : d.kind === 'mixed' ? '텍스트+스캔' : '텍스트'}</span>}
          {ready && d.trans.total > 0 && <span>번역 {d.trans.done}/{d.trans.total} 구간{d.trans.failed ? ` · 실패 ${d.trans.failed}` : ''}</span>}
          <span>{d.filename}</span>
        </div>
        {d.status === 'failed' && errText && <p className="row-err">{errText} <button type="button" className="link-btn" onClick={async () => { await api(`/docs/${d.id}/reprocess`, { method: 'POST' }).catch(() => {}); onChanged(); }}>다시 처리</button></p>}
        {d.status === 'password_required' && (
          <form className="unlock" onSubmit={unlock}>
            <span>{d.error === 'incorrect_password' ? '비밀번호가 올바르지 않습니다.' : '비밀번호로 잠긴 PDF입니다.'} 비밀번호는 서버에 저장되지 않습니다.</span>
            <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} placeholder="PDF 비밀번호" aria-label="PDF 비밀번호" />
            <button type="submit" className="btn small">잠금 해제</button>
            {msg && <span className="row-err">{msg}</span>}
          </form>
        )}
      </div>
      <button type="button" className="btn small danger" onClick={() => onRemove(d)}>삭제</button>
    </li>
  );
}
