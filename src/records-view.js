import { h, mount } from './dom.js';
import { getAll, get, put, del, getSettings, saveSettings } from './db.js';
import { showToast } from './toast.js';
import { openRecordInNewWindows, openRecordInCurrentWindow, openRecordTab } from './restore.js';
import { exportRecords } from './export.js';
import {
  clearAutoSnapshots,
  formatSnapshotTime,
  getAutoSnapshotConfig,
  trimAutoSnapshots,
} from './snapshots.js';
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

const VIEW_META = {
  manual: {
    kicker: '02 / 我的保存',
    title: '我的保存',
    desc: '按时间倒序浏览你主动保存的标签记录。默认折叠，展开后标签平铺显示，可逐条打开或勾选批量移动到其他记录；支持搜索。',
    empty: '还没有手动保存的记录。到「当前标签」勾选标签页并保存，记录会出现在这里。',
    searchPlaceholder: '搜索我的保存、标签标题、描述或 URL',
    searchLabel: '搜索我的保存记录',
  },
  snapshots: {
    kicker: '04 / 自动快照',
    title: '自动快照',
    desc: '浏览自动快照、崩溃恢复与导入等系统记录。可查看保留策略、调整保留份数并清理自动快照；默认折叠，展开后标签平铺显示，支持搜索。',
    empty: '还没有自动快照或其他系统记录。可在「设置」中开启自动快照，或等待窗口关闭前/启动时自动生成。',
    searchPlaceholder: '搜索自动快照、标签标题、描述或 URL',
    searchLabel: '搜索自动快照记录',
  },
};

const state = {
  records: [],
  loading: true,
  error: null,
  query: '',
  limit: PAGE_SIZE,
  expanded: new Set(),
  editingId: null,
  draftingName: '',
  editingDesc: null,
  draftingDesc: '',
  savingDesc: false,
  batchTabIds: new Set(),
  batchNewRecordName: '',
  targetId: null,
  ai: null,
  snapshotConfig: null,
  keepDraft: null,
  savingKeep: false,
  clearConfirm: false,
  clearingSnapshots: false,
};

let container = null;
let boundContainer = null;
let active = false;
let mode = 'manual';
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
let refreshRun = 0;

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

function isManualRecord(record) {
  return !!record && (record.kind === 'manual' || !record.kind);
}

function belongsToMode(record, viewMode = mode) {
  return viewMode === 'manual' ? isManualRecord(record) : !isManualRecord(record);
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

function recordTabIds(record) {
  const ids = [];
  for (const win of record.windows || []) {
    for (const g of win.groups || []) {
      for (const t of g.tabs || []) ids.push(t.id);
    }
  }
  return ids;
}

function clearBatchSelection() {
  state.batchTabIds = new Set();
  state.batchNewRecordName = '';
}

function isBatchSelectable(record) {
  return mode === 'manual' && totalTabs(record) > 0;
}

function pruneBatchSelection() {
  if (!state.batchTabIds.size) return;
  if (mode !== 'manual') {
    clearBatchSelection();
    return;
  }
  const valid = new Set();
  for (const record of state.records) {
    for (const id of recordTabIds(record)) valid.add(id);
  }
  for (const id of [...state.batchTabIds]) {
    if (!valid.has(id)) state.batchTabIds.delete(id);
  }
  if (!state.batchTabIds.size) clearBatchSelection();
}

function recordMatchesQuery(record, needle) {
  if (!needle) return true;
  const parts = [record.name || '', record.summary || ''];
  for (const w of record.windows || []) {
    parts.push(w.title || '');
    for (const g of w.groups || []) {
      parts.push(g.name || '');
      for (const t of g.tabs || []) {
        parts.push(t.title || '', t.url || '', t.description || '');
      }
    }
  }
  return parts.some((s) => s.toLowerCase().includes(needle));
}

function filteredRecords() {
  const needle = state.query.trim().toLowerCase();
  return state.records.filter((r) => recordMatchesQuery(r, needle));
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

function appendTabsToRecord(record, tabs) {
  if (!Array.isArray(record.windows)) record.windows = [];
  let win = record.windows[record.windows.length - 1];
  if (!win) {
    win = { id: uid(), title: record.name || '未命名窗口', groups: [] };
    record.windows.push(win);
  }
  if (!Array.isArray(win.groups) || !win.groups.length) {
    win.groups = [{ id: uid(), name: '未分组', source: 'none', tabs: [] }];
  }
  const group = win.groups[win.groups.length - 1];
  if (!Array.isArray(group.tabs)) group.tabs = [];
  group.tabs.push(...tabs);
}

function getRecord(recordId) {
  return state.records.find((r) => r.id === recordId) || null;
}

async function refresh() {
  const run = ++refreshRun;
  const currentMode = mode;
  try {
    const [all, settings] = await Promise.all([
      getAll('records'),
      currentMode === 'snapshots' ? getSettings() : Promise.resolve(null),
    ]);
    if (run !== refreshRun || !active || currentMode !== mode) return;
    const records = all.filter((r) => belongsToMode(r, currentMode));
    records.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    state.records = records;
    state.error = null;
    state.snapshotConfig = currentMode === 'snapshots' ? getAutoSnapshotConfig(settings) : null;
    pruneBatchSelection();
    if (!records.some((r) => r && r.kind === 'auto')) {
      state.clearConfirm = false;
    }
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
        const other = all.find((r) => r.id === focusId);
        const targetRoute = other ? (isManualRecord(other) ? 'manual' : 'records') : '';
        if (targetRoute && targetRoute !== currentMode) {
          location.hash = `#${targetRoute}?record=${encodeURIComponent(focusId)}`;
          return;
        }
        showToast({ message: '未找到该记录，可能已被删除', type: 'error', duration: 4000 });
      }
    }
  } catch (err) {
    if (run !== refreshRun || !active || currentMode !== mode) return;
    console.error('[TabStow] read records failed', err);
    state.error = err;
  }
  if (run !== refreshRun || !active || currentMode !== mode) return;
  state.loading = false;
  scheduleRender();
}

