import { getCachedModels, getSettings, saveCachedModels, updateSettings } from '../shared/storage.js';
import type { ErrorResponse, ModelInfo, PopupStateResponse, PortClientMessage, PortServerMessage, RuntimeRequest, TabTranslationStatus } from '../shared/types.js';
import { getAuthStatus, logout, startOAuthLogin } from './auth.js';
import { chunkItemsProgressive, hasAllPlaceholders, IncrementalXmlParser, runWithConcurrency, type BatchTranslateItem, type BatchTranslateResult } from './batcher.js';
import { computeCacheKey, getCachedTranslations, putCachedTranslations } from './cache.js';
import { DirectOpenAiTransport, OpenAiApiError, pickDefaultModel } from './openai.js';

const transport = new DirectOpenAiTransport();
const tabStatuses = new Map<number, TabTranslationStatus>();
const lastBadgeState = new Map<number, TabTranslationStatus['state']>();
const lastNotifyAt = new Map<number, number>();
const IDLE: TabTranslationStatus = { state: 'idle', translatedCount: 0, totalCount: 0 };
let lastError: string | undefined;

function setStatus(tabId: number | undefined, status: TabTranslationStatus, force = false): void {
  if (tabId === undefined) return;
  const prevState = lastBadgeState.get(tabId);
  const stateChanged = prevState !== status.state;
  tabStatuses.set(tabId, status);

  const now = Date.now();
  if (force || stateChanged || now - (lastNotifyAt.get(tabId) ?? 0) >= 120) {
    lastNotifyAt.set(tabId, now);
    chrome.runtime.sendMessage({ type: 'TAB_STATUS_UPDATED', tabId, status }).catch(() => {});
  }
  if (stateChanged) {
    lastBadgeState.set(tabId, status.state);
    const [color, text] = status.state === 'translating' ? ['#2563EB', '•'] : status.state === 'translated' ? ['#10B981', '•'] : ['', ''];
    void chrome.action.setBadgeText({ tabId, text }).catch(() => {});
    if (color) void chrome.action.setBadgeBackgroundColor({ tabId, color }).catch(() => {});
  }
}

async function reconcileDefaultModel(models: ModelInfo[]) {
  const s = await getSettings();
  if (models.length && (!s.model || !models.some((m) => m.id === s.model))) {
    const def = pickDefaultModel(models);
    if (def) return updateSettings({ model: def });
  }
  return s;
}

async function ensureModels(force = false): Promise<ModelInfo[]> {
  if (!force) { const c = await getCachedModels(); if (c?.length) { await reconcileDefaultModel(c); return c; } }
  const models = await transport.listModels();
  if (models.length) {
    await saveCachedModels(models);
    await reconcileDefaultModel(models);
  }
  return models;
}

const toErr = (e: unknown): ErrorResponse =>
  e instanceof OpenAiApiError
    ? { ok: false, error: e.message, code: e.code, retryAfterMs: e.retryAfterMs }
    : { ok: false, error: e instanceof Error ? e.message : String(e) };

