import { DEFAULT_SETTINGS, type AuthCredentials, type ModelInfo, type UserSettings } from './types.js';

const K = {
  SETTINGS: 'et_settings_v1',
  AUTH: 'et_auth_v1',
  HOST_ID: 'et_host_id_v1',
  CLIENT_ID: 'et_client_id_v1',
  MODELS: 'et_models_cache_v1',
  REASONING: 'et_reasoning_floors_v1',
} as const;

const get = async <T>(key: string): Promise<T | undefined> => (await chrome.storage.local.get(key))[key] as T | undefined;
const set = (items: Record<string, unknown>) => chrome.storage.local.set(items);

export const getSettings = async (): Promise<UserSettings> => ({
  ...DEFAULT_SETTINGS,
  ...(await get<Partial<UserSettings>>(K.SETTINGS)),
});

export async function updateSettings(patch: Partial<UserSettings>): Promise<UserSettings> {
  const next = { ...(await getSettings()), ...patch };
  await set({ [K.SETTINGS]: next });
  return next;
}

export const getAuthCredentials = async (): Promise<AuthCredentials | null> => (await get<AuthCredentials>(K.AUTH)) ?? null;
export const saveAuthCredentials = (creds: AuthCredentials) => set({ [K.AUTH]: creds, [K.CLIENT_ID]: creds.clientId });
export const clearAuthCredentials = () => chrome.storage.local.remove([K.AUTH, K.MODELS]);
export const getStoredClientId = async (): Promise<string | null> => (await get<string>(K.CLIENT_ID)) ?? null;

export async function getOrCreateHostId(): Promise<string> {
  const existing = await get<string>(K.HOST_ID);
  if (existing?.startsWith('urn:')) return existing;
  const hostId = existing ? `urn:uuid:${existing}` : `urn:uuid:${crypto.randomUUID()}`;
  await set({ [K.HOST_ID]: hostId });
  return hostId;
}

export async function getCachedModels(maxAgeMs = 600_000): Promise<ModelInfo[] | null> {
  const entry = await get<{ models: ModelInfo[]; fetchedAt: number }>(K.MODELS);
  return entry && Array.isArray(entry.models) && Date.now() - entry.fetchedAt <= maxAgeMs ? entry.models : null;
}

export const saveCachedModels = (models: ModelInfo[]) => set({ [K.MODELS]: { models, fetchedAt: Date.now() } });

export async function getReasoningFloors(): Promise<Record<string, string | null>> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return {};
  return (await get<Record<string, string | null>>(K.REASONING)) ?? {};
}

export async function saveReasoningFloor(model: string, effort: string | null): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return;
  const cur = await getReasoningFloors();
  if (cur[model] === effort) return;
  cur[model] = effort;
  await set({ [K.REASONING]: cur });
}
