const DB_NAME = 'EasyTranslatorCache';
const STORE = 'translations';
const MAX_ENTRIES = 5000;

interface CacheRecord { key: string; translatedText: string; lastHitAt: number }

export async function computeCacheKey(model: string, targetLang: string, sourceText: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`${model}|${targetLang}|${sourceText.replace(/\s+/g, ' ').trim()}`)
  );
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('IndexedDB unavailable'));
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) {
        req.result.createObjectStore(STORE, { keyPath: 'key' }).createIndex('lastHitAt', 'lastHitAt');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => { dbPromise = null; reject(req.error); };
  });
  return dbPromise;
}

export async function getCachedTranslations(keys: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (keys.length === 0) return out;
  try {
    const db = await openDb();
    const hitRecords: CacheRecord[] = [];
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE, 'readonly');
      const store = tx.objectStore(STORE);
      for (const key of keys) {
        const req = store.get(key);
        req.onsuccess = () => {
          const rec = req.result as CacheRecord | undefined;
          if (rec?.translatedText) {
            out.set(key, rec.translatedText);
            hitRecords.push(rec);
          }
        };
      }
      tx.oncomplete = tx.onerror = () => resolve();
    });
    // Fire-and-forget LRU timestamp touch so reads never stall on disk writes
    if (hitRecords.length > 0) {
      const now = Date.now();
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      for (const rec of hitRecords) store.put({ ...rec, lastHitAt: now });
    }
  } catch {}
  return out;
}

export async function putCachedTranslations(entries: Array<{ key: string; translatedText: string }>): Promise<void> {
  if (entries.length === 0) return;
  try {
    const db = await openDb();
    const now = Date.now();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      for (const e of entries) {
        if (e.translatedText.trim()) store.put({ key: e.key, translatedText: e.translatedText, lastHitAt: now });
      }
      tx.oncomplete = tx.onerror = () => resolve();
    });
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    store.count().onsuccess = (ev) => {
      const total = (ev.target as IDBRequest<number>).result;
      if (total <= MAX_ENTRIES) return;
      let toDelete = total - Math.floor(MAX_ENTRIES * 0.85);
      store.index('lastHitAt').openCursor().onsuccess = (ce) => {
        const cur = (ce.target as IDBRequest<IDBCursorWithValue | null>).result;
        if (cur && toDelete-- > 0) { cur.delete(); cur.continue(); }
      };
    };
  } catch {}
}