async function withRetry<T>(fn: () => Promise<T>, signal: AbortSignal, max = 2, onRateLimit?: () => void): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      if (signal.aborted || !(e instanceof OpenAiApiError) || e.status !== 429 || i >= max) throw e;
      onRateLimit?.();
      await new Promise<void>((res, rej) => {
        const onAbort = () => { clearTimeout(id); rej(new DOMException('Aborted', 'AbortError')); };
        const id = setTimeout(() => { signal.removeEventListener('abort', onAbort); res(); }, e.retryAfterMs ?? Math.min(8000, 1500 * 2 ** i));
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'translate-stream') return;
  const tabId = port.sender?.tab?.id;
  const ac = new AbortController();
  let closed = false;
  const post = (m: PortServerMessage) => { if (!closed) try { port.postMessage(m); } catch { closed = true; } };

  port.onDisconnect.addListener(() => { closed = true; ac.abort(); });
  port.onMessage.addListener(async (msg: PortClientMessage) => {
    if (msg.type === 'CANCEL') { ac.abort(); setStatus(tabId, IDLE, true); return; }
    if (msg.type !== 'START_TRANSLATION') return;

    const total = msg.items.length;
    let done = 0;
    try {
      if (!(await getAuthStatus()).loggedIn) throw new Error('请先点击插件图标使用 ChatGPT Pro 登录');
      const s = await getSettings();
      const model = s.model || pickDefaultModel(await ensureModels(false));
      if (!model) throw new Error('未找到可用的 GPT 模型，请打开弹窗刷新模型列表');
      setStatus(tabId, { state: 'translating', translatedCount: 0, totalCount: total }, true);

      const keyById = new Map<string, string>();
      const keys = await Promise.all(msg.items.map(async (it) => { const k = await computeCacheKey(model, s.targetLang, it.text); keyById.set(it.id, k); return k; }));
      const cachedMap = await getCachedTranslations(Array.from(new Set(keys)));

      const hits: BatchTranslateResult[] = [];
      const uniqueMisses: BatchTranslateItem[] = [];
      const missIdsByKey = new Map<string, string[]>();
      for (const it of msg.items) {
        const key = keyById.get(it.id)!;
        const hit = cachedMap.get(key);
        if (hit && hasAllPlaceholders(hit, it.placeholderIds)) {
          hits.push({ id: it.id, translatedText: hit, cached: true });
        } else {
          const dupIds = missIdsByKey.get(key);
          if (dupIds) {
            dupIds.push(it.id);
          } else {
            missIdsByKey.set(key, [it.id]);
            uniqueMisses.push(it);
          }
        }
      }
      if (hits.length && !ac.signal.aborted) {
        done += hits.length;
        post({ type: 'BATCH_RESULTS', targetLang: s.targetLang, results: hits, translatedCount: done, totalCount: total });
        setStatus(tabId, { state: 'translating', translatedCount: done, totalCount: total });
      }

      const emitStreamed = (items: BatchTranslateResult[]) => {
        if (!items.length || ac.signal.aborted) return;
        const expanded: BatchTranslateResult[] = [];
        const toCache: Array<{ key: string; translatedText: string }> = [];
        for (const r of items) {
          const key = keyById.get(r.id)!;
          toCache.push({ key, translatedText: r.translatedText });
          const targetIds = missIdsByKey.get(key) ?? [r.id];
          for (const id of targetIds) expanded.push({ id, translatedText: r.translatedText });
        }
        done += expanded.length;
        post({ type: 'BATCH_RESULTS', targetLang: s.targetLang, results: expanded, translatedCount: done, totalCount: total });
        void putCachedTranslations(toCache);
        setStatus(tabId, { state: 'translating', translatedCount: done, totalCount: total });
      };

      let fatal: unknown = null;
      let concurrencyLimit = 6;
      const onRateLimit = () => { concurrencyLimit = Math.max(2, Math.floor(concurrencyLimit / 2)); };

      await runWithConcurrency(
        chunkItemsProgressive(uniqueMisses),
        concurrencyLimit,
        async (batch) => {
          if (ac.signal.aborted || fatal) return;
          try {
            if (batch.length === 1) {
              const r = await withRetry(
                () => transport.translateText({ text: batch[0].text, targetLang: s.targetLang, model, signal: ac.signal }),
                ac.signal,
                2,
                onRateLimit
              );
              emitStreamed([{ id: batch[0].id, translatedText: r.translatedText }]);
              return;
            }

            const parser = new IncrementalXmlParser(batch);
            const xml = await withRetry(
              () => transport.translateBatchXml({
                items: batch,
                targetLang: s.targetLang,
                model,
                signal: ac.signal,
                onText: (acc) => emitStreamed(parser.feed(acc)),
              }),
              ac.signal,
              2,
              onRateLimit
            );
            const { matched: remaining, missing } = parser.finish(xml);
            emitStreamed(remaining);

            if (missing.length && !ac.signal.aborted) {
              await Promise.all(
                missing.map(async (m) => {
                  if (ac.signal.aborted) return;
                  try {
                    const r = await withRetry(
                      () => transport.translateText({ text: m.text, targetLang: s.targetLang, model, signal: ac.signal }),
                      ac.signal,
                      1,
                      onRateLimit
                    );
                    emitStreamed([{ id: m.id, translatedText: r.translatedText }]);
                  } catch {}
                })
              );
            }
          } catch (e) { if (!ac.signal.aborted && !fatal) fatal = e; }
        },
        () => !ac.signal.aborted && !fatal,
        () => concurrencyLimit
      );

      if (ac.signal.aborted) return;
      if (fatal) throw fatal;
      post({ type: 'DONE', translatedCount: done, totalCount: total });
      setStatus(tabId, { state: 'translated', translatedCount: done, totalCount: total }, true);
    } catch (e) {
      if (ac.signal.aborted) return;
      const err = toErr(e);
      lastError = err.error;
      post({ type: 'ERROR', error: err.error, retryAfterMs: err.retryAfterMs });
      setStatus(tabId, { state: 'error', translatedCount: done, totalCount: total, errorMessage: err.error, retryAfterMs: err.retryAfterMs }, true);
    }
  });
});

