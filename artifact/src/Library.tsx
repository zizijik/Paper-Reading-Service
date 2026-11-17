import { useEffect, useRef, useState } from 'react';
import { type Ctx, type PaperMeta, deletePaper, paperRef, saveStructure, setDoc, updateDoc, userCol } from './store';
import { extract, ocrPages, openPdf, PasswordNeeded, structure } from './parse';
import { chunkDefs } from './engine';
import { sampleErrorText, uuid } from './cl';
import { DataNotice } from './DataNotice';

const STATUS: Record<string, string> = { processing: '처리 중', ready: '읽기 가능', failed: '처리 실패' };

export function Library({ ctx, onOpen }: { ctx: Ctx; onOpen(m: PaperMeta): void }) {
  const [papers, setPapers] = useState<PaperMeta[] | null>(null);
  const [loadNote, setLoadNote] = useState<string | null>(null);
  const [jobs, setJobs] = useState<{ key: string; name: string; msg: string; error?: boolean; password?: (pw: string) => void; wrong?: boolean }[]>([]);
  const [over, setOver] = useState(false);
  const [notice, setNotice] = useState(false);
  const [confirmDel, setConfirmDel] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const t = setTimeout(() => setLoadNote('저장소에 아직 연결하지 못했습니다. 잠시 기다려 주세요.'), 10_000);
    const unsub = userCol(ctx).where('kind', '==', 'paper').onSnapshot((snap: any) => {
      setPapers(snap.docs.map((d: any) => d.data() as PaperMeta).sort((a: PaperMeta, b: PaperMeta) => b.updatedAt - a.updatedAt));
      if (!snap.metadata.fromCache) { clearTimeout(t); setLoadNote(null); }
    }, (e: any) => { clearTimeout(t); setLoadNote(`논문 목록을 읽지 못했습니다 (${e?.code ?? 'error'}).`); });
    return () => { clearTimeout(t); unsub(); };
  }, [ctx]);

  const setJob = (key: string, patch: Partial<(typeof jobs)[number]>) => setJobs((js) => js.map((j) => (j.key === key ? { ...j, ...patch } : j)));

  async function add(file: File) {
    const key = uuid();
    setJobs((js) => [...js, { key, name: file.name, msg: '올리는 중' }]);
    if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') { setJob(key, { msg: 'PDF 파일만 올릴 수 있습니다.', error: true }); return; }
    if (file.size > 20 * 1024 * 1024) { setJob(key, { msg: '파일이 20MB를 넘어 올릴 수 없습니다(Artifact 파일 저장소 한도).', error: true }); return; }
    if (!ctx.assets) { setJob(key, { msg: '이 페이지를 편집할 수 있는 사람만 PDF를 올릴 수 있습니다.', error: true }); return; }
    const data = new Uint8Array(await file.arrayBuffer());
    if (new TextDecoder().decode(data.subarray(0, 1024)).indexOf('%PDF-') < 0) { setJob(key, { msg: 'PDF 형식이 아닙니다.', error: true }); return; }
    // open first (password check) so nothing is stored for a file we cannot read
    let pdf; let password: string | undefined;
    for (;;) {
      try { pdf = await openPdf({ data: data.slice() }, password); break; }
      catch (e) {
        if (e instanceof PasswordNeeded) {
          password = await new Promise<string>((res) => setJob(key, { msg: e.incorrect ? '비밀번호가 올바르지 않습니다.' : '비밀번호로 보호된 PDF입니다. 비밀번호는 저장하지 않습니다.', password: res, wrong: e.incorrect }));
          setJob(key, { password: undefined, msg: '여는 중' });
          continue;
        }
        setJob(key, { msg: String((e as Error).message), error: true }); return;
      }
    }
    const id = uuid().replace(/-/g, '').slice(0, 20);
    let up;
    try { up = await ctx.assets.upload(new Blob([data], { type: 'application/pdf' })); }
    catch (e: any) { setJob(key, { msg: `업로드 실패 (${e?.code ?? e?.message ?? 'error'})`, error: true }); return; }
    const now = Date.now();
    const meta: PaperMeta = { kind: 'paper', id, title: file.name.replace(/\.pdf$/i, ''), filename: file.name, size: file.size, assetId: up.id, assetUrl: up.url,
      pages: pdf.numPages, docKind: 'text', status: 'processing', progress: '구조 분석 중', error: null, structPieces: 0, locked: !!password, createdAt: now, updatedAt: now, sentences: 0, translated: 0, chunks: 0 };
    try { await setDoc(paperRef(ctx, id), meta as any); }
    catch (e: any) { setJob(key, { msg: e?.code === 'quota_exceeded' ? '저장 공간 한도에 도달했습니다. 쓰지 않는 논문을 삭제하세요.' : `저장 실패 (${e?.code ?? 'error'})`, error: true }); return; }
    const progress = (m: string) => setJob(key, { msg: m });
    try {
      const ex = await extract(pdf, progress);
      if (ex.scanned.length) {
        if (!ctx.sample) throw new Error('스캔(이미지) 페이지를 읽으려면 Claude 요청이 필요한데, 이 화면에서는 쓸 수 없습니다.');
        const lim = await ctx.sample.limits().catch(() => null);
        if (!lim?.images) throw new Error('스캔 페이지 이미지를 Claude에게 보낼 수 없는 화면입니다.');
        await ocrPages(pdf, ex, ctx.sample, progress);
      }
      progress('문서 구조 분석 중');
      const { st, items } = structure(ex);
      if (!st.sentences.length) throw new Error('텍스트를 추출하지 못했습니다. 페이지에 글자가 없거나 인식 결과가 비어 있습니다.');
      progress('저장 중');
      const pieces = await saveStructure(ctx, id, st, items);
      const titleBlock = st.blocks.find((b) => b.type === 'title');
      const sBy = new Map(st.sentences.map((s) => [s.id, s]));
      const title = (titleBlock ? titleBlock.sids.map((x) => sBy.get(x)!.text).join(' ') : '') || ex.title || meta.title;
      await updateDoc(paperRef(ctx, id), { title: title.slice(0, 300), status: 'ready', progress: null, docKind: st.kind, structPieces: pieces, sentences: st.sentences.length, chunks: chunkDefs(st).length, updatedAt: Date.now() });
      setJobs((js) => js.filter((j) => j.key !== key));
    } catch (e: any) {
      const msg = e?.code ? sampleErrorText(e) : String(e?.message ?? e);
      await updateDoc(paperRef(ctx, id), { status: 'failed', progress: null, error: msg, updatedAt: Date.now() }).catch(() => {});
      setJob(key, { msg, error: true });
    } finally { pdf.destroy(); }
  }

  async function remove(m: PaperMeta) {
    setConfirmDel(null);
    try { await deletePaper(ctx, m); } catch (e: any) { setLoadNote(`삭제하지 못했습니다 (${e?.code ?? 'error'}). 다시 시도하세요.`); }
  }

  return (
    <div className="library">
      <header className="lib-head">
        <h1>논문 대조 읽기</h1>
        <div className="lib-user"><button type="button" className="link-btn" onClick={() => setNotice(true)}>데이터 처리 안내</button></div>
      </header>
      <p className="lib-lead">PDF를 올리면 원문과 한국어 번역을 나란히 읽고, 표시와 메모를 남길 수 있습니다. 번역과 요약은 Claude가 내 계정으로 처리합니다.</p>
      {ctx.assets ? (
        <div className={`drop${over ? ' over' : ''}`} onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
          onDrop={(e) => { e.preventDefault(); setOver(false); Array.from(e.dataTransfer.files).forEach(add); }}>
          <p className="drop-main">논문 PDF를 여기에 놓거나</p>
          <button type="button" className="btn" onClick={() => input.current?.click()}>파일 선택</button>
          <input ref={input} id="pdf-input" type="file" accept="application/pdf,.pdf" multiple hidden onChange={(e) => { Array.from(e.target.files ?? []).forEach(add); e.target.value = ''; }} />
          <p className="fine">텍스트 PDF와 스캔 PDF 모두 가능합니다. 스캔 PDF는 Claude가 페이지 이미지를 읽어 인식합니다. 파일당 최대 20MB.</p>
        </div>
      ) : <p className="pane-msg warn">이 페이지를 편집할 수 있는 사람만 PDF를 올릴 수 있습니다.</p>}
      {jobs.map((j) => (
        <div key={j.key} className={`upload-row${j.error ? ' error' : ''}`} role="status">
          <span className="up-name">{j.name}</span><span>{j.msg}</span>
          {j.password && <PwForm onSubmit={j.password} />}
          {j.error && <button type="button" className="link-btn" onClick={() => setJobs((js) => js.filter((x) => x.key !== j.key))}>닫기</button>}
        </div>
      ))}
      {loadNote && <p className="pane-msg warn" role="status">{loadNote}</p>}
      <h2 className="lib-sub">내 논문</h2>
      {papers === null && !loadNote && <p className="muted">불러오는 중…</p>}
      {papers && !papers.length && <p className="muted">아직 올린 논문이 없습니다. 위에서 PDF를 올리면 구조를 분석한 뒤 바로 읽을 수 있습니다.</p>}
      <ul className="doc-list">
        {papers?.map((d) => (
          <li key={d.id} className={`doc-row st-${d.status}`}>
            <div className="doc-main">
              {d.status === 'ready' ? <button type="button" className="doc-open" onClick={() => onOpen(d)}>{d.title}</button> : <span className="doc-open dim">{d.title}</span>}
              <div className="doc-meta">
                <span className={`chip c-${d.status}`}>{STATUS[d.status] ?? d.status}</span>
                {d.progress && <span>{d.progress}</span>}
                {d.pages > 0 && <span>{d.pages}쪽</span>}
                {d.status === 'ready' && <span>{d.docKind === 'scanned' ? '스캔' : d.docKind === 'mixed' ? '텍스트+스캔' : '텍스트'}</span>}
                {d.status === 'ready' && <span>문장 {d.sentences}개</span>}
                {d.locked && <span>비밀번호 보호</span>}
                <span>{d.filename}</span>
              </div>
              {d.status === 'failed' && d.error && <p className="row-err">{d.error}</p>}
              {d.status === 'processing' && Date.now() - d.updatedAt > 10 * 60_000 && <p className="row-err">처리가 중단된 것 같습니다(페이지를 닫았을 수 있음). 삭제한 뒤 다시 올려 주세요.</p>}
            </div>
            {confirmDel === d.id
              ? <span className="del-confirm">원본과 번역·요약·메모를 모두 삭제합니다. <button type="button" className="btn small danger" onClick={() => remove(d)}>삭제</button><button type="button" className="btn small ghost" onClick={() => setConfirmDel(null)}>취소</button></span>
              : <button type="button" className="btn small danger" onClick={() => setConfirmDel(d.id)}>삭제</button>}
          </li>
        ))}
      </ul>
      {notice && <DataNotice onClose={() => setNotice(false)} />}
    </div>
  );
}

function PwForm({ onSubmit }: { onSubmit(pw: string): void }) {
  const [pw, setPw] = useState('');
  return (
    <form className="unlock" onSubmit={(e) => { e.preventDefault(); onSubmit(pw); }}>
      <input id="pdf-password" type="password" value={pw} onChange={(e) => setPw(e.target.value)} placeholder="PDF 비밀번호" aria-label="PDF 비밀번호" />
      <button type="submit" className="btn small">열기</button>
    </form>
  );
}
