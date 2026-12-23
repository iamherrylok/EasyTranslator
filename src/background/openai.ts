import { getReasoningFloors, saveReasoningFloor } from '../shared/storage.js';
import { LANGUAGE_LABELS, type ModelInfo, type ReasoningEffort, type TargetLanguage, type TranslationTransport } from '../shared/types.js';
import { getValidAccessToken } from './auth.js';
import { buildBatchXmlInput, type BatchTranslateItem } from './batcher.js';

const API_BASE = 'https://api.openai.com/v1';

export class OpenAiApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
    public retryAfterMs?: number,
    public param?: string
  ) {
    super(message);
    this.name = 'OpenAiApiError';
  }
}

interface RawModelEntry {
  slug?: string;
  id?: string;
  display_name?: string;
  title?: string;
  visibility?: string;
  supported_reasoning_levels?: Array<string | { effort?: string }>;
}

interface RawModels {
  models?: RawModelEntry[];
  data?: Array<{ id?: string }>;
}

function resolveMinEffort(levels?: RawModelEntry['supported_reasoning_levels']): ReasoningEffort | undefined {
  if (!Array.isArray(levels)) return undefined;
  if (levels.length === 0) return null;
  const set = new Set(
    levels
      .map((l) => (typeof l === 'string' ? l : l?.effort ?? '').trim().toLowerCase())
      .filter(Boolean)
  );
  for (const cand of ['none', 'minimal', 'low'] as const) {
    if (set.has(cand)) return cand;
  }
  return null;
}

export function extractModelsFromPayload(payload: RawModels): ModelInfo[] {
  const seen = new Set<string>(), out: ModelInfo[] = [];
  if (Array.isArray(payload.models) && payload.models.length) {
    const vis = payload.models.filter((m) => !m.visibility || m.visibility === 'list');
    for (const m of vis.length ? vis : payload.models) {
      const id = (m.slug || m.id || '').trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        const minReasoningEffort = resolveMinEffort(m.supported_reasoning_levels);
        if (minReasoningEffort !== undefined) recordFloor(id, minReasoningEffort);
        out.push({
          id,
          name: (m.display_name || m.title || id).trim(),
          ...(minReasoningEffort !== undefined ? { minReasoningEffort } : {}),
        });
      }
    }
    return out;
  }
  for (const m of payload.data ?? []) {
    const id = (m.id || '').trim();
    if (id && !seen.has(id) && /^(gpt|o[1-9]|chatgpt)/i.test(id)) { seen.add(id); out.push({ id, name: id }); }
  }
  return out;
}

export function pickDefaultModel(models: ModelInfo[]): string {
  for (const pat of [/^gpt-6[-_ ]luna$/i, /^gpt-6(?:\.\d+)?[-_ ]luna/i, /luna/i, /terra/i, /mini/i, /nano/i, /flash/i, /instant/i, /sol/i, /^gpt-/i]) {
    const m = models.find((x) => pat.test(x.id) || pat.test(x.name));
    if (m) return m.id;
  }
  return models[0]?.id ?? '';
}

export interface SseParseState { buffer: string; accumulatedText: string; completedText: string | null; error: string | null }
export const createSseParseState = (): SseParseState => ({ buffer: '', accumulatedText: '', completedText: null, error: null });

export function feedSseChunk(state: SseParseState, chunk: string): void {
  state.buffer += chunk.includes('\r') ? chunk.replace(/\r\n/g, '\n') : chunk;
  const buf = state.buffer;
  let pos = 0, sep: number;
  while ((sep = buf.indexOf('\n\n', pos)) !== -1) {
    const block = buf.slice(pos, sep);
    pos = sep + 2;
    const di = block.indexOf('data:');
    if (di === -1) continue;
    const nl = block.indexOf('\n', di);
    const dataStr = nl === -1
      ? block.slice(di + 5).trim()
      : block.slice(di).split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n').trim();
    if (!dataStr || dataStr === '[DONE]') continue;
    if (!dataStr.includes('output_text') && !dataStr.includes('response.completed') && !dataStr.includes('error') && !dataStr.includes('failed')) continue;

    let p: Record<string, unknown>;
    try { p = JSON.parse(dataStr) as Record<string, unknown>; } catch { continue; }
    const type = typeof p.type === 'string' ? p.type : '';
    if (type === 'response.output_text.delta' && typeof p.delta === 'string') state.accumulatedText += p.delta;
    else if (type === 'response.output_text.done' && typeof p.text === 'string' && !state.accumulatedText) state.accumulatedText = p.text;
    else if (type === 'response.completed') {
      const r = p.response as Record<string, unknown> | undefined;
      if (typeof r?.output_text === 'string' && r.output_text) state.completedText = r.output_text;
      else if (Array.isArray(r?.output)) {
        let joined = '';
        for (const it of r.output as Array<{ content?: Array<{ type?: string; text?: string }> }>) {
          for (const part of it.content ?? []) if (part.type === 'output_text' && typeof part.text === 'string') joined += part.text;
        }
        if (joined) state.completedText = joined;
      }
    } else if (type === 'error' || type === 'response.failed') {
      const e = (p.error ?? (p.response as Record<string, unknown> | undefined)?.error) as Record<string, unknown> | undefined;
      state.error = (typeof e?.message === 'string' && e.message) || (typeof p.message === 'string' && p.message) || 'OpenAI Responses 流式返回错误';
    }
  }
  if (pos > 0) state.buffer = buf.slice(pos);
}

