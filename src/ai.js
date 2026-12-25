import { getSettings, kvGet, get, put } from './db.js';

export const AI_CONNECT_TIMEOUT_MS = 15000;
export const AI_NAMING_TIMEOUT_MS = 60000;
const MAX_TABS_PER_GROUP = 50;
const MAX_TITLE_CHARS = 100;
const MAX_URL_CHARS = 300;

export function isValidAiBaseUrl(raw) {
  const text = String(raw || '').trim();
  if (!text) return false;
  try {
    const u = new URL(text);
    return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.hostname;
  } catch {
    return false;
  }
}

export function aiEndpoint(baseUrl) {
  const trimmed = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(trimmed)) return trimmed;
  return `${trimmed}/chat/completions`;
}

export function aiHostPattern(baseUrl) {
  if (!isValidAiBaseUrl(baseUrl)) return '';
  const u = new URL(String(baseUrl).trim());
  return `${u.protocol}//${u.hostname}/*`;
}

async function permissionCall(method, arg) {
  if (typeof chrome === 'undefined' || !chrome.permissions || typeof chrome.permissions[method] !== 'function') {
    return true;
  }
  try {
    const res = chrome.permissions[method](arg);
    if (res && typeof res.then === 'function') return !!(await res);
    return !!res;
  } catch {
    return false;
  }
}

export async function hasAiHostPermission(baseUrl) {
  const pattern = aiHostPattern(baseUrl);
  if (!pattern) return false;
  return permissionCall('contains', { origins: [pattern] });
}

export async function requestAiHostPermission(baseUrl) {
  const pattern = aiHostPattern(baseUrl);
  if (!pattern) return false;
  return permissionCall('request', { origins: [pattern] });
}

export async function getAiConfig() {
  const [settings, key] = await Promise.all([getSettings(), kvGet('aiApiKey', '')]);
  const ai = (settings && settings.ai) || {};
  return {
    enabled: ai.enabled === true,
    baseUrl: typeof ai.baseUrl === 'string' ? ai.baseUrl.trim() : '',
    model: typeof ai.model === 'string' ? ai.model.trim() : '',
    apiKey: typeof key === 'string' ? key.trim() : '',
  };
}

export function getAiConfigIssue(config, { requireEnabled = true } = {}) {
  const c = config || {};
  if (requireEnabled && !c.enabled) return 'AI 未启用';
  if (!isValidAiBaseUrl(c.baseUrl)) return 'Base URL 无效';
  if (!String(c.model || '').trim()) return '未填写 Model';
  if (!String(c.apiKey || '').trim()) return '未填写 API Key';
  return '';
}

export function isAiConfigComplete(config, options) {
  return !getAiConfigIssue(config, options);
}

export function sanitizeAiError(err, apiKey) {
  const key = String(apiKey || '').trim();
  let msg = err && err.message ? String(err.message) : String(err || '');
  if (key) msg = msg.split(key).join('***');
  return msg || '未知错误';
}

function extractContent(data) {
  const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
  const content = choice && choice.message ? choice.message.content : null;
  if (typeof content === 'string' && content.trim()) return content.trim();
  if (Array.isArray(content)) {
    const text = content
      .map((part) => (typeof part === 'string' ? part : part && typeof part.text === 'string' ? part.text : ''))
      .join('')
      .trim();
    if (text) return text;
  }
  throw new Error('AI 未返回内容');
}

