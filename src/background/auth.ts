import { clearAuthCredentials, getAuthCredentials, getOrCreateHostId, getStoredClientId, saveAuthCredentials } from '../shared/storage.js';
import type { AuthCredentials, AuthStatus, AuthUser } from '../shared/types.js';

export const OPENAI_AUTH_CONFIG = {
  authorizationEndpoint: 'https://auth.openai.com/api/accounts/authorize',
  tokenEndpoint: 'https://auth.openai.com/api/accounts/oauth/token',
  revocationEndpoint: 'https://auth.openai.com/api/accounts/oauth/revoke',
  redirectUri: 'http://127.0.0.1:41937/easy-translator/callback',
  bootstrapClientId: 'dynamic_agent_client',
  scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
  resource: 'https://api.openai.com/v1',
  agentNameHint: 'EasyTranslator',
} as const;

const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const randB64Url = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));

export async function createPkceChallenge(verifier: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
}

export function buildAuthorizeUrl(p: { clientId: string; hostId: string; state: string; nonce: string; codeChallenge: string }): string {
  const u = new URL(OPENAI_AUTH_CONFIG.authorizationEndpoint);
  const q: Record<string, string> = {
    response_type: 'code', client_id: p.clientId, redirect_uri: OPENAI_AUTH_CONFIG.redirectUri,
    scope: OPENAI_AUTH_CONFIG.scope, resource: OPENAI_AUTH_CONFIG.resource, state: p.state,
    nonce: p.nonce, code_challenge: p.codeChallenge, code_challenge_method: 'S256', ext_agent_host_id: p.hostId,
  };
  if (p.clientId === OPENAI_AUTH_CONFIG.bootstrapClientId) q.agent_name_hint = OPENAI_AUTH_CONFIG.agentNameHint;
  for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
  return u.toString();
}

export function decodeJwtPayload(token?: string): Record<string, unknown> | null {
  const seg = token?.split('.')[1];
  if (!seg) return null;
  try {
    const b64 = seg.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, '='));
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))) as Record<string, unknown>;
  } catch { return null; }
}

export function extractUserFromTokens(idToken?: string, accessToken?: string): AuthUser | undefined {
  const p = decodeJwtPayload(idToken) ?? decodeJwtPayload(accessToken);
  if (!p) return undefined;
  const u: AuthUser = { sub: typeof p.sub === 'string' ? p.sub : undefined, email: typeof p.email === 'string' ? p.email : undefined, name: typeof p.name === 'string' ? p.name : undefined };
  return u.sub || u.email || u.name ? u : undefined;
}

export function resolveIssuedClientId(cbId: string | null, fallback: string, idToken?: string, accessToken?: string): string {
  if (cbId && cbId !== OPENAI_AUTH_CONFIG.bootstrapClientId) return cbId;
  const p = decodeJwtPayload(idToken) ?? decodeJwtPayload(accessToken);
  const all = [...(Array.isArray(p?.aud) ? p.aud : [p?.aud]), p?.client_id, p?.azp];
  return all.find((v): v is string => typeof v === 'string' && v.startsWith('oaiapp_')) ?? fallback;
}

interface TokenResp { access_token?: string; refresh_token?: string; id_token?: string; expires_in?: number; client_id?: string; error?: string; error_description?: string }

async function postToken(form: Record<string, string>, label: string): Promise<TokenResp> {
  const resp = await fetch(OPENAI_AUTH_CONFIG.tokenEndpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString(),
  });
  const raw = await resp.text();
  let d: TokenResp;
  try { d = JSON.parse(raw) as TokenResp; } catch { throw new Error(`${label}失败 (HTTP ${resp.status}): ${raw.slice(0, 180)}`); }
  if (!resp.ok || !d.access_token) throw new Error(`${label}失败: ${d.error_description || d.error || `HTTP ${resp.status}`}`);
  return d;
}

const toStatus = (c: AuthCredentials): AuthStatus => ({ loggedIn: true, user: c.user, clientId: c.clientId, expiresAt: c.expiresAt });
let inflightRefresh: Promise<AuthCredentials> | null = null;

export async function refreshAccessToken(cur: AuthCredentials): Promise<AuthCredentials> {
  if (!cur.refreshToken) throw new Error('登录已过期，请重新使用 ChatGPT Pro 登录');
  if (inflightRefresh) return inflightRefresh;
  inflightRefresh = (async () => {
    const d = await postToken({
      grant_type: 'refresh_token', refresh_token: cur.refreshToken!, client_id: cur.clientId,
      resource: OPENAI_AUTH_CONFIG.resource, ext_agent_host_id: await getOrCreateHostId(),
    }, 'Token 刷新');
    const idToken = d.id_token ?? cur.idToken;
    const next: AuthCredentials = {
      accessToken: d.access_token!, refreshToken: d.refresh_token ?? cur.refreshToken, idToken,
      expiresAt: Date.now() + (d.expires_in ?? 3600) * 1000,
      clientId: resolveIssuedClientId(d.client_id ?? null, cur.clientId, idToken, d.access_token),
      user: extractUserFromTokens(idToken, d.access_token) ?? cur.user,
    };
    await saveAuthCredentials(next);
    return next;
  })().finally(() => { inflightRefresh = null; });
  return inflightRefresh;
}

