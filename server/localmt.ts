// Local, API-free machine translation with Meta NLLB-200 (distilled 600M, int8) via transformers.js.
// Runs on the server CPU; no document text leaves the machine. The model (~850 MB) is downloaded once
// from Hugging Face into MODEL_DIR (default ~/.paper-reader/models — a short path, because the ONNX
// runtime cannot open files beyond the Windows 260-character path limit).
import os from 'node:os';
import path from 'node:path';

export const MODEL_ID = 'Xenova/nllb-200-distilled-600M';
export const MODEL_DIR = process.env.MODEL_DIR || path.join(os.homedir(), '.paper-reader', 'models');

type Translator = any;
let loading: Promise<Translator> | null = null;
export let modelState: 'idle' | 'loading' | 'ready' | 'error' = 'idle';
export let modelError: string | null = null;

async function get(): Promise<Translator> {
  if (!loading) {
    modelState = 'loading';
    loading = (async () => {
      const { pipeline, env } = await import('@huggingface/transformers');
      env.cacheDir = MODEL_DIR;
      const tr = await pipeline('translation', MODEL_ID, { dtype: 'q8' });
      modelState = 'ready';
      return tr;
    })().catch((e) => { modelState = 'error'; modelError = String(e?.message ?? e).slice(0, 300); loading = null; throw e; });
  }
  return loading;
}

// one generation at a time (CPU bound); callers queue here
let chain: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const p = chain.then(fn, fn);
  chain = p.catch(() => {});
  return p;
}

const LANG = { en: 'eng_Latn', ko: 'kor_Hang' } as const;

export async function translate(text: string, from: 'en' | 'ko' = 'en', to: 'en' | 'ko' = 'ko'): Promise<string> {
  const tr = await get();
  return serial(async () => {
    const n = tr.tokenizer.encode(text).length;
    // Batched generation in this runtime does not stop at end-of-sentence, so translate one at a
    // time and cap the output length relative to the input.
    const [o] = await tr(text, { src_lang: LANG[from], tgt_lang: LANG[to], max_new_tokens: Math.ceil(n * 1.8) + 8, num_beams: 1, repetition_penalty: 1.1 });
    return String(o?.translation_text ?? '').trim();
  });
}

/** Heuristic quality check for NLLB output (degenerate repetition, wrong script, truncation). */
export function suspicious(src: string, ko: string): string | null {
  if (!ko) return '번역 결과가 비어 있습니다.';
  const hangul = (ko.match(/[가-힣]/g) || []).length;
  const letters = (ko.match(/[A-Za-zÀ-ɏ가-힣]/g) || []).length || 1;
  const srcLatinWords = new Set((src.match(/[A-Za-z]{3,}/g) || []).map((w) => w.toLowerCase()));
  const foreign = (ko.match(/[A-Za-z]{3,}/g) || []).filter((w) => !srcLatinWords.has(w.toLowerCase()));
  if (/[A-Za-z]{3,}/.test(src) && hangul / letters < 0.4) return '한국어가 아닌 출력이 많습니다.';
  if (foreign.length >= 3) return '원문에 없는 외국어 단어가 섞였습니다.';
  const words = ko.split(/\s+/);
  for (let i = 0; i + 3 < words.length; i++) if (words[i] === words[i + 1] && words[i] === words[i + 2] && words[i].length > 1) return '같은 단어가 반복되었습니다.';
  if (ko.length < src.length * 0.2 && src.length > 40) return '번역이 원문보다 지나치게 짧아 일부가 누락됐을 수 있습니다.';
  return null;
}

// ---------- phrase alignment by back/forward translation + fuzzy matching ----------
const bigrams = (s: string) => { const t = s.replace(/\s+/g, ''); const out = new Map<string, number>(); for (let i = 0; i < t.length - 1; i++) { const g = t.slice(i, i + 2); out.set(g, (out.get(g) || 0) + 1); } return out; };
function dice(a: string, b: string) {
  const A = bigrams(a), B = bigrams(b); let inter = 0, na = 0, nb = 0;
  A.forEach((v) => (na += v)); B.forEach((v) => (nb += v));
  A.forEach((v, k) => (inter += Math.min(v, B.get(k) || 0)));
  return na + nb ? (2 * inter) / (na + nb) : 0;
}

/** Best window of `hay` (split on word boundaries) matching `needle`; returns [start, end, score]. */
export function bestWindow(hay: string, needle: string, wordMode: boolean): [number, number, number] {
  const toks: { s: number; e: number }[] = [];
  const re = /\S+/g; let m: RegExpExecArray | null;
  while ((m = re.exec(hay))) toks.push({ s: m.index, e: m.index + m[0].length });
  const target = needle.trim();
  const nWords = Math.max(1, target.split(/\s+/).length);
  let best: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < toks.length; i++) {
    for (let j = i; j < Math.min(toks.length, i + nWords * 3 + 2); j++) {
      const cand = hay.slice(toks[i].s, toks[j].e).replace(/[.,;:]+$/, '');
      const score = wordMode ? wordOverlap(cand, target) : dice(cand, target);
      if (score > best[2] + 1e-9) best = [toks[i].s, toks[i].s + cand.length, score];
    }
  }
  return best;
}
function wordOverlap(a: string, b: string) {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9À-￿\s]/g, ' ').split(/\s+/).filter((w) => w.length > 2).map((w) => w.replace(/(ing|ed|es|s)$/, ''));
  const A = norm(a), B = new Set(norm(b));
  if (!A.length || !B.size) return 0;
  const hit = A.filter((w) => B.has(w)).length;
  return (2 * hit) / (A.length + B.size);
}
