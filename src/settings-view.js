import { h, mount } from './dom.js';
import { getSettings, saveSettings, kvGet, kvSet, del } from './db.js';
import { syncAutoSnapshotAlarm, trimAutoSnapshots } from './snapshots.js';
import { trimRecentClosed } from './recent-closed.js';
import { cleanupExpiredTrash } from './trash.js';
import { showToast } from './toast.js';
import {
  isValidAiBaseUrl,
  requestAiHostPermission,
  sanitizeAiError,
  suggestGroupNames,
  testAiConnection,
} from './ai.js';
import { readOpenWindows } from './tabs-service.js';
import { loadRules, applyRulesToWindow } from './groups.js';

const NUMBER_FIELDS = {
  autoSnapshotIntervalMin: { min: 1, max: 1440 },
  autoSnapshotKeep: { min: 1, max: 100 },
  recentClosedKeep: { min: 1, max: 1000 },
  backupReminderDays: { min: 0, max: 365 },
  trashRetentionDays: { min: 1, max: 3650 },
};

const CHECKBOX_FIELDS = new Set(['autoSnapshotEnabled', 'protectPinned']);

let container = null;
let boundContainer = null;
let active = false;
let settings = null;
let loading = true;
let error = null;
let token = 0;
let saveChain = Promise.resolve();
let aiKeyStored = false;
let aiStatus = null;
let aiBusy = false;
let aiSuggestions = null;
let aiRun = 0;

function numberField(field, label, hint, value) {
  const rule = NUMBER_FIELDS[field];
  return h(
    'label',
    { class: 'setting-field' },
    h('span', { class: 'setting-field__label' }, label),
    h('input', {
      class: 'setting-input',
      type: 'number',
      min: String(rule.min),
      max: String(rule.max),
      step: '1',
      value: String(value),
      dataset: { setting: field },
      'aria-label': label,
    }),
    hint ? h('span', { class: 'setting-field__hint' }, hint) : null,
  );
}

function checkField(field, label, hint, checked) {
  return h(
    'label',
    { class: 'setting-check' },
    h('input', {
      class: 'setting-check__input',
      type: 'checkbox',
      checked: !!checked,
      dataset: { setting: field },
      'aria-label': label,
    }),
    h(
      'span',
      { class: 'setting-check__text' },
      h('span', { class: 'setting-check__label' }, label),
      hint ? h('span', { class: 'setting-field__hint' }, hint) : null,
    ),
  );
}

function aiFieldInput(field, label, hint, value, opts = {}) {
  const { type = 'text', placeholder = '', full = false, autocomplete = 'off' } = opts;
  return h(
    'label',
    { class: `setting-field${full ? ' settings-grid__full' : ''}` },
    h('span', { class: 'setting-field__label' }, label),
    h('input', {
      class: `setting-input${full ? ' setting-input--wide' : ''}`,
      type,
      value: value == null ? '' : String(value),
      placeholder,
      autocomplete,
      spellcheck: false,
      autocapitalize: 'off',
      dataset: { aiField: field },
      'aria-label': label,
    }),
    hint ? h('span', { class: 'setting-field__hint' }, hint) : null,
  );
}

function aiEnabledCheck(checked) {
  return h(
    'label',
    { class: 'setting-check settings-grid__full' },
    h('input', {
      class: 'setting-check__input',
      type: 'checkbox',
      checked: !!checked,
      dataset: { aiField: 'enabled' },
      'aria-label': '启用 AI 增强',
    }),
    h(
      'span',
      { class: 'setting-check__text' },
      h('span', { class: 'setting-check__label' }, '启用 AI 增强'),
      h(
        'span',
        { class: 'setting-field__hint' },
        '仅影响之后手动保存的记录；关闭时完全离线，不发起任何 AI 请求。',
      ),
    ),
  );
}

function aiStatusNode() {
  const type = aiStatus && aiStatus.type ? ` ai-status--${aiStatus.type}` : '';
  return h(
    'div',
    {
      class: `ai-status${type}`,
      role: 'status',
      'aria-live': 'polite',
      hidden: !aiStatus,
      dataset: { aiStatus: '1' },
    },
    aiStatus ? aiStatus.message : '',
  );
}

