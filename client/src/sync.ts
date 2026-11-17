// Per-document sync engine: translations/summaries polling and annotation outbox.
// Annotations are written to localStorage first (outbox), then pushed; nothing is lost when offline.
import { api, ApiError, store } from './api';
import type { Annotation, ChunkInfo, Fix, GlossaryEntry, SectionSummary, Translation, TranslationsPayload } from '../../shared/types';

export type SyncState = 'synced' | 'syncing' | 'offline' | 'error';

export class DocSync {
  ann = new Map<string, Annotation>();
  dirty = new Set<string>();
  annRev = 0;
  trans = new Map<string, Translation>();
  transRev = 0;
  chunks: ChunkInfo[] = [];
  glossary: GlossaryEntry[] = [];
  configured = true;
  mock = false;
  engine: 'anthropic' | 'local' | 'mock' = 'anthropic';
  claimed = false;
  fixes: Fix[] = [];
  summaries: SectionSummary[] = [];
  state: SyncState = 'syncing';
  lastError: string | null = null;
  version = 0; // bumps on every change (for React)
  private listeners = new Set<() => void>();
  private timers: number[] = [];
  private stopped = false;
  private pushing = false;

  constructor(public docId: string) {
    const cached = store.get<{ rev: number; items: Annotation[] }>(`ann:${docId}`, { rev: 0, items: [] });
    cached.items.forEach((a) => this.ann.set(a.id, a));
    this.annRev = cached.rev;
    store.get<string[]>(`outbox:${docId}`, []).forEach((id) => this.dirty.add(id));
  }

  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  getVersion = () => this.version;
  private emit() { this.version++; this.listeners.forEach((f) => f()); }
  private persist() {
    store.set(`ann:${this.docId}`, { rev: this.annRev, items: [...this.ann.values()] });
    store.set(`outbox:${this.docId}`, [...this.dirty]);
  }

  start() {
    const loop = (fn: () => Promise<unknown>, ms: () => number) => {
      const tick = async () => { if (this.stopped) return; try { await fn(); } catch { /* state already set */ } this.timers.push(window.setTimeout(tick, ms())); };
      tick();
    };
    loop(() => this.pullTranslations(), () => (this.translationActive() ? 2500 : 20000));
    loop(() => this.pullSummaries(), () => (this.summaries.some((s) => s.status === 'pending' || s.status === 'running') && this.configured ? 4000 : 30000));
    loop(() => this.pullAnnotations(), () => 8000);
    loop(() => this.push(), () => (this.dirty.size ? 2000 : 4000));
    const wake = () => { if (document.visibilityState === 'visible') { this.pullAnnotations().catch(() => {}); this.push().catch(() => {}); this.pullTranslations().catch(() => {}); } };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);
    window.addEventListener('offline', () => this.setState('offline'));
    this.cleanup = () => { document.removeEventListener('visibilitychange', wake); window.removeEventListener('online', wake); };
  }
  private cleanup = () => {};
  stop() { this.stopped = true; this.timers.forEach(clearTimeout); this.cleanup(); }

  translationActive() { return this.chunks.some((c) => c.status === 'pending' || c.status === 'running') && this.configured; }

  private setState(s: SyncState, err: string | null = null) {
    if (this.state !== s || this.lastError !== err) { this.state = s; this.lastError = err; this.emit(); }
  }
  private fail(e: unknown) {
    if (e instanceof ApiError && e.status === 0) this.setState('offline');
    else this.setState('error', e instanceof Error ? e.message : String(e));
    throw e;
  }

  async pullTranslations() {
    try {
      const p = await api<TranslationsPayload>(`/docs/${this.docId}/translations?since=${this.transRev}`);
      p.translations.forEach((t) => this.trans.set(t.sid, t));
      this.transRev = Math.max(this.transRev, ...p.translations.map((t) => t.rev), 0);
      this.chunks = p.chunks; this.glossary = p.glossary; this.configured = p.configured; this.mock = p.mock; this.engine = p.engine; this.claimed = p.claimed; this.fixes = p.fixes ?? [];
      if (this.state === 'offline') this.setState(this.dirty.size ? 'syncing' : 'synced');
      this.emit();
    } catch (e) { this.fail(e); }
  }
  async pullSummaries() {
    try { this.summaries = await api<SectionSummary[]>(`/docs/${this.docId}/summaries`); this.emit(); } catch (e) { this.fail(e); }
  }
  async pullAnnotations() {
    try {
      const r = await api<{ rev: number; items: Annotation[] }>(`/docs/${this.docId}/annotations?since=${this.annRev}`);
      let changed = false;
      for (const a of r.items) {
        const local = this.ann.get(a.id);
        if (this.dirty.has(a.id) && local && local.updatedAt > a.updatedAt) continue; // local edit wins until pushed
        this.ann.set(a.id, a); changed = true;
        this.annRev = Math.max(this.annRev, a.rev ?? 0);
      }
      if (changed) { this.persist(); this.emit(); }
      if (!this.dirty.size) this.setState('synced');
    } catch (e) { this.fail(e); }
  }
  async push() {
    if (!this.dirty.size || this.pushing) return;
    this.pushing = true;
    const items = [...this.dirty].map((id) => this.ann.get(id)).filter(Boolean) as Annotation[];
    this.setState('syncing');
    try {
      const r = await api<{ rev: number; result: { id: string; rev: number; accepted: boolean }[] }>(`/docs/${this.docId}/annotations`, { body: { items } });
      for (const x of r.result) {
        const sent = items.find((i) => i.id === x.id);
        const cur = this.ann.get(x.id);
        if (cur && sent && cur.updatedAt === sent.updatedAt) this.dirty.delete(x.id); // unchanged since we sent it
      }
      this.persist();
      this.setState(this.dirty.size ? 'syncing' : 'synced');
      if (r.result.some((x) => !x.accepted)) await this.pullAnnotationsFull();
    } catch (e) { this.persist(); this.fail(e); } finally { this.pushing = false; }
  }
  private async pullAnnotationsFull() {
    const r = await api<{ rev: number; items: Annotation[] }>(`/docs/${this.docId}/annotations?since=0`);
    for (const a of r.items) if (!this.dirty.has(a.id)) this.ann.set(a.id, a);
    this.annRev = r.rev; this.persist(); this.emit();
  }

  upsert(a: Annotation) {
    this.ann.set(a.id, a); this.dirty.add(a.id); this.persist(); this.emit();
    this.push().catch(() => {});
  }

  async retryChunk(id: string) { await api(`/docs/${this.docId}/chunks/${id}/retry`, { method: 'POST' }); await this.pullTranslations(); }
  async retryFailed() { await api(`/docs/${this.docId}/retry-failed`, { method: 'POST' }); await this.pullTranslations(); await this.pullSummaries(); }
  async retrySummary(node: string) { await api(`/docs/${this.docId}/summaries/${node}/retry`, { method: 'POST' }); await this.pullSummaries(); }
}
