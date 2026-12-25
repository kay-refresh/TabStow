import { kvGet, kvSet, del, get } from './db.js';
import { readOpenWindows } from './tabs-service.js';
import { loadRules } from './groups.js';
import {
  compactWindows,
  createCrashRecordFromCompact,
  countWindowsTabs,
} from './snapshots.js';

export const HEARTBEAT_ALARM = 'session-heartbeat';
export const SESSION_HEARTBEAT_PERIOD_MIN = 1;

function uid() {
  return crypto.randomUUID();
}

export async function readSessionState() {
  const s = await kvGet('sessionState', null);
  if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
  return {
    sessionId: typeof s.sessionId === 'string' ? s.sessionId : '',
    lastHeartbeatAt: Number.isFinite(s.lastHeartbeatAt) ? s.lastHeartbeatAt : null,
    cleanExit: s.cleanExit === true,
    updatedAt: Number.isFinite(s.updatedAt) ? s.updatedAt : null,
    windows: Array.isArray(s.windows) ? s.windows : [],
  };
}

export async function readLiveCompactWindows() {
  const [models, rules] = await Promise.all([readOpenWindows(), loadRules()]);
  return compactWindows(models, rules);
}

function makeState({ sessionId, cleanExit = false, windows = [], now = Date.now() } = {}) {
  return {
    sessionId: sessionId || uid(),
    lastHeartbeatAt: now,
    cleanExit: !!cleanExit,
    updatedAt: now,
    windows,
  };
}

export async function initNewSession(now = Date.now()) {
  const windows = await readLiveCompactWindows();
  const state = makeState({ cleanExit: false, windows, now });
  await kvSet('sessionState', state);
  return state;
}

export async function markSessionActive(now = Date.now()) {
  const prev = await readSessionState();
  const state = makeState({
    sessionId: prev && prev.sessionId ? prev.sessionId : undefined,
    cleanExit: false,
    windows: [],
    now,
  });
  await kvSet('sessionState', state);
  return state;
}

export async function refreshSessionWindows(now = Date.now()) {
  const prev = await readSessionState();
  const windows = await readLiveCompactWindows();
  const state = makeState({
    sessionId: prev && prev.sessionId ? prev.sessionId : undefined,
    cleanExit: false,
    windows,
    now,
  });
  await kvSet('sessionState', state);
  return state;
}

export async function markCleanExit(now = Date.now()) {
  const prev = await readSessionState();
  const state = makeState({
    sessionId: prev && prev.sessionId ? prev.sessionId : undefined,
    cleanExit: true,
    windows: prev ? prev.windows : [],
    now,
  });
  await kvSet('sessionState', state);
  return state;
}

export async function updateHeartbeat(now = Date.now()) {
  const prev = await readSessionState();
  if (!prev) return initNewSession(now);
  if (prev.cleanExit) return prev;
  const state = {
    ...prev,
    lastHeartbeatAt: now,
    updatedAt: now,
  };
  await kvSet('sessionState', state);
  return state;
}

export async function detectCrashOnStartup(now = Date.now()) {
  const prev = await readSessionState();
  if (!prev || prev.cleanExit !== false) {
    return { crashed: false, previous: prev, record: null };
  }
  const { tabCount, windowCount } = countWindowsTabs(prev.windows);
  if (!tabCount) return { crashed: false, previous: prev, record: null };
  const handled = await kvGet('crashHandledSessionId', null);
  if (prev.sessionId && handled === prev.sessionId) {
    return { crashed: false, previous: prev, record: null };
  }
  const record = await createCrashRecordFromCompact(prev.windows, { now });
  if (!record) return { crashed: false, previous: prev, record: null };
  await kvSet('crashPrompt', {
    recordId: record.id,
    createdAt: now,
    tabCount,
    windowCount,
  });
  if (prev.sessionId) await kvSet('crashHandledSessionId', prev.sessionId);
  return { crashed: true, previous: prev, record, tabCount, windowCount };
}

export async function getCrashPromptRecord() {
  const prompt = await kvGet('crashPrompt', null);
  if (!prompt || typeof prompt.recordId !== 'string' || !prompt.recordId) return null;
  const record = await get('records', prompt.recordId);
  if (!record) {
    await del('kv', 'crashPrompt');
    return null;
  }
  return { prompt, record };
}

export async function clearCrashPrompt() {
  await del('kv', 'crashPrompt');
}

export function ensureHeartbeatAlarm() {
  if (!chrome.alarms || typeof chrome.alarms.create !== 'function') return;
  try {
    chrome.alarms.create(HEARTBEAT_ALARM, { periodInMinutes: SESSION_HEARTBEAT_PERIOD_MIN });
  } catch (err) {
    console.warn('[CustomTabsRecord] heartbeat alarm schedule failed', err);
  }
}