async function parseApiError(resp: Response): Promise<OpenAiApiError> {
  const retry = resp.headers.get('retry-after');
  const retryMs = retry && !Number.isNaN(Number(retry)) ? Number(retry) * 1000 : undefined;
  const text = await resp.text().catch(() => '');
  let msg = `OpenAI 请求失败 (HTTP ${resp.status})`, code: string | undefined, param: string | undefined;
  try {
    const j = JSON.parse(text) as { error?: { message?: string; code?: string; param?: string } };
    if (j.error?.message) msg = j.error.message;
    if (j.error?.code) code = j.error.code;
    if (j.error?.param) param = j.error.param;
  } catch { if (text) msg = `${msg}: ${text.slice(0, 180)}`; }
  return new OpenAiApiError(msg, resp.status, code, retryMs, param);
}

async function authedFetch(url: string, init: (t: string) => RequestInit): Promise<Response> {
  let r = await fetch(url, init(await getValidAccessToken(false)));
  if (r.status === 401) r = await fetch(url, init(await getValidAccessToken(true)));
  return r;
}

export type { ReasoningEffort };
const REASONING_LADDER: readonly ReasoningEffort[] = ['none', 'minimal', 'low', null];
const modelReasoningFloor = new Map<string, ReasoningEffort>();
let floorsLoadedPromise: Promise<void> | null = null;

/** Smart initial reasoning effort per model family to avoid wasted HTTP 400 probes. */
export function defaultReasoningEffort(model: string): ReasoningEffort {
  const id = model.trim().toLowerCase();
  // Non-reasoning models reject `reasoning` outright
  if (/^(?:gpt-(?:3\.5|4(?:\.\d)?(?:$|[-_])|4o)|chatgpt-4o)/.test(id)) return null;
  // o1/o3/o4 series floor at 'low'
  if (/^o[1-9]/.test(id)) return 'low';
  // Original GPT-5 / GPT-5-mini / GPT-5-nano floor at 'minimal' (GPT-5.1+ supports 'none')
  if (/^gpt-5(?:$|-(?!\d))/.test(id)) return 'minimal';
  return 'none';
}

async function ensureFloorsLoaded(): Promise<void> {
  if (!floorsLoadedPromise) {
    floorsLoadedPromise = getReasoningFloors()
      .then((saved) => {
        for (const [m, v] of Object.entries(saved)) {
          if (!modelReasoningFloor.has(m) && (v === null || v === 'none' || v === 'minimal' || v === 'low')) {
            modelReasoningFloor.set(m, v);
          }
        }
      })
      .catch(() => {});
  }
  await floorsLoadedPromise;
}

function recordFloor(model: string, effort: ReasoningEffort): void {
  if (modelReasoningFloor.get(model) === effort) return;
  modelReasoningFloor.set(model, effort);
  void saveReasoningFloor(model, effort).catch(() => {});
}

export function buildResponsesBody(
  model: string,
  system: string,
  user: string,
  effort: ReasoningEffort = modelReasoningFloor.has(model) ? modelReasoningFloor.get(model)! : defaultReasoningEffort(model)
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    input: [{ role: 'system', content: system }, { role: 'user', content: user }],
    store: false,
    stream: true,
  };
  if (effort !== null) body.reasoning = { effort };
  return body;
}

export function isReasoningParamError(err: OpenAiApiError): boolean {
  if (err.status !== 400) return false;
  return /reasoning|effort|unsupported_parameter|unsupported value.*['"](?:none|minimal|low)['"]/i.test(
    `${err.param ?? ''} ${err.code ?? ''} ${err.message}`
  );
}

