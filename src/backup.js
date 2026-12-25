import {
  openDb,
  getAll,
  kvGet,
  kvSet,
  getSettings,
  DEFAULT_SETTINGS,
  SCHEMA_VERSION,
} from './db.js';
import { triggerDownload } from './download.js';
import {
  normalizeRecentClosedItem,
  normalizeRecentClosedList,
  recentClosedLimit,
} from './recent-closed.js';

export const BACKUP_APP = 'TabStow';
const LEGACY_BACKUP_APPS = new Set(['CustomTabsRecord']);
const MAX_BACKUP_BYTES = 20 * 1024 * 1024;

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function makeBackupFileName(date = new Date()) {
  return `backup-${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}-${pad2(
    date.getHours(),
  )}${pad2(date.getMinutes())}${pad2(date.getSeconds())}.json`;
}

function normalizeBackupSettings(raw) {
  const s = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (key === 'ai') continue;
    out[key] = key in s ? s[key] : DEFAULT_SETTINGS[key];
  }
  const rawAi = s.ai && typeof s.ai === 'object' && !Array.isArray(s.ai) ? s.ai : {};
  out.ai = {};
  for (const key of Object.keys(DEFAULT_SETTINGS.ai)) {
    out.ai[key] = key in rawAi ? rawAi[key] : DEFAULT_SETTINGS.ai[key];
  }
  return out;
}

export async function buildBackupPayload() {
  const [records, rules, trash, settings, recentClosed] = await Promise.all([
    getAll('records'),
    getAll('rules'),
    getAll('trash'),
    getSettings(),
    kvGet('recentClosed', []),
  ]);
  return {
    schemaVersion: SCHEMA_VERSION,
    app: BACKUP_APP,
    exportedAt: Date.now(),
    records,
    rules,
    settings: normalizeBackupSettings(settings),
    trash,
    recentClosed: normalizeRecentClosedList(recentClosed),
  };
}

export async function getBackupMeta() {
  const meta = await kvGet('backupMeta', null);
  if (!meta || typeof meta !== 'object') return null;
  return {
    lastBackupAt: Number.isFinite(meta.lastBackupAt) ? meta.lastBackupAt : null,
    lastBackupFileName: typeof meta.lastBackupFileName === 'string' ? meta.lastBackupFileName : '',
    dirName: typeof meta.dirName === 'string' ? meta.dirName : '',
  };
}

export async function saveBackupMeta(meta) {
  await kvSet('backupMeta', meta);
}

export async function getBackupReminder(now = Date.now()) {
  const [meta, settings] = await Promise.all([getBackupMeta(), getSettings()]);
  const rawDays = settings && settings.backupReminderDays;
  const reminderDays = Number.isFinite(rawDays) ? rawDays : DEFAULT_SETTINGS.backupReminderDays;
  const lastAt = meta && Number.isFinite(meta.lastBackupAt) ? meta.lastBackupAt : null;
  if (lastAt == null) {
    return { status: 'never', days: null, reminderDays, meta };
  }
  const days = Math.floor((now - lastAt) / 86400000);
  if (days > reminderDays) {
    return { status: 'overdue', days, reminderDays, meta };
  }
  return { status: 'ok', days, reminderDays, meta };
}

export async function getStoredDirHandle() {
  const handle = await kvGet('backupDirHandle', null);
  return handle || null;
}

export async function storeDirHandle(handle) {
  await kvSet('backupDirHandle', handle);
}

export async function clearStoredDirHandle() {
  await kvSet('backupDirHandle', null);
}

export async function queryDirPermission(handle) {
  if (!handle || typeof handle.queryPermission !== 'function') return 'granted';
  try {
    return await handle.queryPermission({ mode: 'readwrite' });
  } catch {
    return 'prompt';
  }
}

export async function requestDirPermission(handle) {
  if (!handle || typeof handle.requestPermission !== 'function') return 'granted';
  try {
    return await handle.requestPermission({ mode: 'readwrite' });
  } catch {
    return 'denied';
  }
}

