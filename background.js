import { initDb, kvGet, kvSet, del } from './src/db.js';
import { cleanupExpiredTrash } from './src/trash.js';
import { saveWindowById } from './src/window-save.js';
import { undoSave } from './src/records.js';
import {
  AUTO_SNAPSHOT_ALARM,
  countWindowsTabs,
  createAutoSnapshot,
  createAutoSnapshotFromCompact,
  syncAutoSnapshotAlarm,
} from './src/snapshots.js';
import {
  HEARTBEAT_ALARM,
  detectCrashOnStartup,
  ensureHeartbeatAlarm,
  initNewSession,
  markCleanExit,
  markSessionActive,
  readSessionState,
  refreshSessionWindows,
  updateHeartbeat,
} from './src/session.js';
import { addRecentClosed } from './src/recent-closed.js';

const TRASH_ALARM = 'trash-cleanup';
const NOTIFICATION_ICON = 'icons/icon128.png';
const TAB_CACHE_PREFIX = 'ctrTab:';

async function ensureDataReady() {
  try {
    await initDb();
  } catch (err) {
    console.error('[CustomTabsRecord] init failed', err);
  }
  try {
    chrome.alarms.create(TRASH_ALARM, { periodInMinutes: 24 * 60 });
  } catch (err) {
    console.warn('[CustomTabsRecord] trash alarm schedule failed', err);
  }
  ensureHeartbeatAlarm();
  try {
    await syncAutoSnapshotAlarm();
  } catch (err) {
    console.error('[CustomTabsRecord] auto snapshot alarm sync failed', err);
  }
  await runTrashCleanup();
}

async function runTrashCleanup() {
  try {
    await cleanupExpiredTrash();
  } catch (err) {
    console.error('[CustomTabsRecord] trash cleanup failed', err);
  }
}

/* ---------- Tab metadata cache (survives service worker restarts) ---------- */

const tabCache = new Map();
let tabCacheLoaded = false;

function sessionStorageArea() {
  return chrome.storage && chrome.storage.session ? chrome.storage.session : null;
}

function tabCacheKey(tabId) {
  return `${TAB_CACHE_PREFIX}${tabId}`;
}

function toCacheMeta(tab) {
  if (!tab || tab.id == null) return null;
  return {
    id: tab.id,
    windowId: tab.windowId,
    url: tab.url || tab.pendingUrl || '',
    title: tab.title || '',
    favIconUrl: tab.favIconUrl || '',
    pinned: !!tab.pinned,
  };
}

async function initTabCache() {
  tabCache.clear();
  tabCacheLoaded = true;
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch (err) {
    console.warn('[CustomTabsRecord] tab cache init query failed', err);
  }
  const area = sessionStorageArea();
  const writes = {};
  for (const tab of tabs || []) {
    const meta = toCacheMeta(tab);
    if (!meta) continue;
    tabCache.set(meta.id, meta);
    writes[tabCacheKey(meta.id)] = meta;
  }
  if (!area) return;
  try {
    if (typeof area.get === 'function') {
      const all = await area.get(null);
      const stale = Object.keys(all || {}).filter((k) => k.startsWith(TAB_CACHE_PREFIX));
      if (stale.length && typeof area.remove === 'function') await area.remove(stale);
    }
    if (Object.keys(writes).length && typeof area.set === 'function') {
      await area.set(writes);
    }
  } catch (err) {
    console.warn('[CustomTabsRecord] tab cache persist failed', err);
  }
}

async function ensureTabCacheLoaded() {
  if (tabCacheLoaded) return;
  tabCacheLoaded = true;
  const area = sessionStorageArea();
  if (!area || typeof area.get !== 'function') return;
  try {
    const all = await area.get(null);
    for (const [key, value] of Object.entries(all || {})) {
      if (!key.startsWith(TAB_CACHE_PREFIX)) continue;
      if (value && value.id != null) tabCache.set(value.id, value);
    }
  } catch (err) {
    console.warn('[CustomTabsRecord] tab cache load failed', err);
  }
}

function cacheTab(tab) {
  const meta = toCacheMeta(tab);
  if (!meta) return;
  const prev = tabCache.get(meta.id);
  if (
    prev &&
    prev.windowId === meta.windowId &&
    prev.url === meta.url &&
    prev.title === meta.title &&
    prev.favIconUrl === meta.favIconUrl &&
    prev.pinned === meta.pinned
  ) {
    return;
  }
  tabCache.set(meta.id, meta);
  const area = sessionStorageArea();
  if (!area || typeof area.set !== 'function') return;
  try {
    const pending = area.set({ [tabCacheKey(meta.id)]: meta });
    if (pending && typeof pending.catch === 'function') pending.catch(() => {});
  } catch (err) {
    console.warn('[CustomTabsRecord] tab cache write failed', err);
  }
}

