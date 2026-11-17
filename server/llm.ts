// Claude API calls (server-side only; the API key never reaches the browser).
// Every call uses structured JSON output so results can be validated against sentence ids.
import Anthropic from '@anthropic-ai/sdk';
import { config, llmConfigured } from './config.ts';
import * as local from './localmt.ts';

export class LlmNotConfigured extends Error { constructor() { super('번역·요약 서비스(ANTHROPIC_API_KEY)가 서버에 설정되지 않았습니다.'); } }
export class LlmRefusal extends Error {}

let client: Anthropic | null = null;
function getClient() {
  if (!llmConfigured() || config.llmMode !== 'anthropic') throw new LlmNotConfigured();
  if (!client) client = new Anthropic({ maxRetries: 3, timeout: 10 * 60_000 });
  return client;
}

async function callJson<T>(system: string, user: string, schema: Record<string, unknown>, maxTokens = 16000): Promise<T> {
  const c = getClient();
  const res = await c.beta.messages.create({
    model: config.model,
    max_tokens: maxTokens,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system,
    messages: [{ role: 'user', content: user }],
    output_config: { effort: config.effort, format: { type: 'json_schema', schema } },
  });
  if (res.stop_reason === 'refusal') throw new LlmRefusal(`모델이 요청을 처리하지 않았습니다 (${(res as any).stop_details?.category ?? 'refusal'}).`);
  if (res.stop_reason === 'max_tokens') throw new Error('응답이 길이 제한에서 잘렸습니다. 구간을 다시 시도하세요.');
  const text = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
  try { return JSON.parse(text) as T; } catch { throw new Error('모델 응답(JSON)을 해석하지 못했습니다.'); }
}

const S = (props: Record<string, unknown>, required?: string[]) => ({ type: 'object', properties: props, required: required ?? Object.keys(props), additionalProperties: false });
const str = { type: 'string' };
const bool = { type: 'boolean' };
const arr = (items: unknown) => ({ type: 'array', items });

// ---------------- translation ----------------
export interface TransIn { id: string; type: string; text: string; uncertainSource?: boolean }
export interface TransOut { translations: { id: string; ko: string; uncertain: boolean; note: string }[]; new_terms: { term: string; ko: string }[] }

const TRANSLATE_SYSTEM = `You are a professional translator of scientific and engineering papers from English (or the source language) into Korean.

Translate every given sentence completely and faithfully into natural, formal academic Korean (평서문 "~다" 체).
Hard rules:
- Never omit, shorten, summarise, merge, split or add content. One output per input id, same order.
- Preserve exactly: all numbers, signs, ranges, units (do not convert or round), variables and symbols (e.g. k_eff, R_b, φ, ΔT), equation numbers, citation markers such as [3], [1, 2] or (Smith et al., 2020), and figure/table/equation/section numbers. Translate the labels: Fig. 1 → 그림 1, Table 2 → 표 2, Eq. (2) → 식 (2), Section 5 → 5절.
- Keep the author's degree of certainty and causality exactly: "may", "suggests", "is consistent with", "we attribute part of", "cannot be excluded" must stay hedged. Do not turn correlations into causes or add conclusions.
- Do not infer missing experimental conditions or material properties.
- Proper nouns stay exactly as written in the source (Latin letters), never translated or transliterated into Hangul: names of people, institutions, universities, companies, products and brands, software and instruments, named models/methods/laws/equations (Fourier law → Fourier 법칙, Weibull distribution → Weibull 분포), datasets, journals, standards (ASTM D638) and acronyms (FEM, DFT, XRD). Translate only the generic words around them ("ANSYS software" → "ANSYS 소프트웨어").
- Terminology: use the glossary translations consistently. For an important technical term NOT in the glossary, write the Korean term followed by the original in parentheses at its first occurrence in this batch, e.g. "유효 매질 근사(effective medium approximation)", and list it in new_terms. Do not add parentheses for glossary terms.
- Headings: translate the title text but keep the section number as is (e.g. "2.1. Specimen preparation" → "2.1. 시편 준비").
- If a sentence is garbled (e.g. OCR errors), fragmentary, or genuinely ambiguous, translate what is there without guessing, set uncertain=true and explain briefly in Korean in note. Otherwise note is "".`;

export async function translateBatch(input: { title: string; section: string; glossary: { term: string; ko: string }[]; before: string; sentences: TransIn[] }): Promise<TransOut> {
  if (config.llmMode === 'mock') return mockTranslate(input.sentences);
  if (config.llmMode === 'local') return localTranslate(input.sentences);
  const user = JSON.stringify({
    paper_title: input.title, section: input.section, glossary: input.glossary,
    preceding_context: input.before,
    sentences: input.sentences.map((s) => ({ id: s.id, kind: s.type, text: s.text, ...(s.uncertainSource ? { source_recognition_uncertain: true } : {}) })),
  });
  return callJson<TransOut>(TRANSLATE_SYSTEM, user, S({
    translations: arr(S({ id: str, ko: str, uncertain: bool, note: str })),
    new_terms: arr(S({ term: str, ko: str })),
  }));
}

