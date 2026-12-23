import { formatShortcutDisplay, normalizeShortcutEvent, type ErrorResponse, type ModelInfo, type PopupStateResponse, type RuntimeRequest, type TabTranslationStatus, type TargetLanguage, type UserSettings } from '../shared/types.js';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const send = <T>(req: RuntimeRequest) => chrome.runtime.sendMessage(req) as Promise<T | ErrorResponse>;

const pill = $<HTMLButtonElement>('status-pill'), dot = $<HTMLSpanElement>('status-dot'), pillTxt = $<HTMLSpanElement>('status-text');
const vAuth = $<HTMLElement>('view-auth'), vMain = $<HTMLElement>('view-main');
const authErr = $<HTMLDivElement>('auth-error'), authErrTxt = $<HTMLSpanElement>('auth-error-text'), btnLogin = $<HTMLButtonElement>('btn-login');
const mainErr = $<HTMLDivElement>('main-error'), mainErrTxt = $<HTMLSpanElement>('main-error-text'), btnRetry = $<HTMLButtonElement>('btn-retry');
const btnAct = $<HTMLButtonElement>('btn-primary-action'), btnLbl = $<HTMLSpanElement>('btn-primary-label'), btnKbd = $<HTMLSpanElement>('btn-primary-kbd');
const track = $<HTMLDivElement>('progress-track'), fill = $<HTMLDivElement>('progress-fill'), doneMeta = $<HTMLDivElement>('done-meta'), doneTxt = $<HTMLSpanElement>('done-meta-text');
const selLang = $<HTMLSelectElement>('select-lang'), selModel = $<HTMLSelectElement>('select-model'), btnSc = $<HTMLButtonElement>('btn-shortcut');

let tabId: number | undefined, state: PopupStateResponse | null = null, recording = false, confirmOut = false, outTimer: number | undefined;

const showErr = (k: 'auth' | 'main', msg?: string) => {
  const [box, txt] = k === 'auth' ? [authErr, authErrTxt] : [mainErr, mainErrTxt];
  txt.textContent = msg || '';
  box.classList.toggle('hidden', !msg);
};
const showSc = (sc: string) => { btnSc.textContent = formatShortcutDisplay(sc); btnSc.classList.remove('recording'); btnKbd.textContent = sc; };

function renderStatus(st: TabTranslationStatus, sc: string): void {
  btnAct.classList.remove('btn-primary', 'btn-secondary');
  track.classList.add('hidden');
  fill.classList.remove('indeterminate');
  doneMeta.classList.add('hidden');
  if (st.state === 'translating') {
    btnAct.classList.add('btn-secondary');
    btnLbl.textContent = st.totalCount > 0 ? `翻译中 ${st.translatedCount}/${st.totalCount}…` : '正在分析正文…';
    btnKbd.classList.add('hidden');
    track.classList.remove('hidden');
    if (st.totalCount > 0) fill.style.width = `${Math.min(100, Math.max(8, Math.round((st.translatedCount / st.totalCount) * 100)))}%`;
    else { fill.style.width = ''; fill.classList.add('indeterminate'); }
    return showErr('main');
  }
  btnKbd.textContent = sc;
  btnKbd.classList.remove('hidden');
  if (st.state === 'translated') {
    btnAct.classList.add('btn-secondary');
    btnLbl.textContent = '恢复原文';
    doneTxt.textContent = `本页已完成双语对照（${st.translatedCount} 段）`;
    doneMeta.classList.remove('hidden');
    return showErr('main');
  }
  btnAct.classList.add('btn-primary');
  btnLbl.textContent = '翻译本页';
  if (st.state === 'error' && st.errorMessage) showErr('main', st.errorMessage);
}