async function removeCachedTab(tabId) {
  await ensureTabCacheLoaded();
  let meta = tabCache.get(tabId) || null;
  const area = sessionStorageArea();
  if (!meta && area && typeof area.get === 'function') {
    try {
      const key = tabCacheKey(tabId);
      const res = await area.get(key);
      if (res && res[key]) meta = res[key];
    } catch (err) {
      console.warn('[CustomTabsRecord] tab cache lookup failed', err);
    }
  }
  tabCache.delete(tabId);
  if (area && typeof area.remove === 'function') {
    try {
      const pending = area.remove(tabCacheKey(tabId));
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch (err) {
      console.warn('[CustomTabsRecord] tab cache remove failed', err);
    }
  }
  return meta;
}

/* ---------- Session tracking / snapshots ---------- */

let sessionRefreshTimer = null;
let cleanExited = false;
let suppressRefreshUntil = 0;
let lastWindowCloseSnapshotAt = 0;
let windowRemoveChain = Promise.resolve();

function scheduleSessionRefresh() {
  if (cleanExited) return;
  if (Date.now() < suppressRefreshUntil) return;
  clearTimeout(sessionRefreshTimer);
  sessionRefreshTimer = setTimeout(() => {
    sessionRefreshTimer = null;
    if (cleanExited || Date.now() < suppressRefreshUntil) return;
    refreshSessionWindows().catch((err) => {
      console.error('[CustomTabsRecord] session refresh failed', err);
    });
  }, 800);
}

async function handleTabCreated(tab) {
  try {
    await ensureTabCacheLoaded();
    cacheTab(tab);
  } catch (err) {
    console.warn('[CustomTabsRecord] cache tab on create failed', err);
  }
  scheduleSessionRefresh();
}

async function handleTabUpdated(tabId, changeInfo, tab) {
  try {
    await ensureTabCacheLoaded();
    if (tab) cacheTab(tab);
  } catch (err) {
    console.warn('[CustomTabsRecord] cache tab on update failed', err);
  }
  scheduleSessionRefresh();
}

async function handleTabRemoved(tabId, removeInfo) {
  const isWindowClosing = !!(removeInfo && removeInfo.isWindowClosing);
  if (isWindowClosing) {
    suppressRefreshUntil = Date.now() + 2000;
    clearTimeout(sessionRefreshTimer);
    sessionRefreshTimer = null;
  }
  let meta = null;
  try {
    meta = await removeCachedTab(tabId);
  } catch (err) {
    console.warn('[CustomTabsRecord] tab cache remove failed', err);
  }
  if (isWindowClosing) return;
  if (meta && (meta.url || meta.title)) {
    try {
      await addRecentClosed(meta);
    } catch (err) {
      console.error('[CustomTabsRecord] recent closed add failed', err);
    }
  }
  scheduleSessionRefresh();
}

async function handleTabReplaced(addedTabId, removedTabId) {
  try {
    await ensureTabCacheLoaded();
    await removeCachedTab(removedTabId);
    if (chrome.tabs && typeof chrome.tabs.get === 'function') {
      const tab = await chrome.tabs.get(addedTabId);
      if (tab) cacheTab(tab);
    }
  } catch (err) {
    console.warn('[CustomTabsRecord] handle tab replaced failed', err);
  }
  scheduleSessionRefresh();
}

async function handleWindowCreated() {
  cleanExited = false;
  suppressRefreshUntil = 0;
  try {
    const prev = await readSessionState();
    if (!prev || prev.cleanExit) await markSessionActive();
  } catch (err) {
    console.error('[CustomTabsRecord] session activate failed', err);
  }
  scheduleSessionRefresh();
}

async function hasNormalWindows() {
  try {
    const wins = await chrome.windows.getAll({ windowTypes: ['normal'] });
    if (Array.isArray(wins)) return wins.length > 0;
  } catch {
    /* fall through */
  }
  try {
    const wins = await chrome.windows.getAll();
    if (Array.isArray(wins)) return wins.some((w) => !w || !w.type || w.type === 'normal');
  } catch {
    /* fall through */
  }
  return true;
}

async function handleWindowRemoved() {
  let prev = null;
  try {
    prev = await readSessionState();
  } catch (err) {
    console.error('[CustomTabsRecord] read session failed', err);
  }
  const now = Date.now();
  if (prev && prev.windows && prev.windows.length) {
    const { tabCount } = countWindowsTabs(prev.windows);
    if (tabCount > 0 && now - lastWindowCloseSnapshotAt > 2000) {
      try {
        const result = await createAutoSnapshotFromCompact(prev.windows, {
          trigger: 'windowClose',
          now,
        });
        if (result) lastWindowCloseSnapshotAt = now;
      } catch (err) {
        console.error('[CustomTabsRecord] window close snapshot failed', err);
      }
    }
  }
  suppressRefreshUntil = 0;
  const remaining = await hasNormalWindows();
  if (!remaining) {
    cleanExited = true;
    clearTimeout(sessionRefreshTimer);
    sessionRefreshTimer = null;
    try {
      await markCleanExit(now);
    } catch (err) {
      console.error('[CustomTabsRecord] mark clean exit failed', err);
    }
  } else {
    scheduleSessionRefresh();
  }
}

function enqueueWindowRemoved() {
  windowRemoveChain = windowRemoveChain
    .then(handleWindowRemoved)
    .catch((err) => console.error('[CustomTabsRecord] window removed handler failed', err));
  return windowRemoveChain;
}

async function handleAutoSnapshotAlarm() {
  try {
    await createAutoSnapshot({ trigger: 'timer' });
  } catch (err) {
    console.error('[CustomTabsRecord] auto snapshot failed', err);
  }
}

async function handleHeartbeat() {
  if (cleanExited) return;
  try {
    const state = await updateHeartbeat();
    if (state && state.cleanExit) cleanExited = true;
  } catch (err) {
    console.error('[CustomTabsRecord] session heartbeat failed', err);
  }
}

async function runStartup() {
  await ensureDataReady();
  await initTabCache();
  cleanExited = false;
  suppressRefreshUntil = 0;
  try {
    const result = await detectCrashOnStartup();
    if (result && result.crashed) {
      console.warn('[CustomTabsRecord] previous session ended abnormally', result.record.id);
    }
  } catch (err) {
    console.error('[CustomTabsRecord] crash detection failed', err);
  }
  try {
    await initNewSession();
  } catch (err) {
    console.error('[CustomTabsRecord] init session failed', err);
  }
  try {
    await createAutoSnapshot({ trigger: 'startup' });
  } catch (err) {
    console.error('[CustomTabsRecord] startup snapshot failed', err);
  }
}

async function runInstalled() {
  await ensureDataReady();
  await initTabCache();
  cleanExited = false;
  suppressRefreshUntil = 0;
  try {
    const prev = await readSessionState();
    if (!prev) await initNewSession();
  } catch (err) {
    console.error('[CustomTabsRecord] session init on install failed', err);
  }
}

/* ---------- Notifications / shortcut (M7) ---------- */

function notify(id, options) {
  if (!chrome.notifications || typeof chrome.notifications.create !== 'function') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    try {
      chrome.notifications.create(
        id,
        {
          type: 'basic',
          iconUrl: chrome.runtime.getURL(NOTIFICATION_ICON),
          title: 'CustomTabsRecord',
          ...options,
        },
        () => {
          const err = chrome.runtime && chrome.runtime.lastError;
          if (err) console.warn('[CustomTabsRecord] notification failed', err.message || err);
          resolve();
        },
      );
    } catch (err) {
      console.warn('[CustomTabsRecord] notification failed', err);
      resolve();
    }
  });
}

