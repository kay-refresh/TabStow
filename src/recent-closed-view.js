import { h, mount } from './dom.js';
import { getSettings } from './db.js';
import {
  clearRecentClosed,
  getRecentClosed,
  recentClosedLimit,
  removeRecentClosed,
} from './recent-closed.js';
import { showToast } from './toast.js';

const PAGE = 20;

let container = null;
let boundContainer = null;
let active = false;
let listenersBound = false;
let items = [];
let keep = 100;
let loading = true;
let error = null;
let visible = PAGE;
let confirmClear = false;
let clearing = false;
let restoringId = null;
let refreshTimer = null;
let refreshToken = 0;

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatStamp(ts) {
  const d = new Date(ts);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    if (active) refresh();
  }, 300);
}

function bindListeners() {
  if (listenersBound) return;
  listenersBound = true;
  if (chrome.tabs && chrome.tabs.onRemoved) {
    chrome.tabs.onRemoved.addListener(scheduleRefresh);
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && active) refresh();
  });
}

async function refresh() {
  const token = ++refreshToken;
  try {
    const [list, settings] = await Promise.all([getRecentClosed(), getSettings()]);
    if (token !== refreshToken) return;
    items = list;
    keep = recentClosedLimit(settings);
    error = null;
  } catch (err) {
    if (token !== refreshToken) return;
    error = err;
  }
  loading = false;
  render();
}

function renderIcon(item) {
  const icon = h('span', { class: 'recent-item__icon' });
  const fallback = (item.title || item.url || '?').trim().charAt(0).toUpperCase();
  if (item.favIconUrl) {
    const img = h('img', {
      class: 'recent-item__favicon',
      src: item.favIconUrl,
      width: 16,
      height: 16,
      alt: '',
    });
    img.addEventListener(
      'error',
      () => {
        img.remove();
        icon.textContent = fallback;
      },
      { once: true },
    );
    icon.append(img);
  } else {
    icon.textContent = fallback;
  }
  return icon;
}

function renderItem(item) {
  const title = item.title || item.url || '无标题';
  const host = hostOf(item.url);
  const meta = [formatStamp(item.closedAt), host, item.pinned ? '置顶' : ''].filter(Boolean).join(' · ');
  const busy = restoringId === item.id;
  return h(
    'li',
    { class: 'recent-item', dataset: { id: item.id } },
    renderIcon(item),
    h(
      'div',
      { class: 'recent-item__main' },
      h('span', { class: 'recent-item__title', title: item.url || title }, title),
      h('span', { class: 'recent-item__meta' }, meta),
    ),
    h(
      'div',
      { class: 'recent-item__actions' },
      h(
        'button',
        {
          class: 'btn btn--sm',
          type: 'button',
          dataset: { act: 'recent-restore', id: item.id },
          disabled: busy,
        },
        busy ? '恢复中…' : '恢复',
      ),
    ),
  );
}

function render() {
  if (!active || !container) return;
  const total = items.length;
  const shown = Math.min(total, visible);

  const head = h(
    'div',
    { class: 'recent-head' },
    h(
      'div',
      { class: 'recent-head__ident' },
      h('h2', { class: 'recent-title' }, '最近关闭'),
      h('span', { class: 'recent-summary' }, `共 ${total} 条 · 最多保留 ${keep} 条`),
    ),
    h(
      'button',
      {
        class: 'btn btn--sm',
        type: 'button',
        dataset: { act: 'recent-clear' },
        disabled: total === 0 || clearing || loading,
      },
      '清空',
    ),
  );

  const nodes = [head];

  if (confirmClear) {
    nodes.push(
      h(
        'div',
        { class: 'trash-confirm recent-confirm' },
        h('p', { class: 'trash-confirm__text' }, `确认清空全部 ${total} 条最近关闭？`),
        h(
          'div',
          { class: 'trash-confirm__actions' },
          h(
            'button',
            {
              class: 'btn btn--sm btn--accent',
              type: 'button',
              dataset: { act: 'recent-clear-confirm' },
              disabled: clearing,
            },
            clearing ? '清空中…' : '确认清空',
          ),
          h(
            'button',
            {
              class: 'btn btn--sm',
              type: 'button',
              dataset: { act: 'recent-clear-cancel' },
              disabled: clearing,
            },
            '取消',
          ),
        ),
      ),
    );
  }

  if (error) {
    nodes.push(
      h('p', { class: 'empty empty--error' }, `读取最近关闭失败：${error.message || error}`),
    );
  }

  if (loading && !total) {
    nodes.push(h('p', { class: 'empty' }, '正在读取最近关闭…'));
  } else if (!total) {
    nodes.push(h('p', { class: 'empty' }, '还没有关闭的标签。'));
  } else {
    nodes.push(
      h('ul', { class: 'recent-list' }, items.slice(0, shown).map(renderItem)),
    );
    if (total > shown) {
      nodes.push(
        h(
          'div',
          { class: 'recent-more' },
          h(
            'button',
            { class: 'btn btn--sm', type: 'button', dataset: { act: 'recent-more' } },
            `显示更多（剩余 ${total - shown} 条）`,
          ),
        ),
      );
    }
  }

  mount(container, h('section', { class: 'section recent-section' }, nodes));
}

async function handleRestore(id) {
  if (restoringId) return;
  const item = items.find((x) => x.id === id);
  if (!item) return;
  restoringId = id;
  render();
  try {
    await chrome.tabs.create({ url: item.url || 'about:blank', active: true });
    await removeRecentClosed(id);
    restoringId = null;
    await refresh();
    showToast({ message: '已恢复标签', type: 'success', duration: 3000 });
  } catch (err) {
    restoringId = null;
    render();
    showToast({ message: `无法恢复：${err.message || err}`, type: 'error', duration: 5000 });
  }
}

async function handleClearConfirm() {
  if (clearing) return;
  clearing = true;
  render();
  try {
    await clearRecentClosed();
    confirmClear = false;
    visible = PAGE;
    clearing = false;
    await refresh();
    showToast({ message: '最近关闭已清空', type: 'success', duration: 3000 });
  } catch (err) {
    clearing = false;
    render();
    showToast({ message: `清空失败：${err.message || err}`, type: 'error', duration: 5000 });
  }
}

function onClick(e) {
  const btn = e.target.closest('[data-act]');
  if (!btn || !container || !container.contains(btn)) return;
  const act = btn.dataset.act;
  switch (act) {
    case 'recent-clear':
      confirmClear = true;
      render();
      break;
    case 'recent-clear-cancel':
      confirmClear = false;
      render();
      break;
    case 'recent-clear-confirm':
      handleClearConfirm();
      break;
    case 'recent-restore':
      handleRestore(btn.dataset.id);
      break;
    case 'recent-more':
      visible += PAGE;
      render();
      break;
    default:
      break;
  }
}

export function attachRecentClosedView(el) {
  container = el;
  active = true;
  if (boundContainer !== el) {
    boundContainer = el;
    el.addEventListener('click', onClick);
  }
  bindListeners();
  loading = true;
  error = null;
  visible = PAGE;
  confirmClear = false;
  clearing = false;
  restoringId = null;
  render();
  refresh();
}

export function detachRecentClosedView() {
  active = false;
  clearTimeout(refreshTimer);
  refreshTimer = null;
  refreshToken += 1;
  restoringId = null;
  clearing = false;
  confirmClear = false;
}