function aiSuggestionsNode() {
  const host = h('div', { class: 'ai-suggestions', dataset: { aiSuggestions: '1' } });
  appendAiSuggestions(host);
  return host;
}

function appendAiSuggestions(host) {
  if (!host) return;
  host.replaceChildren();
  if (!aiSuggestions) {
    host.hidden = true;
    return;
  }
  host.hidden = false;
  const { summary, items } = aiSuggestions;
  if (summary) {
    host.append(h('p', { class: 'ai-suggestions__summary' }, `摘要建议：${summary}`));
  }
  if (items && items.length) {
    host.append(h('p', { class: 'ai-suggestions__title' }, '分组命名建议（仅预览，不写入记录）'));
    host.append(
      h(
        'ul',
        { class: 'ai-suggestions__list' },
        items.map((s) =>
          h('li', { class: 'ai-suggestions__item' }, `${s.originalName} → ${s.suggestedName}`),
        ),
      ),
    );
  } else {
    host.append(h('p', { class: 'setting-field__hint' }, 'AI 未返回分组命名建议。'));
  }
}

function getAiField(field) {
  if (!container) return null;
  return container.querySelector(`[data-ai-field="${field}"]`);
}

function readAiForm() {
  const enabledEl = getAiField('enabled');
  const baseEl = getAiField('baseUrl');
  const modelEl = getAiField('model');
  const keyEl = getAiField('apiKey');
  return {
    enabled: !!(enabledEl && enabledEl.checked),
    baseUrl: baseEl ? baseEl.value.trim() : '',
    model: modelEl ? modelEl.value.trim() : '',
    apiKeyInput: keyEl ? keyEl.value.trim() : '',
  };
}

function validateAiFormForTest(form) {
  if (!form.baseUrl) return '请先填写 Base URL';
  if (!isValidAiBaseUrl(form.baseUrl)) return 'Base URL 无效（需 http:// 或 https://）';
  if (!form.model) return '请先填写 Model';
  if (!form.apiKeyInput && !aiKeyStored) return '请先填写 API Key';
  return '';
}

function setAiStatus(type, message) {
  aiStatus = type ? { type, message } : null;
  if (!active || !container) return;
  const el = container.querySelector('[data-ai-status]');
  if (!el) return;
  el.className = `ai-status${type ? ` ai-status--${type}` : ''}`;
  el.textContent = message || '';
  el.hidden = !type;
}

function updateAiControls() {
  if (!active || !container) return;
  const setDisabled = (act, disabled) => {
    const el = container.querySelector(`[data-act="${act}"]`);
    if (el) el.disabled = disabled;
  };
  setDisabled('ai-save', aiBusy);
  setDisabled('ai-clear-key', aiBusy || !aiKeyStored);
  setDisabled('ai-test', aiBusy);
  setDisabled('ai-suggest', aiBusy);
  const keyEl = getAiField('apiKey');
  if (keyEl) keyEl.placeholder = aiKeyStored ? '已保存（留空保持不变）' : '请输入 API Key';
}

function setAiBusy(value) {
  aiBusy = value;
  updateAiControls();
}

function resetAiEnabledToSaved() {
  const enabledEl = getAiField('enabled');
  if (enabledEl) enabledEl.checked = !!(settings && settings.ai && settings.ai.enabled);
}