export async function callAiChat({
  config,
  messages,
  timeoutMs = AI_CONNECT_TIMEOUT_MS,
  timeoutMessage = '',
}) {
  const issue = getAiConfigIssue(config, { requireEnabled: false });
  if (issue) throw new Error(issue);
  const allowed = await hasAiHostPermission(config.baseUrl);
  if (!allowed) throw new Error('未授予该域名的访问权限');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let res;
    try {
      res = await fetch(aiEndpoint(config.baseUrl), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
          model: config.model,
          messages,
          temperature: 0,
        }),
        signal: controller.signal,
      });
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new Error(timeoutMessage || `AI 请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
      }
      throw new Error(`AI 请求失败：${sanitizeAiError(err, config.apiKey)}`);
    }
    if (!res || !res.ok) {
      const status = res ? res.status : '未知';
      throw new Error(`AI 接口返回 HTTP ${status}`);
    }
    let data;
    try {
      data = await res.json();
    } catch {
      throw new Error('AI 响应格式错误');
    }
    return extractContent(data);
  } catch (err) {
    const safe = sanitizeAiError(err, config.apiKey);
    throw new Error(safe);
  } finally {
    clearTimeout(timer);
  }
}

function parseAiJson(content) {
  if (typeof content !== 'string' || !content.trim()) throw new Error('AI 未返回内容');
  let text = content.trim();
  const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) text = fenced[1].trim();
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {
        /* fall through */
      }
    }
  }
  throw new Error('AI 返回内容无法解析');
}

function sampleTabs(tabs, max) {
  if (tabs.length <= max) return tabs;
  const out = [];
  const step = tabs.length / max;
  for (let i = 0; i < max; i += 1) out.push(tabs[Math.floor(i * step)]);
  return out;
}

function buildNamingMessages(windows) {
  const refs = [];
  const payloadWindows = [];
  (windows || []).forEach((win, wi) => {
    const groups = [];
    (win && Array.isArray(win.groups) ? win.groups : []).forEach((group, gi) => {
      const allTabs = (group && Array.isArray(group.tabs) ? group.tabs : [])
        .filter((t) => t && (t.url || t.title))
        .map((t) => ({
          title: String(t.title || t.url || '').trim().slice(0, MAX_TITLE_CHARS),
          url: String(t.url || '').trim().slice(0, MAX_URL_CHARS),
        }));
      if (!allTabs.length) return;
      const tabs = sampleTabs(allTabs, MAX_TABS_PER_GROUP);
      const native = group.source === 'native';
      refs.push({
        windowIndex: wi,
        groupIndex: gi,
        groupId: group.id || '',
        originalName: group.name || '未分组',
        native,
      });
      groups.push({ g: gi, native, tabs });
    });
    if (groups.length) payloadWindows.push({ w: wi, groups });
  });

  const system = [
    '你是标签页整理助手。只输出 JSON，不要输出 markdown 或额外说明。',
    '根据每个分组的标签页标题和 URL，为 native=false 的分组给出简短中文组名（2-8 个字，不要与原名重复），',
    '并为整条记录写一句不超过 40 字的中文摘要。',
    '返回格式：{"summary":"...","groups":[{"w":0,"g":1,"name":"..."}]}。',
    'native=true 的分组不要返回；信息不足时可省略对应分组。',
  ].join('');
  const user = JSON.stringify({ windows: payloadWindows });
  return {
    refs,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  };
}

export async function suggestGroupNames(windows, configOverride) {
  const config = configOverride || (await getAiConfig());
  const issue = getAiConfigIssue(config, { requireEnabled: false });
  if (issue) throw new Error(issue);
  const { refs, messages } = buildNamingMessages(windows);
  if (!refs.length) return { summary: '', suggestions: [] };

  const content = await callAiChat({
    config,
    messages,
    timeoutMs: AI_NAMING_TIMEOUT_MS,
    timeoutMessage: `命名/摘要请求超时（${AI_NAMING_TIMEOUT_MS / 1000} 秒），请检查模型速度或减少当前窗口标签页`,
  });
  const parsed = parseAiJson(content);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('AI 返回内容无法解析');
  }

  const summary = typeof parsed.summary === 'string' ? parsed.summary.trim().slice(0, 240) : '';
  const rawGroups = Array.isArray(parsed.groups) ? parsed.groups : [];
  const byKey = new Map();
  for (const item of rawGroups) {
    if (!item || typeof item !== 'object') continue;
    const w = Number(item.w);
    const g = Number(item.g);
    if (!Number.isInteger(w) || !Number.isInteger(g)) continue;
    const name = typeof item.name === 'string' ? item.name.trim().slice(0, 40) : '';
    if (!name) continue;
    byKey.set(`${w}:${g}`, name);
  }

  const suggestions = [];
  for (const ref of refs) {
    if (ref.native) continue;
    const name = byKey.get(`${ref.windowIndex}:${ref.groupIndex}`);
    if (!name) continue;
    suggestions.push({
      windowIndex: ref.windowIndex,
      groupIndex: ref.groupIndex,
      groupId: ref.groupId,
      originalName: ref.originalName,
      suggestedName: name,
    });
  }

  if (!summary && !suggestions.length) {
    throw new Error('AI 返回内容无法解析');
  }
  return { summary, suggestions };
}

function applyAiResult(record, result) {
  let renamed = 0;
  if (result && Array.isArray(result.suggestions) && result.suggestions.length) {
    const byId = new Map();
    for (const win of record.windows || []) {
      for (const group of win.groups || []) {
        if (group && group.id) byId.set(group.id, group);
      }
    }
    for (const s of result.suggestions) {
      const group = s.groupId ? byId.get(s.groupId) : null;
      if (!group || group.source === 'native') continue;
      if (!s.suggestedName || s.suggestedName === group.name) continue;
      group.name = s.suggestedName;
      renamed += 1;
    }
  }
  let summaryUpdated = false;
  if (result && typeof result.summary === 'string' && result.summary.trim()) {
    record.summary = result.summary.trim().slice(0, 240);
    summaryUpdated = true;
  }
  const changed = renamed > 0 || summaryUpdated;
  if (changed) record.updatedAt = Date.now();
  return { changed, renamed, summaryUpdated };
}

export function recordHasTabs(record) {
  for (const win of (record && record.windows) || []) {
    for (const group of win.groups || []) {
      if ((group.tabs || []).length) return true;
    }
  }
  return false;
}

function findSelectionGroup(record, item) {
  if (!record || !item) return null;
  if (item.groupId) {
    for (const win of record.windows || []) {
      for (const group of win.groups || []) {
        if (group && group.id === item.groupId) return group;
      }
    }
    return null;
  }
  const wi = Number(item.windowIndex);
  const gi = Number(item.groupIndex);
  const win = Number.isInteger(wi) ? (record.windows || [])[wi] : null;
  const group = win && Array.isArray(win.groups) && Number.isInteger(gi) ? win.groups[gi] : null;
  if (!group) return null;
  if (item.originalName && group.name !== item.originalName) return null;
  return group;
}

export async function applyAiSelectionToRecord(recordId, selection) {
  const record = await get('records', recordId);
  if (!record) return { updated: false, missing: true, renamed: 0, summaryUpdated: false };
  let renamed = 0;
  let summaryUpdated = false;
  const groups = selection && Array.isArray(selection.groups) ? selection.groups : [];
  for (const item of groups) {
    if (!item) continue;
    const group = findSelectionGroup(record, item);
    if (!group || group.source === 'native') continue;
    const name = typeof item.suggestedName === 'string' ? item.suggestedName.trim().slice(0, 40) : '';
    if (!name || name === group.name) continue;
    group.name = name;
    renamed += 1;
  }
  if (selection && selection.applySummary) {
    const summary = typeof selection.summary === 'string' ? selection.summary.trim().slice(0, 240) : '';
    if (summary && summary !== record.summary) {
      record.summary = summary;
      summaryUpdated = true;
    }
  }
  const changed = renamed > 0 || summaryUpdated;
  if (!changed) {
    return { updated: false, missing: false, renamed: 0, summaryUpdated: false, record };
  }
  record.updatedAt = Date.now();
  await put('records', record);
  return { updated: true, missing: false, renamed, summaryUpdated, record };
}

export async function enrichRecordWithAI(recordId) {
  let config = null;
  try {
    config = await getAiConfig();
    const issue = getAiConfigIssue(config);
    if (issue) return { skipped: true, reason: issue };
    if (!(await hasAiHostPermission(config.baseUrl))) {
      return { skipped: true, reason: '未授予该域名的访问权限' };
    }
    const record = await get('records', recordId);
    if (!record || record.kind !== 'manual' || !recordHasTabs(record)) {
      return { skipped: true, reason: '无需增强' };
    }
    const result = await suggestGroupNames(record.windows, config);
    const current = await get('records', recordId);
    if (!current || current.kind !== 'manual') return { skipped: true, reason: '记录已不存在' };
    const applied = applyAiResult(current, result);
    if (!applied.changed) return { updated: false, renamed: 0, summaryUpdated: false };
    await put('records', current);
    if (typeof window !== 'undefined' && window.dispatchEvent) {
      window.dispatchEvent(new CustomEvent('ctr:records-changed', { detail: { recordId } }));
    }
    return { updated: true, ...applied };
  } catch (err) {
    const safe = sanitizeAiError(err, config && config.apiKey);
    console.warn('[TabStow] AI enrich failed', safe);
    return { updated: false, error: safe };
  }
}

export async function testAiConnection(configOverride) {
  const config = configOverride || (await getAiConfig());
  const issue = getAiConfigIssue(config, { requireEnabled: false });
  if (issue) throw new Error(issue);
  const content = await callAiChat({
    config,
    messages: [
      { role: 'system', content: '你是一个连接测试助手。' },
      { role: 'user', content: '请只回复 OK' },
    ],
    timeoutMs: AI_CONNECT_TIMEOUT_MS,
    timeoutMessage: `连接测试超时（${AI_CONNECT_TIMEOUT_MS / 1000} 秒）`,
  });
  return { sample: String(content || '').trim().slice(0, 80) };
}