export async function buildGlossary(input: { title: string; text: string }): Promise<{ terms: { term: string; ko: string }[] }> {
  if (config.llmMode !== 'anthropic') return { terms: [] };
  const system = `You prepare a terminology glossary for translating a scientific paper into Korean. From the given excerpt (title, abstract, headings, opening text), list 10-40 key technical terms (multi-word terms allowed) that recur or matter for the paper, each with the standard Korean term used in Korean academic writing of that field. Do not include general words, numbers, or proper nouns (names of people, institutions, products, software, named laws/models, acronyms) — those stay in the original. If no standard Korean term exists, use a transliteration commonly used in the field.`;
  return callJson(system, JSON.stringify(input), S({ terms: arr(S({ term: str, ko: str })) }), 8000);
}

// ---------------- summaries ----------------
export interface SumIn { title: string; section: string; sentences: { id: string; page: string; text: string }[]; overall?: boolean }
export interface SumOut {
  items: { category: string; text: string; kind: string; evidence: string[]; numbers: { value: string; unit: string; condition: string; sid: string }[]; calculations: { formula: string; inputs: { value: string; sid: string }[]; result: string }[] }[];
  missing: string[];
}
const CATS = ['purpose', 'method', 'condition', 'result', 'limitation'];

const SUMMARY_SYSTEM = `You write faithful Korean summaries of one section of a scientific paper for a researcher, strictly grounded in the supplied sentences.

Rules:
- Use ONLY information stated in the supplied sentences. Never add outside knowledge, assumed conditions, or material properties.
- Organise items by category: purpose (목적), method (방법), condition (실험·해석 조건), result (결과), limitation (한계). Include a category only if the section actually states it; list every absent category in "missing".
- Every item must cite the ids of the sentences that support it in "evidence" (1-4 ids, only ids from the input).
- kind = "author_claim" when the item restates what the authors state. kind = "interpretation" only when the item goes beyond an explicit statement (e.g. relates two statements); phrase such items cautiously ("~로 해석될 수 있다") and never as established fact.
- Keep hedging exactly as the authors wrote it.
- For each numeric value you mention, add an entry in "numbers" with the value exactly as written in the source, its unit (or "" if dimensionless), the condition/range it applies to as stated (or "원문에 명시되지 않음"), and the sentence id that contains it.
- Avoid computing new values. If a derived value is truly useful (e.g. a relative change), put it in "calculations" with the formula, the exact input values and their sentence ids, and the result; otherwise leave calculations empty.
- Write "text" in concise Korean (one or two sentences per item), keeping symbols and numbers unchanged.`;

export async function summarize(input: SumIn): Promise<SumOut> {
  if (config.llmMode === 'mock') return mockSummary(input);
  const extra = input.overall ? '\nThis is the overall summary of the whole paper: the input contains the abstract and the key sentences of every section. Summarise the paper as a whole with the same rules.' : '';
  return callJson<SumOut>(SUMMARY_SYSTEM + extra, JSON.stringify({ paper_title: input.title, section: input.section, sentences: input.sentences }), S({
    items: arr(S({
      category: { type: 'string', enum: CATS }, text: str, kind: { type: 'string', enum: ['author_claim', 'interpretation'] },
      evidence: arr(str),
      numbers: arr(S({ value: str, unit: str, condition: str, sid: str })),
      calculations: arr(S({ formula: str, inputs: arr(S({ value: str, sid: str })), result: str })),
    })),
    missing: arr({ type: 'string', enum: CATS }),
  }));
}

// ---------------- phrase alignment ----------------
export interface AlignOut { match: string; occurrence: number; confidence: 'high' | 'low' | 'none' }
export async function alignPhrase(input: { direction: 'source_to_korean' | 'korean_to_source'; source: string; korean: string; selected: string; selectedStart: number }): Promise<AlignOut> {
  if (config.llmMode === 'mock') return { match: '', occurrence: 1, confidence: 'none' };
  if (config.llmMode === 'local') return localAlign(input);
  const system = `You align a selected phrase between an English sentence and its Korean translation. Return in "match" the shortest contiguous substring of the OTHER sentence that expresses the same meaning as the selected phrase, copied character-for-character from that sentence. "occurrence" is which occurrence (1-based) of that substring is meant. If the meaning is spread over non-contiguous parts or there is no clear counterpart, return match "" and confidence "none". Use "low" when the correspondence is only approximate.`;
  return callJson<AlignOut>(system, JSON.stringify(input), S({ match: str, occurrence: { type: 'integer' }, confidence: { type: 'string', enum: ['high', 'low', 'none'] } }), 2000);
}

