import { h, mount } from './dom.js';
import { getAll } from './db.js';
import { showToast } from './toast.js';
import { cleanupExpiredTrash, getTrashRetentionDays, restoreTrashItem, clearTrash } from './trash.js';

const state = {
  items: [],
  recordsMap: new Map(),
  retentionDays: 30,
  loading: true,
  error: null,
  busy: false,
  confirming: false,
};

let container = null;
let boundContainer = null;
let active = false;
let listenersBound = false;

function formatTime(ts) {
  if (!Number.isFinite(ts)) return '未知时间';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function errMessage(err) {
  return (err && err.message) || String(err);
}

function recordStats(record) {
  let windows = 0;
  let tabs = 0;
  for (const w of record.windows || []) {
    windows += 1;
    for (const g of w.groups || []) tabs += (g.tabs || []).length;
  }
  return { windows, tabs };
}

async function refresh() {
  try {
    const { removed } = await cleanupExpiredTrash();
    const [items, records, retentionDays] = await Promise.all([
      getAll('trash'),
      getAll('records'),
      getTrashRetentionDays(),
    ]);
    items.sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0));
    state.items = items;
    state.recordsMap = new Map(records.map((r) => [r.id, r]));
    state.retentionDays = retentionDays;
    state.error = null;
    if (removed > 0 && active) {
      showToast({ message: `已自动清理 ${removed} 个过期项`, type: 'success', duration: 3500 });
    }
  } catch (err) {
    console.error('[CustomTabsRecord] read trash failed', err);
    state.error = err;
  }
  state.loading = false;
  if (active) render();
}

function renderTrashItem(item) {
  const busy = state.busy;
  if (item.type === 'record') {
    const record = item.record || {};
    const stats = recordStats(record);
    return h(
      'article',
      { class: 'trash-item', dataset: { trashId: item.id } },
      h(
        'div',
        { class: 'trash-item__main' },
        h('div', { class: 'trash-item__title' }, record.name || '未命名记录'),
        h(
          'div',
          { class: 'trash-item__meta' },
          `删除于 ${formatTime(item.deletedAt)} · 来源：记录 · ${stats.windows} 个窗口 · ${stats.tabs} 个标签`,
        ),
      ),
      h(
        'div',
        { class: 'trash-item__actions' },
        h(
          'button',
          {
            class: 'btn btn--sm btn--primary',
            type: 'button',
            dataset: { act: 'restore', id: item.id },
            disabled: busy,
          },
          '恢复',
        ),
      ),
    );
  }

  const tab = item.tab || {};
  const record = tab.recordId ? state.recordsMap.get(tab.recordId) : null;
  const recordLabel = record ? `记录「${record.name || '未命名记录'}」` : '原记录已删除';
  const groupLabel = tab.groupName ? ` / 组「${tab.groupName}」` : '';
  const windowLabel = tab.windowTitle ? ` / 窗口「${tab.windowTitle}」` : '';
  return h(
    'article',
    { class: 'trash-item', dataset: { trashId: item.id } },
    h(
      'div',
      { class: 'trash-item__main' },
      h('div', { class: 'trash-item__title', title: tab.url || '' }, tab.title || tab.url || '未命名标签'),
      h(
        'div',
        { class: 'trash-item__meta' },
        `删除于 ${formatTime(item.deletedAt)} · 来源：标签 · ${recordLabel}${groupLabel}${windowLabel}`,
      ),
    ),
    h(
      'div',
      { class: 'trash-item__actions' },
      h(
        'button',
        {
          class: 'btn btn--sm btn--primary',
          type: 'button',
          dataset: { act: 'restore', id: item.id },
          disabled: busy,
        },
        '恢复',
      ),
    ),
  );
}

