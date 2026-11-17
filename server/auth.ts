// Email + password accounts (scrypt hashes) and httpOnly session cookies.
import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { db, now } from './db.ts';
import { config } from './config.ts';

const COOKIE = 'pr_session';
const SESSION_DAYS = 30;

function hash(pw: string) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}
function verify(pw: string, stored: string) {
  const [, s, k] = stored.split('$');
  const key = crypto.scryptSync(pw, Buffer.from(s, 'base64'), 64, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(key, Buffer.from(k, 'base64'));
}

const attempts = new Map<string, { n: number; t: number }>();
function throttled(key: string) {
  const a = attempts.get(key);
  if (a && now() - a.t < 10 * 60_000 && a.n >= 10) return true;
  return false;
}
function noteFail(key: string) {
  const a = attempts.get(key);
  if (!a || now() - a.t > 10 * 60_000) attempts.set(key, { n: 1, t: now() }); else a.n++;
}

function parseCookies(req: Request) {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('='); if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function startSession(res: Response, userId: string) {
  const token = crypto.randomBytes(32).toString('base64url');
  const exp = now() + SESSION_DAYS * 86400_000;
  db.prepare('INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(token, userId, now(), exp);
  res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: config.cookieSecure, maxAge: SESSION_DAYS * 86400_000, path: '/' });
}

export interface AuthedRequest extends Request { userId: string; email: string }

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  const token = parseCookies(req)[COOKIE];
  if (token) {
    const row = db.prepare('SELECT s.user_id, s.expires_at, u.email FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?').get(token) as any;
    if (row && row.expires_at > now()) { (req as AuthedRequest).userId = row.user_id; (req as AuthedRequest).email = row.email; return next(); }
  }
  res.status(401).json({ error: 'unauthorized', message: '로그인이 필요합니다.' });
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function register(req: Request, res: Response) {
  if (!config.allowRegistration) return res.status(403).json({ error: 'registration_closed', message: '이 서버는 새 계정 등록을 받지 않습니다.' });
  const email = String(req.body?.email || '').trim().toLowerCase();
  const pw = String(req.body?.password || '');
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'bad_email', message: '이메일 형식이 올바르지 않습니다.' });
  if (pw.length < 8) return res.status(400).json({ error: 'weak_password', message: '비밀번호는 8자 이상이어야 합니다.' });
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) return res.status(409).json({ error: 'exists', message: '이미 등록된 이메일입니다. 로그인하세요.' });
  const id = crypto.randomUUID();
  db.prepare('INSERT INTO users (id, email, pw, created_at) VALUES (?, ?, ?, ?)').run(id, email, hash(pw), now());
  startSession(res, id);
  res.json({ email });
}

export function login(req: Request, res: Response) {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const pw = String(req.body?.password || '');
  const key = `${email}|${req.ip}`;
  if (throttled(key)) return res.status(429).json({ error: 'throttled', message: '로그인 시도가 너무 많습니다. 10분 후 다시 시도하세요.' });
  const row = db.prepare('SELECT id, pw FROM users WHERE email = ?').get(email) as any;
  if (!row || !verify(pw, row.pw)) { noteFail(key); return res.status(401).json({ error: 'bad_credentials', message: '이메일 또는 비밀번호가 올바르지 않습니다.' }); }
  startSession(res, row.id);
  res.json({ email });
}

export function logout(req: Request, res: Response) {
  const token = parseCookies(req)[COOKIE];
  if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  res.clearCookie(COOKIE, { path: '/' });
  res.json({ ok: true });
}