function scheduleRender() {
  if (!active || !container) return;
  if (state.editingId || state.editingDesc) return;
  clearTimeout(renderTimer);
  renderTimer = setTimeout(() => {
    if (active) render();
  }, 60);
}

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

function tabDescription(tab) {
  return typeof tab.description === 'string' ? tab.description.trim() : '';
}

function isEditingDesc(record, tab) {
  return !!(
    state.editingDesc &&
    state.editingDesc.recordId === record.id &&
    state.editingDesc.tabId === tab.id
  );
}

function renderTabDescEditor(record, tab) {
  return h(
    'div',
    { class: 'record-tab__desc-editor' },
    h('input', {
      class: 'record-tab__desc-input',
      type: 'text',
      maxlength: '200',
      value: state.draftingDesc,
      placeholder: '描述这个标签页是做什么的',
      'aria-label': '标签页描述',
      dataset: { descInput: `${record.id}::${tab.id}` },
      disabled: state.savingDesc,
      onInput: (e) => {
        state.draftingDesc = e.target.value;
      },
      onKeydown: (e) => {
        if (e.isComposing) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          commitTabDesc(record.id, tab.id);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          cancelTabDesc();
        }
      },
    }),
    h(
      'button',
      {
        class: 'link-btn',
        type: 'button',
        dataset: { act: 'save-tab-desc', recordId: record.id, tabId: tab.id },
        disabled: state.savingDesc,
      },
      state.savingDesc ? '保存中…' : '保存',
    ),
    h(
      'button',
      {
        class: 'link-btn',
        type: 'button',
        dataset: { act: 'cancel-tab-desc' },
        disabled: state.savingDesc,
      },
      '取消',
    ),
  );
}

function renderBatchMoveBar(record) {
  if (!isBatchSelectable(record)) return null;
  const ids = recordTabIds(record);
  const selectedCount = ids.filter((id) => state.batchTabIds.has(id)).length;
  const total = ids.length;
  return h(
    'div',
    { class: 'record-batch', dataset: { recordId: record.id } },
    h('span', { class: 'record-batch__count' }, `已选 ${selectedCount} 个标签`),
    h(
      'button',
      {
        class: 'link-btn',
        type: 'button',
        dataset: { act: 'batch-select-all', recordId: record.id },
        disabled: selectedCount >= total,
      },
      '全选',
    ),
    h(
      'button',
      {
        class: 'link-btn',
        type: 'button',
        dataset: { act: 'batch-clear' },
        disabled: state.batchTabIds.size === 0,
      },
      '清空',
    ),
  );
}

