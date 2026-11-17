// In-browser PDF processing: text extraction with pdf.js, OCR of image-only pages by Claude
// (page image → lines with positions), then the shared layout analysis (server/pdf/layout.ts).
import * as pdfjs from 'pdfjs-dist';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { analyze, type RawItem, type RawPage, type Bookmark } from '../../server/pdf/layout.ts';
import type { DocStructure, TextItem } from '../../shared/types';

export class PasswordNeeded extends Error { constructor(public incorrect: boolean) { super('password'); } }

const BOLD_RE = /bold|black|heavy|semibold|demi|cmbx|\bbx\d|-b$|,b$|medi/i;
const MATH_RE = /cmmi|cmsy|cmex|msam|msbm|math|symbol|stix|cambria-?math|rsfs|esint|eufm|wasy|mt-?extra/i;

export async function openPdf(src: { url?: string; data?: Uint8Array }, password?: string): Promise<PDFDocumentProxy> {
  try {
    return await pdfjs.getDocument({ ...(src.data ? { data: src.data } : { url: src.url! }), password, verbosity: 0 }).promise;
  } catch (e: any) {
    if (e?.name === 'PasswordException') throw new PasswordNeeded(e.code === 2);
    throw new Error(`PDF를 열 수 없습니다: ${e?.message ?? e}`);
  }
}

export interface Extracted { pages: RawPage[]; bookmarks: Bookmark[]; title: string | null; scanned: number[] }

export async function extract(doc: PDFDocumentProxy, progress: (m: string) => void): Promise<Extracted> {
  const labels: string[] | null = await doc.getPageLabels().catch(() => null);
  const meta: any = await doc.getMetadata().catch(() => null);
  const pages: RawPage[] = []; const scanned: number[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    progress(`텍스트 추출 ${n}/${doc.numPages}쪽`);
    const page = await doc.getPage(n);
    const vp = page.getViewport({ scale: 1 });
    try { await page.getOperatorList(); } catch { /* fonts only give bold/math hints */ }
    const tc = await page.getTextContent();
    const items: RawItem[] = []; let k = 0; let chars = 0;
    for (const it of tc.items as any[]) {
      if (!it.str || !it.str.trim()) continue;
      const [, b, c, d, e, f] = it.transform;
      if (Math.abs(b) > 0.01 || Math.abs(c) > 0.01) continue; // rotated text (watermarks)
      const fs = Math.hypot(c, d) || it.height || 10;
      let fname = '';
      try { fname = (page as any).commonObjs.get(it.fontName)?.name ?? ''; } catch { fname = ''; }
      const style = (tc as any).styles?.[it.fontName];
      const [vx, vy] = vp.convertToViewportPoint(e, f);
      items.push({ id: `p${n}i${++k}`, page: n, x: vx, y: vy - 0.82 * fs, w: Math.abs(it.width) || fs * it.str.length * 0.5, h: fs, str: it.str, fs: Math.round(fs * 100) / 100,
        bold: BOLD_RE.test(fname) || /bold/i.test(style?.fontFamily ?? ''), math: MATH_RE.test(fname) });
      chars += it.str.trim().length;
    }
    if (chars < 25) scanned.push(n);
    pages.push({ n, w: vp.width, h: vp.height, items, scanned: chars < 25, label: labels?.[n - 1] ?? null });
    page.cleanup();
  }
  const outline = await doc.getOutline().catch(() => null);
  const conv = async (o: any): Promise<Bookmark> => {
    let page: number | null = null; let y: number | null = null;
    try {
      const dest = typeof o.dest === 'string' ? await doc.getDestination(o.dest) : o.dest;
      if (Array.isArray(dest) && dest[0]) {
        page = (typeof dest[0] === 'number' ? dest[0] : await doc.getPageIndex(dest[0])) + 1;
        const pg = pages[page - 1];
        if (dest[1]?.name === 'XYZ' && typeof dest[3] === 'number' && pg) y = pg.h - dest[3];
        else if (dest[1]?.name === 'FitH' && typeof dest[2] === 'number' && pg) y = pg.h - dest[2];
      }
    } catch { /* unresolved destination */ }
    return { title: String(o.title ?? ''), page, y, children: await Promise.all((o.items ?? []).map(conv)) };
  };
  const bookmarks: Bookmark[] = [];
  if (outline?.length) for (const o of outline) bookmarks.push(await conv(o));
  return { pages, bookmarks, title: meta?.info?.Title || null, scanned };
}

