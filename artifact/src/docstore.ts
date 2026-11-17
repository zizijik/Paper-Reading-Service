// Live per-paper state backed by the artifact db (replaces the server sync layer).
// Highlights/notes are written through a local outbox, so nothing is lost while offline.
import type { Annotation, ChunkInfo, DocStructure, Fix, GlossaryEntry, SectionSummary, Translation } from '../../shared/types';
import { type Ctx, setDoc, sub } from './store';
import { local } from './cl';
import { chunkDefs, summaryTargets, type Engine, keepIn } from './engine';

export type SyncState = 'synced' | 'syncing' | 'offline' | 'error';

export class DocStore {
  ann = new Map<string, Annotation>();
  dirty = new Set<string>();
  trans = new Map<string, Translation>();
  chunks: ChunkInfo[] = [];
  glossary: GlossaryEntry[] = [];
  /** Words the reader wants left untranslated (exact original spelling). */
  keep: string[] = [];
  fixes: Fix[] = [];
  summaries: SectionSummary[] = [];
  configured: boolean;
  mock = false;
  engine = 'claude';
  claimed = false;
  state: SyncState = 'syncing';
  lastError: string | null = null;
  version = 0;
  loaded = false;
  engineRef: Engine | null = null;
  private unsubs: (() => void)[] = [];
  private listeners = new Set<() => void>();
  private chunkDocs = new Map<string, any>();
  private sumDocs = new Map<string, SectionSummary>();

  constructor(private c: Ctx, public paperId: string, private st: DocStructure) {
    this.configured = !!c.sample;
    const cached = local.get<Annotation[]>(`ann:${paperId}`, []);
    cached.forEach((a) => this.ann.set(a.id, a));
    local.get<string[]>(`outbox:${paperId}`, []).forEach((id) => this.dirty.add(id));
    this.rebuildChunks(); this.rebuildSummaries();
  }

  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  getVersion = () => this.version;
  private emit() { this.version++; this.listeners.forEach((f) => f()); }
  private persist() { local.set(`ann:${this.paperId}`, [...this.ann.values()]); local.set(`outbox:${this.paperId}`, [...this.dirty]); }
  private setState(s: SyncState, err: string | null = null) { if (this.state !== s || this.lastError !== err) { this.state = s; this.lastError = err; this.emit(); } }

  start() {
    const onErr = (e: any) => this.setState(e?.code === 'revoked' ? 'error' : 'offline', e?.message ?? null);
    const timer = setTimeout(() => { if (!this.loaded) this.setState('offline', '저장소에 아직 연결하지 못했습니다.'); }, 10_000);
    this.unsubs.push(sub(this.c, this.paperId, 'tr').onSnapshot((snap: any) => {
      for (const ch of snap.docChanges()) { if (ch.type === 'removed') this.chunkDocs.delete(ch.doc.id); else this.chunkDocs.set(ch.doc.id, ch.doc.data()); }
      this.rebuildTranslations(); this.rebuildChunks();
      if (!snap.metadata.fromCache) { this.loaded = true; clearTimeout(timer); if (!this.dirty.size) this.setState('synced'); }
      this.emit();
    }, onErr));
    this.unsubs.push(sub(this.c, this.paperId, 'ann').onSnapshot((snap: any) => {
      for (const ch of snap.docChanges()) {
        if (ch.type === 'removed') continue;
        try {
          const a = JSON.parse(String(ch.doc.data().json)) as Annotation;
          const mine = this.ann.get(a.id);
          if (this.dirty.has(a.id) && mine && mine.updatedAt > a.updatedAt) continue; // local edit wins until written
          this.ann.set(a.id, a);
        } catch { /* skip malformed */ }
      }
      this.persist(); this.emit();
    }, onErr));
    this.unsubs.push(sub(this.c, this.paperId, 'sum').onSnapshot((snap: any) => {
      for (const ch of snap.docChanges()) { if (ch.type === 'removed') this.sumDocs.delete(ch.doc.id); else { try { this.sumDocs.set(ch.doc.id, JSON.parse(String(ch.doc.data().json))); } catch { /* skip */ } } }
      this.rebuildSummaries(); this.emit();
    }, onErr));
    this.unsubs.push(sub(this.c, this.paperId, 'meta').onSnapshot((snap: any) => {
      for (const d of snap.docs) {
        const v = d.data();
        if (d.id === 'glossary') this.glossary = Array.isArray(v.terms) ? v.terms : [];
        if (d.id === 'keep') this.keep = Array.isArray(v.terms) ? v.terms.map(String) : [];
        if (d.id === 'fixes') { try { this.fixes = JSON.parse(String(v.list)); } catch { this.fixes = []; } }
      }
      this.emit();
    }, onErr));
    const wake = () => { this.flush().catch(() => {}); };
    window.addEventListener('online', wake);
    this.unsubs.push(() => window.removeEventListener('online', wake));
    this.flush().catch(() => {});
  }
  stop() { this.unsubs.forEach((u) => u()); this.unsubs = []; }