function render() {
  if (!active || !container) return;

  const head = h(
    'header',
    { class: 'section-head' },
    h('p', { class: 'section__kicker' }, '04 / 回收站'),
    h('h2', { class: 'section__title' }, '回收站'),
    h(
      'p',
      { class: 'section__desc' },
      '存放被删除的记录与单个标签页，可恢复或彻底清空；超过保留天数后自动清理。',
    ),
  );

  if (state.loading && !state.items.length) {
    mount(container, h('section', { class: 'section trash-section' }, head, h('p', { class: 'empty' }, '正在读取回收站…')));
    return;
  }

  if (state.error && !state.items.length) {
    mount(
      container,
      h(
        'section',
        { class: 'section trash-section' },
        head,
        h('p', { class: 'empty empty--error' }, `读取回收站失败：${errMessage(state.error)}`),
        h('div', {}, h('button', { class: 'btn', type: 'button', dataset: { act: 'retry' } }, '重试')),
      ),
    );
    return;
  }

  const total = state.items.length;
  const toolbar = h(
    'div',
    { class: 'trash-toolbar' },
    h(
      'span',
      { class: 'trash-summary' },
      `共 ${total} 项 · 保留 ${state.retentionDays} 天（到期自动清理）`,
    ),
    h(
      'button',
      {
        class: 'btn btn--sm btn--accent',
        type: 'button',
        dataset: { act: 'clear-ask' },
        disabled: state.busy || total === 0,
      },
      '清空回收站',
    ),
  );

  const confirmPanel = state.confirming
    ? h(
        'div',
        { class: 'trash-confirm' },
        h('p', { class: 'trash-confirm__text' }, `确认彻底清空全部 ${total} 项？此操作不可恢复。`),
        h(
          'div',
          { class: 'trash-confirm__actions' },
          h(
            'button',
            {
              class: 'btn btn--sm btn--accent',
              type: 'button',
              dataset: { act: 'clear-confirm' },
              disabled: state.busy,
            },
            state.busy ? '正在清空…' : '确认清空',
          ),
          h(
            'button',
            {
              class: 'btn btn--sm',
              type: 'button',
              dataset: { act: 'clear-cancel' },
              disabled: state.busy,
            },
            '取消',
          ),
        ),
      )
    : null;

  let body;
  if (!total) {
    body = h(
      'p',
      { class: 'empty' },
      `回收站是空的。在「已保存记录」中删除的记录或标签会出现在这里，超过保留天数（${state.retentionDays} 天）后自动清理。`,
    );
  } else {
    body = h('div', { class: 'trash-list' }, state.items.map((item) => renderTrashItem(item)));
  }

  mount(
    container,
    h(
      'section',
      { class: 'section trash-section' },
      head,
      state.error ? h('p', { class: 'inline-error' }, `刷新失败：${errMessage(state.error)}`) : null,
      toolbar,
      confirmPanel,
      body,
    ),
  );
}

async function doRestore(id) {
  if (state.busy || !id) return;
  state.busy = true;
  render();
  try {
    const res = await restoreTrashItem(id);
    if (res.type === 'record') {
      if (res.alreadyExists) {
        showToast({
          message: `记录「${res.recordName}」已存在，已从回收站移除`,
          type: 'success',
          duration: 4000,
        });
      } else {
        showToast({ message: `已恢复记录「${res.recordName}」`, type: 'success', duration: 3500 });
      }
    } else if (res.createdRecord) {
      showToast({
        message: `原记录已不存在，已新建记录「${res.recordName}」`,
        type: 'success',
        duration: 4500,
      });
    } else if (res.createdGroup) {
      showToast({
        message: `已恢复标签到记录「${res.recordName}」的新建组「${res.groupName}」`,
        type: 'success',
        duration: 4500,
      });
    } else {
      showToast({
        message: `已恢复标签到记录「${res.recordName}」/「${res.groupName}」`,
        type: 'success',
        duration: 3500,
      });
    }
  } catch (err) {
    console.error('[CustomTabsRecord] restore trash item failed', err);
    showToast({ message: `恢复失败：${errMessage(err)}`, type: 'error', duration: 6000 });
  } finally {
    state.busy = false;
  }
  await refresh();
}

async function doClear() {
  if (state.busy) return;
  state.busy = true;
  render();
  try {
    await clearTrash();
    state.confirming = false;
    showToast({ message: '回收站已清空', type: 'success', duration: 3500 });
  } catch (err) {
    console.error('[CustomTabsRecord] clear trash failed', err);
    showToast({ message: `清空失败：${errMessage(err)}`, type: 'error', duration: 6000 });
  } finally {
    state.busy = false;
  }
  await refresh();
}

function onClick(e) {
  const btn = e.target.closest('[data-act]');
  if (!btn || !container.contains(btn)) return;
  const act = btn.dataset.act;

  switch (act) {
    case 'retry':
      state.loading = true;
      state.error = null;
      render();
      refresh();
      break;
    case 'restore':
      doRestore(btn.dataset.id);
      break;
    case 'clear-ask':
      if (state.busy || !state.items.length) return;
      state.confirming = true;
      render();
      break;
    case 'clear-cancel':
      if (state.busy) return;
      state.confirming = false;
      render();
      break;
    case 'clear-confirm':
      doClear();
      break;
    default:
      break;
  }
}

export function attachTrashView(el) {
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

export function detachTrashView() {
  active = false;
  state.confirming = false;
}
