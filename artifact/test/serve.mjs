// TEST ONLY: serves dist-artifact with the mock runtime injected, on http://localhost:3910
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', '..', 'dist-artifact');
const types = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.html': 'text/html; charset=utf-8' };
const blobs = new Map(); // mimics the artifact asset store: PUT/GET /_blob/<id>
http.createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.startsWith('/_blob/')) {
    const id = p.slice(7);
    if (req.method === 'PUT') { const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => { blobs.set(id, Buffer.concat(chunks)); res.writeHead(201); res.end(); }); return; }
    const b = blobs.get(id); if (!b) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': b.length }); res.end(b); return;
  }
  if (p === '/favicon.ico') { res.writeHead(204); res.end(); return; }
  if (p === '/' ) {
    const page = fs.readFileSync(path.join(dist, 'page.html'), 'utf8');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><script>${fs.readFileSync(path.join(here, 'mock-claude.js'), 'utf8')}</script></head><body>${page}</body></html>`);
    return;
  }
  const f = path.join(dist, p);
  if (!f.startsWith(dist) || !fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': types[path.extname(f)] ?? 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
}).listen(3910, () => console.log('mock artifact on http://localhost:3910'));