  private rebuildTranslations() {
    const m = new Map<string, Translation>();
    for (const d of this.chunkDocs.values()) {
      const items = d?.items ?? {};
      for (const [sid, t] of Object.entries<any>(items)) m.set(sid, { sid, text: String(t.text), version: Number(t.v) || 1, flags: Array.isArray(t.flags) ? t.flags : [], note: t.note ?? null, rev: 0, engine: d.engine ?? 'claude' });
    }
    this.trans = m;
  }
  private rebuildChunks() {
    const running = new Set<string>();
    this.chunks = chunkDefs(this.st).map((d) => {
      const doc = this.chunkDocs.get(d.id);
      const status = doc?.status === 'done' ? 'done' : doc?.status === 'failed' ? 'failed' : running.has(d.id) ? 'running' : 'pending';
      return { id: d.id, order: d.order, section: d.section, title: d.title, sids: d.sids, status, error: doc?.error ?? null, attempts: 0 } as ChunkInfo;
    });
  }
  private rebuildSummaries() {
    const nodes = ['__overall__', ...summaryTargets(this.st).map((t) => t.node.id)];
    this.summaries = nodes.map((n) => this.sumDocs.get(n) ?? { node: n, status: 'pending', error: null, items: [], missing: [], updatedAt: 0 });
  }

  /** Snapshot for the engine. */
  engineState() {
    return {
      translated: new Set(this.trans.keys()),
      doneChunks: new Set([...this.chunkDocs.entries()].filter(([, d]) => d?.status === 'done').map(([id]) => id)),
      glossary: this.glossary, keep: this.keep, fixes: this.fixes,
      summaries: new Set([...this.sumDocs.keys()]),
      trVersion: (sid: string) => this.trans.get(sid)?.version ?? 0,
      annotations: [...this.ann.values()], translations: this.trans,
    };
  }

  upsert(a: Annotation) {
    this.ann.set(a.id, a); this.dirty.add(a.id); this.persist(); this.emit();
    this.flush().catch(() => {});
  }
  private flushing = false;
  async flush() {
    if (this.flushing || !this.dirty.size) return;
    this.flushing = true; this.setState('syncing');
    try {
      for (const id of [...this.dirty]) {
        const a = this.ann.get(id); if (!a) { this.dirty.delete(id); continue; }
        await setDoc(sub(this.c, this.paperId, 'ann').doc(id), { json: JSON.stringify(a), updatedAt: a.updatedAt });
        if (this.ann.get(id)?.updatedAt === a.updatedAt) this.dirty.delete(id);
      }
      this.persist(); this.setState(this.dirty.size ? 'syncing' : 'synced');
    } catch (e: any) {
      this.persist();
      this.setState(e?.code === 'quota_exceeded' ? 'error' : 'offline', e?.code === 'quota_exceeded' ? '저장 공간 한도에 도달했습니다. 쓰지 않는 논문을 삭제하세요.' : '저장하지 못해 이 기기에 보관 중입니다. 연결되면 다시 저장합니다.');
    } finally { this.flushing = false; }
    if (this.dirty.size && navigator.onLine) setTimeout(() => this.flush().catch(() => {}), 5000);
  }

  // reading position
  async loadState(): Promise<{ sid: string | null; updatedAt: number }> {
    const d = await sub(this.c, this.paperId, 'meta').doc('state').get().catch(() => null);
    return d?.exists ? { sid: (d.data().sid as string) ?? null, updatedAt: Number(d.data().updatedAt) || 0 } : { sid: null, updatedAt: 0 };
  }
  saveState(p: { sid: string; updatedAt: number }) { return setDoc(sub(this.c, this.paperId, 'meta').doc('state'), p).catch(() => {}); }

  // actions used by the UI (each starts from a click)
  async retryChunk(id: string) {
    const d = chunkDefs(this.st).find((x) => x.id === id); if (!d || !this.engineRef) return;
    try { await this.engineRef.translateChunk(d, this.engineRef.status.tier); } catch (e: any) { this.lastError = String(e?.message ?? e?.code ?? e); this.emit(); }
  }
  async setKeep(terms: string[]) {
    const clean = [...new Map(terms.map((t) => t.trim()).filter(Boolean).map((t) => [t.toLowerCase(), t] as [string, string])).values()];
    this.keep = clean; this.emit();
    await setDoc(sub(this.c, this.paperId, 'meta').doc('keep'), { terms: clean }).catch((e: any) => { this.lastError = String(e?.message ?? e); this.emit(); });
  }
  /** Translated chunks whose source contains a keep-word that the translation does not show as written. */
  keepStale(): string[] {
    if (!this.keep.length) return [];
    const sBy = new Map(this.st.sentences.map((s) => [s.id, s]));
    return chunkDefs(this.st).filter((c) => this.chunkDocs.get(c.id)?.status === 'done' && c.sids.some((sid) => {
      const ko = this.trans.get(sid)?.text; const src = sBy.get(sid)?.text ?? '';
      return ko != null && keepIn(src, this.keep).some((k) => !ko.toLowerCase().includes(k.toLowerCase()));
    })).map((c) => c.id);
  }
  async retranslateKeep(onProgress?: (done: number, total: number) => void) {
    const ids = this.keepStale();
    for (let i = 0; i < ids.length; i++) { onProgress?.(i, ids.length); await this.retryChunk(ids[i]); }
    onProgress?.(ids.length, ids.length);
    return ids.length;
  }
  async retryFailed() { this.engineRef?.run(this.engineRef.status.tier); }
  async retrySummary(node: string) { try { await this.engineRef?.summarize(node, this.engineRef.status.tier); } catch (e: any) { this.lastError = String(e?.message ?? e?.code ?? e); this.emit(); } }
}