async function fileExists(dirHandle, name) {
  try {
    await dirHandle.getFileHandle(name);
    return true;
  } catch {
    return false;
  }
}

export async function writeBackupToDirectory(dirHandle) {
  const payload = await buildBackupPayload();
  const base = makeBackupFileName(new Date(payload.exportedAt)).replace(/\.json$/, '');
  let fileName = `${base}.json`;
  let suffix = 2;
  while (await fileExists(dirHandle, fileName)) {
    fileName = `${base}-${suffix}.json`;
    suffix += 1;
  }
  const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
  const writable = await fileHandle.createWritable();
  try {
    await writable.write(JSON.stringify(payload, null, 2));
  } finally {
    await writable.close();
  }
  return { fileName, exportedAt: payload.exportedAt, payload };
}

export async function downloadBackupFile() {
  const payload = await buildBackupPayload();
  const fileName = makeBackupFileName(new Date(payload.exportedAt));
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  await triggerDownload(blob, fileName);
  return { fileName, exportedAt: payload.exportedAt };
}

export async function listBackupFiles(dirHandle) {
  const names = [];
  if (!dirHandle || typeof dirHandle.entries !== 'function') return names;
  for await (const [name, handle] of dirHandle.entries()) {
    if (handle && handle.kind === 'file' && /\.json$/i.test(name)) names.push(name);
  }
  names.sort((a, b) => b.localeCompare(a));
  return names;
}

export async function readBackupFileFromDir(dirHandle, name) {
  const fileHandle = await dirHandle.getFileHandle(name);
  const file = await fileHandle.getFile();
  return file.text();
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function validateRecord(r, i) {
  if (!isPlainObject(r)) return `第 ${i + 1} 条记录格式不正确`;
  if (typeof r.id !== 'string' || !r.id) return `第 ${i + 1} 条记录缺少 id`;
  if (!Array.isArray(r.windows)) return `第 ${i + 1} 条记录缺少窗口数据`;
  if (!Number.isFinite(r.createdAt)) return `第 ${i + 1} 条记录缺少创建时间`;
  return null;
}

function validateRule(r, i) {
  if (!isPlainObject(r)) return `第 ${i + 1} 条规则格式不正确`;
  if (typeof r.id !== 'string' || !r.id) return `第 ${i + 1} 条规则缺少 id`;
  if (r.match !== 'domain' && r.match !== 'contains') return `第 ${i + 1} 条规则匹配方式无效`;
  if (typeof r.pattern !== 'string') return `第 ${i + 1} 条规则缺少模式`;
  if (typeof r.groupName !== 'string') return `第 ${i + 1} 条规则缺少组名`;
  return null;
}

function validateTrash(t, i) {
  if (!isPlainObject(t)) return `第 ${i + 1} 条回收站项格式不正确`;
  if (typeof t.id !== 'string' || !t.id) return `第 ${i + 1} 条回收站项缺少 id`;
  if (!Number.isFinite(t.deletedAt)) return `第 ${i + 1} 条回收站项缺少删除时间`;
  if (t.type !== 'record' && t.type !== 'tab') return `第 ${i + 1} 条回收站项类型无效`;
  return null;
}

export function parseBackupText(text, fileName = '') {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('备份文件为空');
  }
  if (text.length > MAX_BACKUP_BYTES) {
    throw new Error('备份文件过大（超过 20MB）');
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('备份文件不是有效的 JSON');
  }
  if (!isPlainObject(raw)) {
    throw new Error('备份文件内容不是有效的 JSON 对象');
  }
  if (raw.app !== BACKUP_APP && !LEGACY_BACKUP_APPS.has(raw.app)) {
    throw new Error('不是 TabStow 的备份文件');
  }
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(`不支持的备份版本：${raw.schemaVersion}（当前仅支持 v${SCHEMA_VERSION}）`);
  }
  if (raw.records !== undefined && !Array.isArray(raw.records)) {
    throw new Error('备份文件数据结构不正确：records 应为数组');
  }
  if (raw.rules !== undefined && !Array.isArray(raw.rules)) {
    throw new Error('备份文件数据结构不正确：rules 应为数组');
  }
  if (raw.trash !== undefined && !Array.isArray(raw.trash)) {
    throw new Error('备份文件数据结构不正确：trash 应为数组');
  }
  if (raw.settings !== undefined && !isPlainObject(raw.settings)) {
    throw new Error('备份文件数据结构不正确：settings 应为对象');
  }
  if (raw.recentClosed !== undefined && !Array.isArray(raw.recentClosed)) {
    throw new Error('备份文件数据结构不正确：recentClosed 应为数组');
  }

  const records = raw.records || [];
  const rules = raw.rules || [];
  const trash = raw.trash || [];

  for (let i = 0; i < records.length; i += 1) {
    const err = validateRecord(records[i], i);
    if (err) throw new Error(`备份文件数据无效：${err}`);
  }
  for (let i = 0; i < rules.length; i += 1) {
    const err = validateRule(rules[i], i);
    if (err) throw new Error(`备份文件数据无效：${err}`);
  }
  for (let i = 0; i < trash.length; i += 1) {
    const err = validateTrash(trash[i], i);
    if (err) throw new Error(`备份文件数据无效：${err}`);
  }

  const rawRecentClosed = raw.recentClosed || [];
  const recentClosed = [];
  for (let i = 0; i < rawRecentClosed.length; i += 1) {
    const item = normalizeRecentClosedItem(rawRecentClosed[i]);
    if (!item) {
      throw new Error(`备份文件数据无效：第 ${i + 1} 条最近关闭项格式不正确`);
    }
    recentClosed.push(item);
  }
  recentClosed.sort((a, b) => b.closedAt - a.closedAt);

  const exportedAt = Number.isFinite(raw.exportedAt) ? raw.exportedAt : null;
  const payload = {
    schemaVersion: SCHEMA_VERSION,
    app: BACKUP_APP,
    exportedAt,
    records,
    rules,
    trash,
    settings: normalizeBackupSettings(raw.settings),
    recentClosed,
  };

  return {
    fileName,
    payload,
    summary: {
      exportedAt,
      records: records.length,
      rules: rules.length,
      trash: trash.length,
      recentClosed: recentClosed.length,
    },
  };
}

