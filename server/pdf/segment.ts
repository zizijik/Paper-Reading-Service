// Sentence segmentation for English (and generic Latin-script) academic text.
// Returns [start, end) ranges over the input string, trimmed of surrounding whitespace.

const ABBR = new Set([
  'e.g', 'i.e', 'cf', 'vs', 'etc', 'al', 'fig', 'figs', 'eq', 'eqs', 'eqn', 'eqns', 'ref', 'refs', 'sec', 'secs',
  'no', 'nos', 'vol', 'vols', 'pp', 'p', 'approx', 'resp', 'tab', 'dr', 'mr', 'ms', 'mrs', 'prof', 'st', 'jr', 'inc',
  'ltd', 'co', 'corp', 'ch', 'chap', 'ca', 'viz', 'thm', 'def', 'prop', 'lem', 'cor', 'suppl', 'ed', 'eds',
  'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec', 'dept', 'univ', 'inst',
  'approx', 'ser', 'phys', 'rev', 'lett', 'j', 'int', 'proc', 'conf', 'trans', 'mater', 'sci', 'eng', 'appl', 'chem',
]);

export function splitSentences(text: string): [number, number][] {
  const out: [number, number][] = [];
  let start = 0;
  const n = text.length;
  for (let i = 0; i < n; i++) {
    const c = text[i];
    if (c !== '.' && c !== '!' && c !== '?') continue;
    // Look past closing quotes / brackets
    let j = i + 1;
    while (j < n && /["'”’)\]]/.test(text[j])) j++;
    if (j < n && !/\s/.test(text[j])) continue; // e.g. 3.5, e.g.x
    // Next non-space char must look like a sentence start (or end of text)
    let k = j;
    while (k < n && /\s/.test(text[k])) k++;
    if (k < n && !/[A-Z0-9(\["“‘Α-Ω]/.test(text[k])) continue;
    if (c === '.') {
      // Word before the period
      let w = i - 1;
      while (w >= 0 && /[A-Za-z.]/.test(text[w])) w--;
      const word = text.slice(w + 1, i).toLowerCase();
      if (ABBR.has(word) || ABBR.has(word.replace(/\.$/, ''))) continue;
      if (/^[a-z]$/i.test(word) && /[A-Z]/.test(text[i - 1]) && (w < 0 || /[\s(]/.test(text[w]))) continue; // initials "J. Smith"
      if (/^[a-z](\.[a-z])+$/i.test(word)) continue; // "U.S", "e.g" variants
    }
    pushRange(text, start, j, out);
    start = j;
  }
  pushRange(text, start, n, out);
  return out;
}

function pushRange(text: string, s: number, e: number, out: [number, number][]) {
  while (s < e && /\s/.test(text[s])) s++;
  while (e > s && /\s/.test(text[e - 1])) e--;
  if (e > s) out.push([s, e]);
}
