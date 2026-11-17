// Renders a structure-review reconstruction: LaTeX equations with KaTeX, Markdown tables as tables.
import katex from 'katex';
// MathML output: rendered natively by the browser, needs no KaTeX fonts/stylesheet (the artifact CSP blocks them)
import type { Fix } from '../../../shared/types';

function mdTable(src: string) {
  const rows = src.trim().split('\n').map((l) => l.trim()).filter((l) => l.startsWith('|'));
  const cells = (l: string) => l.replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
  const body = rows.filter((l) => !cells(l).every((c) => /^:?-{2,}:?$/.test(c)));
  if (body.length < 2) return null;
  const [head, ...rest] = body;
  return (
    <table className="fix-table">
      <thead><tr>{cells(head).map((c, i) => <th key={i}>{c}</th>)}</tr></thead>
      <tbody>{rest.map((r, i) => <tr key={i}>{cells(r).map((c, j) => <td key={j}>{c}</td>)}</tr>)}</tbody>
    </table>
  );
}

export function FixView({ fix }: { fix: Fix }) {
  if (fix.kind === 'equation') {
    let html: string | null = null;
    try { html = katex.renderToString(fix.text, { displayMode: true, throwOnError: true, output: 'mathml' }); } catch { html = null; }
    if (html) return <div className="fix-math" dangerouslySetInnerHTML={{ __html: html }} />;
  }
  if (fix.kind === 'table') { const t = mdTable(fix.text); if (t) return t; }
  return <pre className="fix-text">{fix.text}</pre>;
}
