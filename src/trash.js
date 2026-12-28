import { openDb, getAll, get, del, getSettings } from './db.js';

const DAY_MS = 86400000;
const DEFAULT_RETENTION_DAYS = 30;

function uid() {
  return crypto.randomUUID();
}

function retentionDaysFrom(settings) {
  const days = settings && settings.trashRetentionDays;
  return Number.isFinite(days) && days > 0 ? days : DEFAULT_RETENTION_DAYS;
}

function runTx(stores, work) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        let tx;
        try {
          tx = db.transaction(stores, 'readwrite');
        } catch (err) {
          reject(err);
          return;
        }
        let result;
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

function groupSourceFor(name) {
  return name && name !== '未分组' ? 'manual' : 'none';
}

function cleanTab(tab) {
  const clean = {
    id: uid(),
    title: tab.title || tab.url || '未命名',
    url: tab.url || '',
    favIconUrl: tab.favIconUrl || '',
    pinned: !!tab.pinned,
  };
  const description = typeof tab.description === 'string' ? tab.description.trim() : '';
  if (description) clean.description = description;
  return clean;
}

function findGroup(record, windowTitle, groupName) {
  const windows = Array.isArray(record.windows) ? record.windows : [];
  if (windowTitle) {
    for (const win of windows) {
      for (const g of win.groups || []) {
        if (g.name === groupName && win.title === windowTitle) return { win, group: g };
      }
    }
  }
  for (const win of windows) {
    for (const g of win.groups || []) {
      if (g.name === groupName) return { win, group: g };
    }
  }
  if (!groupName || groupName === '未分组') {
    for (const win of windows) {
      for (const g of win.groups || []) {
        if (g.source === 'none' || g.name === '未分组') return { win, group: g };
      }
    }
  }
  return null;
}

function restoreRecordItem(item) {
  const record = item.record;
  if (!record || typeof record !== 'object' || typeof record.id !== 'string' || !Array.isArray(record.windows)) {
    return Promise.reject(new Error('回收站项数据无效'));
  }
  return runTx(['records', 'trash'], (tx, setResult) => {
    const records = tx.objectStore('records');
    const trash = tx.objectStore('trash');
    const req = records.get(record.id);
    req.onerror = () => {
      try {
        tx.abort();
      } catch {
        /* ignore */
      }
    };
    req.onsuccess = () => {
      const existing = req.result;
      if (existing) {
        trash.delete(item.id);
        setResult({
          type: 'record',
          alreadyExists: true,
          recordId: existing.id,
          recordName: existing.name || '未命名记录',
        });
        return;
      }
      records.put(record);
      trash.delete(item.id);
      setResult({
        type: 'record',
        alreadyExists: false,
        recordId: record.id,
        recordName: record.name || '未命名记录',
      });
    };
  });
}

function restoreTabItem(item) {
  const raw = item.tab;
  if (!raw || typeof raw !== 'object') return Promise.reject(new Error('回收站项数据无效'));
  const tab = cleanTab(raw);
  return runTx(['records', 'trash'], (tx, setResult) => {
    const records = tx.objectStore('records');
    const trash = tx.objectStore('trash');

    const finalize = (existing) => {
      const now = Date.now();
      if (existing) {
        const wins = Array.isArray(existing.windows) ? existing.windows : [];
        const found = findGroup(existing, raw.windowTitle || '', raw.groupName || '');
        let createdGroup = false;
        let groupName = raw.groupName || '未分组';

        if (found) {
          found.group.tabs = Array.isArray(found.group.tabs) ? found.group.tabs : [];
          found.group.tabs.push(tab);
          groupName = found.group.name;
        } else {
          let win = wins.find((w) => w.title === raw.windowTitle) || wins[0];
          if (!win) {
            win = { id: uid(), title: raw.windowTitle || existing.name || '恢复的窗口', groups: [] };
            wins.push(win);
          }
          if (!Array.isArray(win.groups)) win.groups = [];
          const group = {
            id: uid(),
            name: groupName,
            color: undefined,
            source: groupSourceFor(groupName),
            tabs: [tab],
          };
          win.groups.push(group);
          createdGroup = true;
        }

        existing.windows = wins;
        existing.updatedAt = now;
        records.put(existing);
        trash.delete(item.id);
        setResult({
          type: 'tab',
          createdRecord: false,
          createdGroup,
          recordId: existing.id,
          recordName: existing.name || '未命名记录',
          groupName,
        });
        return;
      }

      const groupName = raw.groupName || '未分组';
      const record = {
        id: uid(),
        name: (raw.title || raw.url || '恢复的标签').slice(0, 80),
        kind: 'manual',
        createdAt: now,
        updatedAt: now,
        windows: [
          {
            id: uid(),
            title: raw.windowTitle || '恢复的窗口',
            groups: [
              {
                id: uid(),
                name: groupName,
                color: undefined,
                source: groupSourceFor(groupName),
                tabs: [tab],
              },
            ],
          },
        ],
      };
      records.put(record);
      trash.delete(item.id);
      setResult({
        type: 'tab',
        createdRecord: true,
        createdGroup: true,
        recordId: record.id,
        recordName: record.name,
        groupName,
      });
    };

    if (typeof raw.recordId === 'string' && raw.recordId) {
      const req = records.get(raw.recordId);
      req.onerror = () => {
        try {
          tx.abort();
        } catch {
          /* ignore */
        }
      };
      req.onsuccess = () => finalize(req.result || null);
    } else {
      finalize(null);
    }
  });
}

export async function getTrashRetentionDays() {
  return retentionDaysFrom(await getSettings());
}

export async function cleanupExpiredTrash(now = Date.now()) {
  const settings = await getSettings();
  const retentionDays = retentionDaysFrom(settings);
  const cutoff = now - retentionDays * DAY_MS;
  const items = await getAll('trash');
  const expired = items.filter((it) => it && Number.isFinite(it.deletedAt) && it.deletedAt < cutoff);
  for (const it of expired) {
    await del('trash', it.id);
  }
  return { removed: expired.length, retentionDays };
}

export async function restoreTrashItem(itemId) {
  const item = await get('trash', itemId);
  if (!item) throw new Error('回收站项不存在或已被清理');
  if (item.type === 'record') return restoreRecordItem(item);
  if (item.type === 'tab') return restoreTabItem(item);
  throw new Error('未知的回收站项类型');
}

export function clearTrash() {
  return runTx(['trash'], (tx, setResult) => {
    tx.objectStore('trash').clear();
    setResult(true);
  });
}