async function saveAiSettings() {
  if (aiBusy) return;
  const form = readAiForm();
  if (form.baseUrl && !isValidAiBaseUrl(form.baseUrl)) {
    setAiStatus('error', 'Base URL 无效（需 http:// 或 https://）');
    return;
  }
  if (form.enabled) {
    if (!form.baseUrl) {
      setAiStatus('error', '启用 AI 前请填写 Base URL');
      return;
    }
    if (!form.model) {
      setAiStatus('error', '启用 AI 前请填写 Model');
      return;
    }
    if (!form.apiKeyInput && !aiKeyStored) {
      setAiStatus('error', '启用 AI 前请填写 API Key');
      return;
    }
  }
  const run = ++aiRun;
  setAiBusy(true);
  setAiStatus('info', '正在保存 AI 设置…');
  try {
    if (form.enabled) {
      const allowed = await requestAiHostPermission(form.baseUrl);
      if (run !== aiRun || !active) return;
      if (!allowed) {
        resetAiEnabledToSaved();
        setAiStatus('error', '未授予该域名的访问权限，AI 设置未保存。');
        return;
      }
    }
    if (run !== aiRun || !active) return;
    const next = await saveSettings({
      ai: { enabled: form.enabled, baseUrl: form.baseUrl, model: form.model },
    });
    if (form.apiKeyInput) {
      await kvSet('aiApiKey', form.apiKeyInput);
      aiKeyStored = true;
    }
    if (run !== aiRun || !active) return;
    settings = next;
    const keyEl = getAiField('apiKey');
    if (keyEl) keyEl.value = '';
    updateAiControls();
    setAiStatus('success', form.enabled ? 'AI 设置已保存并启用。' : 'AI 设置已保存（当前未启用）。');
    showToast({ message: 'AI 设置已保存', type: 'success', duration: 2500 });
  } catch (err) {
    if (run !== aiRun || !active) return;
    setAiStatus('error', `保存 AI 设置失败：${sanitizeAiError(err, form.apiKeyInput)}`);
  } finally {
    if (run === aiRun && active) setAiBusy(false);
  }
}

async function clearAiKey() {
  if (aiBusy) return;
  const run = ++aiRun;
  setAiBusy(true);
  try {
    await del('kv', 'aiApiKey');
    if (run !== aiRun || !active) return;
    aiKeyStored = false;
    aiSuggestions = null;
    const keyEl = getAiField('apiKey');
    if (keyEl) keyEl.value = '';
    appendAiSuggestions(container.querySelector('[data-ai-suggestions]'));
    updateAiControls();
    setAiStatus('success', '已清除本机保存的 API Key；启用 AI 时需重新填写并保存。');
  } catch (err) {
    if (run !== aiRun || !active) return;
    setAiStatus('error', `清除 API Key 失败：${sanitizeAiError(err, '')}`);
  } finally {
    if (run === aiRun && active) setAiBusy(false);
  }
}

async function runAiTest() {
  if (aiBusy) return;
  const form = readAiForm();
  const issue = validateAiFormForTest(form);
  if (issue) {
    setAiStatus('error', issue);
    return;
  }
  const run = ++aiRun;
  let usedKey = form.apiKeyInput;
  setAiBusy(true);
  setAiStatus('info', '正在测试 AI 连接…');
  try {
    const allowed = await requestAiHostPermission(form.baseUrl);
    if (run !== aiRun || !active) return;
    if (!allowed) {
      setAiStatus('error', '未授予该域名的访问权限');
      return;
    }
    if (!usedKey) {
      const stored = await kvGet('aiApiKey', '');
      usedKey = typeof stored === 'string' ? stored.trim() : '';
    }
    if (run !== aiRun || !active) return;
    if (!usedKey) {
      setAiStatus('error', '未填写 API Key');
      return;
    }
    const config = { enabled: true, baseUrl: form.baseUrl, model: form.model, apiKey: usedKey };
    const { sample } = await testAiConnection(config);
    if (run !== aiRun || !active) return;
    setAiStatus('success', `连接成功${sample ? `：${sample}` : ''}`);
  } catch (err) {
    if (run !== aiRun || !active) return;
    setAiStatus('error', `连接失败：${sanitizeAiError(err, usedKey)}`);
  } finally {
    if (run === aiRun && active) setAiBusy(false);
  }
}

