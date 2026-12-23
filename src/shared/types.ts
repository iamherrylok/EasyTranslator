export type TargetLanguage = 'zh-CN' | 'zh-TW' | 'en' | 'ja' | 'ko';

export interface UserSettings {
  targetLang: TargetLanguage;
  model: string;
  shortcut: string;
}

export const DEFAULT_SETTINGS: UserSettings = {
  targetLang: 'zh-CN',
  model: 'gpt-6-luna',
  shortcut: 'Alt+T',
};

export const LANGUAGE_LABELS: Record<TargetLanguage, string> = {
  'zh-CN': '简体中文',
  'zh-TW': '繁體中文',
  en: 'English',
  ja: '日本語',
  ko: '한국어',
};

export type ReasoningEffort = 'none' | 'minimal' | 'low' | null;
export interface ModelInfo { id: string; name: string; minReasoningEffort?: ReasoningEffort }
export interface AuthUser { sub?: string; email?: string; name?: string }
export interface AuthCredentials {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  expiresAt: number;
  clientId: string;
  user?: AuthUser;
}
export interface AuthStatus { loggedIn: boolean; user?: AuthUser; clientId?: string; expiresAt?: number }
export interface TabTranslationStatus {
  state: 'idle' | 'translating' | 'translated' | 'error';
  translatedCount: number;
  totalCount: number;
  errorMessage?: string;
  retryAfterMs?: number;
}
export interface TranslationTransport {
  listModels(): Promise<ModelInfo[]>;
  translateText(req: { text: string; targetLang: TargetLanguage; model: string; signal?: AbortSignal }): Promise<{ translatedText: string; model: string }>;
}

export type RuntimeRequest =
  | { type: 'GET_POPUP_STATE'; tabId?: number }
  | { type: 'AUTH_LOGIN' }
  | { type: 'AUTH_LOGOUT' }
  | { type: 'FETCH_MODELS'; force?: boolean }
  | { type: 'UPDATE_SETTINGS'; patch: Partial<UserSettings> }
  | { type: 'TOGGLE_PAGE_TRANSLATE'; tabId?: number }
  | { type: 'REPORT_TAB_STATUS'; status: TabTranslationStatus };

export interface PopupStateResponse {
  ok: true;
  auth: AuthStatus;
  settings: UserSettings;
  models: ModelInfo[];
  tabStatus: TabTranslationStatus;
  lastError?: string;
}
export interface ErrorResponse { ok: false; error: string; code?: string; retryAfterMs?: number }

export type PortClientMessage =
  | { type: 'START_TRANSLATION'; items: Array<{ id: string; text: string; placeholderIds: number[] }> }
  | { type: 'CANCEL' };

export type PortServerMessage =
  | { type: 'BATCH_RESULTS'; targetLang: TargetLanguage; results: Array<{ id: string; translatedText: string; cached?: boolean }>; translatedCount: number; totalCount: number }
  | { type: 'DONE'; translatedCount: number; totalCount: number }
  | { type: 'ERROR'; error: string; retryAfterMs?: number };

export const formatShortcutDisplay = (shortcut: string): string =>
  shortcut.split('+').map((p) => p.trim()).filter(Boolean).join(' + ');

export function normalizeShortcutEvent(e: KeyboardEvent): string | null {
  if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key) || (!e.altKey && !e.ctrlKey && !e.metaKey)) return null;
  const parts: string[] = [];
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  if (e.metaKey) parts.push('Meta');
  let key = e.key.length === 1 ? e.key.toUpperCase() : e.key;
  if (e.code?.startsWith('Key') && e.code.length === 4) key = e.code.slice(3).toUpperCase();
  else if (e.code?.startsWith('Digit') && e.code.length === 6) key = e.code.slice(5);
  parts.push(key);
  return parts.join('+');
}
