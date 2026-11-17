// Usage: npx tsx tests/parse-test.ts <pdf> [--full]
import fs from 'node:fs';
import { extract } from '../server/pdf/extract.ts';
import { analyze } from '../server/pdf/layout.ts';

const file = process.argv[2];
const full = process.argv.includes('--full');
const t0 = Date.now();
const ex = await extract(new Uint8Array(fs.readFileSync(file)), undefined, (s, m) => { if (full) console.error(s, m); }, 'eng');
const st = analyze(ex.pages, ex.bookmarks);
console.log(`kind=${st.kind} pages=${st.pages.length} blocks=${st.blocks.length} sentences=${st.sentences.length} (${Date.now() - t0}ms)`);
console.log('pages:', st.pages.map((p) => `${p.n}[cols=${p.columns},printed=${p.printed},scan=${p.scanned}${p.ocrConf !== undefined ? ',conf=' + p.ocrConf : ''}]`).join(' '));
console.log('notes:', st.notes);
const sById = new Map(st.sentences.map((s) => [s.id, s]));
for (const b of st.blocks) {
  const t = b.sids.map((x) => sById.get(x)!.text).join(' ⏐ ');
  console.log(`${b.id.padEnd(4)} p${b.pages.join(',')} ${b.type.padEnd(9)}${b.level ? 'L' + b.level : '  '} ${b.section ?? '-'} ${b.merged ? '[merged:' + b.merged + ']' : ''} ${full ? t : t.slice(0, 110)}`);
}
const pr = (n: any[], d = 0) => n.forEach((o) => { console.log('  '.repeat(d) + `- ${o.title} (${o.source}, p${o.page}, ${o.block})`); pr(o.children, d + 1); });
console.log('outline:'); pr(st.outline);
const unc = st.sentences.filter((s) => s.uncertain).length;
if (unc) console.log('uncertain sentences:', unc);