async function runAiSuggest() {
  if (aiBusy) return;
  const form = readAiForm();
  const issue = validateAiFormForTest(form);
  if (issue) {
    setAiStatus('error', issue);
    return;
  }
  const run = ++aiRun;
  let usedKey = form.apiKeyInput;
  setAiBusy(true);
  aiSuggestions = null;
  appendAiSuggestions(container && container.querySelector('[data-ai-suggestions]'));
  setAiStatus('info', '正在读取当前聚焦窗口并请求 AI 命名建议…');
  try {
    const allowed = await requestAiHostPermission(form.baseUrl);
    if (run !== aiRun || !active) return;
    if (!allowed) {
      setAiStatus('error', '未授予该域名的访问权限');
      return;
    }
    if (!usedKey) {
      const stored = await kvGet('aiApiKey', '');
      usedKey = typeof stored === 'string' ? stored.trim() : '';
    }
    if (run !== aiRun || !active) return;
    if (!usedKey) {
      setAiStatus('error', '未填写 API Key');
      return;
    }
    const windows = await readOpenWindows();
    const focused = windows.find((w) => w.focused) || windows[0];
    if (!focused) {
      setAiStatus('error', '未找到当前聚焦窗口');
      return;
    }
    const rules = await loadRules();
    const groups = applyRulesToWindow(focused, rules);
    const previewGroups = groups
      .filter((g) => g.source !== 'native' && (g.tabs || []).length)
      .map((g, i) => ({
        id: `preview-${i}`,
        name: g.name,
        source: g.source,
        tabs: g.tabs.map((t) => ({ title: t.title, url: t.url })),
      }));
    if (!previewGroups.length) {
      if (run !== aiRun || !active) return;
      setAiStatus('info', '当前聚焦窗口没有可命名的非原生分组，未调用 AI。');
      return;
    }
    const config = { enabled: true, baseUrl: form.baseUrl, model: form.model, apiKey: usedKey };
    const result = await suggestGroupNames([{ id: 'preview', groups: previewGroups }], config);
    if (run !== aiRun || !active) return;
    aiSuggestions = { summary: result.summary, items: result.suggestions };
    appendAiSuggestions(container.querySelector('[data-ai-suggestions]'));
    const count = result.suggestions.length;
    setAiStatus(
      'success',
      count
        ? `AI 返回 ${count} 条命名建议（仅预览，未写入记录）。`
        : 'AI 仅返回摘要建议（仅预览，未写入记录）。',
    );
  } catch (err) {
    if (run !== aiRun || !active) return;
    setAiStatus('error', `AI 命名测试失败：${sanitizeAiError(err, usedKey)}`);
  } finally {
    if (run === aiRun && active) setAiBusy(false);
  }
}