function renderBatchDock() {
  if (mode !== 'manual' || !state.batchTabIds.size) return null;
  const selectedCount = state.batchTabIds.size;

  const recordButtons = [];
  for (const record of state.records) {
    recordButtons.push(
      h(
        'button',
        {
          class: 'batch-dock__group',
          type: 'button',
          title: record.name || '未命名记录',
          dataset: { act: 'batch-move-to', targetId: record.id },
        },
        h('span', { class: 'batch-dock__group-name' }, record.name || '未命名记录'),
        h('span', { class: 'batch-dock__group-meta' }, `${totalTabs(record)} 个标签`),
      ),
    );
  }

  return h(
    'aside',
    { class: 'batch-dock', 'aria-label': '批量移动标签' },
    h(
      'div',
      { class: 'batch-dock__head' },
      h('strong', { class: 'batch-dock__count' }, `已选 ${selectedCount} 个标签`),
      h(
        'button',
        {
          class: 'link-btn',
          type: 'button',
          dataset: { act: 'batch-clear' },
        },
        '清空',
      ),
    ),
    h(
      'div',
      { class: 'batch-dock__section' },
      h('p', { class: 'batch-dock__title' }, '移动到记录'),
      h('div', { class: 'batch-dock__groups' }, recordButtons),
    ),
    h(
      'div',
      { class: 'batch-dock__section batch-dock__new' },
      h('p', { class: 'batch-dock__title' }, '新建记录'),
      h(
        'div',
        { class: 'batch-dock__new-row' },
        h('input', {
          class: 'batch-dock__input',
          type: 'text',
          placeholder: '输入新记录名',
          maxlength: '40',
          value: state.batchNewRecordName,
          'aria-label': '新记录名称',
          dataset: { batchNewRecordInput: '1' },
          onInput: (e) => {
            state.batchNewRecordName = e.target.value;
          },
          onKeydown: (e) => {
            if (e.key === 'Enter' && !e.isComposing) {
              e.preventDefault();
              doCreateRecordAndMove();
            }
          },
        }),
        h(
          'button',
          {
            class: 'btn btn--sm btn--primary',
            type: 'button',
            dataset: { act: 'batch-create-record' },
          },
          '新建并移入',
        ),
      ),
      h('p', { class: 'batch-dock__hint' }, '新记录将出现在列表顶部'),
    ),
  );
}

