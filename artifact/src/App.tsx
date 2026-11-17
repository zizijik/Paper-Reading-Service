import { useEffect, useState } from 'react';
import { context, paperRef, type Ctx, type PaperMeta } from './store';
import { Library } from './Library';
import { Reader } from './reader/Reader';

const hashId = () => (location.hash.match(/^#read-([A-Za-z0-9]+)$/) ?? [])[1] ?? null;

export function App() {
  const [ctx, setCtx] = useState<Ctx | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<PaperMeta | null>(null);
  const [hid, setHid] = useState<string | null>(hashId());

  useEffect(() => { context().then((c) => ('error' in c ? setErr(c.error) : setCtx(c))); }, []);
  useEffect(() => { const f = () => setHid(hashId()); window.addEventListener('hashchange', f); return () => window.removeEventListener('hashchange', f); }, []);
  useEffect(() => {
    if (!ctx || !hid) { setOpen(null); return; }
    if (open?.id === hid) return;
    paperRef(ctx, hid).get().then((s: any) => setOpen(s.exists && s.data().status === 'ready' ? (s.data() as PaperMeta) : null)).catch(() => setOpen(null));
  }, [ctx, hid]);

  if (err) return <div className="center-msg"><h1 className="brand">논문 대조 읽기</h1><p role="alert">{err}</p></div>;
  if (!ctx) return <div className="center-msg"><p>준비 중…</p></div>;
  if (hid && open) return <Reader key={open.id} ctx={ctx} meta={open} onBack={() => { location.hash = ''; }} />;
  if (hid && !open) return <div className="center-msg"><p>논문을 여는 중…</p></div>;
  return <Library ctx={ctx} onOpen={(m) => { setOpen(m); location.hash = `read-${m.id}`; }} />;
}