function render() {
  if (!active || !container) return;
  const head = h(
    'header',
    { class: 'section-head' },
    h('p', { class: 'section__kicker' }, '06 / 设置'),
    h('h2', { class: 'section__title' }, '设置'),
    h(
      'p',
      { class: 'section__desc' },
      '自动快照、最近关闭、保护置顶、备份提醒与回收站保留天数修改后立即生效；AI 增强为可选配置，需点击保存到本机。',
    ),
  );

  if (loading) {
    mount(
      container,
      h('section', { class: 'section' }, head, h('p', { class: 'empty' }, '正在读取设置…')),
    );
    return;
  }

  if (error) {
    mount(
      container,
      h(
        'section',
        { class: 'section' },
        head,
        h('p', { class: 'empty empty--error' }, `读取设置失败：${error.message || error}`),
        h(
          'div',
          {},
          h('button', { class: 'btn', type: 'button', dataset: { act: 'settings-retry' } }, '重试'),
        ),
      ),
    );
    return;
  }

  const s = settings;
  mount(
    container,
    h(
      'section',
      { class: 'section settings-section' },
      head,
      h(
        'div',
        { class: 'settings-groups' },
        h(
          'section',
          { class: 'settings-group' },
          h('h3', { class: 'settings-group__title' }, '自动快照'),
          h(
            'p',
            { class: 'settings-group__desc' },
            '定时、启动时与窗口关闭前自动保存当前所有窗口；超出保留份数的旧自动快照直接删除。',
          ),
          h(
            'div',
            { class: 'settings-grid' },
            h(
              'div',
              { class: 'settings-grid__full' },
              checkField(
                'autoSnapshotEnabled',
                '启用自动快照',
                '关闭后不再生成新的自动快照，已有记录不受影响。',
                s.autoSnapshotEnabled,
              ),
            ),
            numberField(
              'autoSnapshotIntervalMin',
              '间隔（分钟）',
              '范围 1–1440，默认 15。',
              s.autoSnapshotIntervalMin,
            ),
            numberField(
              'autoSnapshotKeep',
              '保留份数',
              '仅裁剪自动快照，范围 1–100，默认 10。',
              s.autoSnapshotKeep,
            ),
          ),
        ),
        h(
          'section',
          { class: 'settings-group' },
          h('h3', { class: 'settings-group__title' }, '最近关闭'),
          h(
            'p',
            { class: 'settings-group__desc' },
            '关闭单个标签页时自动留档，可在「当前标签」页底部查看并恢复。整窗关闭不逐条记录。',
          ),
          h(
            'div',
            { class: 'settings-grid' },
            numberField(
              'recentClosedKeep',
              '保留条数',
              '范围 1–1000，默认 100；调小时立即裁剪最旧项。',
              s.recentClosedKeep,
            ),
          ),
        ),
        h(
          'section',
          { class: 'settings-group' },
          h('h3', { class: 'settings-group__title' }, '保存与清理'),
          h(
            'div',
            { class: 'settings-grid' },
            h(
              'div',
              { class: 'settings-grid__full' },
              checkField(
                'protectPinned',
                '保存并关闭时保护置顶标签',
                '置顶标签仍会写入记录，但不会被关闭。',
                s.protectPinned,
              ),
            ),
            numberField(
              'backupReminderDays',
              '备份提醒天数（天）',
              '超过该天数未备份时在首页与 popup 提示，范围 0–365，默认 7。',
              s.backupReminderDays,
            ),
            numberField(
              'trashRetentionDays',
              '回收站保留天数（天）',
              '超过该天数的回收站项在下次清理时移除，范围 1–3650，默认 30。',
              s.trashRetentionDays,
            ),
          ),
        ),
        h(
          'section',
          { class: 'settings-group settings-group--ai' },
          h('h3', { class: 'settings-group__title' }, 'AI 增强（BYOK）'),
          h(
            'p',
            { class: 'settings-group__desc' },
            '可选，默认关闭。配置 OpenAI 兼容接口后，手动保存记录时会异步生成组名与一句话摘要；失败自动回退规则分组。',
          ),
          h(
            'div',
            { class: 'settings-grid' },
            aiEnabledCheck(s.ai && s.ai.enabled),
            aiFieldInput(
              'baseUrl',
              'Base URL',
              'OpenAI 兼容接口地址，如 https://api.openai.com/v1；启用时仅申请该域名的访问权限。',
              (s.ai && s.ai.baseUrl) || '',
              { full: true, placeholder: 'https://api.openai.com/v1', type: 'url' },
            ),
            aiFieldInput('model', 'Model', '如 gpt-4o-mini。', (s.ai && s.ai.model) || '', {
              placeholder: 'gpt-4o-mini',
            }),
            aiFieldInput(
              'apiKey',
              'API Key',
              '仅保存在本机，不会回填显示；留空表示保持已保存的 Key。',
              '',
              {
                type: 'password',
                placeholder: aiKeyStored ? '已保存（留空保持不变）' : '请输入 API Key',
                autocomplete: 'new-password',
              },
            ),
            h(
              'div',
              { class: 'settings-grid__full setting-field__hint' },
              '请求体只包含标签页标题与 URL，不包含页面内容、Cookie 或浏览历史；Key 只放在 Authorization 请求头，且不会写入备份或导出。',
            ),
            h(
              'div',
              { class: 'ai-actions settings-grid__full' },
              h(
                'button',
                { class: 'btn btn--primary', type: 'button', dataset: { act: 'ai-save' }, disabled: aiBusy },
                '保存 AI 设置',
              ),
              h(
                'button',
                { class: 'btn', type: 'button', dataset: { act: 'ai-clear-key' }, disabled: aiBusy || !aiKeyStored },
                '清除 Key',
              ),
              h(
                'button',
                { class: 'btn', type: 'button', dataset: { act: 'ai-test' }, disabled: aiBusy },
                '测试连接',
              ),
              h(
                'button',
                { class: 'btn', type: 'button', dataset: { act: 'ai-suggest' }, disabled: aiBusy },
                '用 AI 测试命名当前分组',
              ),
            ),
            aiStatusNode(),
            aiSuggestionsNode(),
          ),
        ),
        h(
          'section',
          { class: 'settings-group settings-group--note' },
          h('h3', { class: 'settings-group__title' }, '隐私与数据'),
          h(
            'p',
            { class: 'settings-group__desc' },
            'AI 为可选功能，默认关闭；未启用或调用失败时保存仍走规则分组，不阻塞保存与关闭。自动快照、崩溃恢复与导入不会调用 AI。API Key 仅存于本机 kv.aiApiKey，不进入备份与导出；清除 Key 仅删除该值。',
          ),
        ),
      ),
    ),
  );
}