function renderRecordTab(record, tab) {
  const selectable = isBatchSelectable(record);
  const selected = selectable && state.batchTabIds.has(tab.id);
  const description = tabDescription(tab);
  const editingDesc = isEditingDesc(record, tab);
  const canEditDesc = mode === 'manual';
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
    canEditDesc && !editingDesc
      ? h(
          'button',
          {
            class: 'link-btn',
            type: 'button',
            dataset: { act: 'edit-tab-desc', recordId: record.id, tabId: tab.id },
          },
          description ? '编辑描述' : '添加描述',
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
    { class: `tab-row record-tab${selected ? ' is-selected' : ''}` },
    selectable
      ? h('input', {
          class: 'tab-row__check record-tab__check',
          type: 'checkbox',
          checked: selected,
          'aria-label': `选择标签 ${tab.title || tab.url || '未命名'}`,
          dataset: { act: 'toggle-batch-tab', recordId: record.id, tabId: tab.id },
        })
      : null,
    buildTabIcon(tab),
    h(
      'div',
      { class: 'record-tab__main' },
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
      editingDesc
        ? renderTabDescEditor(record, tab)
        : description
          ? h('p', { class: 'record-tab__desc', title: description }, description)
          : null,
    ),
    h('span', { class: 'tab-row__domain' }, hostOf(tab.url)),
    tab.pinned ? h('span', { class: 'tag' }, '置顶') : null,
    actions,
  );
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
        h('strong', {}, 'AI 摘要'),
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
      h('div', { class: 'record-ai__head' }, h('strong', {}, 'AI 摘要')),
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

  const currentSummary =
    typeof ai.currentSummary === 'string'
      ? ai.currentSummary
      : typeof record.summary === 'string'
        ? record.summary.trim()
        : '';
  const summaryDiffers = !!ai.summary && ai.summary !== currentSummary;
  const selectedCount = summaryDiffers && ai.summarySelected ? 1 : 0;

  panel.append(
    h(
      'div',
      { class: 'record-ai__head' },
      h('strong', {}, 'AI 摘要'),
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
  } else {
    panel.append(h('p', { class: 'record-ai__hint' }, 'AI 未返回可替换的摘要建议。'));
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
  const batchBar = renderBatchMoveBar(record);
  const tabs = [];
  for (const win of record.windows || []) {
    for (const g of win.groups || []) {
      for (const t of g.tabs || []) tabs.push(t);
    }
  }
  if (!tabs.length) {
    return h(
      'div',
      { class: 'record-card__body' },
      summaryEl,
      aiPanel,
      batchBar,
      h('p', { class: 'empty' }, '该记录没有标签页。'),
    );
  }
  return h(
    'div',
    { class: 'record-card__body' },
    summaryEl,
    aiPanel,
    batchBar,
    h('ul', { class: 'tab-list' }, tabs.map((t) => renderRecordTab(record, t))),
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
          `${formatTime(record.createdAt)} · ${kindLabel(record.kind)} · ${totalTabs(record)} 个标签`,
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
                : 'AI 摘要',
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
    render();
  }, 150);
}

function renderSnapshotPolicy() {
  if (mode !== 'snapshots') return null;
  const cfg = state.snapshotConfig || getAutoSnapshotConfig(null);
  const autoRecords = state.records.filter((r) => r && r.kind === 'auto');
  const autoCount = autoRecords.length;
  const otherCount = state.records.length - autoCount;
  const lastAutoAt = autoRecords.reduce((max, r) => Math.max(max, r.createdAt || 0), 0);
  const detail = cfg.enabled
    ? `每 ${cfg.intervalMin} 分钟自动生成；当前自动快照 ${autoCount} 份${lastAutoAt ? `，最近生成于 ${formatSnapshotTime(lastAutoAt)}` : ''}。`
    : `自动快照当前未开启；当前自动快照 ${autoCount} 份。可在「设置」中开启自动快照。`;
  return h(
    'div',
    { class: 'snapshot-policy' },
    h(
      'div',
      { class: 'snapshot-policy__main' },
      h(
        'div',
        { class: 'snapshot-policy__head' },
        h('strong', {}, '自动快照保留策略'),
        h(
          'span',
          { class: `snapshot-policy__state${cfg.enabled ? ' snapshot-policy__state--on' : ''}` },
          cfg.enabled ? '已开启' : '未开启',
        ),
      ),
      h('p', { class: 'snapshot-policy__text' }, detail),
      h(
        'div',
        { class: 'snapshot-policy__keep' },
        h('label', { class: 'snapshot-policy__keep-label', for: 'snap-keep' }, '保留最近'),
        h('input', {
          id: 'snap-keep',
          class: 'snapshot-policy__keep-input',
          type: 'number',
          min: '1',
          max: '100',
          step: '1',
          value: state.keepDraft != null ? state.keepDraft : String(cfg.keep),
          disabled: state.savingKeep,
          'aria-label': '自动快照保留份数',
          onInput: (e) => {
            state.keepDraft = e.target.value;
          },
          onKeydown: (e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              doSaveKeep();
            }
          },
        }),
        h('span', { class: 'snapshot-policy__keep-unit' }, '份'),
        h(
          'button',
          {
            class: 'btn btn--sm',
            type: 'button',
            dataset: { act: 'save-keep' },
            disabled: state.savingKeep,
          },
          state.savingKeep ? '保存中…' : '保存',
        ),
        h('span', { class: 'snapshot-policy__keep-hint' }, '范围 1–100，仅裁剪自动快照'),
      ),
      otherCount > 0
        ? h(
            'p',
            { class: 'snapshot-policy__note' },
            `另有崩溃恢复 / 导入等其他记录 ${otherCount} 条，不受清空自动快照影响。`,
          )
        : null,
    ),
    h(
      'div',
      { class: 'snapshot-policy__actions' },
      h('a', { class: 'btn btn--sm', href: '#settings' }, '管理快照设置'),
      h(
        'button',
        {
          class: 'btn btn--sm',
          type: 'button',
          dataset: { act: 'clear-snapshots' },
          disabled: autoCount === 0 || state.clearingSnapshots,
        },
        state.clearingSnapshots ? '正在清空…' : '清空自动快照',
      ),
    ),
    state.clearConfirm
      ? h(
          'div',
          { class: 'snapshot-policy__confirm' },
          h(
            'span',
            { class: 'snapshot-policy__confirm-text' },
            `确认清空全部 ${autoCount} 份自动快照？手动保存、崩溃恢复与导入记录不受影响。`,
          ),
          h(
            'button',
            {
              class: 'btn btn--sm btn--accent',
              type: 'button',
              dataset: { act: 'clear-snapshots-confirm' },
              disabled: state.clearingSnapshots,
            },
            state.clearingSnapshots ? '正在清空…' : '确认清空',
          ),
          h(
            'button',
            {
              class: 'btn btn--sm',
              type: 'button',
              dataset: { act: 'clear-snapshots-cancel' },
              disabled: state.clearingSnapshots,
            },
            '取消',
          ),
        )
      : null,
  );
}

