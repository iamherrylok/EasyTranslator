export interface BatchTranslateItem {
  id: string;
  text: string;
  placeholderIds: number[];
}

export interface BatchTranslateResult {
  id: string;
  translatedText: string;
  cached?: boolean;
}

const CLOSE_P_RE = /<\/p>/gi;
const ESCAPED_CLOSE_P_RE = /&lt;\/p&gt;/gi;
const XML_P_RE = /<p\s+id=["']?(\d+)["']?\s*>([\s\S]*?)<\/p>/gi;

export function chunkItemsIntoBatches(
  items: BatchTranslateItem[],
  maxItems = 8,
  maxChars = 1600
): BatchTranslateItem[][] {
  const batches: BatchTranslateItem[][] = [];
  let cur: BatchTranslateItem[] = [];
  let chars = 0;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (cur.length > 0 && (cur.length >= maxItems || chars + it.text.length > maxChars)) {
      batches.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(it);
    chars += it.text.length;
  }
  if (cur.length > 0) batches.push(cur);
  return batches;
}

/**
 * Progressive batching: first 2 batches stay compact (5 items / 900 chars) for
 * fast first-screen parallel fan-out; remaining batches grow (12 items / 2400 chars)
 * to minimize HTTP round-trips while streaming paragraphs live as each </p> arrives.
 */
export function chunkItemsProgressive(
  items: BatchTranslateItem[],
  fastBatches = 2,
  fastMaxItems = 5,
  fastMaxChars = 900,
  bulkMaxItems = 12,
  bulkMaxChars = 2400
): BatchTranslateItem[][] {
  const batches: BatchTranslateItem[][] = [];
  let cur: BatchTranslateItem[] = [];
  let chars = 0;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const isFast = batches.length < fastBatches;
    const maxItems = isFast ? fastMaxItems : bulkMaxItems;
    const maxChars = isFast ? fastMaxChars : bulkMaxChars;
    if (cur.length > 0 && (cur.length >= maxItems || chars + it.text.length > maxChars)) {
      batches.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(it);
    chars += it.text.length;
  }
  if (cur.length > 0) batches.push(cur);
  return batches;
}

export function buildBatchXmlInput(items: BatchTranslateItem[]): string {
  const out = new Array<string>(items.length);
  for (let i = 0; i < items.length; i++) {
    const t = items[i].text;
    out[i] = `<p id="${i}">${t.includes('</') ? t.replace(CLOSE_P_RE, '&lt;/p&gt;') : t}</p>`;
  }
  return out.join('\n');
}

export function hasAllPlaceholders(text: string, placeholderIds: number[]): boolean {
  for (let i = 0; i < placeholderIds.length; i++) {
    const pid = placeholderIds[i];
    if (!text.includes(`<et${pid}></et${pid}>`)) return false;
  }
  return true;
}

export function parseBatchXmlResponse(
  rawOutput: string,
  items: BatchTranslateItem[]
): { matched: BatchTranslateResult[]; missing: BatchTranslateItem[] } {
  const byIdx = new Map<number, string>();
  XML_P_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = XML_P_RE.exec(rawOutput)) !== null) {
    const raw = m[2];
    const body = (raw.includes('&lt;') ? raw.replace(ESCAPED_CLOSE_P_RE, '</p>') : raw).trim();
    if (body) byIdx.set(Number(m[1]), body);
  }

  const matched: BatchTranslateResult[] = [];
  const missing: BatchTranslateItem[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const tr = byIdx.get(i);
    if (tr && hasAllPlaceholders(tr, it.placeholderIds)) matched.push({ id: it.id, translatedText: tr });
    else missing.push(it);
  }
  return { matched, missing };
}

/**
 * Incremental streaming XML parser: emits each <p id="N">...</p> the instant
 * its closing tag arrives over SSE instead of waiting for the entire batch.
 */
export class IncrementalXmlParser {
  private cursor = 0;
  private emitted = new Set<number>();

  constructor(private readonly items: BatchTranslateItem[]) {}

  feed(fullText: string): BatchTranslateResult[] {
    // Zero-allocation fast path: skip regex if no closing </p> exists past cursor
    if (fullText.indexOf('</p>', this.cursor) === -1 && fullText.indexOf('</P>', this.cursor) === -1) return [];

    const out: BatchTranslateResult[] = [];
    XML_P_RE.lastIndex = this.cursor;
    let m: RegExpExecArray | null;
    while ((m = XML_P_RE.exec(fullText)) !== null) {
      this.cursor = XML_P_RE.lastIndex;
      const idx = Number(m[1]);
      if (this.emitted.has(idx) || idx < 0 || idx >= this.items.length) continue;
      const raw = m[2];
      const body = (raw.includes('&lt;') ? raw.replace(ESCAPED_CLOSE_P_RE, '</p>') : raw).trim();
      const it = this.items[idx];
      if (body && hasAllPlaceholders(body, it.placeholderIds)) {
        this.emitted.add(idx);
        out.push({ id: it.id, translatedText: body });
      }
    }
    return out;
  }

  /** Final sweep against complete text (handles response.completed fallback). */
  finish(finalText: string): { matched: BatchTranslateResult[]; missing: BatchTranslateItem[] } {
    const matched = this.feed(finalText);
    if (this.emitted.size < this.items.length && this.cursor > 0) {
      // Fallback scan from 0 in case response.completed text differs from deltas
      const prevCursor = this.cursor;
      this.cursor = 0;
      const extra = this.feed(finalText);
      if (extra.length) matched.push(...extra);
      this.cursor = Math.max(this.cursor, prevCursor);
    }
    const missing: BatchTranslateItem[] = [];
    for (let i = 0; i < this.items.length; i++) {
      if (!this.emitted.has(i)) missing.push(this.items[i]);
    }
    return { matched, missing };
  }
}

export async function runWithConcurrency<T>(
  tasks: T[],
  concurrency: number,
  worker: (task: T) => Promise<void>,
  shouldContinue: () => boolean = () => true,
  getLimit?: () => number
): Promise<void> {
  let next = 0;
  let active = 0;
  const maxWorkers = Math.max(1, Math.min(concurrency, tasks.length));
  await Promise.all(
    Array.from({ length: maxWorkers }, async (_, slot) => {
      while (shouldContinue() && next < tasks.length) {
        if (getLimit && slot >= getLimit()) {
          // Adaptive throttle: excess workers exit cleanly when rate-limited
          break;
        }
        const task = tasks[next++];
        active++;
        try { await worker(task); } finally { active--; }
      }
    })
  );
  void active;
}