/** Pick next reasoning effort directly from 400 message to avoid multi-step probing. */
export function nextReasoningEffort(current: ReasoningEffort, err: OpenAiApiError): ReasoningEffort | undefined {
  if (!isReasoningParamError(err) || current === null) return undefined;
  const msg = `${err.code ?? ''} ${err.message}`;
  // Whole `reasoning` parameter rejected -> omit immediately
  if (/unsupported_parameter|unsupported parameter.*reasoning|unknown parameter.*reasoning|not support.*['"]reasoning['"]/i.test(msg)) {
    return null;
  }
  const curIdx = REASONING_LADDER.indexOf(current);
  // Jump directly if the error names supported effort values
  if (/supported values/i.test(msg)) {
    for (let i = curIdx + 1; i < REASONING_LADDER.length; i++) {
      const cand = REASONING_LADDER[i];
      if (cand === null || new RegExp(`['"]${cand}['"]`, 'i').test(msg)) return cand;
    }
    return null;
  }
  return curIdx + 1 < REASONING_LADDER.length ? REASONING_LADDER[curIdx + 1] : undefined;
}

export class DirectOpenAiTransport implements TranslationTransport {
  async listModels(): Promise<ModelInfo[]> {
    const resp = await authedFetch(`${API_BASE}/models`, (t) => ({ method: 'GET', headers: { Authorization: `Bearer ${t}`, Accept: 'application/json' } }));
    if (!resp.ok) throw await parseApiError(resp);
    return extractModelsFromPayload((await resp.json()) as RawModels);
  }

  private async streamResponses(
    model: string,
    system: string,
    user: string,
    signal?: AbortSignal,
    onText?: (accumulatedText: string) => void
  ): Promise<string> {
    await ensureFloorsLoaded();
    let effort: ReasoningEffort = modelReasoningFloor.has(model)
      ? modelReasoningFloor.get(model)!
      : defaultReasoningEffort(model);
    let resp: Response | null = null;

    for (;;) {
      const payload = JSON.stringify(buildResponsesBody(model, system, user, effort));
      const cur = await authedFetch(`${API_BASE}/responses`, (t) => ({
        method: 'POST',
        headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: payload,
        signal,
      }));
      if (cur.ok) {
        recordFloor(model, effort);
        resp = cur;
        break;
      }
      const err = await parseApiError(cur);
      const next = nextReasoningEffort(effort, err);
      if (next !== undefined) {
        effort = next;
        recordFloor(model, effort);
        continue;
      }
      throw err;
    }

    if (!resp?.body) throw new OpenAiApiError('OpenAI 未返回流式响应体', 502);
    const reader = resp.body.getReader(), dec = new TextDecoder(), st = createSseParseState();
    let emittedLen = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      feedSseChunk(st, dec.decode(value, { stream: true }));
      if (onText && st.accumulatedText.length > emittedLen) {
        emittedLen = st.accumulatedText.length;
        onText(st.accumulatedText);
      }
    }
    feedSseChunk(st, dec.decode() + '\n\n');
    if (st.error) throw new OpenAiApiError(st.error, 502);
    const out = (st.completedText ?? st.accumulatedText).trim();
    if (!out) throw new OpenAiApiError('模型返回译文为空', 502);
    if (onText) onText(out);
    return out;
  }

  async translateText(req: { text: string; targetLang: TargetLanguage; model: string; signal?: AbortSignal }) {
    const lang = LANGUAGE_LABELS[req.targetLang] || req.targetLang;
    const translatedText = await this.streamResponses(req.model, `Translate into ${lang}. Output ONLY the translation. Keep inline placeholders like <et0></et0> verbatim.`, req.text, req.signal);
    return { translatedText, model: req.model };
  }

  translateBatchXml(req: {
    items: BatchTranslateItem[];
    targetLang: TargetLanguage;
    model: string;
    signal?: AbortSignal;
    onText?: (accumulatedText: string) => void;
  }) {
    const lang = LANGUAGE_LABELS[req.targetLang] || req.targetLang;
    return this.streamResponses(
      req.model,
      `Translate each <p id="N">...</p> into ${lang}. Output ONLY matching <p id="N">...</p> elements with identical IDs and verbatim <et0></et0> placeholders.`,
      buildBatchXmlInput(req.items),
      req.signal,
      req.onText
    );
  }
}