async function applyChange(field, rawValue, inputEl) {
  const current = await getSettings();
  const patch = {};
  let adjusted = null;

  if (CHECKBOX_FIELDS.has(field)) {
    patch[field] = !!rawValue;
  } else if (NUMBER_FIELDS[field]) {
    const { min, max } = NUMBER_FIELDS[field];
    const text = String(rawValue == null ? '' : rawValue).trim();
    const n = Number(text);
    if (text === '' || !Number.isFinite(n)) {
      if (inputEl) inputEl.value = String(current[field]);
      showToast({ message: '请输入有效数字', type: 'error', duration: 3000 });
      return;
    }
    const clamped = Math.min(max, Math.max(min, Math.floor(n)));
    if (clamped !== n) adjusted = clamped;
    patch[field] = clamped;
    if (inputEl) inputEl.value = String(clamped);
  } else {
    return;
  }

  const next = await saveSettings(patch);

  if ('autoSnapshotEnabled' in patch || 'autoSnapshotIntervalMin' in patch) {
    await syncAutoSnapshotAlarm(next);
  }
  if ('autoSnapshotKeep' in patch) {
    await trimAutoSnapshots(next.autoSnapshotKeep);
  }
  if ('recentClosedKeep' in patch) {
    await trimRecentClosed(next.recentClosedKeep);
  }
  if ('trashRetentionDays' in patch) {
    try {
      await cleanupExpiredTrash();
    } catch (err) {
      console.warn('[CustomTabsRecord] trash cleanup after settings failed', err);
    }
  }

  if (active) {
    try {
      settings = await getSettings();
    } catch {
      settings = next;
    }
  }
  showToast({
    message: adjusted != null
      ? `设置已保存（已调整为 ${adjusted}，范围 ${NUMBER_FIELDS[field].min}–${NUMBER_FIELDS[field].max}）`
      : '设置已保存',
    type: 'success',
    duration: 2500,
  });
}

function onChange(e) {
  const input = e.target;
  if (!(input instanceof HTMLInputElement)) return;
  const field = input.dataset.setting;
  if (!field) return;
  const value = input.type === 'checkbox' ? input.checked : input.value;
  saveChain = saveChain
    .then(() => applyChange(field, value, input))
    .catch(async (err) => {
      console.error('[CustomTabsRecord] save settings failed', err);
      showToast({ message: `保存设置失败：${err.message || err}`, type: 'error', duration: 5000 });
      await refresh();
    });
}

function onClick(e) {
  const btn = e.target.closest('[data-act]');
  if (!btn || !container || !container.contains(btn)) return;
  switch (btn.dataset.act) {
    case 'settings-retry':
      refresh();
      break;
    case 'ai-save':
      void saveAiSettings();
      break;
    case 'ai-clear-key':
      void clearAiKey();
      break;
    case 'ai-test':
      void runAiTest();
      break;
    case 'ai-suggest':
      void runAiSuggest();
      break;
    default:
      break;
  }
}

async function refresh() {
  const my = ++token;
  try {
    const [s, key] = await Promise.all([getSettings(), kvGet('aiApiKey', '')]);
    if (my !== token) return;
    settings = s;
    aiKeyStored = typeof key === 'string' && !!key.trim();
    error = null;
  } catch (err) {
    if (my !== token) return;
    error = err;
  }
  loading = false;
  render();
}

export function attachSettingsView(el) {
  container = el;
  active = true;
  if (boundContainer !== el) {
    boundContainer = el;
    el.addEventListener('change', onChange);
    el.addEventListener('click', onClick);
  }
  aiKeyStored = false;
  aiStatus = null;
  aiBusy = false;
  aiSuggestions = null;
  aiRun += 1;
  loading = true;
  error = null;
  render();
  refresh();
}

export function detachSettingsView() {
  active = false;
  token += 1;
  aiRun += 1;
  aiBusy = false;
}