function render() {
  if (!active || !container) return;
  if (state.editingId && !getRecord(state.editingId)) {
    state.editingId = null;
    state.draftingName = '';
  }
  if (state.editingDesc) {
    const descRecord = getRecord(state.editingDesc.recordId);
    const descFound = descRecord ? findTab(descRecord, state.editingDesc.tabId) : null;
    if (!descFound || mode !== 'manual') {
      state.editingDesc = null;
      state.draftingDesc = '';
    }
  }
  const prevActive = document.activeElement;
  const refocusSearch = !!(prevActive && prevActive.id === 'rec-search');
  const refocusNewRecord = !!(prevActive && prevActive.dataset && prevActive.dataset.batchNewRecordInput);
  const meta = VIEW_META[mode];

  const head = h(
    'header',
    { class: 'section-head' },
    h('p', { class: 'section__kicker' }, meta.kicker),
    h('h2', { class: 'section__title' }, meta.title),
    h('p', { class: 'section__desc' }, meta.desc),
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

  const searchInput = h('input', {
    id: 'rec-search',
    class: 'rec-search',
    type: 'search',
    placeholder: meta.searchPlaceholder,
    'aria-label': meta.searchLabel,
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
    body = h('p', { class: 'empty' }, meta.empty);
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
      renderSnapshotPolicy(),
      state.error ? h('p', { class: 'inline-error' }, `刷新失败：${state.error.message || state.error}`) : null,
      h(
        'div',
        { class: 'records-toolbar' },
        searchInput,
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
    renderBatchDock(),
  );

  if (state.editingId) {
    const input = container.querySelector('input[data-rename-input]');
    if (input) {
      input.focus();
      input.select();
    }
  } else if (state.editingDesc) {
    const input = container.querySelector('input[data-desc-input]');
    if (input) {
      input.focus();
      const len = input.value.length;
      try {
        input.setSelectionRange(len, len);
      } catch {
        /* ignore */
      }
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
  } else if (refocusNewRecord) {
    const input = container.querySelector('input[data-batch-new-record-input]');
    if (input) {
      input.focus();
      const len = input.value.length;
      try {
        input.setSelectionRange(len, len);
      } catch {
        /* ignore */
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
  state.editingDesc = null;
  state.draftingDesc = '';
  render();
}

function startEditTabDesc(recordId, tabId) {
  if (mode !== 'manual') return;
  const record = getRecord(recordId);
  const found = record ? findTab(record, tabId) : null;
  if (!found) return;
  state.editingId = null;
  state.draftingName = '';
  state.editingDesc = { recordId, tabId };
  state.draftingDesc = tabDescription(found.tab);
  render();
}

function cancelTabDesc() {
  if (state.savingDesc) return;
  state.editingDesc = null;
  state.draftingDesc = '';
  if (active) render();
}

async function commitTabDesc(recordId, tabId) {
  if (
    !state.editingDesc ||
    state.editingDesc.recordId !== recordId ||
    state.editingDesc.tabId !== tabId
  ) {
    return;
  }
  if (busy || state.savingDesc) return;
  const record = getRecord(recordId);
  const found = record ? findTab(record, tabId) : null;
  if (!found) {
    state.editingDesc = null;
    state.draftingDesc = '';
    if (active) render();
    return;
  }
  const input = container && container.querySelector('input[data-desc-input]');
  const raw = input ? input.value : state.draftingDesc;
  const desc = String(raw == null ? '' : raw).trim();
  if (desc.length > 200) {
    showToast({ message: '描述最多 200 字', type: 'error', duration: 3000 });
    return;
  }
  const prevDesc = tabDescription(found.tab);
  if (desc === prevDesc) {
    state.editingDesc = null;
    state.draftingDesc = '';
    if (active) render();
    return;
  }
  busy = true;
  state.savingDesc = true;
  const prevUpdatedAt = record.updatedAt;
  if (desc) found.tab.description = desc;
  else delete found.tab.description;
  record.updatedAt = Date.now();
  try {
    await put('records', record);
    state.editingDesc = null;
    state.draftingDesc = '';
    showToast({ message: desc ? '描述已保存' : '描述已清除', type: 'success', duration: 2500 });
  } catch (err) {
    if (prevDesc) found.tab.description = prevDesc;
    else delete found.tab.description;
    record.updatedAt = prevUpdatedAt;
    console.error('[TabStow] save tab description failed', err);
    showToast({ message: `保存描述失败：${err.message || err}`, type: 'error', duration: 6000 });
  } finally {
    busy = false;
    state.savingDesc = false;
    if (active) render();
  }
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
    if (state.editingDesc && state.editingDesc.recordId === recordId) {
      state.editingDesc = null;
      state.draftingDesc = '';
    }
    if (state.ai && state.ai.recordId === recordId) {
      state.ai = null;
      aiRun += 1;
    }
    for (const id of recordTabIds(record)) state.batchTabIds.delete(id);
    if (!state.batchTabIds.size) clearBatchSelection();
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
    if (state.batchTabIds.delete(tabId) && !state.batchTabIds.size) clearBatchSelection();
    if (state.editingDesc && state.editingDesc.recordId === recordId && state.editingDesc.tabId === tabId) {
      state.editingDesc = null;
      state.draftingDesc = '';
    }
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

async function doMoveTabs(targetId) {
  if (busy || mode !== 'manual') return;
  if (!state.batchTabIds.size) return;
  const target = getRecord(targetId);
  if (!target) {
    showToast({ message: '目标记录不存在', type: 'error', duration: 3000 });
    return;
  }
  const selectedIds = new Set(state.batchTabIds);
  const moving = [];
  const dirty = new Map();
  for (const record of state.records) {
    if (record === target) continue;
    for (const win of record.windows || []) {
      for (const g of win.groups || []) {
        for (const t of g.tabs || []) {
          if (selectedIds.has(t.id)) {
            moving.push({ group: g, tab: t });
            dirty.set(record.id, record);
          }
        }
      }
    }
  }
  if (!moving.length) {
    clearBatchSelection();
    showToast({ message: '所选标签已在该记录中', type: 'success', duration: 3000 });
    if (active) render();
    return;
  }
  busy = true;
  try {
    for (const item of moving) {
      const idx = item.group.tabs.findIndex((t) => t.id === item.tab.id);
      if (idx !== -1) item.group.tabs.splice(idx, 1);
    }
    appendTabsToRecord(target, moving.map((item) => item.tab));
    dirty.set(target.id, target);
    for (const record of dirty.values()) {
      cleanupRecord(record);
      record.updatedAt = Date.now();
      await put('records', record);
    }
    clearBatchSelection();
    showToast({
      message: `已移动 ${moving.length} 个标签到「${target.name || '未命名记录'}」`,
      type: 'success',
      duration: 3500,
    });
    if (active) render();
  } catch (err) {
    console.error('[TabStow] move tabs failed', err);
    showToast({ message: `移动失败：${err.message}`, type: 'error', duration: 6000 });
    refresh();
  } finally {
    busy = false;
  }
}

async function doCreateRecordAndMove() {
  if (busy || mode !== 'manual') return;
  if (!state.batchTabIds.size) return;
  const input = container ? container.querySelector('input[data-batch-new-record-input]') : null;
  const name = String(input ? input.value : state.batchNewRecordName).trim();
  if (!name) {
    showToast({ message: '请输入新记录名称', type: 'error', duration: 3000 });
    return;
  }
  if (name.length > 40) {
    showToast({ message: '记录名称最多 40 字', type: 'error', duration: 3000 });
    return;
  }
  const selectedIds = new Set(state.batchTabIds);
  const moving = [];
  const dirty = new Map();
  for (const record of state.records) {
    for (const win of record.windows || []) {
      for (const g of win.groups || []) {
        for (const t of g.tabs || []) {
          if (selectedIds.has(t.id)) {
            moving.push({ group: g, tab: t });
            dirty.set(record.id, record);
          }
        }
      }
    }
  }
  if (!moving.length) {
    clearBatchSelection();
    if (active) render();
    return;
  }
  busy = true;
  const now = Date.now();
  const newRecord = { id: uid(), name, kind: 'manual', createdAt: now, updatedAt: now, windows: [] };
  try {
    for (const item of moving) {
      const idx = item.group.tabs.findIndex((t) => t.id === item.tab.id);
      if (idx !== -1) item.group.tabs.splice(idx, 1);
    }
    appendTabsToRecord(newRecord, moving.map((item) => item.tab));
    for (const record of dirty.values()) {
      cleanupRecord(record);
      record.updatedAt = now;
      await put('records', record);
    }
    await put('records', newRecord);
    state.records.unshift(newRecord);
    clearBatchSelection();
    showToast({
      message: `已新建记录「${name}」并移入 ${moving.length} 个标签`,
      type: 'success',
      duration: 3500,
    });
    if (active) render();
  } catch (err) {
    console.error('[TabStow] create record and move tabs failed', err);
    showToast({ message: `新建记录失败：${err.message}`, type: 'error', duration: 6000 });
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

async function doSaveKeep() {
  if (busy || state.savingKeep) return;
  const cfg = state.snapshotConfig || getAutoSnapshotConfig(null);
  const input = container && container.querySelector('#snap-keep');
  const raw = input ? input.value : state.keepDraft != null ? state.keepDraft : String(cfg.keep);
  const text = String(raw == null ? '' : raw).trim();
  const n = Number(text);
  if (text === '' || !Number.isFinite(n)) {
    state.keepDraft = null;
    render();
    showToast({ message: '请输入有效数字', type: 'error', duration: 3000 });
    return;
  }
  const keep = Math.min(100, Math.max(1, Math.floor(n)));
  if (keep === cfg.keep) {
    state.keepDraft = null;
    render();
    showToast({ message: '保留份数未变化', type: 'info', duration: 2000 });
    return;
  }
  state.savingKeep = true;
  state.keepDraft = String(keep);
  render();
  try {
    const next = await saveSettings({ autoSnapshotKeep: keep });
    state.snapshotConfig = getAutoSnapshotConfig(next);
    let removed = 0;
    let trimError = null;
    try {
      removed = await trimAutoSnapshots(keep);
    } catch (err) {
      trimError = err;
      console.error('[TabStow] trim auto snapshots failed', err);
    }
    state.keepDraft = null;
    if (trimError) {
      showToast({
        message: `已保存保留份数，但清理旧快照失败：${trimError.message || trimError}`,
        type: 'error',
        duration: 6000,
      });
    } else {
      const parts = [`已设置保留最近 ${keep} 份自动快照`];
      if (removed > 0) parts.push(`清理 ${removed} 份旧快照`);
      showToast({ message: parts.join('，'), type: 'success', duration: 3500 });
    }
    await refresh();
  } catch (err) {
    state.keepDraft = null;
    console.error('[TabStow] save auto snapshot keep failed', err);
    showToast({ message: `保存失败：${err.message || err}`, type: 'error', duration: 6000 });
  } finally {
    state.savingKeep = false;
    if (active) render();
  }
}

async function doClearSnapshots() {
  if (busy || state.clearingSnapshots) return;
  state.clearingSnapshots = true;
  render();
  try {
    const removed = await clearAutoSnapshots();
    state.clearConfirm = false;
    showToast({
      message: removed ? `已清空 ${removed} 份自动快照` : '没有可清空的自动快照',
      type: 'success',
      duration: 3500,
    });
    await refresh();
  } catch (err) {
    console.error('[TabStow] clear auto snapshots failed', err);
    showToast({ message: `清空失败：${err.message || err}`, type: 'error', duration: 6000 });
  } finally {
    state.clearingSnapshots = false;
    if (active) render();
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
      if (state.expanded.has(recordId)) {
        state.expanded.delete(recordId);
        if (state.editingDesc && state.editingDesc.recordId === recordId) {
          state.editingDesc = null;
          state.draftingDesc = '';
        }
      } else {
        state.expanded.add(recordId);
      }
      render();
      break;
    }
    case 'load-more':
      state.limit += PAGE_SIZE;
      render();
      break;
    case 'save-keep':
      if (mode !== 'snapshots') break;
      doSaveKeep();
      break;
    case 'clear-snapshots':
      if (mode !== 'snapshots' || state.clearingSnapshots) break;
      state.clearConfirm = true;
      render();
      break;
    case 'clear-snapshots-confirm':
      if (mode !== 'snapshots') break;
      doClearSnapshots();
      break;
    case 'clear-snapshots-cancel':
      if (state.clearingSnapshots) break;
      state.clearConfirm = false;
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
    case 'edit-tab-desc':
      startEditTabDesc(recordId, tabId);
      break;
    case 'save-tab-desc':
      commitTabDesc(recordId, tabId);
      break;
    case 'cancel-tab-desc':
      cancelTabDesc();
      break;
    case 'open-record-tab':
      doOpenTab(recordId, tabId);
      break;
    case 'toggle-batch-tab': {
      if (mode !== 'manual') break;
      const record = getRecord(recordId);
      if (!record || !isBatchSelectable(record)) break;
      if (btn.checked) state.batchTabIds.add(tabId);
      else state.batchTabIds.delete(tabId);
      if (!state.batchTabIds.size) clearBatchSelection();
      render();
      break;
    }
    case 'batch-select-all': {
      if (mode !== 'manual') break;
      const record = getRecord(recordId);
      if (!record || !isBatchSelectable(record)) break;
      for (const id of recordTabIds(record)) state.batchTabIds.add(id);
      render();
      break;
    }
    case 'batch-clear':
      clearBatchSelection();
      render();
      break;
    case 'batch-move-to':
      doMoveTabs(btn.dataset.targetId);
      break;
    case 'batch-create-record':
      doCreateRecordAndMove();
      break;
    case 'delete-record-tab':
      doDeleteTab(recordId, tabId);
      break;
    default:
      break;
  }
}

export function attachRecordsView(el, options = {}) {
  container = el;
  active = true;
  mode = options && options.mode === 'snapshots' ? 'snapshots' : 'manual';

  clearTimeout(renderTimer);
  clearTimeout(searchTimer);
  if (targetTimer) {
    clearTimeout(targetTimer);
    targetTimer = null;
  }
  composing = false;
  refreshRun += 1;
  aiRun += 1;

  state.records = [];
  state.loading = true;
  state.error = null;
  state.query = '';
  state.limit = PAGE_SIZE;
  state.expanded = new Set();
  state.editingId = null;
  state.draftingName = '';
  state.editingDesc = null;
  state.draftingDesc = '';
  state.savingDesc = false;
  clearBatchSelection();
  state.targetId = null;
  state.ai = null;
  state.snapshotConfig = null;
  state.keepDraft = null;
  state.clearConfirm = false;
  state.clearingSnapshots = false;
  pendingFocusId = '';
  scrollTargetId = '';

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
  if (focusId) pendingFocusId = focusId;

  render();
  refresh();
}

export function detachRecordsView() {
  active = false;
  refreshRun += 1;
  clearTimeout(renderTimer);
  clearTimeout(searchTimer);
  if (targetTimer) {
    clearTimeout(targetTimer);
    targetTimer = null;
  }
  composing = false;
  clearBatchSelection();
  state.editingId = null;
  state.draftingName = '';
  state.editingDesc = null;
  state.draftingDesc = '';
  state.savingDesc = false;
  state.targetId = null;
  pendingFocusId = '';
  scrollTargetId = '';
  state.ai = null;
  state.snapshotConfig = null;
  state.keepDraft = null;
  state.clearConfirm = false;
  state.clearingSnapshots = false;
  aiRun += 1;
}