function runTx(stores, mode, work) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        let tx;
        try {
          tx = db.transaction(stores, mode);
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

function restoreMerge(payload) {
  return runTx(['records', 'rules', 'trash', 'kv'], 'readwrite', (tx, setResult) => {
    const recordStore = tx.objectStore('records');
    const ruleStore = tx.objectStore('rules');
    const trashStore = tx.objectStore('trash');
    const kvStore = tx.objectStore('kv');

    const recReq = recordStore.getAll();
    const ruleReq = ruleStore.getAll();
    const trashReq = trashStore.getAll();
    const settingsReq = kvStore.get('settings');
    const recentReq = kvStore.get('recentClosed');

    let pending = 5;
    const done = () => {
      pending -= 1;
      if (pending > 0) return;
      try {
        const existingRecords = recReq.result || [];
        const existingRules = ruleReq.result || [];
        const existingTrash = trashReq.result || [];
        const rawSettings = settingsReq.result ? settingsReq.result.value : null;

        const recordIds = new Set(existingRecords.map((r) => r.id));
        const addedRecords = payload.records.filter((r) => !recordIds.has(r.id));
        for (const r of addedRecords) recordStore.put(r);

        const ruleIds = new Set(existingRules.map((r) => r.id));
        const newRules = payload.rules
          .filter((r) => !ruleIds.has(r.id))
          .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
        if (newRules.length) {
          const orderedExisting = [...existingRules].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
          const merged = [...orderedExisting, ...newRules];
          merged.forEach((r, i) => {
            r.order = i;
            ruleStore.put(r);
          });
        }

        const trashIds = new Set(existingTrash.map((t) => t.id));
        const addedTrash = payload.trash.filter((t) => !trashIds.has(t.id));
        for (const t of addedTrash) trashStore.put(t);

        const backupSettings = payload.settings;
        let nextSettings;
        if (!isPlainObject(rawSettings)) {
          nextSettings = backupSettings;
        } else {
          const current = normalizeBackupSettings(rawSettings);
          nextSettings = { ...current };
          for (const key of Object.keys(backupSettings)) {
            if (key === 'ai') continue;
            if (rawSettings[key] === undefined) nextSettings[key] = backupSettings[key];
          }
          const rawAi = isPlainObject(rawSettings.ai) ? rawSettings.ai : {};
          nextSettings.ai = { ...current.ai };
          for (const key of Object.keys(backupSettings.ai)) {
            if (rawAi[key] === undefined) nextSettings.ai[key] = backupSettings.ai[key];
          }
        }
        kvStore.put({ key: 'settings', value: nextSettings });

        const existingRecent = normalizeRecentClosedList(
          recentReq.result ? recentReq.result.value : [],
        );
        const recentIds = new Set(existingRecent.map((item) => item.id));
        const addedRecent = (payload.recentClosed || []).filter((item) => !recentIds.has(item.id));
        const mergedRecent = normalizeRecentClosedList(
          [...existingRecent, ...addedRecent],
          recentClosedLimit(nextSettings),
        );
        kvStore.put({ key: 'recentClosed', value: mergedRecent });

        setResult({
          mode: 'merge',
          addedRecords: addedRecords.length,
          keptRecords: existingRecords.length,
          addedRules: newRules.length,
          keptRules: existingRules.length,
          addedTrash: addedTrash.length,
          keptTrash: existingTrash.length,
          addedRecentClosed: addedRecent.length,
          recentClosed: mergedRecent.length,
          newRecords: addedRecords,
          newRules,
          newTrash: addedTrash,
        });
      } catch (err) {
        try {
          tx.abort();
        } catch {
          /* ignore */
        }
      }
    };

    recReq.onsuccess = done;
    ruleReq.onsuccess = done;
    trashReq.onsuccess = done;
    settingsReq.onsuccess = done;
    recentReq.onsuccess = done;
    const fail = () => {
      try {
        tx.abort();
      } catch {
        /* ignore */
      }
    };
    recReq.onerror = fail;
    ruleReq.onerror = fail;
    trashReq.onerror = fail;
    settingsReq.onerror = fail;
    recentReq.onerror = fail;
  });
}

function restoreOverwrite(payload) {
  return runTx(['records', 'rules', 'trash', 'kv'], 'readwrite', (tx, setResult) => {
    const recordStore = tx.objectStore('records');
    const ruleStore = tx.objectStore('rules');
    const trashStore = tx.objectStore('trash');
    const kvStore = tx.objectStore('kv');

    recordStore.clear();
    ruleStore.clear();
    trashStore.clear();

    payload.records.forEach((r) => recordStore.put(r));
    payload.rules
      .map((r, i) => ({ r, i }))
      .sort((a, b) => (a.r.order ?? a.i) - (b.r.order ?? b.i))
      .forEach(({ r }, i) => ruleStore.put({ ...r, order: i }));
    payload.trash.forEach((t) => trashStore.put(t));

    const nextSettings = normalizeBackupSettings(payload.settings);
    const recent = normalizeRecentClosedList(
      payload.recentClosed || [],
      recentClosedLimit(nextSettings),
    );
    kvStore.put({ key: 'settings', value: nextSettings });
    kvStore.put({ key: 'recentClosed', value: recent });

    setResult({
      mode: 'overwrite',
      records: payload.records.length,
      rules: payload.rules.length,
      trash: payload.trash.length,
      recentClosed: recent.length,
    });
  });
}

export function restoreBackup(payload, mode) {
  if (mode === 'overwrite') return restoreOverwrite(payload);
  return restoreMerge(payload);
}
