import { Path2D as P2 } from "@napi-rs/canvas"; globalThis.Path2D = P2;
const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
import fs from 'node:fs';
import { createCanvas } from '@napi-rs/canvas';
const f = process.argv[2];
const doc = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(f)), useSystemFonts: false, disableFontFace: true, isEvalSupported: false }).promise;
console.log('pages', doc.numPages, 'labels', await doc.getPageLabels());
const ol = await doc.getOutline();
console.log('outline', JSON.stringify(ol?.slice(0, 3).map((o) => ({ t: o.title, d: o.dest, n: o.items.length }))));
if (ol?.[0]) { const d = typeof ol[0].dest === 'string' ? await doc.getDestination(ol[0].dest) : ol[0].dest; console.log('dest', d, d && await doc.getPageIndex(d[0])); }
const page = await doc.getPage(1);
const vp = page.getViewport({ scale: 1 });
console.log('vp', vp.width, vp.height);
await page.getOperatorList();
const tc = await page.getTextContent();
console.log('items', tc.items.length);
for (const it of tc.items.slice(0, 25)) {
  let fname = '';
  try { fname = page.commonObjs.get(it.fontName)?.name; } catch (e) { fname = 'ERR ' + e.message; }
  console.log(JSON.stringify(it.str), it.transform.map((v) => +v.toFixed(1)).join(','), +it.width.toFixed(1), +it.height.toFixed(1), it.hasEOL, fname);
}
const canvas = createCanvas(Math.floor(vp.width), Math.floor(vp.height));
await page.render({ canvasContext: canvas.getContext('2d'), canvas, viewport: vp }).promise;
fs.writeFileSync(process.env.TEMP + '/probe.png', canvas.toBuffer('image/png'));
console.log('render ok');
