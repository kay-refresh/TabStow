import { getAll, put, del, getSettings, DEFAULT_SETTINGS } from './db.js';
import { readOpenWindows } from './tabs-service.js';
import { loadRules, applyRulesToWindow } from './groups.js';

export const AUTO_SNAPSHOT_ALARM = 'auto-snapshot';

function uid() {
  return crypto.randomUUID();
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function formatSnapshotTime(ts = Date.now()) {
  const d = new Date(ts);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.floor(n);
  if (i < min) return min;
  if (i > max) return max;
  return i;
}

export function getAutoSnapshotConfig(settings) {
  const s = settings || {};
  return {
    enabled:
      typeof s.autoSnapshotEnabled === 'boolean'
        ? s.autoSnapshotEnabled
        : DEFAULT_SETTINGS.autoSnapshotEnabled,
    intervalMin: clampInt(
      s.autoSnapshotIntervalMin,
      1,
      1440,
      DEFAULT_SETTINGS.autoSnapshotIntervalMin,
    ),
    keep: clampInt(s.autoSnapshotKeep, 1, 100, DEFAULT_SETTINGS.autoSnapshotKeep),
  };
}

export function modelsToRecordWindows(models, rules) {
  const out = [];
  for (const win of models || []) {
    const groups = applyRulesToWindow(win, rules);
    const recGroups = [];
    for (const g of groups || []) {
      if (!g || !Array.isArray(g.tabs) || !g.tabs.length) continue;
      recGroups.push({
        id: uid(),
        name: g.name || '未分组',
        color: g.color || undefined,
        source: g.source || 'none',
        tabs: g.tabs.map((t) => ({
          id: uid(),
          title: t.title || t.url || '无标题',
          url: t.url || '',
          favIconUrl: t.favIconUrl || '',
          pinned: !!t.pinned,
        })),
      });
    }
    if (!recGroups.length) continue;
    const title = (win.title || win.defaultTitle || '').trim() || '未命名窗口';
    out.push({ id: uid(), title, groups: recGroups });
  }
  return out;
}

export function compactWindows(models, rules) {
  return modelsToRecordWindows(models, rules).map((w) => ({
    title: w.title,
    groups: w.groups.map((g) => ({
      name: g.name,
      color: g.color || '',
      source: g.source,
      tabs: g.tabs.map((t) => ({
        title: t.title,
        url: t.url,
        favIconUrl: t.favIconUrl || '',
        pinned: !!t.pinned,
      })),
    })),
  }));
}

export function recordWindowsFromCompact(windows) {
  return (windows || [])
    .map((w) => {
      const groups = (w && Array.isArray(w.groups) ? w.groups : [])
        .filter((g) => g && Array.isArray(g.tabs) && g.tabs.length)
        .map((g) => ({
          id: uid(),
          name: g.name || '未分组',
          color: g.color || undefined,
          source: g.source || 'none',
          tabs: g.tabs.map((t) => ({
            id: uid(),
            title: t.title || t.url || '无标题',
            url: t.url || '',
            favIconUrl: t.favIconUrl || '',
            pinned: !!t.pinned,
          })),
        }));
      return {
        id: uid(),
        title: ((w && w.title) || '').trim() || '未命名窗口',
        groups,
      };
    })
    .filter((w) => w.groups.length);
}

export function countWindowsTabs(windows) {
  let windowCount = 0;
  let tabCount = 0;
  for (const w of windows || []) {
    const n = (w && Array.isArray(w.groups) ? w.groups : []).reduce(
      (m, g) => m + (g && Array.isArray(g.tabs) ? g.tabs.length : 0),
      0,
    );
    if (n > 0) {
      windowCount += 1;
      tabCount += n;
    }
  }
  return { windowCount, tabCount };
}

const TRIGGER_LABELS = {
  timer: '',
  startup: '启动 · ',
  windowClose: '窗口关闭前 · ',
};

export function snapshotName(trigger = 'timer', now = Date.now()) {
  const label = TRIGGER_LABELS[trigger] || '';
  return `自动快照 · ${label}${formatSnapshotTime(now)}`;
}

export async function readLiveRecordWindows() {
  const [models, rules] = await Promise.all([readOpenWindows(), loadRules()]);
  return modelsToRecordWindows(models, rules);
}

async function writeAutoRecord(windows, trigger, now) {
  const record = {
    id: uid(),
    name: snapshotName(trigger, now),
    kind: 'auto',
    createdAt: now,
    updatedAt: now,
    windows,
  };
  await put('records', record);
  const trimmed = await trimAutoSnapshots();
  return { record, trimmed };
}

export async function createAutoSnapshot({ trigger = 'timer', now = Date.now() } = {}) {
  const cfg = getAutoSnapshotConfig(await getSettings());
  if (!cfg.enabled) return null;
  const windows = await readLiveRecordWindows();
  if (!windows.length) return null;
  return writeAutoRecord(windows, trigger, now);
}

export async function createAutoSnapshotFromCompact(
  compact,
  { trigger = 'windowClose', now = Date.now() } = {},
) {
  const cfg = getAutoSnapshotConfig(await getSettings());
  if (!cfg.enabled) return null;
  const windows = recordWindowsFromCompact(compact);
  if (!windows.length) return null;
  return writeAutoRecord(windows, trigger, now);
}

export async function createCrashRecordFromCompact(compact, { now = Date.now() } = {}) {
  const windows = recordWindowsFromCompact(compact);
  if (!windows.length) return null;
  const record = {
    id: uid(),
    name: `上次会话 · ${formatSnapshotTime(now)}`,
    kind: 'crash',
    createdAt: now,
    updatedAt: now,
    windows,
  };
  await put('records', record);
  return record;
}

export async function trimAutoSnapshots(keep) {
  let limit = keep;
  if (!Number.isFinite(limit)) {
    limit = getAutoSnapshotConfig(await getSettings()).keep;
  }
  limit = clampInt(limit, 1, 100, DEFAULT_SETTINGS.autoSnapshotKeep);
  const records = await getAll('records');
  const autos = records
    .filter((r) => r && r.kind === 'auto')
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const remove = autos.slice(limit);
  for (const r of remove) {
    await del('records', r.id);
  }
  return remove.length;
}

export async function clearAutoSnapshots() {
  const records = await getAll('records');
  const autos = records.filter((r) => r && r.kind === 'auto');
  for (const r of autos) {
    await del('records', r.id);
  }
  return autos.length;
}

export async function syncAutoSnapshotAlarm(settings) {
  const cfg = getAutoSnapshotConfig(settings || (await getSettings()));
  if (!chrome.alarms) return cfg;
  if (typeof chrome.alarms.clear === 'function') {
    try {
      const pending = chrome.alarms.clear(AUTO_SNAPSHOT_ALARM);
      if (pending && typeof pending.then === 'function') await pending;
    } catch (err) {
      console.warn('[TabStow] auto snapshot alarm clear failed', err);
    }
  }
  if (cfg.enabled && typeof chrome.alarms.create === 'function') {
    try {
      chrome.alarms.create(AUTO_SNAPSHOT_ALARM, { periodInMinutes: cfg.intervalMin });
    } catch (err) {
      console.warn('[TabStow] auto snapshot alarm schedule failed', err);
    }
  }
  return cfg;
}
