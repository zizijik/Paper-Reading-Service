// PDF loading, text extraction (pdf.js) and OCR for image-only pages (tesseract.js, runs locally).
import { Path2D as NapiPath2D, createCanvas } from '@napi-rs/canvas';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { RawItem, RawPage, Bookmark } from './layout.ts';

// pdf.js canvas rendering in Node requires the canvas package's Path2D as a global.
(globalThis as any).Path2D = NapiPath2D;
const pdfjs: any = await import('pdfjs-dist/legacy/build/pdf.mjs');
const require = createRequire(import.meta.url);
const pdfjsDir = path.dirname(require.resolve('pdfjs-dist/package.json'));
const STANDARD_FONTS = path.join(pdfjsDir, 'standard_fonts').split(path.sep).join('/') + '/';

export class PdfPasswordError extends Error { constructor(public incorrect: boolean) { super(incorrect ? 'incorrect_password' : 'password_required'); } }
export class PdfInvalidError extends Error {}

const BOLD_RE = /bold|black|heavy|semibold|demi|cmbx|\bbx\d|-b$|,b$|medi/i;
const MATH_RE = /cmmi|cmsy|cmex|msam|msbm|math|symbol|stix|cambria-?math|rsfs|esint|eufm|wasy|mt-?extra/i;

export async function openPdf(data: Uint8Array, password?: string) {
  try {
    return await pdfjs.getDocument({
      data, password, isEvalSupported: false, disableFontFace: true, useSystemFonts: false,
      standardFontDataUrl: STANDARD_FONTS, verbosity: 0,
    }).promise;
  } catch (e: any) {
    if (e?.name === 'PasswordException') throw new PdfPasswordError(e.code === 2);
    throw new PdfInvalidError(e?.message || 'invalid pdf');
  }
}

export interface ExtractResult { pages: RawPage[]; bookmarks: Bookmark[]; title: string | null; numPages: number }

