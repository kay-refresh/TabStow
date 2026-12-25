const DB_NAME = 'custom-tabs-record';
const DB_VERSION = 1;

export const SCHEMA_VERSION = 1;

export const DEFAULT_SETTINGS = {
  closeAfterSaveDefault: true,
  protectPinned: true,
  restoreModeDefault: 'lazy',
  autoSnapshotEnabled: true,
  autoSnapshotIntervalMin: 15,
  autoSnapshotKeep: 10,
  recentClosedKeep: 100,
  backupReminderDays: 7,
  trashRetentionDays: 30,
  ai: {
    enabled: false,
    baseUrl: '',
    model: '',
  },
};

let dbPromise = null;

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

export function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('records')) {
          const records = db.createObjectStore('records', { keyPath: 'id' });
          records.createIndex('createdAt', 'createdAt');
        }
        if (!db.objectStoreNames.contains('rules')) {
          db.createObjectStore('rules', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('trash')) {
          const trash = db.createObjectStore('trash', { keyPath: 'id' });
          trash.createIndex('deletedAt', 'deletedAt');
        }
        if (!db.objectStoreNames.contains('kv')) {
          db.createObjectStore('kv', { keyPath: 'key' });
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };

      request.onerror = () => {
        dbPromise = null;
        reject(request.error);
      };
    });
  }
  return dbPromise;
}

export async function getAll(storeName) {
  const db = await openDb();
  const tx = db.transaction(storeName, 'readonly');
  return requestToPromise(tx.objectStore(storeName).getAll());
}

export async function get(storeName, key) {
  const db = await openDb();
  const tx = db.transaction(storeName, 'readonly');
  const result = await requestToPromise(tx.objectStore(storeName).get(key));
  return result === undefined ? null : result;
}

export async function put(storeName, value) {
  const db = await openDb();
  const tx = db.transaction(storeName, 'readwrite');
  tx.objectStore(storeName).put(value);
  await txDone(tx);
}

export async function del(storeName, key) {
  const db = await openDb();
  const tx = db.transaction(storeName, 'readwrite');
  tx.objectStore(storeName).delete(key);
  await txDone(tx);
}

export async function kvGet(key, fallback = null) {
  const row = await get('kv', key);
  return row ? row.value : fallback;
}

export async function kvSet(key, value) {
  await put('kv', { key, value });
}

function normalizeSettings(raw) {
  const r = raw || {};
  return {
    ...DEFAULT_SETTINGS,
    ...r,
    ai: { ...DEFAULT_SETTINGS.ai, ...(r.ai || {}) },
  };
}

export async function getSettings() {
  return normalizeSettings(await kvGet('settings', null));
}

export async function saveSettings(patch) {
  const current = await getSettings();
  const next = normalizeSettings({
    ...current,
    ...patch,
    ai: { ...current.ai, ...((patch && patch.ai) || {}) },
  });
  await kvSet('settings', next);
  return next;
}

export async function initDb() {
  await openDb();
  const schema = await kvGet('schemaVersion', null);
  if (schema !== SCHEMA_VERSION) {
    await kvSet('schemaVersion', SCHEMA_VERSION);
  }
  const settings = await getSettings();
  await kvSet('settings', settings);
  return { schemaVersion: SCHEMA_VERSION, settings };
}