/** Render a page (or a region of it, in PDF points) to a PNG blob of about `targetPx` width. */
export async function renderBlob(doc: PDFDocumentProxy, n: number, targetPx = 1100, crop?: { x: number; y: number; w: number; h: number }): Promise<Blob> {
  const page = await doc.getPage(n);
  const base = page.getViewport({ scale: 1 });
  const scale = Math.min(4, targetPx / (crop ? crop.w : base.width));
  const vp = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(vp.width); canvas.height = Math.ceil(vp.height);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, canvas, viewport: vp } as any).promise;
  let out = canvas;
  if (crop) {
    out = document.createElement('canvas');
    out.width = Math.max(1, Math.ceil(crop.w * scale)); out.height = Math.max(1, Math.ceil(crop.h * scale));
    out.getContext('2d')!.drawImage(canvas, crop.x * scale, crop.y * scale, crop.w * scale, crop.h * scale, 0, 0, out.width, out.height);
  }
  page.cleanup();
  return new Promise((res, rej) => out.toBlob((b) => (b ? res(b) : rej(new Error('이미지 변환 실패'))), 'image/png'));
}

const OCR_PROMPT = `You are an OCR engine for a scanned page of a scientific paper. Transcribe ALL text on the page exactly as printed, line by line, in reading order as it appears on the page (do not reorder columns; just list every printed line).
Return ONLY JSON: {"lines":[{"t":"<line text>","b":[x0,y0,x1,y1]}]} where b is the line's bounding box in a 0-1000 coordinate frame of the page (x to the right, y downward, page top-left = 0,0).
Rules: copy characters exactly (numbers, units, symbols, Greek letters, citation brackets); write superscripts as ^ and subscripts as _ (10^4, R_b); do not fix the author's wording, do not translate, do not summarize; include headers, footers, captions, table cells (one line per table row, cells separated by " | "), equations as plain text. Wrap any word you cannot read with confidence in ⟦ ⟧, e.g. ⟦Laboratory⟧. Skip pure images.`;

/** OCR image-only pages with Claude (one call per page); returns positioned line items. */
export async function ocrPages(doc: PDFDocumentProxy, ex: Extracted, sample: any, progress: (m: string) => void, signal?: AbortSignal) {
  for (const [i, n] of ex.scanned.entries()) {
    progress(`스캔 페이지 인식(Claude) ${i + 1}/${ex.scanned.length} (PDF ${n}쪽)`);
    const blob = await renderBlob(doc, n, 1100);
    const out: any = await sample.json(OCR_PROMPT, { images: [blob], modelTier: 'default', signal });
    const p = ex.pages[n - 1];
    const lines: { t: string; b: number[] }[] = Array.isArray(out?.lines) ? out.lines : [];
    const items: RawItem[] = []; let k = 0;
    for (const ln of lines) {
      if (!ln?.t || !Array.isArray(ln.b) || ln.b.length !== 4) continue;
      const [x0, y0, x1, y1] = ln.b.map((v) => Math.max(0, Math.min(1000, Number(v) || 0)));
      const uncertain = /⟦[^⟧]*⟧/.test(ln.t);
      const str = ln.t.replace(/[⟦⟧]/g, '');
      const h = Math.max(4, ((y1 - y0) / 1000) * p.h);
      items.push({ id: `p${n}i${++k}`, page: n, x: (x0 / 1000) * p.w, y: (y0 / 1000) * p.h, w: Math.max(4, ((x1 - x0) / 1000) * p.w), h, str, fs: Math.round(h * 0.8 * 100) / 100, conf: uncertain ? 50 : 95, bold: false, math: false });
    }
    // snap near-median line heights so font-size heuristics stay stable
    const hs = items.map((t) => t.h).sort((a, b) => a - b); const med = hs[Math.floor(hs.length / 2)] || 10;
    for (const t of items) if (Math.abs(t.h - med) < 0.25 * med) t.fs = Math.round(med * 0.8 * 100) / 100;
    p.items = items; p.ocrConf = items.length ? Math.round(items.filter((t) => t.conf! >= 80).length / items.length * 100) : 0;
  }
}

export function structure(ex: Extracted): { st: DocStructure; items: Map<number, TextItem[]> } {
  const st = analyze(ex.pages, ex.bookmarks);
  if (ex.scanned.length) st.notes = st.notes.map((n) => n.replace(/OCR로 인식했습니다/, 'Claude가 페이지 이미지를 읽어 인식했습니다(글자 위치는 줄 단위 근사)'));
  const items = new Map<number, TextItem[]>();
  for (const p of ex.pages) items.set(p.n, p.items.map(({ id, x, y, w, h, str, fs, conf }) => ({ id, x, y, w, h, str, fs, ...(conf !== undefined ? { conf } : {}) })));
  return { st, items };
}
