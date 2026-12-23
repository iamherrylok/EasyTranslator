import { getSettings } from '../shared/storage.js';
import { normalizeShortcutEvent, type PortServerMessage, type TabTranslationStatus } from '../shared/types.js';
import { DomClassifier } from './classifier.js';
import { BilingualRenderer } from './renderer.js';
import { walkDocument, type ParagraphCandidate } from './walker.js';

const renderer = new BilingualRenderer();
let shortcut = 'Alt+T', port: chrome.runtime.Port | null = null, seq = 0;
let status: TabTranslationStatus = { state: 'idle', translatedCount: 0, totalCount: 0 };

void getSettings().then((s) => (shortcut = s.shortcut));
chrome.storage.onChanged.addListener((c, area) => {
  const sc = area === 'local' ? (c.et_settings_v1?.newValue as { shortcut?: string } | undefined)?.shortcut : undefined;
  if (sc) shortcut = sc;
});

const report = (s: TabTranslationStatus) => { status = s; chrome.runtime.sendMessage({ type: 'REPORT_TAB_STATUS', status: s }).catch(() => {}); };

/**
 * Order paragraphs by viewport priority in a single layout read pass:
 * 0 = inside / near current viewport (top -> bottom)
 * 1 = below viewport (reading order, closest first)
 * 2 = above viewport (closest to viewport first)
 */
function prioritizeByViewport(paragraphs: ParagraphCandidate[]): ParagraphCandidate[] {
  const vh = window.innerHeight || 900;
  const margin = 160;
  const scored = paragraphs.map((p, idx) => {
    const r = p.commonAncestor.getBoundingClientRect();
    const band = r.bottom >= -margin && r.top <= vh + margin ? 0 : r.top > vh + margin ? 1 : 2;
    const dist = band === 2 ? -r.bottom : r.top;
    return { p, band, dist, idx };
  });
  scored.sort((a, b) => a.band - b.band || a.dist - b.dist || a.idx - b.idx);
  return scored.map((s) => s.p);
}

function restorePage(): void {
  seq++;
  if (port) { try { port.postMessage({ type: 'CANCEL' }); port.disconnect(); } catch {} port = null; }
  renderer.restoreAll(document);
  report({ state: 'idle', translatedCount: 0, totalCount: 0 });
}

async function startTranslation(): Promise<void> {
  if (!document.body) return;
  const mySeq = ++seq;
  renderer.restoreAll(document);
  report({ state: 'translating', translatedCount: 0, totalCount: 0 });

  const rawParagraphs = await walkDocument(document.body, new DomClassifier(window), { shouldContinue: () => seq === mySeq });
  if (seq !== mySeq) return;
  if (!rawParagraphs.length) return report({ state: 'error', translatedCount: 0, totalCount: 0, errorMessage: '未在当前页面正文区域检测到可翻译文本' });

  const paragraphs = prioritizeByViewport(rawParagraphs);
  const byId = new Map<string, ParagraphCandidate>();
  for (const p of paragraphs) byId.set(p.id, p);
  report({ state: 'translating', translatedCount: 0, totalCount: paragraphs.length });

  const p = chrome.runtime.connect({ name: 'translate-stream' });
  port = p;
  const clearSpinners = () => paragraphs.forEach((x) => renderer.removeLoading(x.id));

  p.onMessage.addListener((msg: PortServerMessage) => {
    if (seq !== mySeq) return;
    if (msg.type === 'BATCH_RESULTS') {
      for (const r of msg.results) { const c = byId.get(r.id); if (c) renderer.mountTranslation(c, r.translatedText, msg.targetLang); }
      status = { state: 'translating', translatedCount: msg.translatedCount, totalCount: msg.totalCount };
    } else if (msg.type === 'DONE') {
      clearSpinners();
      status = { state: 'translated', translatedCount: msg.translatedCount, totalCount: msg.totalCount };
      if (port === p) { port = null; p.disconnect(); }
    } else if (msg.type === 'ERROR') {
      clearSpinners();
      status = { state: 'error', translatedCount: status.translatedCount, totalCount: status.totalCount, errorMessage: msg.error, retryAfterMs: msg.retryAfterMs };
      if (port === p) { port = null; p.disconnect(); }
    }
  });

  p.onDisconnect.addListener(() => {
    if (port === p) port = null;
    if (seq === mySeq && status.state === 'translating') {
      clearSpinners();
      report({ state: 'error', translatedCount: status.translatedCount, totalCount: status.totalCount, errorMessage: '翻译连接意外中断，请重试' });
    }
  });

  // Dispatch network work FIRST so SW starts cache/HTTP while we paint spinners
  p.postMessage({ type: 'START_TRANSLATION', items: paragraphs.map((x) => ({ id: x.id, text: x.sourceText, placeholderIds: x.placeholderIds })) });
  for (const cand of paragraphs) renderer.mountLoading(cand);
}

const toggle = () => (status.state === 'translating' || status.state === 'translated' ? restorePage() : void startTranslation());

window.addEventListener('keydown', (e) => {
  const t = e.target as HTMLElement | null;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
  if (normalizeShortcutEvent(e) === shortcut) { e.preventDefault(); toggle(); }
}, true);

chrome.runtime.onMessage.addListener((m: { type?: string }, _s, reply) => {
  if (m.type === 'CONTENT_TOGGLE_TRANSLATE') { toggle(); reply({ ok: true }); }
  else if (m.type === 'CONTENT_GET_STATUS') reply(status);
  return false;
});
