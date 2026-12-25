import { h, mount } from './dom.js';
import { getAll, get, put, del } from './db.js';
import { showToast } from './toast.js';
import { openRecordInNewWindows, openRecordInCurrentWindow, openRecordTab } from './restore.js';
import { exportRecords } from './export.js';
import {
  applyAiSelectionToRecord,
  getAiConfig,
  getAiConfigIssue,
  hasAiHostPermission,
  recordHasTabs,
  sanitizeAiError,
  suggestGroupNames,
} from './ai.js';

const PAGE_SIZE = 50;

const state = {
  records: [],
  loading: true,
  error: null,
  query: '',
  groupFilter: '',
  limit: PAGE_SIZE,
  expanded: new Set(),
  editingId: null,
  draftingName: '',
  moveTabId: null,
  targetId: null,
  ai: null,
};

let container = null;
let boundContainer = null;
let active = false;
let listenersBound = false;
let renderTimer = null;
let searchTimer = null;
let busy = false;
let exporting = false;
let composing = false;
let pendingFocusId = '';
let scrollTargetId = '';
let targetTimer = null;
let aiRun = 0;

function parseFocusRecordId() {
  const raw = location.hash.replace(/^#/, '');
  const qIndex = raw.indexOf('?');
  if (qIndex === -1) return '';
  const params = new URLSearchParams(raw.slice(qIndex + 1));
  return params.get('record') || '';
}

function uid() {
  return crypto.randomUUID();
}

function formatTime(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function kindLabel(kind) {
  switch (kind) {
    case 'manual':
      return '手动';
    case 'auto':
      return '自动';
    case 'crash':
      return '崩溃恢复';
    case 'closed':
      return '最近关闭';
    case 'import':
      return '导入';
    default:
      return kind || '手动';
  }
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function totalTabs(record) {
  let n = 0;
  for (const w of record.windows || []) {
    for (const g of w.groups || []) n += (g.tabs || []).length;
  }
  return n;
}

function totalGroups(record) {
  let n = 0;
  for (const w of record.windows || []) n += (w.groups || []).length;
  return n;
}

function allGroupNames() {
  const names = new Set();
  for (const record of state.records) {
    for (const w of record.windows || []) {
      for (const g of w.groups || []) {
        if (g.name) names.add(g.name);
      }
    }
  }
  return [...names].sort((a, b) => a.localeCompare(b, 'zh'));
}

function recordMatchesQuery(record, needle) {
  if (!needle) return true;
  const parts = [record.name || '', record.summary || ''];
  for (const w of record.windows || []) {
    parts.push(w.title || '');
    for (const g of w.groups || []) {
      parts.push(g.name || '');
      for (const t of g.tabs || []) {
        parts.push(t.title || '', t.url || '');
      }
    }
  }
  return parts.some((s) => s.toLowerCase().includes(needle));
}

function recordMatchesGroup(record, groupName) {
  if (!groupName) return true;
  for (const w of record.windows || []) {
    for (const g of w.groups || []) {
      if (g.name === groupName) return true;
    }
  }
  return false;
}

function filteredRecords() {
  const needle = state.query.trim().toLowerCase();
  return state.records.filter((r) => recordMatchesGroup(r, state.groupFilter) && recordMatchesQuery(r, needle));
}

function findTab(record, tabId) {
  for (const win of record.windows || []) {
    for (const group of win.groups || []) {
      const idx = (group.tabs || []).findIndex((t) => t.id === tabId);
      if (idx !== -1) return { win, group, tab: group.tabs[idx], tabIndex: idx };
    }
  }
  return null;
}

function cleanupRecord(record) {
  for (const win of record.windows || []) {
    win.groups = (win.groups || []).filter((g) => (g.tabs || []).length > 0);
  }
  record.windows = (record.windows || []).filter((w) => (w.groups || []).length > 0);
}

function getRecord(recordId) {
  return state.records.find((r) => r.id === recordId) || null;
}

async function refresh() {
  try {
    const records = await getAll('records');
    records.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    state.records = records;
    state.error = null;
    for (const id of [...state.expanded]) {
      if (!records.some((r) => r.id === id)) state.expanded.delete(id);
    }
    if (state.ai && !records.some((r) => r.id === state.ai.recordId)) {
      state.ai = null;
      aiRun += 1;
    }
    if (pendingFocusId) {
      const focusId = pendingFocusId;
      pendingFocusId = '';
      const idx = records.findIndex((r) => r.id === focusId);
      if (idx !== -1) {
        state.limit = Math.max(state.limit, idx + 1);
        state.expanded.add(focusId);
        state.targetId = focusId;
        scrollTargetId = focusId;
        if (targetTimer) clearTimeout(targetTimer);
        targetTimer = setTimeout(() => {
          targetTimer = null;
          if (active && state.targetId === focusId) {
            state.targetId = null;
            render();
          }
        }, 2500);
      } else {
        showToast({ message: '未找到该记录，可能已被删除', type: 'error', duration: 4000 });
      }
    }
  } catch (err) {
    console.error('[TabStow] read records failed', err);
    state.error = err;
  }
  state.loading = false;
  scheduleRender();
}

function scheduleRender() {
  if (!active || !container) return;
  if (state.editingId) return;
  clearTimeout(renderTimer);
  renderTimer = setTimeout(() => {
    if (active) render();
  }, 60);
}

const RECORD_GROUP_COLOR_HEX = {
  grey: '#9aa0a6',
  blue: '#1a73e8',
  red: '#d93025',
  yellow: '#f9ab00',
  green: '#188038',
  pink: '#d01884',
  purple: '#a142f4',
  cyan: '#007b83',
  orange: '#fa903e',
};

function buildTabIcon(tab) {
  const icon = h('span', { class: 'tab-row__icon' });
  const fallbackLetter = (tab.title || '?').trim().charAt(0).toUpperCase();
  if (tab.favIconUrl) {
    const img = h('img', { class: 'tab-row__favicon', src: tab.favIconUrl, width: 16, height: 16, alt: '' });
    img.addEventListener(
      'error',
      () => {
        img.remove();
        icon.textContent = fallbackLetter;
      },
      { once: true },
    );
    icon.append(img);
  } else {
    icon.textContent = fallbackLetter;
  }
  return icon;
}

function buildMoveSelect(record, tab, currentGroupId) {
  const options = [h('option', { value: '', disabled: true }, '移动到…')];
  for (const win of record.windows || []) {
    for (const g of win.groups || []) {
      if (g.id === currentGroupId) continue;
      options.push(h('option', { value: `${win.id}::${g.id}` }, `${win.title || '未命名窗口'} / ${g.name}`));
    }
  }
  const sel = h(
    'select',
    {
      class: 'record-move-select',
      'aria-label': '移动到分组',
      dataset: { act: 'move-target', recordId: record.id, tabId: tab.id },
      onChange: (e) => {
        const v = e.target.value;
        if (v) doMoveTab(record.id, tab.id, v);
      },
    },
    options,
  );
  sel.value = '';
  return sel;
}

function renderRecordTab(record, group, tab) {
  const isMoving = state.moveTabId === tab.id;
  const canMove = totalGroups(record) > 1;
  const actions = h(
    'span',
    { class: 'tab-row__actions record-tab__actions' },
    h(
      'button',
      {
        class: 'link-btn',
        type: 'button',
        dataset: { act: 'open-record-tab', recordId: record.id, tabId: tab.id },
      },
      '打开',
    ),
    isMoving
      ? [
          buildMoveSelect(record, tab, group.id),
          h('button', { class: 'link-btn', type: 'button', dataset: { act: 'cancel-move-tab' } }, '取消'),
        ]
      : canMove
        ? h(
            'button',
            {
              class: 'link-btn',
              type: 'button',
              dataset: { act: 'begin-move-tab', recordId: record.id, tabId: tab.id },
            },
            '移动',
          )
        : null,
    h(
      'button',
      {
        class: 'link-btn link-btn--danger',
        type: 'button',
        dataset: { act: 'delete-record-tab', recordId: record.id, tabId: tab.id },
      },
      '删除',
    ),
  );

  return h(
    'li',
    { class: 'tab-row record-tab' },
    buildTabIcon(tab),
    h(
      'button',
      {
        class: 'tab-row__title',
        type: 'button',
        title: tab.url,
        dataset: { act: 'open-record-tab', recordId: record.id, tabId: tab.id },
      },
      tab.title || tab.url || '未命名',
    ),
    h('span', { class: 'tab-row__domain' }, hostOf(tab.url)),
    tab.pinned ? h('span', { class: 'tag' }, '置顶') : null,
    actions,
  );
}

function aiGroupKey(item) {
  return `${item.windowIndex}:${item.groupIndex}`;
}

function renderAiPanel(record) {
  const ai = state.ai;
  if (!ai || ai.recordId !== record.id) return null;
  const panel = h('div', { class: 'record-ai', dataset: { aiPanel: record.id } });
  if (ai.loading) {
    panel.append(
      h(
        'div',
        { class: 'record-ai__head' },
        h('strong', {}, 'AI 重新命名/摘要'),
        h('span', { class: 'record-ai__hint' }, '正在请求 AI 建议…'),
      ),
      h(
        'div',
        { class: 'record-ai__actions' },
        h('button', { class: 'btn', type: 'button', dataset: { act: 'ai-cancel' } }, '取消'),
      ),
    );
    return panel;
  }
  if (ai.error) {
    panel.append(
      h('div', { class: 'record-ai__head' }, h('strong', {}, 'AI 重新命名/摘要')),
      h('p', { class: 'record-ai__error', role: 'alert' }, ai.error),
      h(
        'div',
        { class: 'record-ai__actions' },
        h(
          'button',
          { class: 'btn', type: 'button', dataset: { act: 'ai-preview', recordId: record.id }, disabled: ai.applying },
          '重试',
        ),
        h(
          'button',
          { class: 'btn', type: 'button', dataset: { act: 'ai-cancel' }, disabled: ai.applying },
          '取消',
        ),
      ),
    );
    return panel;
  }

  const items = ai.items || [];
  const currentSummary =
    typeof ai.currentSummary === 'string'
      ? ai.currentSummary
      : typeof record.summary === 'string'
        ? record.summary.trim()
        : '';
  const summaryDiffers = !!ai.summary && ai.summary !== currentSummary;
  const selectedGroups = items.filter((item) => item.selected).length;
  const selectedCount = selectedGroups + (summaryDiffers && ai.summarySelected ? 1 : 0);
  const allSelected = items.length > 0 && selectedGroups === items.length;

  panel.append(
    h(
      'div',
      { class: 'record-ai__head' },
      h('strong', {}, 'AI 重新命名/摘要'),
      h('span', { class: 'record-ai__hint' }, '确认前不会修改记录'),
    ),
  );

  if (ai.summary) {
    panel.append(
      h(
        'div',
        { class: 'record-ai__summary' },
        h('span', { class: 'record-ai__summary-label' }, '摘要建议'),
        currentSummary ? h('span', { class: 'record-ai__summary-old' }, `当前：${currentSummary}`) : null,
        h('span', { class: 'record-ai__summary-new' }, `建议：${ai.summary}`),
        summaryDiffers
          ? h(
              'label',
              { class: 'record-ai__summary-toggle' },
              h('input', {
                type: 'checkbox',
                checked: !!ai.summarySelected,
                disabled: ai.applying,
                dataset: { act: 'ai-toggle-summary' },
              }),
              '替换摘要',
            )
          : h('span', { class: 'record-ai__hint' }, '与现有摘要一致'),
      ),
    );
  }

  if (items.length) {
    panel.append(
      h(
        'div',
        { class: 'record-ai__groups' },
        h(
          'div',
          { class: 'record-ai__groups-head' },
          h('span', { class: 'record-ai__title' }, `分组命名建议（${items.length}）`),
          h(
            'label',
            { class: 'record-ai__select-all' },
            h('input', {
              type: 'checkbox',
              checked: allSelected,
              disabled: ai.applying,
              dataset: { act: 'ai-toggle-all' },
            }),
            '全选分组',
          ),
        ),
        h(
          'ul',
          { class: 'record-ai__list' },
          items.map((item) => {
            const winTitle = (record.windows || [])[item.windowIndex]?.title || `窗口 ${item.windowIndex + 1}`;
            return h(
              'li',
              { class: 'record-ai__item' },
              h(
                'label',
                { class: 'record-ai__item-label' },
                h('input', {
                  type: 'checkbox',
                  checked: !!item.selected,
                  disabled: ai.applying,
                  dataset: { act: 'ai-toggle-group', groupKey: aiGroupKey(item) },
                }),
                h('span', { class: 'record-ai__group-path' }, `${winTitle} / ${item.originalName}`),
                h('span', { class: 'record-ai__arrow' }, '→'),
                h('span', { class: 'record-ai__new-name' }, item.suggestedName),
              ),
            );
          }),
        ),
      ),
    );
  }

  if (!items.length && !summaryDiffers) {
    panel.append(
      h(
        'p',
        { class: 'record-ai__hint' },
        ai.summary ? 'AI 未返回可替换的分组命名建议。' : 'AI 未返回可替换的命名或摘要建议。',
      ),
    );
  }

  panel.append(
    h(
      'div',
      { class: 'record-ai__actions' },
      h(
        'button',
        {
          class: 'btn btn--primary',
          type: 'button',
          dataset: { act: 'ai-confirm', recordId: record.id },
          disabled: ai.applying || selectedCount === 0,
        },
        ai.applying ? '正在替换…' : '确认替换',
      ),
      h(
        'button',
        { class: 'btn', type: 'button', dataset: { act: 'ai-cancel' }, disabled: ai.applying },
        '取消',
      ),
    ),
  );
  return panel;
}

function renderExpanded(record) {
  const summary = typeof record.summary === 'string' ? record.summary.trim() : '';
  const summaryEl = summary
    ? h('p', { class: 'record-card__summary record-card__summary--detail', title: summary }, summary)
    : null;
  const aiPanel = renderAiPanel(record);
  if (!record.windows || !record.windows.length) {
    return h('div', { class: 'record-card__body' }, summaryEl, aiPanel, h('p', { class: 'empty' }, '该记录没有标签页。'));
  }
  return h(
    'div',
    { class: 'record-card__body' },
    summaryEl,
    aiPanel,
    record.windows.map((win) =>
      h(
        'div',
        { class: 'record-window' },
        h('div', { class: 'record-window__title' }, win.title || '未命名窗口'),
        (win.groups || []).map((group) => {
          const barColor =
            RECORD_GROUP_COLOR_HEX[group.color] || (group.source === 'rule' ? '#111111' : '#c7c7c7');
          return h(
            'div',
            { class: 'group' },
            h(
              'div',
              { class: 'group__head' },
              h('span', { class: 'group__bar', style: { background: barColor } }),
              h('span', { class: 'group__name' }, group.name),
              h('span', { class: 'group__count' }, String((group.tabs || []).length)),
            ),
            h('ul', { class: 'tab-list' }, (group.tabs || []).map((t) => renderRecordTab(record, group, t))),
          );
        }),
      ),
    ),
  );
}

function renderRenameInput(record) {
  return h('input', {
    class: 'record-card__name-input',
    type: 'text',
    value: state.draftingName,
    'aria-label': '记录名称',
    dataset: { renameInput: record.id },
    onInput: (e) => {
      state.draftingName = e.target.value;
    },
    onKeydown: (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        commitRename(record.id);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        cancelRename();
      }
    },
    onBlur: () => {
      if (state.editingId === record.id) commitRename(record.id);
    },
  });
}

function renderRecord(record) {
  const expanded = state.expanded.has(record.id);
  const editing = state.editingId === record.id;

  return h(
    'article',
    {
      class: `record-card${expanded ? ' is-expanded' : ''}${state.targetId === record.id ? ' is-target' : ''}`,
      dataset: { recordId: record.id },
    },
    h(
      'div',
      { class: 'record-card__head' },
      h(
        'button',
        {
          class: 'record-card__toggle',
          type: 'button',
          'aria-expanded': String(expanded),
          'aria-label': expanded ? '收起' : '展开',
          dataset: { act: 'toggle-record', recordId: record.id },
        },
        expanded ? '▾' : '▸',
      ),
      h(
        'div',
        { class: 'record-card__main' },
        editing
          ? renderRenameInput(record)
          : h(
              'button',
              {
                class: 'record-card__name',
                type: 'button',
                title: record.name,
                dataset: { act: 'toggle-record', recordId: record.id },
              },
              record.name || '未命名记录',
            ),
        h(
          'div',
          { class: 'record-card__meta' },
          `${formatTime(record.createdAt)} · ${kindLabel(record.kind)} · ${(record.windows || []).length} 个窗口 · ${totalTabs(record)} 个标签`,
        ),
        !expanded && record.summary
          ? h(
              'p',
              { class: 'record-card__summary', title: record.summary },
              record.summary,
            )
          : null,
      ),
      h(
        'div',
        { class: 'record-card__actions' },
        h(
          'button',
          { class: 'link-btn', type: 'button', dataset: { act: 'restore-all', recordId: record.id } },
          '全部打开',
        ),
        h(
          'button',
          { class: 'link-btn', type: 'button', dataset: { act: 'restore-current', recordId: record.id } },
          '当前窗口',
        ),
        h(
          'button',
          {
            class: 'link-btn',
            type: 'button',
            dataset: { act: 'export-record', recordId: record.id, format: 'html' },
          },
          '导出 HTML',
        ),
        h(
          'button',
          {
            class: 'link-btn',
            type: 'button',
            dataset: { act: 'export-record', recordId: record.id, format: 'markdown' },
          },
          '导出 Markdown',
        ),
        recordHasTabs(record)
          ? h(
              'button',
              {
                class: 'link-btn',
                type: 'button',
                dataset: { act: 'ai-preview', recordId: record.id },
                disabled: !!(state.ai && (state.ai.loading || state.ai.applying)),
              },
              state.ai && state.ai.recordId === record.id && (state.ai.loading || state.ai.applying)
                ? 'AI 处理中…'
                : 'AI 重新命名/摘要',
            )
          : null,
        !editing
          ? h(
              'button',
              { class: 'link-btn', type: 'button', dataset: { act: 'rename-record', recordId: record.id } },
              '重命名',
            )
          : null,
        h(
          'button',
          {
            class: 'link-btn link-btn--danger',
            type: 'button',
            dataset: { act: 'delete-record', recordId: record.id },
          },
          '删除',
        ),
      ),
    ),
    expanded ? renderExpanded(record) : null,
  );
}

function onSearchInput(value) {
  state.query = value;
  clearTimeout(searchTimer);
  if (composing) return;
  searchTimer = setTimeout(() => {
    if (!active) return;
    state.limit = PAGE_SIZE;
    state.moveTabId = null;
    render();
  }, 150);
}

function render() {
  if (!active || !container) return;
  if (state.editingId && !getRecord(state.editingId)) {
    state.editingId = null;
    state.draftingName = '';
  }
  const prevActive = document.activeElement;
  const refocusSearch = !!(prevActive && prevActive.id === 'rec-search');

  const head = h(
    'header',
    { class: 'section-head' },
    h('p', { class: 'section__kicker' }, '02 / 已保存记录'),
    h('h2', { class: 'section__title' }, '已保存记录'),
    h(
      'p',
      { class: 'section__desc' },
      '按时间倒序浏览保存过的标签记录。默认折叠，展开后可按组预览、逐条打开或移动；支持搜索与按组筛选。',
    ),
  );

  if (state.loading && !state.records.length) {
    mount(container, h('section', { class: 'section records-section' }, head, h('p', { class: 'empty' }, '正在读取记录…')));
    return;
  }

  if (state.error && !state.records.length) {
    mount(
      container,
      h(
        'section',
        { class: 'section records-section' },
        head,
        h(
          'p',
          { class: 'empty empty--error' },
          `读取记录失败：${state.error.message || state.error}`,
        ),
        h('div', {}, h('button', { class: 'btn', type: 'button', dataset: { act: 'retry' } }, '重试')),
      ),
    );
    return;
  }

  const groupNames = allGroupNames();
  if (state.groupFilter && !groupNames.includes(state.groupFilter)) {
    state.groupFilter = '';
  }

  const filterSel = h(
    'select',
    {
      id: 'rec-group-filter',
      class: 'rec-filter',
      'aria-label': '按组筛选',
      onChange: (e) => {
        state.groupFilter = e.target.value;
        state.limit = PAGE_SIZE;
        state.moveTabId = null;
        render();
      },
    },
    h('option', { value: '' }, '全部组'),
    groupNames.map((name) => h('option', { value: name }, name)),
  );
  filterSel.value = state.groupFilter;

  const searchInput = h('input', {
    id: 'rec-search',
    class: 'rec-search',
    type: 'search',
    placeholder: '搜索记录、组、标签标题或 URL',
    'aria-label': '搜索已保存记录',
    value: state.query,
    autocomplete: 'off',
    onInput: (e) => {
      if (e.isComposing) {
        composing = true;
        return;
      }
      onSearchInput(e.target.value);
    },
    onCompositionstart: () => {
      composing = true;
    },
    onCompositionend: (e) => {
      composing = false;
      onSearchInput(e.target.value);
    },
  });

  const records = filteredRecords();
  const total = state.records.length;
  const shown = records.slice(0, state.limit);

  let body;
  if (!total) {
    body = h('p', { class: 'empty' }, '还没有已保存记录。到「当前标签」勾选标签页并保存，记录会出现在这里。');
  } else if (!records.length) {
    body = h('p', { class: 'empty' }, '没有符合条件的记录。');
  } else {
    body = [
      h('div', { class: 'record-list' }, shown.map((r) => renderRecord(r))),
      records.length > state.limit
        ? h(
            'div',
            { class: 'record-more' },
            h(
              'button',
              { class: 'btn', type: 'button', dataset: { act: 'load-more' } },
              `加载更多（已显示 ${shown.length} / 共 ${records.length}）`,
            ),
          )
        : null,
    ];
  }

  mount(
    container,
    h(
      'section',
      { class: 'section records-section' },
      head,
      state.error ? h('p', { class: 'inline-error' }, `刷新失败：${state.error.message || state.error}`) : null,
      h(
        'div',
        { class: 'records-toolbar' },
        searchInput,
        filterSel,
        h(
          'span',
          { class: 'records-count' },
          records.length === total ? `共 ${total} 条` : `匹配 ${records.length} / 共 ${total} 条`,
        ),
        h(
          'div',
          { class: 'records-exports' },
          h(
            'button',
            {
              class: 'link-btn',
              type: 'button',
              dataset: { act: 'export-all', format: 'html' },
              disabled: total === 0,
            },
            '导出全部 HTML',
          ),
          h(
            'button',
            {
              class: 'link-btn',
              type: 'button',
              dataset: { act: 'export-all', format: 'markdown' },
              disabled: total === 0,
            },
            '导出全部 Markdown',
          ),
        ),
      ),
      body,
    ),
  );

  if (state.editingId) {
    const input = container.querySelector('input[data-rename-input]');
    if (input) {
      input.focus();
      input.select();
    }
  } else if (refocusSearch) {
    const input = container.querySelector('#rec-search');
    if (input) {
      input.focus();
      const len = input.value.length;
      try {
        input.setSelectionRange(len, len);
      } catch {
        /* search inputs may not support setSelectionRange in all engines */
      }
    }
  }

  if (scrollTargetId) {
    const id = scrollTargetId;
    scrollTargetId = '';
    const targetEl = [...container.querySelectorAll('.record-card')].find((el) => el.dataset.recordId === id);
    if (targetEl) {
      const reduce = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
      targetEl.scrollIntoView({ block: 'center', behavior: reduce ? 'auto' : 'smooth' });
    }
  }
}

function startRename(recordId) {
  const record = getRecord(recordId);
  if (!record) return;
  state.editingId = recordId;
  state.draftingName = record.name || '';
  state.moveTabId = null;
  render();
}

function cancelRename() {
  state.editingId = null;
  state.draftingName = '';
  render();
}

async function commitRename(recordId) {
  if (state.editingId !== recordId) return;
  const name = state.draftingName.trim();
  state.editingId = null;
  state.draftingName = '';
  const record = getRecord(recordId);
  if (!record) {
    render();
    return;
  }
  if (!name || name === record.name) {
    render();
    return;
  }
  const prevName = record.name;
  record.name = name;
  record.updatedAt = Date.now();
  try {
    await put('records', record);
    showToast({ message: '已重命名', type: 'success', duration: 2500 });
  } catch (err) {
    record.name = prevName;
    console.error('[TabStow] rename failed', err);
    showToast({ message: `重命名失败：${err.message}`, type: 'error', duration: 5000 });
  }
  if (active) render();
}

async function doDeleteRecord(recordId) {
  if (busy) return;
  const record = getRecord(recordId);
  if (!record) return;
  busy = true;
  try {
    await put('trash', { id: uid(), deletedAt: Date.now(), type: 'record', record });
    await del('records', recordId);
    state.expanded.delete(recordId);
    if (state.editingId === recordId) {
      state.editingId = null;
      state.draftingName = '';
    }
    if (state.ai && state.ai.recordId === recordId) {
      state.ai = null;
      aiRun += 1;
    }
    state.records = state.records.filter((r) => r.id !== recordId);
    showToast({ message: '记录已移入回收站', type: 'success', duration: 3500 });
    if (active) render();
    refresh();
  } catch (err) {
    console.error('[TabStow] delete record failed', err);
    showToast({ message: `删除失败：${err.message}`, type: 'error', duration: 6000 });
    refresh();
  } finally {
    busy = false;
  }
}

async function doDeleteTab(recordId, tabId) {
  if (busy) return;
  const record = getRecord(recordId);
  if (!record) return;
  const found = findTab(record, tabId);
  if (!found) return;
  const { win, group, tab } = found;
  busy = true;
  try {
    await put('trash', {
      id: uid(),
      deletedAt: Date.now(),
      type: 'tab',
      tab: { ...tab, recordId: record.id, groupName: group.name, windowTitle: win.title || '' },
    });
    group.tabs = group.tabs.filter((t) => t.id !== tabId);
    cleanupRecord(record);
    record.updatedAt = Date.now();
    await put('records', record);
    if (state.moveTabId === tabId) state.moveTabId = null;
    showToast({ message: '标签已移入回收站', type: 'success', duration: 3000 });
    if (active) render();
  } catch (err) {
    console.error('[TabStow] delete record tab failed', err);
    showToast({ message: `删除标签失败：${err.message}`, type: 'error', duration: 6000 });
    refresh();
  } finally {
    busy = false;
  }
}

async function doMoveTab(recordId, tabId, targetKey) {
  if (busy) return;
  const record = getRecord(recordId);
  if (!record) return;
  const found = findTab(record, tabId);
  if (!found) return;

  const [targetWinId, targetGroupId] = targetKey.split('::');
  let targetGroup = null;
  let targetWinTitle = '';
  for (const win of record.windows || []) {
    if (win.id !== targetWinId) continue;
    for (const g of win.groups || []) {
      if (g.id === targetGroupId) {
        targetGroup = g;
        targetWinTitle = win.title || '';
      }
    }
  }
  if (!targetGroup || targetGroup === found.group) {
    state.moveTabId = null;
    render();
    return;
  }

  busy = true;
  try {
    const [tab] = found.group.tabs.splice(found.tabIndex, 1);
    cleanupRecord(record);
    targetGroup.tabs.push(tab);
    record.updatedAt = Date.now();
    await put('records', record);
    state.moveTabId = null;
    showToast({
      message: `已移动到「${targetWinTitle ? `${targetWinTitle} / ` : ''}${targetGroup.name}」`,
      type: 'success',
      duration: 3000,
    });
    if (active) render();
  } catch (err) {
    console.error('[TabStow] move tab failed', err);
    state.moveTabId = null;
    showToast({ message: `移动失败：${err.message}`, type: 'error', duration: 6000 });
    refresh();
  } finally {
    busy = false;
  }
}

async function doRestore(recordId, mode) {
  if (busy) return;
  const record = getRecord(recordId);
  if (!record) return;
  busy = true;
  try {
    const { opened, failures } =
      mode === 'all' ? await openRecordInNewWindows(record) : await openRecordInCurrentWindow(record);
    if (!failures.length) {
      showToast({ message: `已打开 ${opened} 个标签`, type: 'success', duration: 4000 });
    } else if (opened > 0) {
      showToast({
        message: `已打开 ${opened} 个，${failures.length} 个无法打开：${failures[0].error || failures[0].title}`,
        type: 'error',
        duration: 8000,
      });
    } else {
      showToast({
        message: `${failures.length} 个标签无法打开：${failures[0].error || failures[0].title}`,
        type: 'error',
        duration: 8000,
      });
    }
  } catch (err) {
    console.error('[TabStow] restore failed', err);
    showToast({ message: `恢复失败：${err.message}`, type: 'error', duration: 7000 });
  } finally {
    busy = false;
  }
}

async function doOpenTab(recordId, tabId) {
  const record = getRecord(recordId);
  if (!record) return;
  const found = findTab(record, tabId);
  if (!found) return;
  try {
    await openRecordTab(found.tab.url);
  } catch (err) {
    showToast({ message: `无法打开该标签：${err.message}`, type: 'error', duration: 5000 });
  }
}

async function doExport(records, format, { scope, recordName }) {
  if (exporting || !records.length) return;
  exporting = true;
  try {
    const { fileName } = await exportRecords(records, format, { scope, recordName });
    showToast({
      message: `已导出 ${format === 'markdown' ? 'Markdown' : 'HTML'}：${fileName}`,
      type: 'success',
      duration: 4000,
    });
  } catch (err) {
    console.error('[TabStow] export failed', err);
    showToast({ message: `导出失败：${err.message}`, type: 'error', duration: 6000 });
  } finally {
    exporting = false;
  }
}

async function doAiPreview(recordId) {
  if (state.ai && state.ai.applying) return;
  const run = ++aiRun;
  state.expanded.add(recordId);
  state.moveTabId = null;
  state.ai = {
    recordId,
    loading: true,
    applying: false,
    error: '',
    summary: '',
    currentSummary: '',
    summarySelected: false,
    items: [],
  };
  render();
  let config = null;
  try {
    const record = await get('records', recordId);
    if (run !== aiRun || !active) return;
    if (!record) {
      state.ai = { ...state.ai, loading: false, error: '记录已不存在。' };
      render();
      return;
    }
    if (!recordHasTabs(record)) {
      state.ai = { ...state.ai, loading: false, error: '该记录没有标签页，无法生成命名与摘要建议。' };
      render();
      return;
    }
    config = await getAiConfig();
    if (run !== aiRun || !active) return;
    const issue = getAiConfigIssue(config);
    if (issue) {
      state.ai = {
        ...state.ai,
        loading: false,
        error: `无法使用 AI：${issue}。请先在「设置 → AI 增强」启用并保存配置。`,
      };
      render();
      return;
    }
    if (!(await hasAiHostPermission(config.baseUrl))) {
      if (run !== aiRun || !active) return;
      state.ai = {
        ...state.ai,
        loading: false,
        error: '未授予该域名的访问权限，请到「设置 → AI 增强」重新保存 AI 设置并授权。',
      };
      render();
      return;
    }
    if (run !== aiRun || !active) return;
    const result = await suggestGroupNames(record.windows, config);
    if (run !== aiRun || !active) return;
    const items = (result.suggestions || [])
      .map((item) => ({
        windowIndex: item.windowIndex,
        groupIndex: item.groupIndex,
        groupId: item.groupId || '',
        originalName: item.originalName || '',
        suggestedName: typeof item.suggestedName === 'string' ? item.suggestedName.trim().slice(0, 40) : '',
      }))
      .filter((item) => item.suggestedName && item.suggestedName !== item.originalName)
      .map((item) => ({ ...item, selected: true }));
    const summary = typeof result.summary === 'string' ? result.summary.trim().slice(0, 240) : '';
    const currentSummary = typeof record.summary === 'string' ? record.summary.trim() : '';
    state.ai = {
      recordId,
      loading: false,
      applying: false,
      error: '',
      summary,
      currentSummary,
      summarySelected: !!summary && summary !== currentSummary,
      items,
    };
    render();
  } catch (err) {
    if (run !== aiRun || !active) return;
    state.ai = {
      ...state.ai,
      loading: false,
      applying: false,
      error: sanitizeAiError(err, config && config.apiKey),
    };
    render();
  }
}

function cancelAiPreview() {
  if (state.ai && state.ai.applying) return;
  aiRun += 1;
  state.ai = null;
  render();
}

async function doApplyAi(recordId) {
  const ai = state.ai;
  if (!ai || ai.recordId !== recordId || ai.loading || ai.applying) return;
  const groups = (ai.items || [])
    .filter((item) => item.selected)
    .map((item) => ({
      windowIndex: item.windowIndex,
      groupIndex: item.groupIndex,
      groupId: item.groupId,
      originalName: item.originalName,
      suggestedName: item.suggestedName,
    }));
  const currentSummary = typeof ai.currentSummary === 'string' ? ai.currentSummary : '';
  const applySummary = !!ai.summarySelected && !!ai.summary && ai.summary !== currentSummary;
  if (!groups.length && !applySummary) return;
  const run = aiRun;
  ai.applying = true;
  ai.error = '';
  render();
  try {
    const result = await applyAiSelectionToRecord(recordId, {
      groups,
      summary: ai.summary,
      applySummary,
    });
    if (run !== aiRun || !active) return;
    if (result.missing) {
      state.ai = null;
      showToast({ message: '记录已不存在', type: 'error', duration: 4000 });
      render();
      refresh();
      return;
    }
    if (!result.updated) {
      ai.applying = false;
      ai.error = '没有可替换的变化，请重试或重新生成预览。';
      render();
      return;
    }
    if (result.record) {
      const idx = state.records.findIndex((r) => r.id === recordId);
      if (idx !== -1) state.records[idx] = result.record;
    }
    state.ai = null;
    const parts = [];
    if (result.renamed) parts.push(`${result.renamed} 个分组名`);
    if (result.summaryUpdated) parts.push('摘要');
    showToast({ message: `已替换${parts.join('和')}`, type: 'success', duration: 3500 });
    render();
  } catch (err) {
    if (run !== aiRun || !active) return;
    ai.applying = false;
    showToast({ message: `替换失败：${err.message || err}`, type: 'error', duration: 6000 });
    render();
  }
}

function onClick(e) {
  const btn = e.target.closest('[data-act]');
  if (!btn || !container.contains(btn)) return;
  const act = btn.dataset.act;
  const recordId = btn.dataset.recordId;
  const tabId = btn.dataset.tabId;

  switch (act) {
    case 'retry':
      state.loading = true;
      state.error = null;
      render();
      refresh();
      break;
    case 'toggle-record': {
      if (!recordId) break;
      if (state.expanded.has(recordId)) state.expanded.delete(recordId);
      else state.expanded.add(recordId);
      state.moveTabId = null;
      render();
      break;
    }
    case 'load-more':
      state.limit += PAGE_SIZE;
      render();
      break;
    case 'rename-record':
      startRename(recordId);
      break;
    case 'delete-record':
      doDeleteRecord(recordId);
      break;
    case 'ai-preview':
      doAiPreview(recordId);
      break;
    case 'ai-cancel':
      cancelAiPreview();
      break;
    case 'ai-toggle-group': {
      if (!state.ai || state.ai.applying) break;
      const key = btn.dataset.groupKey;
      const item = (state.ai.items || []).find((it) => aiGroupKey(it) === key);
      if (!item) break;
      item.selected = !!btn.checked;
      render();
      break;
    }
    case 'ai-toggle-all': {
      if (!state.ai || state.ai.applying) break;
      const checked = !!btn.checked;
      for (const item of state.ai.items || []) item.selected = checked;
      render();
      break;
    }
    case 'ai-toggle-summary':
      if (!state.ai || state.ai.applying) break;
      state.ai.summarySelected = !!btn.checked;
      render();
      break;
    case 'ai-confirm':
      doApplyAi(recordId);
      break;
    case 'restore-all':
      doRestore(recordId, 'all');
      break;
    case 'restore-current':
      doRestore(recordId, 'current');
      break;
    case 'export-record': {
      const record = getRecord(recordId);
      if (record) {
        doExport([record], btn.dataset.format === 'markdown' ? 'markdown' : 'html', {
          scope: 'single',
          recordName: record.name || '',
        });
      }
      break;
    }
    case 'export-all':
      doExport([...state.records], btn.dataset.format === 'markdown' ? 'markdown' : 'html', {
        scope: 'all',
      });
      break;
    case 'open-record-tab':
      doOpenTab(recordId, tabId);
      break;
    case 'begin-move-tab':
      state.moveTabId = tabId;
      render();
      break;
    case 'cancel-move-tab':
      state.moveTabId = null;
      render();
      break;
    case 'delete-record-tab':
      doDeleteTab(recordId, tabId);
      break;
    default:
      break;
  }
}

export function attachRecordsView(el) {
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
    window.addEventListener('ctr:records-changed', () => {
      if (active) refresh();
    });
  }

  const focusId = parseFocusRecordId();
  if (focusId) {
    pendingFocusId = focusId;
    state.query = '';
    state.groupFilter = '';
    state.moveTabId = null;
    state.limit = PAGE_SIZE;
    state.targetId = null;
    scrollTargetId = '';
    if (targetTimer) {
      clearTimeout(targetTimer);
      targetTimer = null;
    }
  } else {
    pendingFocusId = '';
  }

  render();
  refresh();
}

export function detachRecordsView() {
  active = false;
  clearTimeout(renderTimer);
  clearTimeout(searchTimer);
  if (targetTimer) {
    clearTimeout(targetTimer);
    targetTimer = null;
  }
  composing = false;
  state.moveTabId = null;
  state.editingId = null;
  state.draftingName = '';
  state.targetId = null;
  pendingFocusId = '';
  scrollTargetId = '';
  state.ai = null;
  aiRun += 1;
}