function clearNotification(id) {
  if (!chrome.notifications || typeof chrome.notifications.clear !== 'function') return;
  try {
    chrome.notifications.clear(id, () => {
      void (chrome.runtime && chrome.runtime.lastError);
    });
  } catch {
    /* ignore */
  }
}

async function findCurrentWindowId() {
  try {
    const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    if (win && win.id != null) return win.id;
  } catch {
    /* ignore */
  }
  try {
    const win = await chrome.windows.getLastFocused();
    if (win && win.id != null) return win.id;
  } catch {
    /* ignore */
  }
  return null;
}

let shortcutBusy = false;

async function handleSaveAndClose() {
  if (shortcutBusy) return;
  shortcutBusy = true;
  try {
    const windowId = await findCurrentWindowId();
    if (windowId == null) {
      await notify(`shortcut-empty-${Date.now()}`, { message: '没有可保存的窗口' });
      return;
    }

    let result;
    try {
      result = await saveWindowById(windowId, { closeAfterSave: true });
    } catch (err) {
      console.error('[CustomTabsRecord] shortcut save failed', err);
      await notify(`shortcut-error-${Date.now()}`, {
        message: `保存失败：${err.message}，未关闭任何标签`,
      });
      return;
    }

    const { record, closedTabs, total } = result;
    let canUndo = false;
    try {
      await kvSet(`pendingUndo:${record.id}`, {
        recordId: record.id,
        closedTabs,
        createdAt: Date.now(),
      });
      canUndo = true;
    } catch (err) {
      console.error('[CustomTabsRecord] save pending undo failed', err);
    }

    const closed = closedTabs.length;
    const message = closed > 0 ? `已保存 ${total} 个标签，关闭 ${closed} 个` : `已保存 ${total} 个标签`;
    await notify(record.id, {
      message,
      ...(canUndo ? { buttons: [{ title: '撤销' }] } : {}),
    });
  } finally {
    shortcutBusy = false;
  }
}

