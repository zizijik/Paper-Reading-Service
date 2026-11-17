// After `vite build`: write dist-artifact/page.html in the Artifact page shape (no html/head/body;
// title + fonts + inline CSS + module script) and copy the pdf.js worker next to it.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, '..', 'dist-artifact');
const require = createRequire(import.meta.url);
const worker = path.join(path.dirname(require.resolve('pdfjs-dist/package.json')), 'build', 'pdf.worker.min.mjs');
// The artifact store refuses raw control characters in text files; pdf.js keeps binary tables in string
// literals, where a \uXXXX escape is equivalent, so rewrite them.
const esc = (s) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
fs.writeFileSync(path.join(out, 'pdf.worker.min.mjs'), esc(fs.readFileSync(worker, 'utf8')));
fs.writeFileSync(path.join(out, 'app.js'), esc(fs.readFileSync(path.join(out, 'app.js'), 'utf8')));
const cssFile = fs.readdirSync(out).find((f) => f.endsWith('.css'));
const css = cssFile ? fs.readFileSync(path.join(out, cssFile), 'utf8') : '';
const page = `<title>논문 대조 읽기</title>
<meta name="claude:viewport-fit-sides" content="cover">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans+KR:wght@400;500;600&family=Noto+Serif+KR:wght@400;600&display=swap">
<style>${css}</style>
<div id="root"></div>
<script type="module" src="app.js"></script>
`;
fs.writeFileSync(path.join(out, 'page.html'), page);
console.log('page.html', page.length, 'bytes; files:', fs.readdirSync(out).map((f) => `${f} (${Math.round(fs.statSync(path.join(out, f)).size / 1024)}KB)`).join(', '));