export async function extract(
  data: Uint8Array, password: string | undefined,
  onProgress: (stage: 'parsing' | 'ocr', msg: string) => void,
  ocrLangs: string,
): Promise<ExtractResult> {
  const doc = await openPdf(data, password);
  const labels: string[] | null = await doc.getPageLabels().catch(() => null);
  const meta = await doc.getMetadata().catch(() => null);
  const pages: RawPage[] = [];
  const toOcr: number[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    onProgress('parsing', `텍스트 추출 ${n}/${doc.numPages}쪽`);
    const page = await doc.getPage(n);
    const vp = page.getViewport({ scale: 1 });
    try { await page.getOperatorList(); } catch { /* fonts only needed for bold/math hints */ }
    const tc = await page.getTextContent();
    const items: RawItem[] = [];
    let k = 0; let chars = 0;
    for (const it of tc.items as any[]) {
      if (!it.str || !it.str.trim()) continue;
      const [a, b, c, d, e, f] = it.transform;
      if (Math.abs(b) > 0.01 || Math.abs(c) > 0.01) continue; // rotated text (watermarks, sidebars)
      const fs = Math.hypot(c, d) || it.height || 10;
      let fname = '';
      try { fname = page.commonObjs.get(it.fontName)?.name ?? ''; } catch { fname = ''; }
      const style = tc.styles?.[it.fontName];
      const [vx, vy] = vp.convertToViewportPoint(e, f);
      items.push({
        id: `p${n}i${++k}`, page: n, x: vx, y: vy - 0.82 * fs, w: Math.abs(it.width) || fs * it.str.length * 0.5, h: fs,
        str: it.str, fs: Math.round(fs * 100) / 100,
        bold: BOLD_RE.test(fname) || /bold/i.test(style?.fontFamily ?? ''), math: MATH_RE.test(fname),
      });
      chars += it.str.trim().length;
      void a;
    }
    const scanned = chars < 25;
    if (scanned) toOcr.push(n);
    pages.push({ n, w: vp.width, h: vp.height, items, scanned, label: labels?.[n - 1] ?? null });
    page.cleanup();
  }
  if (toOcr.length) {
    const { createWorker } = await import('tesseract.js');
    const worker = await createWorker(ocrLangs);
    try {
      for (const [i, n] of toOcr.entries()) {
        onProgress('ocr', `OCR 처리 ${i + 1}/${toOcr.length} (PDF ${n}쪽)`);
        const page = await doc.getPage(n);
        const scale = 2.5;
        const vp = page.getViewport({ scale });
        const canvas = createCanvas(Math.ceil(vp.width), Math.ceil(vp.height));
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvasContext: ctx, canvas, viewport: vp }).promise;
        const png = canvas.toBuffer('image/png');
        const { data: out } = await worker.recognize(png, {}, { tsv: true, text: false } as any);
        const { items, meanConf } = parseTsv((out as any).tsv ?? '', n, scale);
        const p = pages[n - 1];
        p.items = items; p.ocrConf = meanConf;
        page.cleanup();
      }
    } finally { await worker.terminate(); }
  }
  // bookmarks
  const outline = await doc.getOutline().catch(() => null);
  const bookmarks: Bookmark[] = [];
  const conv = async (o: any): Promise<Bookmark> => {
    let page: number | null = null; let y: number | null = null;
    try {
      const dest = typeof o.dest === 'string' ? await doc.getDestination(o.dest) : o.dest;
      if (Array.isArray(dest) && dest[0]) {
        page = (typeof dest[0] === 'number' ? dest[0] : await doc.getPageIndex(dest[0])) + 1;
        if (dest[1]?.name === 'XYZ' && typeof dest[3] === 'number') { const pg = pages[page! - 1]; y = pg ? pg.h - dest[3] : null; }
        else if (dest[1]?.name === 'FitH' && typeof dest[2] === 'number') { const pg = pages[page! - 1]; y = pg ? pg.h - dest[2] : null; }
      }
    } catch { /* unresolved destination */ }
    return { title: String(o.title ?? ''), page, y, children: await Promise.all((o.items ?? []).map(conv)) };
  };
  if (outline?.length) for (const o of outline) bookmarks.push(await conv(o));
  const title = (meta?.info as any)?.Title || null;
  const numPages = doc.numPages;
  await doc.destroy();
  return { pages, bookmarks, title, numPages };
}

function parseTsv(tsv: string, page: number, scale: number) {
  const rows = tsv.split('\n').map((r) => r.split('\t'));
  const lines = new Map<string, { top: number; h: number }>();
  for (const r of rows) {
    if (r[0] === '4') lines.set(`${r[2]}-${r[3]}-${r[4]}`, { top: +r[7], h: +r[9] });
  }
  const items: RawItem[] = [];
  let k = 0; let confSum = 0; let confN = 0;
  for (const r of rows) {
    if (r[0] !== '5' || !r[11] || !r[11].trim()) continue;
    if (!/[A-Za-z0-9]/.test(r[11]) && +r[10] < 60) continue; // isolated symbol noise (figure hatching etc.)
    const ln = lines.get(`${r[2]}-${r[3]}-${r[4]}`);
    const top = ln ? ln.top : +r[7];
    const h = ln ? ln.h : +r[9];
    const conf = +r[10];
    confSum += conf; confN++;
    items.push({
      id: `p${page}i${++k}`, page, x: +r[6] / scale, y: top / scale, w: +r[8] / scale, h: h / scale,
      str: r[11], fs: Math.round((h / scale) * 100) / 100, conf: Math.round(conf), bold: false, math: false,
    });
  }
  // OCR line heights include ascenders/descenders and vary ±20%; snap near-median heights
  // to the median so font-size based heuristics (headings, paragraph breaks) stay stable.
  const hs = items.map((i) => i.h).sort((a, b) => a - b);
  const med = hs[Math.floor(hs.length / 2)] || 10;
  for (const it of items) if (Math.abs(it.h - med) < 0.25 * med) { it.fs = Math.round(med * 0.8 * 100) / 100; } else it.fs = Math.round(it.h * 0.8 * 100) / 100;
  return { items, meanConf: confN ? Math.round(confSum / confN) : 0 };
}

export { pathToFileURL };
