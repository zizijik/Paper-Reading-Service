import { useEffect, useState } from 'react';
import { api } from './api';
import { Library } from './Library';
import { Reader } from './reader/Reader';

function useHash() {
  const [h, setH] = useState(location.hash);
  useEffect(() => { const f = () => setH(location.hash); window.addEventListener('hashchange', f); return () => window.removeEventListener('hashchange', f); }, []);
  return h;
}

export function App() {
  const [me, setMe] = useState<string | null | undefined>(undefined);
  const hash = useHash();
  useEffect(() => {
    api<{ email: string }>('/auth/me').then((r) => setMe(r.email)).catch(() => setMe(null));
    const f = () => setMe(null);
    window.addEventListener('pr:unauthorized', f);
    return () => window.removeEventListener('pr:unauthorized', f);
  }, []);
  if (me === undefined) return <div className="center-msg"><p>불러오는 중…</p></div>;
  if (me === null) return <Auth onDone={setMe} />;
  const m = hash.match(/^#\/doc\/([\w-]+)/);
  if (m) return <Reader key={m[1]} docId={m[1]} onBack={() => { location.hash = '#/'; }} />;
  return <Library email={me} onOpen={(id) => { location.hash = `#/doc/${id}`; }} onLogout={async () => { await api('/auth/logout', { method: 'POST' }).catch(() => {}); setMe(null); }} />;
}

function Auth({ onDone }: { onDone(email: string): void }) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [pw, setPw] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try { const r = await api<{ email: string }>(`/auth/${mode}`, { body: { email, password: pw } }); onDone(r.email); }
    catch (er: any) { setErr(er.message); } finally { setBusy(false); }
  };
  return (
    <div className="auth">
      <form className="auth-card" onSubmit={submit}>
        <h1>논문 대조 읽기</h1>
        <p className="muted">원문과 한국어 번역을 나란히 읽고, 표시와 메모를 기기 사이에서 이어 씁니다.</p>
        <label>이메일<input type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></label>
        <label>비밀번호<input type="password" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} required minLength={mode === 'register' ? 8 : undefined} value={pw} onChange={(e) => setPw(e.target.value)} /></label>
        {err && <p className="row-err" role="alert">{err}</p>}
        <button type="submit" className="btn" disabled={busy}>{mode === 'login' ? '로그인' : '계정 만들기'}</button>
        <button type="button" className="link-btn" onClick={() => { setMode(mode === 'login' ? 'register' : 'login'); setErr(null); }}>
          {mode === 'login' ? '처음이신가요? 계정 만들기' : '이미 계정이 있습니다. 로그인'}
        </button>
      </form>
    </div>
  );
}