chrome.runtime.onInstalled.addListener(() => chrome.contextMenus.removeAll(() => chrome.contextMenus.create({ id: 'et-toggle', title: 'EasyTranslator · 双语翻译 / 恢复原文', contexts: ['page'] })));
chrome.tabs.onRemoved.addListener((id) => { tabStatuses.delete(id); lastBadgeState.delete(id); lastNotifyAt.delete(id); });
chrome.tabs.onUpdated.addListener((id, info) => { if (info.status === 'loading') { tabStatuses.delete(id); lastBadgeState.delete(id); lastNotifyAt.delete(id); chrome.action.setBadgeText({ tabId: id, text: '' }).catch(() => {}); } });

const toggleTab = async (tabId: number) => {
  try { await chrome.tabs.sendMessage(tabId, { type: 'CONTENT_TOGGLE_TRANSLATE' }); }
  catch { throw new Error('当前页面不支持注入翻译（如浏览器内置页或扩展商店页）'); }
};

chrome.contextMenus.onClicked.addListener((i, t) => { if (i.menuItemId === 'et-toggle' && t?.id !== undefined) void toggleTab(t.id).catch(() => {}); });
chrome.commands.onCommand.addListener(async (cmd) => {
  if (cmd !== 'toggle-translate') return;
  const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (t?.id !== undefined) void toggleTab(t.id).catch(() => {});
});

async function queryStatus(tabId?: number): Promise<TabTranslationStatus> {
  if (tabId === undefined) return IDLE;
  const cur = tabStatuses.get(tabId);
  if (cur && cur.state !== 'idle') return cur;
  try {
    const res = (await chrome.tabs.sendMessage(tabId, { type: 'CONTENT_GET_STATUS' })) as TabTranslationStatus | undefined;
    if (res?.state) { tabStatuses.set(tabId, res); return res; }
  } catch {}
  return IDLE;
}

async function handle(req: RuntimeRequest, senderTabId?: number): Promise<PopupStateResponse | ErrorResponse | { ok: true; models?: ModelInfo[]; settings?: unknown }> {
  try {
    if (req.type === 'GET_POPUP_STATE') {
      const auth = await getAuthStatus();
      let models = (await getCachedModels()) ?? [];
      if (auth.loggedIn && !models.length) { try { models = await ensureModels(false); } catch (e) { lastError = toErr(e).error; } }
      const settings = await reconcileDefaultModel(models);
      const tabStatus = await queryStatus(req.tabId ?? senderTabId);
      return { ok: true, auth, settings, models, tabStatus, lastError: tabStatus.errorMessage ?? lastError };
    }
    if (req.type === 'AUTH_LOGIN') {
      lastError = undefined;
      const auth = await startOAuthLogin();
      let models: ModelInfo[] = [];
      try { models = await ensureModels(true); } catch (e) { lastError = toErr(e).error; }
      return { ok: true, auth, settings: await getSettings(), models, tabStatus: IDLE, lastError };
    }
    if (req.type === 'AUTH_LOGOUT') { lastError = undefined; await logout(); return { ok: true, auth: { loggedIn: false }, settings: await getSettings(), models: [], tabStatus: IDLE }; }
    if (req.type === 'FETCH_MODELS') { lastError = undefined; return { ok: true, models: await ensureModels(Boolean(req.force)), settings: await getSettings() }; }
    if (req.type === 'UPDATE_SETTINGS') return { ok: true, settings: await updateSettings(req.patch) };
    if (req.type === 'TOGGLE_PAGE_TRANSLATE') {
      lastError = undefined;
      const id = req.tabId ?? senderTabId;
      if (id === undefined) throw new Error('未找到当前活动标签页');
      await toggleTab(id);
      return { ok: true };
    }
    if (req.type === 'REPORT_TAB_STATUS') { setStatus(senderTabId, req.status, true); return { ok: true }; }
    return { ok: false, error: '未知请求' };
  } catch (e) { const err = toErr(e); lastError = err.error; return err; }
}

chrome.runtime.onMessage.addListener((msg: RuntimeRequest, sender, sendResponse) => { void handle(msg, sender.tab?.id).then(sendResponse); return true; });
