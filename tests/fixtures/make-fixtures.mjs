// Generates synthetic test PDFs (clearly marked as test fixtures; data are not real).
import { chromium } from 'playwright-core';
import { PDFDocument } from 'pdf-lib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, 'out');
fs.mkdirSync(out, { recursive: true });
const exe = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser = await chromium.launch({ executablePath: exe });
const page = await browser.newPage();
await page.goto(pathToFileURL(path.join(here, 'paper.html')).href);

const header = `<div style="font-size:8px;width:100%;padding:0 16mm;display:flex;justify-content:space-between;font-family:serif"><span>Journal of Test Thermophysics 7 (2026)</span><span>M.K. Halden, T.R. Vey</span></div>`;
// Printed page number = PDF page + 124 (simulates journal pagination starting at 125)
const footer = `<div style="font-size:9px;width:100%;text-align:center;font-family:serif"><span class="pageNumber"></span></div>`;
const common = {
  format: 'A4', printBackground: true, displayHeaderFooter: true,
  headerTemplate: header, footerTemplate: footer,
  margin: { top: '22mm', bottom: '20mm', left: '16mm', right: '16mm' },
};
fs.writeFileSync(path.join(out, 'paper-2col-bookmarks.pdf'), await page.pdf({ ...common, outline: true, tagged: true }));
// No-bookmark version gets an extra cover page so that PDF page N shows printed page N-1
{
  const body = await PDFDocument.load(await page.pdf({ ...common, outline: false }));
  const doc = await PDFDocument.create();
  const cover = doc.addPage([595.28, 841.89]);
  cover.drawText('TEST FIXTURE COVER PAGE (synthetic document for software validation)', { x: 60, y: 760, size: 11 });
  const pages = await doc.copyPages(body, body.getPageIndices());
  pages.forEach((p) => doc.addPage(p));
  fs.writeFileSync(path.join(out, 'paper-2col-nobookmarks.pdf'), await doc.save());
}

// Scanned version: rasterised single-column pages (~110 dpi), image-only PDF
await page.addStyleTag({ content: '.cols{column-count:1!important} body{width:178mm;padding:14mm 16mm;background:#fff}' });
await page.setViewportSize({ width: 900, height: 1270 });
const total = await page.evaluate(() => document.documentElement.scrollHeight);
const scanDoc = await PDFDocument.create();
const pageH = 1270;
const nPages = Math.min(3, Math.ceil(total / pageH));
for (let i = 0; i < nPages; i++) {
  const clip = { x: 0, y: i * pageH, width: 900, height: Math.min(pageH, total - i * pageH) };
  const buf = await page.screenshot({ clip, type: 'png', fullPage: true });
  const im = await scanDoc.embedPng(buf);
  const p = scanDoc.addPage([595.28, 841.89]);
  const s = 595.28 / 900;
  p.drawImage(im, { x: 0, y: 841.89 - im.height * s, width: im.width * s, height: im.height * s });
}
fs.writeFileSync(path.join(out, 'paper-scanned.pdf'), await scanDoc.save());
await browser.close();
console.log('fixtures written:', fs.readdirSync(out));
