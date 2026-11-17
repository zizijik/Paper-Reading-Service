// API-free extractive summary: selects the authors' own sentences and assigns them to
// purpose / method / condition / result / limitation by lexical cues. Nothing is paraphrased,
// so every item is the author's statement (shown in its Korean translation) with its exact source.
import type { SummaryCategory, SummaryItem } from '../shared/types.ts';

const CUES: Record<SummaryCategory, RegExp[]> = {
  purpose: [
    /\b(we|this (paper|study|work|article))\s+(investigate|examine|study|propose|present|aim|address|explore|report|introduce|develop)/i,
    /\b(the )?(aim|goal|objective|purpose)s?\s+of (this|the present)/i,
    /\bin this (work|paper|study)\b/i, /\b(main )?contributions? of this\b/i,
  ],
  method: [
    /\b(were|was|is|are)\s+(measured|prepared|cast|cured|dispersed|loaded|obtained|fitted|computed|calculated|simulated|synthesized|fabricated|characterized|tested|estimated)\b/i,
    /\b(using|by means of|we (use|used|measure|measured|fit|fitted|describe|model|employ|apply|applied))\b/i,
    /\b(approximation|model|method|procedure|technique|set-?up|apparatus|equation|eq\.)\b/i,
  ],
  condition: [
    /\b(at|with|under|for)\s+(a\s+)?[^.]{0,40}?\d+(\.\d+)?\s*(°C|K\b|Hz|kHz|%|mm|μm|um|nm|cm|h\b|min|s\b|MPa|GPa|kPa|bar|V\b|mA|A\b)/i,
    /\b(temperature|frequency|amplitude|thickness|volume fraction|concentration|pressure|rate|duration|cycles?)\b[^.]{0,40}\d/i,
  ],
  result: [
    /\b(decreased|increased|reduced|improved|enhanced|declined|rose|dropped|changed)\b/i,
    /\b(results? (show|indicate|suggest|demonstrate)|we (found|observed|obtain)|was found|were found|is consistent with|summarizes)\b/i,
    /\b(higher|lower|larger|smaller|significant|monotonic(ally)?)\b/i,
  ],
  limitation: [
    /\b(limitation|limited to|only one|cannot|could not|can not|remains to be|not (statistically )?significant|further (work|study|studies|research)|future work|would be needed)\b/i,
    /\bhowever\b/i, /\b(uncertaint|scatter)/i,
  ],
};
const NUM_UNIT = /(10\^[−-]?\d+|\d+(?:\.\d+)?(?:\s*[–-]\s*\d+(?:\.\d+)?)?(?:\s*×\s*10\^?[−-]?\d+)?)\s*(%|°C|K\b|Hz|kHz|MHz|mm|μm|um|nm|cm|h\b|min\b|MPa|GPa|kPa|W\/m·K|W\/\(m·K\)|m\^?2K\/W|cycles|times)/g;

export function extractiveSummary(sents: { id: string; text: string; ko: string | null }[], perCategory = 2): { items: SummaryItem[]; missing: SummaryCategory[] } {
  const scored: { cat: SummaryCategory; s: (typeof sents)[number]; score: number; idx: number }[] = [];
  sents.forEach((s, idx) => {
    for (const cat of Object.keys(CUES) as SummaryCategory[]) {
      const hits = CUES[cat].filter((re) => re.test(s.text)).length;
      if (hits) scored.push({ cat, s, score: hits + (cat === 'condition' ? (s.text.match(NUM_UNIT) || []).length * 0.5 : 0), idx });
    }
  });
  const used = new Set<string>();
  const items: SummaryItem[] = [];
  for (const cat of ['purpose', 'method', 'condition', 'result', 'limitation'] as SummaryCategory[]) {
    const best = scored.filter((x) => x.cat === cat && !used.has(x.s.id)).sort((a, b) => b.score - a.score || a.idx - b.idx).slice(0, perCategory).sort((a, b) => a.idx - b.idx);
    for (const b of best) {
      used.add(b.s.id);
      const numbers = [...b.s.text.matchAll(NUM_UNIT)].map((m) => ({ value: m[1].trim(), unit: m[2], condition: '원문에 명시되지 않음(근거 문장 참조)', sid: b.s.id, verified: true }));
      items.push({
        category: cat,
        text: b.s.ko ?? `(번역 대기) ${b.s.text}`,
        kind: 'author_claim',
        evidence: [b.s.id],
        numbers,
        calculation: null,
        warnings: b.s.ko ? [] : ['이 문장은 아직 번역되지 않아 원문을 표시합니다.'],
      });
    }
  }
  const present = new Set(items.map((i) => i.category));
  return { items, missing: (['purpose', 'method', 'condition', 'result', 'limitation'] as SummaryCategory[]).filter((c) => !present.has(c)) };
}