async function handleUndoNotification(recordId) {
  const key = `pendingUndo:${recordId}`;
  let pending = null;
  try {
    pending = await kvGet(key, null);
  } catch (err) {
    console.error('[CustomTabsRecord] read pending undo failed', err);
  }
  if (!pending || pending.recordId !== recordId) {
    await notify(`undo-error-${Date.now()}`, {
      message: '撤销信息已过期，请到管理页「已保存记录」手动打开',
    });
    return;
  }

  try {
    const closedTabs = Array.isArray(pending.closedTabs) ? pending.closedTabs : [];
    const res = await undoSave(recordId, closedTabs);
    try {
      await del('kv', key);
    } catch (err) {
      console.error('[CustomTabsRecord] clear pending undo failed', err);
    }
    clearNotification(recordId);

    let message;
    if (res.failures.length) {
      message = `已重开 ${res.restoredCount} 个，${res.failures.length} 个无法重开，记录已保留`;
    } else if (res.restoredCount > 0) {
      message = `已撤销，重新打开 ${res.restoredCount} 个标签`;
    } else {
      message = '已撤销保存';
    }
    await notify(`undo-result-${Date.now()}`, { message });
  } catch (err) {
    console.error('[CustomTabsRecord] undo failed', err);
    await notify(`undo-error-${Date.now()}`, { message: `撤销失败：${err.message}` });
  }
}

/* ---------- Event listeners ---------- */

chrome.runtime.onInstalled.addListener(() => {
  runInstalled();
});

chrome.runtime.onStartup.addListener(() => {
  runStartup();
});

if (chrome.alarms && chrome.alarms.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (!alarm) return;
    if (alarm.name === TRASH_ALARM) runTrashCleanup();
    else if (alarm.name === AUTO_SNAPSHOT_ALARM) handleAutoSnapshotAlarm();
    else if (alarm.name === HEARTBEAT_ALARM) handleHeartbeat();
  });
}

if (chrome.commands && chrome.commands.onCommand) {
  chrome.commands.onCommand.addListener((command) => {
    if (command === 'save-and-close') handleSaveAndClose();
  });
}

if (chrome.notifications && chrome.notifications.onButtonClicked) {
  chrome.notifications.onButtonClicked.addListener((notificationId, buttonIndex) => {
    if (buttonIndex !== 0) return;
    handleUndoNotification(notificationId);
  });
}

if (chrome.tabs) {
  if (chrome.tabs.onCreated) {
    chrome.tabs.onCreated.addListener((tab) => {
      handleTabCreated(tab);
    });
  }
  if (chrome.tabs.onUpdated) {
    chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
      handleTabUpdated(tabId, changeInfo, tab);
    });
  }
  if (chrome.tabs.onRemoved) {
    chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
      handleTabRemoved(tabId, removeInfo);
    });
  }
  if (chrome.tabs.onMoved) chrome.tabs.onMoved.addListener(() => scheduleSessionRefresh());
  if (chrome.tabs.onAttached) chrome.tabs.onAttached.addListener(() => scheduleSessionRefresh());
  if (chrome.tabs.onDetached) chrome.tabs.onDetached.addListener(() => scheduleSessionRefresh());
  if (chrome.tabs.onReplaced) {
    chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
      handleTabReplaced(addedTabId, removedTabId);
    });
  }
}

if (chrome.tabGroups) {
  for (const name of ['onCreated', 'onUpdated', 'onRemoved']) {
    if (chrome.tabGroups[name]) {
      chrome.tabGroups[name].addListener(() => scheduleSessionRefresh());
    }
  }
}

if (chrome.windows) {
  if (chrome.windows.onCreated) {
    chrome.windows.onCreated.addListener(() => {
      handleWindowCreated();
    });
  }
  if (chrome.windows.onRemoved) {
    chrome.windows.onRemoved.addListener(() => {
      enqueueWindowRemoved();
    });
  }
}