// ---------------- local engine (no API) ----------------
const NUM_PREFIX = /^((?:\d+(?:\.\d+)*\.?|[IVX]+\.|[A-Z]\.)\s+)(.+)$/;
const SEC_NUM = /^((?:\d+(?:\.\d+)*\.?|[IVX]+\.)\s+)/;
// standard section labels: a fixed dictionary is more reliable than a small MT model
const LABELS: Record<string, string> = {
  abstract: '초록', introduction: '서론', background: '배경', 'related work': '관련 연구', methods: '방법', method: '방법',
  'materials and methods': '재료 및 방법', experimental: '실험', results: '결과', 'results and discussion': '결과 및 고찰',
  discussion: '고찰', conclusion: '결론', conclusions: '결론', summary: '요약', acknowledgments: '감사의 글', acknowledgements: '감사의 글',
  acknowledgment: '감사의 글', references: '참고문헌', bibliography: '참고문헌', appendix: '부록', keywords: '주요어', nomenclature: '기호 설명',
  limitations: '한계', 'future work': '향후 연구',
};
async function localTranslate(sentences: TransIn[]): Promise<TransOut> {
  const translations: TransOut['translations'] = [];
  for (const s of sentences) {
    const lab = s.text.replace(SEC_NUM, '').replace(/[.:]$/, '').trim().toLowerCase();
    if ((s.type === 'heading' || s.type === 'title') && LABELS[lab]) {
      const pre = s.text.match(SEC_NUM)?.[1] ?? '';
      translations.push({ id: s.id, ko: pre + LABELS[lab], uncertain: false, note: '' }); continue;
    }
    // "Abstract — We ..." / "Keywords: ..." run-in labels
    const runIn = s.text.match(/^(Abstract|Keywords|Index Terms)\s*[—–:.-]\s*(.+)$/i);
    if (runIn) {
      const ko = await local.translate(runIn[2], 'en', 'ko');
      const why = local.suspicious(runIn[2], ko);
      translations.push({ id: s.id, ko: `${LABELS[runIn[1].toLowerCase()] ?? '주요어'} — ${ko}`, uncertain: !!why, note: why ? `로컬 자동 번역 품질 의심: ${why}` : '' }); continue;
    }
    // keep section numbers verbatim; translate only the title text
    const m = (s.type === 'heading' || s.type === 'title') ? s.text.match(NUM_PREFIX) : null;
    const body = m ? m[2] : s.text;
    let ko = await local.translate(body, 'en', 'ko');
    if (m) ko = m[1] + ko;
    const why = local.suspicious(s.text, ko);
    translations.push({ id: s.id, ko, uncertain: !!why, note: why ? `로컬 자동 번역 품질 의심: ${why}` : '' });
  }
  return { translations, new_terms: [] };
}

async function localAlign(input: { direction: 'source_to_korean' | 'korean_to_source'; source: string; korean: string; selected: string }): Promise<AlignOut> {
  const toKo = input.direction === 'source_to_korean';
  const other = toKo ? input.korean : input.source;
  const sel = input.selected.trim();
  // 1) verbatim tokens (numbers, symbols, variables, citations) appear unchanged on both sides
  if (sel && other.includes(sel)) return { match: sel, occurrence: 1, confidence: 'high' };
  // 2) translate the phrase alone and look for the most similar span in the other sentence
  const phrase = await local.translate(sel, toKo ? 'en' : 'ko', toKo ? 'ko' : 'en');
  const [s, e, score] = local.bestWindow(other, phrase, !toKo);
  if (score < 0.5 || e <= s) return { match: '', occurrence: 1, confidence: 'none' };
  const match = other.slice(s, e);
  let occ = 0, i = -1; do { i = other.indexOf(match, i + 1); occ++; } while (i >= 0 && i < s);
  // a statistical match from a small local model is never presented as exact
  return { match, occurrence: occ, confidence: 'low' };
}

// ---------------- mock (tests only; visibly labelled) ----------------
function mockTranslate(sentences: TransIn[]): TransOut {
  return {
    translations: sentences.map((s) => ({ id: s.id, ko: `〔모의 번역·테스트용〕 ${s.text}`, uncertain: false, note: '' })),
    new_terms: [],
  };
}
function mockSummary(input: SumIn): SumOut {
  const s = input.sentences[0];
  const num = s?.text.match(/\d+(\.\d+)?/);
  return {
    items: s ? [{ category: 'result', text: `〔모의 요약·테스트용〕 ${s.text.slice(0, 80)}`, kind: 'author_claim', evidence: [s.id], numbers: num ? [{ value: num[0], unit: '', condition: '원문에 명시되지 않음', sid: s.id }] : [], calculations: [] }] : [],
    missing: ['purpose', 'method', 'condition', 'limitation'],
  };
}