export async function getValidAccessToken(forceRefresh = false): Promise<string> {
  const creds = await getAuthCredentials();
  if (!creds) throw new Error('尚未登录 ChatGPT Pro，请先点击登录');
  return !forceRefresh && Date.now() < creds.expiresAt - 60_000 ? creds.accessToken : (await refreshAccessToken(creds)).accessToken;
}

export const getAuthStatus = async (): Promise<AuthStatus> => {
  const c = await getAuthCredentials();
  return c ? toStatus(c) : { loggedIn: false };
};

export async function startOAuthLogin(): Promise<AuthStatus> {
  const hostId = await getOrCreateHostId();
  const initId = (await getStoredClientId()) || OPENAI_AUTH_CONFIG.bootstrapClientId;
  const state = randB64Url(24), verifier = randB64Url(48);
  const authUrl = buildAuthorizeUrl({ clientId: initId, hostId, state, nonce: randB64Url(24), codeChallenge: await createPkceChallenge(verifier) });
  const cb = await captureCallback(authUrl, state);
  const clientId = cb.clientId && cb.clientId !== OPENAI_AUTH_CONFIG.bootstrapClientId ? cb.clientId : initId;
  const d = await postToken({
    grant_type: 'authorization_code', code: cb.code, redirect_uri: OPENAI_AUTH_CONFIG.redirectUri,
    client_id: clientId, code_verifier: verifier, resource: OPENAI_AUTH_CONFIG.resource, ext_agent_host_id: hostId,
  }, 'Token 交换');
  const creds: AuthCredentials = {
    accessToken: d.access_token!, refreshToken: d.refresh_token, idToken: d.id_token,
    expiresAt: Date.now() + (d.expires_in ?? 3600) * 1000,
    clientId: resolveIssuedClientId(d.client_id ?? null, clientId, d.id_token, d.access_token),
    user: extractUserFromTokens(d.id_token, d.access_token),
  };
  await saveAuthCredentials(creds);
  return toStatus(creds);
}

function captureCallback(authUrl: string, expectedState: string): Promise<{ code: string; clientId: string | null }> {
  return new Promise((resolve, reject) => {
    let tabId: number | undefined, settled = false;
    const finish = (fn: () => void, close = false) => {
      if (settled) return;
      settled = true;
      chrome.webNavigation.onBeforeNavigate.removeListener(onNav);
      chrome.tabs.onUpdated.removeListener(onUpd);
      chrome.tabs.onRemoved.removeListener(onRem);
      clearTimeout(timer);
      if (close && tabId !== undefined) chrome.tabs.remove(tabId).catch(() => {});
      fn();
    };
    const inspect = (id: number, raw: string) => {
      if (tabId === undefined || id !== tabId || !raw.startsWith(OPENAI_AUTH_CONFIG.redirectUri)) return;
      const u = new URL(raw);
      const err = u.searchParams.get('error');
      if (err) return finish(() => reject(new Error(`OpenAI 授权失败: ${u.searchParams.get('error_description') || err}`)), true);
      const code = u.searchParams.get('code');
      if (!code || u.searchParams.get('state') !== expectedState) return finish(() => reject(new Error('OAuth 回调校验失败，已中止登录')), true);
      finish(() => resolve({ code, clientId: u.searchParams.get('client_id') }), true);
    };
    const onNav = (d: chrome.webNavigation.WebNavigationParentedCallbackDetails) => { if (d.frameId === 0) inspect(d.tabId, d.url); };
    const onUpd = (id: number, info: chrome.tabs.TabChangeInfo) => { if (info.url) inspect(id, info.url); };
    const onRem = (id: number) => { if (id === tabId) finish(() => reject(new Error('登录窗口已关闭，授权未完成'))); };
    const timer = setTimeout(() => finish(() => reject(new Error('等待 ChatGPT Pro 登录超时')), true), 300_000);
    chrome.webNavigation.onBeforeNavigate.addListener(onNav);
    chrome.tabs.onUpdated.addListener(onUpd);
    chrome.tabs.onRemoved.addListener(onRem);
    chrome.tabs.create({ url: authUrl, active: true }).then(
      (t) => (t.id ? (tabId = t.id) : finish(() => reject(new Error('无法打开登录标签页')))),
      (e: unknown) => finish(() => reject(new Error(`打开登录页面失败: ${e instanceof Error ? e.message : String(e)}`)))
    );
  });
}

export async function logout(): Promise<void> {
  const c = await getAuthCredentials();
  if (c?.refreshToken) {
    await fetch(OPENAI_AUTH_CONFIG.revocationEndpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: c.refreshToken, client_id: c.clientId }).toString(),
    }).catch(() => {});
  }
  await clearAuthCredentials();
}
