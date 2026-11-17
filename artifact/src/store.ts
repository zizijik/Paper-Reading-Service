// Storage on the Claude artifact runtime.
//  - PDF files: `assets` (artifact file storage)
//  - everything else: `db`, under the viewer's private subtree data/users/<uid>/
//      p_<paperId>                      paper metadata (kind: 'paper')
//      p_<paperId>/struct/c<i>          document structure, JSON split in ≤200k-char pieces
//      p_<paperId>/items/p<n>           text items of page n (text layer)
//      p_<paperId>/tr/<chunkId>         translations of one chunk
//      p_<paperId>/sum/<node>           section summaries
//      p_<paperId>/ann/<annotationId>   highlights & notes
//      p_<paperId>/meta/{state,glossary,fixes}
import type { DocStructure, TextItem } from '../../shared/types';
import { cap } from './cl';

export interface PaperMeta {
  kind: 'paper'; id: string; title: string; filename: string; size: number; assetId: string; assetUrl: string;
  pages: number; docKind: string; status: 'processing' | 'ready' | 'failed'; progress: string | null; error: string | null;
  structPieces: number; locked: boolean; createdAt: number; updatedAt: number;
  sentences: number; translated: number; chunks: number;
}

export interface Ctx { db: any; uid: string; assets: any | null; sample: any | null; user: any }

let ctxP: Promise<Ctx | { error: string }> | null = null;
export function context() {
  if (!ctxP) ctxP = (async () => {
    const [db, user] = await Promise.all([cap('db'), cap('user')]);
    if (!db || !user) return { error: 'Claude에 로그인한 상태에서 이 페이지를 열어야 논문을 저장할 수 있습니다.' };
    const uid = await user.id().catch(() => null);
    if (!uid) return { error: '사용자를 확인할 수 없어 개인 저장 공간을 쓸 수 없습니다. Claude에 로그인했는지 확인하세요.' };
    const [assets, sample] = await Promise.all([cap('assets'), cap('sample')]);
    return { db, uid, assets, sample, user };
  })();
  return ctxP;
}

export const userCol = (c: Ctx) => c.db.collection(`data/users/${c.uid}`);
export const paperRef = (c: Ctx, id: string) => userCol(c).doc(`p_${id}`);
export const sub = (c: Ctx, id: string, name: 'struct' | 'items' | 'tr' | 'sum' | 'ann' | 'meta') => paperRef(c, id).collection(name);

/** One write at a time per document (platform rule): serialize writes by path. */
const chains = new Map<string, Promise<unknown>>();
export function write<T>(ref: any, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(ref.path) ?? Promise.resolve();
  const p = prev.catch(() => {}).then(fn);
  chains.set(ref.path, p.catch(() => {}));
  return p;
}
export const setDoc = (ref: any, data: Record<string, unknown>) => write(ref, () => ref.set(data));
export const updateDoc = (ref: any, data: Record<string, unknown>) => write(ref, () => ref.update(data));

const PIECE = 200_000;
export async function saveStructure(c: Ctx, id: string, st: DocStructure, items: Map<number, TextItem[]>) {
  const json = JSON.stringify(st);
  const n = Math.ceil(json.length / PIECE);
  for (let i = 0; i < n; i++) await setDoc(sub(c, id, 'struct').doc(`c${i}`), { i, s: json.slice(i * PIECE, (i + 1) * PIECE) });
  for (const [page, its] of items) {
    // compact rows: [n, x, y, w, h, str, fs, conf?]
    const rows = its.map((t) => [Number(t.id.split('i')[1]), r2(t.x), r2(t.y), r2(t.w), r2(t.h), t.str, t.fs, ...(t.conf !== undefined ? [t.conf] : [])]);
    let parts = [rows];
    // keep each document under the 256 KiB limit
    while (parts.some((p) => JSON.stringify(p).length > 220_000)) parts = parts.flatMap((p) => [p.slice(0, Math.ceil(p.length / 2)), p.slice(Math.ceil(p.length / 2))]);
    for (const [k, p] of parts.entries()) await setDoc(sub(c, id, 'items').doc(`p${page}_${k}`), { page, k, rows: JSON.stringify(p) });
  }
  return n;
}
const r2 = (v: number) => Math.round(v * 100) / 100;

const structCache = new Map<string, DocStructure>();
export async function loadStructure(c: Ctx, id: string, pieces: number): Promise<DocStructure> {
  if (structCache.has(id)) return structCache.get(id)!;
  const parts: string[] = [];
  for (let i = 0; i < pieces; i++) {
    const s = await sub(c, id, 'struct').doc(`c${i}`).get();
    if (!s.exists) throw new Error('저장된 문서 구조를 읽지 못했습니다. 논문을 다시 올려 주세요.');
    parts.push(String(s.data()!.s));
  }
  const st = JSON.parse(parts.join('')) as DocStructure;
  structCache.set(id, st);
  return st;
}

const itemCache = new Map<string, Promise<(TextItem & { page: number })[]>>();
export function loadItems(c: Ctx, id: string, page: number) {
  const key = `${id}:${page}`;
  if (!itemCache.has(key)) {
    const p = (async () => {
      const snap = await sub(c, id, 'items').where('page', '==', page).get();
      const rows = snap.docs.sort((a: any, b: any) => a.data().k - b.data().k).flatMap((d: any) => JSON.parse(d.data().rows) as any[]);
      return rows.map((r: any) => ({ id: `p${page}i${r[0]}`, x: r[1], y: r[2], w: r[3], h: r[4], str: r[5], fs: r[6], ...(r.length > 7 ? { conf: r[7] } : {}), page }));
    })();
    p.catch(() => itemCache.delete(key));
    itemCache.set(key, p);
  }
  return itemCache.get(key)!;
}

export async function deletePaper(c: Ctx, meta: PaperMeta) {
  for (const name of ['struct', 'items', 'tr', 'sum', 'ann', 'meta'] as const) {
    const snap = await sub(c, meta.id, name).get();
    for (const d of snap.docs) await sub(c, meta.id, name).doc(d.id).delete();
  }
  await paperRef(c, meta.id).delete();
  if (c.assets && meta.assetId) await c.assets.delete(meta.assetId).catch(() => {});
  structCache.delete(meta.id);
}