function render(next: PopupStateResponse): void {
  state = next;
  const on = next.auth.loggedIn;
  pill.classList.toggle('signed-in', on);
  dot.classList.toggle('dot-success', on);
  vAuth.classList.toggle('hidden', on);
  vMain.classList.toggle('hidden', !on);
  if (!on) { pillTxt.textContent = '未登录'; return showErr('auth', next.lastError); }
  pillTxt.textContent = confirmOut ? '确认退出？' : 'Pro · 已授权';
  pill.title = next.auth.user?.email ? `${next.auth.user.email}（点击退出登录）` : '点击退出登录';
  selLang.value = next.settings.targetLang;
  selModel.innerHTML = '';
  for (const m of next.models.length ? next.models : [{ id: '', name: '暂无可用模型' }]) {
    const o = document.createElement('option');
    o.value = m.id; o.textContent = m.name; o.selected = m.id === next.settings.model;
    selModel.appendChild(o);
  }
  if (!recording) showSc(next.settings.shortcut);
  renderStatus(next.tabStatus, next.settings.shortcut);
  if (next.tabStatus.state !== 'error') showErr('main', next.lastError);
}

chrome.runtime.onMessage.addListener((m: { type?: string; tabId?: number; status?: TabTranslationStatus }) => {
  if (m.type === 'TAB_STATUS_UPDATED' && m.status && state && (tabId === undefined || m.tabId === tabId)) {
    state.tabStatus = m.status;
    renderStatus(m.status, state.settings.shortcut);
  }
});

btnLogin.onclick = async () => {
  showErr('auth'); btnLogin.disabled = true; btnLogin.textContent = '等待浏览器完成授权…';
  try { const r = await send<PopupStateResponse>({ type: 'AUTH_LOGIN' }); r.ok ? render(r) : showErr('auth', r.error); }
  finally { btnLogin.disabled = false; btnLogin.textContent = '使用 ChatGPT Pro 登录'; }
};

pill.onclick = async () => {
  if (!state?.auth.loggedIn) return;
  if (!confirmOut) {
    confirmOut = true; pillTxt.textContent = '确认退出？';
    clearTimeout(outTimer);
    outTimer = window.setTimeout(() => { confirmOut = false; if (state?.auth.loggedIn) pillTxt.textContent = 'Pro · 已授权'; }, 3000);
    return;
  }
  confirmOut = false; clearTimeout(outTimer);
  const r = await send<PopupStateResponse>({ type: 'AUTH_LOGOUT' });
  if (r.ok) render(r);
};

const togglePage = async () => { showErr('main'); const r = await send<{ ok: true }>({ type: 'TOGGLE_PAGE_TRANSLATE', tabId }); if (!r.ok) showErr('main', r.error); };
btnAct.onclick = () => void togglePage();
btnRetry.onclick = async () => {
  if (state && !state.models.length) {
    showErr('main');
    const r = await send<{ ok: true; models: ModelInfo[]; settings: UserSettings }>({ type: 'FETCH_MODELS', force: true });
    return r.ok ? render({ ...state, models: r.models, settings: r.settings, lastError: undefined }) : showErr('main', r.error);
  }
  void togglePage();
};

selLang.onchange = async () => { const r = await send<{ ok: true; settings: UserSettings }>({ type: 'UPDATE_SETTINGS', patch: { targetLang: selLang.value as TargetLanguage } }); if (r.ok && state) state.settings = r.settings; };
selModel.onchange = async () => { const r = await send<{ ok: true; settings: UserSettings }>({ type: 'UPDATE_SETTINGS', patch: { model: selModel.value } }); if (r.ok && state) state.settings = r.settings; };

btnSc.onclick = () => {
  recording = !recording;
  if (!recording && state) return showSc(state.settings.shortcut);
  btnSc.classList.add('recording');
  btnSc.textContent = '按下快捷键…';
};

window.addEventListener('keydown', async (e) => {
  if (!recording) return;
  e.preventDefault(); e.stopPropagation();
  if (e.key === 'Escape') { recording = false; if (state) showSc(state.settings.shortcut); return; }
  const combo = normalizeShortcutEvent(e);
  if (!combo) return;
  recording = false;
  const r = await send<{ ok: true; settings: UserSettings }>({ type: 'UPDATE_SETTINGS', patch: { shortcut: combo } });
  if (r.ok && state) { state.settings = r.settings; showSc(combo); }
  else if (state) showSc(state.settings.shortcut);
});

(async () => {
  tabId = (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  const r = await send<PopupStateResponse>({ type: 'GET_POPUP_STATE', tabId });
  r.ok ? render(r) : (vAuth.classList.remove('hidden'), showErr('auth', r.error));
})();
