import { h, mount } from './dom.js';
import { getAll, put, del } from './db.js';
import { showToast } from './toast.js';

const state = {
  rules: [],
  loading: true,
  error: null,
  editing: null,
  draft: { match: 'domain', pattern: '', groupName: '' },
  formError: '',
  focusField: null,
  draggingId: null,
};

let container = null;
let boundContainer = null;
let active = false;
let listenersBound = false;
let renderTimer = null;
let busy = false;

function uid() {
  return crypto.randomUUID();
}

function formatTime(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function matchLabel(match) {
  return match === 'contains' ? '包含' : '域名后缀';
}

function sortRules(rules) {
  return [...rules].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

function normalizePattern(match, raw) {
  let p = (raw || '').trim();
  if (match === 'domain') {
    p = p.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    p = p.split(/[/?#]/)[0];
    p = p.replace(/^(\*\.|\.)+/, '');
    p = p.replace(/:\d+$/, '');
    p = p.replace(/\.+$/, '');
    p = p.toLowerCase();
  } else {
    p = p.toLowerCase();
  }
  return p;
}

function validateDraft(rawPattern, match, pattern, groupName, excludeId) {
  if (!groupName) return { error: '请填写组名', field: 'groupName' };
  if (!rawPattern.trim()) return { error: '请填写模式文本', field: 'pattern' };
  if (match === 'domain' && (!pattern || /[\s/]/.test(pattern))) {
    return { error: '请填写有效的域名（如 example.com）', field: 'pattern' };
  }
  const dup = state.rules.some(
    (r) =>
      r.id !== excludeId &&
      r.match === match &&
      normalizePattern(r.match, r.pattern) === pattern &&
      (r.groupName || '').trim().toLowerCase() === groupName.toLowerCase(),
  );
  if (dup) return { error: '已存在相同的规则', field: 'pattern' };
  return null;
}

async function refresh() {
  try {
    const rules = await getAll('rules');
    state.rules = sortRules(rules);
    state.error = null;
  } catch (err) {
    console.error('[CustomTabsRecord] read rules failed', err);
    state.error = err;
  }
  state.loading = false;
  scheduleRender();
}

function scheduleRender() {
  if (!active || !container) return;
  if (state.editing) return;
  clearTimeout(renderTimer);
  renderTimer = setTimeout(() => {
    if (active) render();
  }, 60);
}

async function persistOrder(list) {
  list.forEach((r, i) => {
    r.order = i;
  });
  for (const r of list) {
    await put('rules', r);
  }
}

function clearDragState() {
  state.draggingId = null;
  if (!container) return;
  for (const el of container.querySelectorAll('.rule-row.is-dragging, .rule-row.is-dragover')) {
    el.classList.remove('is-dragging', 'is-dragover');
  }
}

const PATTERN_PLACEHOLDER = {
  domain: '例如 example.com（自动去协议/路径）',
  contains: '例如 文档、api、github',
};

function buildRuleForm(rule) {
  const isNew = !rule;
  const d = state.draft;

  const patternInput = h('input', {
    class: 'rule-input',
    type: 'text',
    value: d.pattern,
    maxlength: 120,
    placeholder: PATTERN_PLACEHOLDER[d.match] || PATTERN_PLACEHOLDER.domain,
    'aria-label': '模式文本',
    autocomplete: 'off',
    dataset: { ruleField: 'pattern' },
    onInput: (e) => {
      state.draft.pattern = e.target.value;
    },
    onKeydown: (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        cancelEdit();
      }
    },
  });

  const groupInput = h('input', {
    class: 'rule-input',
    type: 'text',
    value: d.groupName,
    maxlength: 40,
    placeholder: '例如 技术、AI 调研',
    'aria-label': '组名',
    autocomplete: 'off',
    dataset: { ruleField: 'groupName' },
    onInput: (e) => {
      state.draft.groupName = e.target.value;
    },
    onKeydown: (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        cancelEdit();
      }
    },
  });

  const matchSel = h(
    'select',
    {
      class: 'rule-select',
      'aria-label': '匹配方式',
      onChange: (e) => {
        state.draft.match = e.target.value;
        patternInput.placeholder = PATTERN_PLACEHOLDER[e.target.value] || PATTERN_PLACEHOLDER.domain;
      },
    },
    h('option', { value: 'domain' }, '域名后缀'),
    h('option', { value: 'contains' }, '关键词包含'),
  );
  matchSel.value = d.match;

  return h(
    'form',
    {
      class: 'rule-form',
      onSubmit: (e) => {
        e.preventDefault();
        submitForm();
      },
    },
    h(
      'div',
      { class: 'rule-form__row' },
      h(
        'div',
        { class: 'rule-field rule-field--match' },
        h('label', { class: 'rule-field__label' }, '匹配方式'),
        matchSel,
      ),
      h(
        'div',
        { class: 'rule-field rule-field--grow' },
        h('label', { class: 'rule-field__label' }, '模式文本'),
        patternInput,
      ),
      h(
        'div',
        { class: 'rule-field' },
        h('label', { class: 'rule-field__label' }, '组名'),
        groupInput,
      ),
    ),
    state.formError ? h('p', { class: 'rule-form__error', role: 'alert' }, state.formError) : null,
    h(
      'div',
      { class: 'rule-form__actions' },
      h('button', { class: 'btn btn--sm btn--primary', type: 'submit', disabled: busy }, '保存规则'),
      h('button', { class: 'btn btn--sm', type: 'button', dataset: { act: 'cancel-edit' } }, '取消'),
      h(
        'span',
        { class: 'rule-hint' },
        isNew
          ? '保存后立即对「当前标签」分组生效；原生分组优先于规则。'
          : rule.createdAt
            ? `创建于 ${formatTime(rule.createdAt)}`
            : '',
      ),
    ),
  );
}

function renderRuleRow(rule, index, total) {
  if (state.editing === rule.id) {
    return h('li', { class: 'rule-row is-editing', dataset: { ruleId: rule.id } }, buildRuleForm(rule));
  }

  const enabled = rule.enabled !== false;

  const handle = h(
    'button',
    {
      class: 'rule-row__handle',
      type: 'button',
      draggable: true,
      title: '拖拽排序',
      'aria-label': '拖拽排序',
      dataset: { ruleHandle: rule.id },
    },
    '⋮⋮',
  );

  const checkbox = h('input', {
    class: 'tab-row__check',
    type: 'checkbox',
    checked: enabled,
    'aria-label': `启用规则 ${rule.pattern} → ${rule.groupName}`,
    onChange: async (e) => {
      await toggleRule(rule.id, e.target.checked);
    },
  });

  const row = h(
    'li',
    { class: `rule-row${enabled ? '' : ' is-disabled'}`, dataset: { ruleId: rule.id } },
    handle,
    h('span', { class: 'rule-row__no' }, String(index + 1).padStart(2, '0')),
    h(
      'div',
      { class: 'rule-row__main' },
      h('span', { class: 'rule-row__match' }, matchLabel(rule.match)),
      h('span', { class: 'rule-row__pattern' }, rule.pattern),
      h('span', { class: 'rule-row__arrow' }, '→'),
      h('span', { class: 'rule-row__group' }, rule.groupName),
      rule.createdAt
        ? h('span', { class: 'rule-row__time', title: '创建时间' }, formatTime(rule.createdAt))
        : null,
    ),
    h('label', { class: 'rule-row__toggle' }, checkbox, h('span', {}, '启用')),
    h(
      'div',
      { class: 'rule-row__actions' },
      h(
        'button',
        {
          class: 'link-btn',
          type: 'button',
          'aria-label': '上移',
          dataset: { act: 'move-up', ruleId: rule.id },
          disabled: index === 0,
        },
        '↑',
      ),
      h(
        'button',
        {
          class: 'link-btn',
          type: 'button',
          'aria-label': '下移',
          dataset: { act: 'move-down', ruleId: rule.id },
          disabled: index === total - 1,
        },
        '↓',
      ),
      h('button', { class: 'link-btn', type: 'button', dataset: { act: 'edit-rule', ruleId: rule.id } }, '编辑'),
      h(
        'button',
        {
          class: 'link-btn link-btn--danger',
          type: 'button',
          dataset: { act: 'delete-rule', ruleId: rule.id },
        },
        '删除',
      ),
    ),
  );

  handle.addEventListener('dragstart', (e) => {
    if (state.editing !== null) {
      e.preventDefault();
      return;
    }
    state.draggingId = rule.id;
    row.classList.add('is-dragging');
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', rule.id);
    }
  });
  handle.addEventListener('dragend', () => clearDragState());

  row.addEventListener('dragover', (e) => {
    if (!state.draggingId || state.draggingId === rule.id) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    if (!row.classList.contains('is-dragover')) {
      for (const el of container.querySelectorAll('.rule-row.is-dragover')) el.classList.remove('is-dragover');
      row.classList.add('is-dragover');
    }
  });
  row.addEventListener('dragleave', (e) => {
    if (!row.contains(e.relatedTarget)) row.classList.remove('is-dragover');
  });
  row.addEventListener('drop', (e) => {
    if (!state.draggingId || state.draggingId === rule.id) return;
    e.preventDefault();
    const draggedId = state.draggingId;
    const rect = row.getBoundingClientRect();
    const after = e.clientY > rect.top + rect.height / 2;
    clearDragState();
    reorderRule(draggedId, rule.id, after);
  });

  return row;
}

function render() {
  if (!active || !container) return;
  clearTimeout(renderTimer);
  if (state.editing && state.editing !== 'new' && !state.rules.some((r) => r.id === state.editing)) {
    state.editing = null;
  }

  const head = h(
    'header',
    { class: 'section-head' },
    h('p', { class: 'section__kicker' }, '03 / 分组规则'),
    h('h2', { class: 'section__title' }, '分组规则'),
    h(
      'p',
      { class: 'section__desc' },
      '配置域名或关键词到组名的自动分组规则。按顺序先命中先用，原生分组优先于规则；仅影响「当前标签」展示与之后保存的记录，不修改已有记录。',
    ),
  );

  if (state.loading && !state.rules.length) {
    mount(container, h('section', { class: 'section rules-section' }, head, h('p', { class: 'empty' }, '正在读取规则…')));
    return;
  }

  if (state.error && !state.rules.length) {
    mount(
      container,
      h(
        'section',
        { class: 'section rules-section' },
        head,
        h('p', { class: 'empty empty--error' }, `读取规则失败：${state.error.message || state.error}`),
        h('div', {}, h('button', { class: 'btn', type: 'button', dataset: { act: 'retry' } }, '重试')),
      ),
    );
    return;
  }

  const enabledCount = state.rules.filter((r) => r.enabled !== false).length;
  const formOpen = state.editing !== null;

  const toolbar = h(
    'div',
    { class: 'rules-toolbar' },
    h(
      'button',
      { class: 'btn btn--primary', type: 'button', dataset: { act: 'new-rule' }, disabled: formOpen },
      '新增规则',
    ),
    h('span', { class: 'rule-hint' }, '按顺序先命中先用；原生分组优先于规则。'),
    h('span', { class: 'rules-count' }, `共 ${state.rules.length} 条 · 启用 ${enabledCount} 条`),
  );

  const newForm = state.editing === 'new' ? buildRuleForm(null) : null;

  let list;
  if (!state.rules.length) {
    list =
      state.editing === 'new'
        ? null
        : h(
            'p',
            { class: 'empty' },
            '还没有分组规则。点击「新增规则」创建，例如：域名 example.com → 组「技术」。',
          );
  } else {
    list = h('ul', { class: 'rule-list' }, state.rules.map((r, i) => renderRuleRow(r, i, state.rules.length)));
  }

  mount(
    container,
    h(
      'section',
      { class: 'section rules-section' },
      head,
      state.error ? h('p', { class: 'inline-error' }, `刷新失败：${state.error.message || state.error}`) : null,
      toolbar,
      newForm,
      list,
    ),
  );

  if (state.focusField) {
    const field = state.focusField;
    state.focusField = null;
    const input = container.querySelector(`[data-rule-field="${field}"]`);
    if (input) {
      input.focus();
      try {
        input.select();
      } catch {
        /* ignore */
      }
    }
  }
}

function newRule() {
  if (state.editing !== null) return;
  state.editing = 'new';
  state.draft = { match: 'domain', pattern: '', groupName: '' };
  state.formError = '';
  state.focusField = 'pattern';
  render();
}

function editRule(ruleId) {
  if (state.editing !== null) return;
  const rule = state.rules.find((r) => r.id === ruleId);
  if (!rule) return;
  state.editing = ruleId;
  state.draft = {
    match: rule.match === 'contains' ? 'contains' : 'domain',
    pattern: rule.pattern || '',
    groupName: rule.groupName || '',
  };
  state.formError = '';
  state.focusField = 'pattern';
  render();
}

function cancelEdit() {
  state.editing = null;
  state.formError = '';
  state.focusField = null;
  render();
}

async function submitForm() {
  if (busy || !state.editing) return;
  const d = state.draft;
  const match = d.match === 'contains' ? 'contains' : 'domain';
  const pattern = normalizePattern(match, d.pattern);
  const groupName = (d.groupName || '').trim();
  const excludeId = state.editing === 'new' ? null : state.editing;
  const err = validateDraft(d.pattern || '', match, pattern, groupName, excludeId);
  if (err) {
    state.formError = err.error;
    state.focusField = err.field;
    render();
    return;
  }

  const editingId = state.editing;
  const isNew = editingId === 'new';
  busy = true;
  try {
    if (isNew) {
      const nextOrder =
        state.rules.reduce((m, r) => Math.max(m, Number.isFinite(r.order) ? r.order : -1), -1) + 1;
      await put('rules', {
        id: uid(),
        match,
        pattern,
        groupName,
        enabled: true,
        order: nextOrder,
        createdAt: Date.now(),
      });
      showToast({ message: '已新增规则', type: 'success', duration: 2500 });
    } else {
      const rule = state.rules.find((r) => r.id === editingId);
      if (rule) {
        rule.match = match;
        rule.pattern = pattern;
        rule.groupName = groupName;
        await put('rules', rule);
        showToast({ message: '已保存规则', type: 'success', duration: 2500 });
      }
    }
    state.editing = null;
    state.formError = '';
    state.focusField = null;
    state.draft = { match: 'domain', pattern: '', groupName: '' };
    await refresh();
  } catch (e) {
    console.error('[CustomTabsRecord] save rule failed', e);
    showToast({ message: `保存规则失败：${e.message}`, type: 'error', duration: 6000 });
  } finally {
    busy = false;
  }
  if (active) render();
}

async function toggleRule(ruleId, checked) {
  if (busy) return;
  const rule = state.rules.find((r) => r.id === ruleId);
  if (!rule) return;
  const prev = rule.enabled !== false;
  rule.enabled = checked;
  busy = true;
  try {
    await put('rules', rule);
  } catch (err) {
    rule.enabled = prev;
    console.error('[CustomTabsRecord] toggle rule failed', err);
    showToast({ message: `更新规则失败：${err.message}`, type: 'error', duration: 5000 });
  } finally {
    busy = false;
  }
  if (active) render();
}

async function deleteRule(ruleId) {
  if (busy) return;
  const rule = state.rules.find((r) => r.id === ruleId);
  if (!rule) return;
  busy = true;
  try {
    await del('rules', ruleId);
    state.rules = state.rules.filter((r) => r.id !== ruleId);
    if (state.editing === ruleId) state.editing = null;
    showToast({
      message: '已删除规则',
      type: 'success',
      actionLabel: '撤销',
      duration: 6000,
      onAction: async () => {
        await put('rules', rule);
        showToast({ message: '已恢复规则', type: 'success', duration: 2500 });
        await refresh();
      },
    });
  } catch (err) {
    console.error('[CustomTabsRecord] delete rule failed', err);
    showToast({ message: `删除规则失败：${err.message}`, type: 'error', duration: 6000 });
    await refresh();
  } finally {
    busy = false;
  }
  if (active) render();
}

async function moveRule(ruleId, dir) {
  if (busy) return;
  const idx = state.rules.findIndex((r) => r.id === ruleId);
  const target = idx + dir;
  if (idx === -1 || target < 0 || target >= state.rules.length) return;
  const next = [...state.rules];
  [next[idx], next[target]] = [next[target], next[idx]];
  busy = true;
  try {
    await persistOrder(next);
    state.rules = next;
  } catch (err) {
    console.error('[CustomTabsRecord] reorder rules failed', err);
    showToast({ message: `调整顺序失败：${err.message}`, type: 'error', duration: 6000 });
    await refresh();
  } finally {
    busy = false;
  }
  if (active) render();
}

async function reorderRule(draggedId, targetId, after) {
  if (busy) return;
  const list = [...state.rules];
  const fromIdx = list.findIndex((r) => r.id === draggedId);
  if (fromIdx === -1) return;
  const [dragged] = list.splice(fromIdx, 1);
  const targetIdx = list.findIndex((r) => r.id === targetId);
  if (targetIdx === -1) return;
  const insertAt = targetIdx + (after ? 1 : 0);
  const next = [...list.slice(0, insertAt), dragged, ...list.slice(insertAt)];
  if (next.every((r, i) => r.id === state.rules[i].id)) return;
  busy = true;
  try {
    await persistOrder(next);
    state.rules = next;
  } catch (err) {
    console.error('[CustomTabsRecord] drag reorder rules failed', err);
    showToast({ message: `调整顺序失败：${err.message}`, type: 'error', duration: 6000 });
    await refresh();
  } finally {
    busy = false;
  }
  if (active) render();
}

function onClick(e) {
  const btn = e.target.closest('[data-act]');
  if (!btn || !container.contains(btn)) return;
  const act = btn.dataset.act;
  const ruleId = btn.dataset.ruleId;

  switch (act) {
    case 'retry':
      state.loading = true;
      state.error = null;
      render();
      refresh();
      break;
    case 'new-rule':
      newRule();
      break;
    case 'cancel-edit':
      cancelEdit();
      break;
    case 'edit-rule':
      editRule(ruleId);
      break;
    case 'delete-rule':
      deleteRule(ruleId);
      break;
    case 'move-up':
      moveRule(ruleId, -1);
      break;
    case 'move-down':
      moveRule(ruleId, 1);
      break;
    default:
      break;
  }
}

export function attachRulesView(el) {
  container = el;
  active = true;

  if (boundContainer !== el) {
    boundContainer = el;
    el.addEventListener('click', onClick);
  }

  if (!listenersBound) {
    listenersBound = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && active) refresh();
    });
    window.addEventListener('focus', () => {
      if (active) refresh();
    });
  }

  render();
  refresh();
}

export function detachRulesView() {
  active = false;
  clearTimeout(renderTimer);
  clearDragState();
  state.editing = null;
  state.formError = '';
  state.focusField = null;
}
