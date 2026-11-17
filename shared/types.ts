// Shared data model between server and client.
// Coordinates: PDF points at scale 1, origin top-left of the page (pdf.js viewport space).

export type BlockType =
  | 'title' | 'authors' | 'abstract' | 'heading' | 'paragraph' | 'equation'
  | 'table' | 'caption' | 'reference' | 'footnote' | 'other';

export interface Rect { page: number; x: number; y: number; w: number; h: number }

/** One text run from the PDF (or one OCR word). Stored per page, loaded lazily by the client. */
export interface TextItem {
  id: string;        // p{page}i{n}
  x: number; y: number; w: number; h: number;
  str: string;
  fs: number;        // font size (pt)
  conf?: number;     // OCR confidence 0..100 (scanned pages only)
}

/** Mapping of a contiguous sentence-text range onto a sub-range of one item string. */
export interface Seg { item: string; page: number; s: number; e: number; ts: number }

export interface Sentence {
  id: string;        // s{n}
  block: string;     // block id
  text: string;      // source text (reading-order restored, de-hyphenated)
  segs: Seg[];
  boxes: Rect[];     // line boxes (PDF coords) for sync & navigation
  uncertain?: boolean; // OCR low confidence inside this sentence
  order: number;     // global reading order index
}

export interface Block {
  id: string;
  type: BlockType;
  level?: number;    // heading level (1..4)
  page: number;      // first page (1-based)
  pages: number[];
  section: string | null; // outline node id
  sids: string[];
  translatable: boolean;
  merged?: 'page' | 'column'; // paragraph continued across page/column
}

export interface OutlineNode {
  id: string;
  title: string;
  level: number;
  block: string | null;   // anchor block id
  page: number;
  source: 'bookmark' | 'heading';
  children: OutlineNode[];
}

export interface PageInfo {
  n: number;           // PDF page index (1-based)
  w: number; h: number;
  label: string | null;   // PDF page label (/PageLabels)
  printed: string | null; // page number printed on the page (detected from header/footer)
  scanned: boolean;
  ocrConf?: number;       // mean OCR confidence
  columns: 1 | 2;
}

export interface DocStructure {
  pages: PageInfo[];
  blocks: Block[];
  sentences: Sentence[];
  outline: OutlineNode[];
  kind: 'text' | 'scanned' | 'mixed';
  notes: string[];       // processing notes / limitations detected
}

export type DocStatus =
  | 'uploaded' | 'parsing' | 'ocr' | 'ready' | 'failed' | 'password_required';

export interface DocMeta {
  id: string;
  title: string;
  filename: string;
  size: number;
  pages: number;
  status: DocStatus;
  progress: string | null;
  error: string | null;
  kind: string | null;
  createdAt: number;
  updatedAt: number;
  locked: boolean;
  claimed?: boolean;   // reserved for the Claude Code skill
  trans: { total: number; done: number; failed: number; running: number };
}

export type ChunkStatus = 'pending' | 'running' | 'done' | 'failed';

export interface ChunkInfo {
  id: string; order: number; section: string | null; title: string;
  sids: string[]; status: ChunkStatus; error: string | null; attempts: number;
}

export interface Translation {
  sid: string;
  text: string;
  version: number;
  flags: string[];     // e.g. 'number_mismatch:18%', 'ocr_uncertain', 'model_uncertain'
  note: string | null; // translator note (difficulties)
  rev: number;
  engine?: string | null; // which engine produced it
}

export interface GlossaryEntry { term: string; ko: string }

/** Structure review result (Claude Code skill): a corrected rendering of a block or a sentence. */
export interface Fix {
  target: 'block' | 'sentence';
  id: string;
  kind: 'equation' | 'table' | 'ocr' | 'order' | 'other';
  text: string;          // corrected reading (LaTeX for equations, Markdown table for tables, text otherwise)
  note: string | null;
}

export interface TranslationsPayload {
  rev: number;
  configured: boolean;
  mock: boolean;
  engine: 'anthropic' | 'local' | 'mock';
  claimed: boolean;      // reserved for the Claude Code skill (background engine paused for this doc)
  translations: Translation[];
  chunks: ChunkInfo[];
  glossary: GlossaryEntry[];
  fixes: Fix[];
}

export type Precision = 'phrase' | 'sentence' | 'expanded' | 'needs_review';

/** Character range inside one sentence (source text or its Korean translation). */
export interface Range { sid: string; start: number; end: number; q?: string; whole?: boolean }

export interface Annotation {
  id: string;              // client-generated uuid
  color: string;           // 'yellow' | 'green' | 'blue' | 'pink'
  style: 'highlight' | 'underline';
  origin: 'source' | 'target';
  src: Range[];
  tgt: Range[];
  srcQuote: string;
  tgtQuote: string;
  tgtVersions: Record<string, number>;
  precision: Precision;
  reason: string | null;   // why expanded / needs review
  note: string;
  rects: Rect[];           // source PDF rects at creation (PDF pt)
  deleted: boolean;
  createdAt: number;
  updatedAt: number;
  rev?: number;
}

export type SummaryCategory = 'purpose' | 'method' | 'condition' | 'result' | 'limitation';

export interface SummaryItem {
  category: SummaryCategory;
  text: string;                 // Korean
  kind: 'author_claim' | 'interpretation';
  evidence: string[];           // sentence ids
  numbers: { value: string; unit: string; condition: string; sid: string; verified: boolean }[];
  calculation: { formula: string; inputs: { value: string; sid: string; verified: boolean }[]; result: string } | null;
  warnings: string[];
}

export interface SectionSummary {
  node: string;                 // outline node id or '__overall__'
  status: 'pending' | 'running' | 'done' | 'failed';
  error: string | null;
  items: SummaryItem[];
  missing: SummaryCategory[];   // categories not stated in the source
  engine?: 'llm' | 'extractive' | 'claude-code'; // extractive = author sentences selected by rules (no model)
  keyPoints?: { text: string; evidence: string[] }[]; // overall summary: the paper's main points
  keyNumbers?: { label: string; value: string; unit: string; condition: string; sid: string; verified: boolean }[];
  updatedAt: number;
}

export interface ReadingState {
  sid: string | null;
  updatedAt: number;
}
