import { openDb, kvGet, kvSet, getSettings, DEFAULT_SETTINGS } from './db.js';

function clampKeep(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_SETTINGS.recentClosedKeep;
  return Math.min(1000, Math.max(1, Math.floor(n)));
}

export function recentClosedLimit(settings) {
  return clampKeep(settings && settings.recentClosedKeep);
}

export function normalizeRecentClosedItem(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.id !== 'string' || !raw.id) return null;
  if (!Number.isFinite(raw.closedAt)) return null;
  const title = typeof raw.title === 'string' ? raw.title : '';
  const url = typeof raw.url === 'string' ? raw.url : '';
  if (!url && !title) return null;
  return {
    id: raw.id,
    closedAt: raw.closedAt,
    title: title || url || '无标题',
    url,
    favIconUrl: typeof raw.favIconUrl === 'string' ? raw.favIconUrl : '',
    pinned: !!raw.pinned,
  };
}

export function normalizeRecentClosedList(list, limit) {
  const normalized = (Array.isArray(list) ? list : [])
    .map(normalizeRecentClosedItem)
    .filter(Boolean)
    .sort((a, b) => b.closedAt - a.closedAt);
  return Number.isFinite(limit) ? normalized.slice(0, clampKeep(limit)) : normalized;
}

function runKvTx(work) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        let tx;
        try {
          tx = db.transaction('kv', 'readwrite');
        } catch (err) {
          reject(err);
          return;
        }
        let result = null;
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error || new Error('写入失败'));
        tx.onabort = () => reject(tx.error || new Error('写入已中止'));
        try {
          work(tx, (r) => {
            result = r;
          });
        } catch (err) {
          try {
            tx.abort();
          } catch {
            /* ignore */
          }
          reject(err);
        }
      }),
  );
}

function readList(store, cb, fail) {
  const req = store.get('recentClosed');
  req.onsuccess = () => {
    const value = req.result ? req.result.value : [];
    cb(normalizeRecentClosedList(value));
  };
  req.onerror = fail;
}

export async function getRecentClosed() {
  const value = await kvGet('recentClosed', []);
  return normalizeRecentClosedList(value);
}

export async function addRecentClosed(tab) {
  if (!tab) return null;
  const item = normalizeRecentClosedItem({
    id: crypto.randomUUID(),
    closedAt: Date.now(),
    title: tab.title || '',
    url: tab.url || '',
    favIconUrl: tab.favIconUrl || '',
    pinned: !!tab.pinned,
  });
  if (!item) return null;
  const limit = recentClosedLimit(await getSettings());
  return runKvTx((tx, setResult) => {
    const store = tx.objectStore('kv');
    readList(
      store,
      (existing) => {
        const next = [item, ...existing]
          .sort((a, b) => b.closedAt - a.closedAt)
          .slice(0, limit);
        store.put({ key: 'recentClosed', value: next });
        setResult(next);
      },
      () => {
        try {
          tx.abort();
        } catch {
          /* ignore */
        }
      },
    );
  });
}

export async function removeRecentClosed(id) {
  return runKvTx((tx, setResult) => {
    const store = tx.objectStore('kv');
    readList(
      store,
      (existing) => {
        const next = existing.filter((item) => item.id !== id);
        store.put({ key: 'recentClosed', value: next });
        setResult(next);
      },
      () => {
        try {
          tx.abort();
        } catch {
          /* ignore */
        }
      },
    );
  });
}

export async function clearRecentClosed() {
  await kvSet('recentClosed', []);
}

export async function trimRecentClosed(keep) {
  const limit = Number.isFinite(keep) ? clampKeep(keep) : recentClosedLimit(await getSettings());
  return runKvTx((tx, setResult) => {
    const store = tx.objectStore('kv');
    readList(
      store,
      (existing) => {
        const next = existing.slice(0, limit);
        store.put({ key: 'recentClosed', value: next });
        setResult(existing.length - next.length);
      },
      () => {
        try {
          tx.abort();
        } catch {
          /* ignore */
        }
      },
    );
  });
}
