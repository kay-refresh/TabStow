import { h, mount } from './dom.js';
import { readOpenWindows } from './tabs-service.js';
import { loadRules, applyRulesToWindow } from './groups.js';
import { saveSelection, undoSave } from './records.js';
import { showToast } from './toast.js';

const state = {
  windows: [],
  selected: new Set(),
  windowNames: new Map(),
  collapsedGroups: new Set(),
  searchCollapsed: new Set(),
  query: '',
  loading: true,
  error: null,
  deferred: false,
  activeGroupKey: null,
};

let container = null;
let boundContainer = null;
let active = false;
let listenersBound = false;
let renderTimer = null;
let refreshTimer = null;
let saving = false;
let spyRaf = null;
let jumpKey = null;
let jumpTimer = null;
let searchTimer = null;
let composing = false;

function formatStamp(ts = Date.now()) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function isSearching() {
  return !!state.query.trim();
}

function collapsedSet() {
  return isSearching() ? state.searchCollapsed : state.collapsedGroups;
}

function isGroupCollapsed(key) {
  return collapsedSet().has(key);
}

function tabMatchesQuery(tab, group, needle) {
  const parts = [tab.title || '', tab.url || '', hostOf(tab.url || ''), group.name || ''];
  return parts.some((part) => String(part).toLowerCase().includes(needle));
}

function filteredWindows() {
  const needle = state.query.trim().toLowerCase();
  if (!needle) return state.windows;
  const out = [];
  for (const win of state.windows) {
    const groups = [];
    for (const group of win.groups) {
      const tabs = group.tabs.filter((tab) => tabMatchesQuery(tab, group, needle));
      if (tabs.length) groups.push({ ...group, tabs });
    }
    if (groups.length) out.push({ ...win, groups });
  }
  return out;
}

function countTabs(windows) {
  let n = 0;
  for (const win of windows || []) {
    for (const g of win.groups || []) n += g.tabs.length;
  }
  return n;
}

function allTabIds() {
  const ids = [];
  const windows = isSearching() ? filteredWindows() : state.windows;
  for (const win of windows) {
    for (const g of win.groups) {
      for (const t of g.tabs) ids.push(t.tabId);
    }
  }
  return ids;
}

function windowTitleFor(win) {
  const draft = state.windowNames.get(win.windowId);
  const title = (draft !== undefined ? draft : win.defaultTitle) || '';
  return title.trim() || win.defaultTitle || '未命名窗口';
}

function groupKeyFor(win, group, index) {
  if (group.source === 'native' && group.groupId != null) return `${win.windowId}:g:${group.groupId}`;
  if (group.source === 'rule') return `${win.windowId}:rule:${group.name}`;
  if (group.source === 'none' || !group.source) return `${win.windowId}:none`;
  return `${win.windowId}:${group.source}:${group.name}:${index}`;
}

function isEditingWindowName() {
  const el = document.activeElement;
  return !!(el && container && container.contains(el) && el.matches && el.matches('input[data-window-name]'));
}

function bindChromeListeners() {
  if (listenersBound) return;
  listenersBound = true;

  const bind = (eventObj, names) => {
    for (const name of names) {
      if (eventObj && eventObj[name]) eventObj[name].addListener(scheduleRefresh);
    }
  };

  bind(chrome.tabs, ['onCreated', 'onUpdated', 'onRemoved', 'onMoved', 'onAttached', 'onDetached']);
  bind(chrome.tabGroups, ['onCreated', 'onUpdated', 'onRemoved']);
  bind(chrome.windows, ['onCreated', 'onRemoved', 'onFocusChanged']);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && active) refresh();
  });

  window.addEventListener('scroll', onScrollSpy, { passive: true });
  window.addEventListener('resize', onScrollSpy);
}

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    if (active) refresh();
  }, 120);
}

function pruneState() {
  const validTabs = new Set();
  const validWindows = new Set();
  const validGroupKeys = new Set();
  for (const win of state.windows) {
    validWindows.add(win.windowId);
    win.groups.forEach((g, gi) => {
      validGroupKeys.add(groupKeyFor(win, g, gi));
      for (const t of g.tabs) validTabs.add(t.tabId);
    });
  }
  for (const id of [...state.selected]) {
    if (!validTabs.has(id)) state.selected.delete(id);
  }
  for (const id of [...state.windowNames.keys()]) {
    if (!validWindows.has(id)) state.windowNames.delete(id);
  }
  for (const set of [state.collapsedGroups, state.searchCollapsed]) {
    for (const key of [...set]) {
      if (!validGroupKeys.has(key)) set.delete(key);
    }
  }
}

async function refresh() {
  try {
    const [rawWindows, rules] = await Promise.all([readOpenWindows(), loadRules()]);
    state.windows = rawWindows.map((w) => ({ ...w, groups: applyRulesToWindow(w, rules) }));
    state.error = null;
    pruneState();
  } catch (err) {
    console.error('[TabStow] read tabs failed', err);
    state.error = err;
  }
  state.loading = false;
  scheduleRender();
}

function scheduleRender() {
  if (!active || !container) return;
  if (isEditingWindowName()) {
    state.deferred = true;
    return;
  }
  clearTimeout(renderTimer);
  renderTimer = setTimeout(() => {
    if (active) render();
  }, 80);
}

function updateToolbarState() {
  if (!container) return;
  const count = state.selected.size;
  const countEl = container.querySelector('#sel-count');
  if (countEl) countEl.textContent = `已选 ${count} 个`;
  for (const act of ['save-selected', 'save-close-selected']) {
    const btn = container.querySelector(`[data-act="${act}"]`);
    if (btn) btn.disabled = saving || count === 0;
  }
}

function setSavingUi(flag) {
  if (!container) return;
  for (const btn of container.querySelectorAll('button[data-act^="save"]')) {
    btn.disabled = flag;
  }
  if (!flag) updateToolbarState();
}

function onSearchInput(value) {
  const wasSearching = isSearching();
  state.query = value;
  const searching = isSearching();
  if (wasSearching !== searching) state.searchCollapsed.clear();
  clearTimeout(searchTimer);
  if (composing) return;
  searchTimer = setTimeout(() => {
    if (!active) return;
    render();
  }, 150);
}

function buildToolbar({ matchedTabs = 0, totalTabs = 0 } = {}) {
  const count = state.selected.size;
  const searching = isSearching();
  const searchInput = h('input', {
    id: 'current-search',
    class: 'current-search',
    type: 'search',
    placeholder: '搜索标签标题、URL、域名或分组',
    'aria-label': '搜索当前标签页',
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
  return h(
    'div',
    { class: 'toolbar' },
    h(
      'div',
      { class: 'toolbar__left' },
      searchInput,
      searching
        ? h('span', { class: 'current-search__count' }, `匹配 ${matchedTabs} / 共 ${totalTabs} 个标签`)
        : null,
      h('span', { class: 'toolbar__count', id: 'sel-count' }, `已选 ${count} 个`),
      h('button', { class: 'link-btn', type: 'button', dataset: { act: 'select-all' } }, '全选'),
      h('button', { class: 'link-btn', type: 'button', dataset: { act: 'clear-selection' } }, '清空'),
    ),
    h(
      'div',
      { class: 'toolbar__right' },
      h(
        'button',
        { class: 'btn btn--primary', type: 'button', dataset: { act: 'save-selected' }, disabled: count === 0 || saving },
        '保存所选',
      ),
      h(
        'button',
        { class: 'btn btn--accent', type: 'button', dataset: { act: 'save-close-selected' }, disabled: count === 0 || saving },
        '保存并关闭所选',
      ),
      h('button', { class: 'btn', type: 'button', dataset: { act: 'save-all' }, disabled: saving }, '保存全部窗口'),
    ),
  );
}

function renderTabRow(tab, win) {
  const checked = state.selected.has(tab.tabId);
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

  return h(
    'li',
    { class: `tab-row${checked ? ' is-selected' : ''}`, dataset: { tabId: String(tab.tabId) } },
    h('input', {
      class: 'tab-row__check',
      type: 'checkbox',
      checked,
      'aria-label': `选择 ${tab.title}`,
      dataset: { act: 'toggle-tab', tabId: String(tab.tabId) },
    }),
    icon,
    h(
      'button',
      {
        class: 'tab-row__title',
        type: 'button',
        title: tab.url,
        dataset: { act: 'open-tab', tabId: String(tab.tabId), windowId: String(win.windowId) },
      },
      tab.title,
    ),
    h('span', { class: 'tab-row__domain' }, hostOf(tab.url)),
    tab.active ? h('span', { class: 'tag tag--active' }, '● 活跃') : null,
    tab.pinned ? h('span', { class: 'tag' }, '置顶') : null,
    h(
      'span',
      { class: 'tab-row__actions' },
      h('button', { class: 'link-btn', type: 'button', dataset: { act: 'save-tab', tabId: String(tab.tabId) } }, '保存'),
      h('button', { class: 'link-btn', type: 'button', dataset: { act: 'save-close-tab', tabId: String(tab.tabId) } }, '保存并关闭'),
      h(
        'button',
        {
          class: 'link-btn link-btn--danger',
          type: 'button',
          dataset: { act: 'close-tab', tabId: String(tab.tabId) },
        },
        '关闭',
      ),
    ),
  );
}

function groupBarColor(group) {
  return group.colorHex || (group.source === 'rule' ? '#111111' : '#c7c7c7');
}

function renderGroup(group, win, key) {
  const collapsed = isGroupCollapsed(key);
  return h(
    'div',
    { class: `group${collapsed ? ' is-collapsed' : ''}`, dataset: { groupKey: key } },
    h(
      'button',
      {
        class: 'group__head',
        type: 'button',
        title: collapsed ? '展开分组' : '收起分组',
        'aria-expanded': collapsed ? 'false' : 'true',
        dataset: { act: 'toggle-group', groupKey: key },
      },
      h('span', { class: 'group__chevron', 'aria-hidden': 'true' }, collapsed ? '▸' : '▾'),
      h('span', { class: 'group__bar', style: { background: groupBarColor(group) } }),
      h('span', { class: 'group__name' }, group.name),
      h('span', { class: 'group__count' }, String(group.tabs.length)),
    ),
    h('ul', { class: 'tab-list', hidden: collapsed }, group.tabs.map((t) => renderTabRow(t, win))),
  );
}

function toggleGroupCollapsed(groupEl, key) {
  const set = collapsedSet();
  const collapsed = !set.has(key);
  if (collapsed) set.add(key);
  else set.delete(key);
  groupEl.classList.toggle('is-collapsed', collapsed);
  const head = groupEl.querySelector('.group__head');
  if (head) {
    head.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    head.title = collapsed ? '展开分组' : '收起分组';
  }
  const chevron = groupEl.querySelector('.group__chevron');
  if (chevron) chevron.textContent = collapsed ? '▸' : '▾';
  const list = groupEl.querySelector('.tab-list');
  if (list) list.hidden = collapsed;
  updateScrollSpy();
}

function collectGroupEntries(windows = state.windows) {
  const counts = new Map();
  for (const win of windows) {
    for (const g of win.groups) counts.set(g.name, (counts.get(g.name) || 0) + 1);
  }
  const entries = [];
  windows.forEach((win, wi) => {
    win.groups.forEach((group, gi) => {
      entries.push({
        key: groupKeyFor(win, group, gi),
        win,
        winIndex: wi,
        group,
        duplicate: (counts.get(group.name) || 0) > 1,
      });
    });
  });
  return entries;
}

function buildGroupNavList(entries) {
  return h(
    'ul',
    { class: 'group-nav' },
    entries.map(({ key, win, winIndex, group, duplicate }) =>
      h(
        'li',
        { class: 'group-nav__li' },
        h(
          'button',
          {
            class: 'group-nav__item',
            type: 'button',
            title: `${win.defaultTitle || `窗口 ${winIndex + 1}`} / ${group.name}`,
            dataset: { act: 'jump-group', groupKey: key },
          },
          h('span', { class: 'group-nav__bar', style: { background: groupBarColor(group) } }),
          h('span', { class: 'group-nav__name' }, group.name),
          duplicate ? h('span', { class: 'group-nav__win' }, `窗口 ${winIndex + 1}`) : null,
          h('span', { class: 'group-nav__count' }, String(group.tabs.length)),
        ),
      ),
    ),
  );
}

function buildGroupRail(windows = state.windows) {
  const entries = collectGroupEntries(windows);
  if (!entries.length) return null;
  const total = entries.length;
  return [
    h(
      'aside',
      { class: 'group-rail group-rail--desktop', 'aria-label': '分组导航' },
      h('p', { class: 'group-rail__title' }, `分组 · ${total}`),
      buildGroupNavList(entries),
    ),
    h(
      'details',
      { class: 'group-rail group-rail--mobile' },
      h('summary', { class: 'group-rail__summary' }, `分组 · ${total}`),
      buildGroupNavList(entries),
    ),
  ];
}

function applyActiveGroup(key) {
  state.activeGroupKey = key;
  if (!container) return;
  for (const item of container.querySelectorAll('.group-nav__item')) {
    const on = item.dataset.groupKey === key;
    item.classList.toggle('is-active', on);
    if (on) item.setAttribute('aria-current', 'true');
    else item.removeAttribute('aria-current');
  }
}

function updateScrollSpy() {
  if (!active || !container) return;
  const groups = container.querySelectorAll('.group[data-group-key]');
  if (!groups.length) {
    state.activeGroupKey = null;
    return;
  }
  if (jumpKey) {
    applyActiveGroup(jumpKey);
    return;
  }
  const toolbar = container.querySelector('.toolbar');
  const offset = (toolbar ? toolbar.getBoundingClientRect().height : 0) + 24;
  let key = groups[0].dataset.groupKey;
  for (const g of groups) {
    if (g.getBoundingClientRect().top <= offset) key = g.dataset.groupKey;
    else break;
  }
  const doc = document.documentElement;
  if (window.innerHeight + window.scrollY >= doc.scrollHeight - 2) {
    key = groups[groups.length - 1].dataset.groupKey;
  }
  applyActiveGroup(key);
}

function onScrollSpy() {
  if (!active || spyRaf) return;
  spyRaf = requestAnimationFrame(() => {
    spyRaf = null;
    updateScrollSpy();
  });
}

function prefersReducedMotion() {
  return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

function jumpToGroup(key) {
  if (!container) return;
  const target = [...container.querySelectorAll('.group[data-group-key]')].find(
    (el) => el.dataset.groupKey === key,
  );
  if (!target) return;
  const toolbar = container.querySelector('.toolbar');
  const offset = (toolbar ? toolbar.getBoundingClientRect().height : 0) + 12;
  const y = window.scrollY + target.getBoundingClientRect().top - offset;
  jumpKey = key;
  clearTimeout(jumpTimer);
  jumpTimer = setTimeout(() => {
    jumpKey = null;
    jumpTimer = null;
  }, 700);
  applyActiveGroup(key);
  window.scrollTo({ top: Math.max(0, y), behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  const openPanel = container.querySelector('.group-rail--mobile[open]');
  if (openPanel) openPanel.open = false;
}

function renderWindow(win, winIndex, { filtered = false } = {}) {
  const draft = state.windowNames.get(win.windowId);
  const title = draft !== undefined ? draft : win.defaultTitle;
  const shownCount = win.groups.reduce((n, g) => n + g.tabs.length, 0);
  const meta = filtered
    ? `匹配 ${shownCount} / 共 ${win.tabCount} 个标签${win.focused ? ' · 当前窗口' : ''}`
    : `${win.tabCount} 个标签${win.focused ? ' · 当前窗口' : ''}`;

  return h(
    'article',
    { class: 'window-card', dataset: { windowId: String(win.windowId) } },
    h(
      'div',
      { class: 'window-card__head' },
      h(
        'div',
        { class: 'window-card__ident' },
        h('input', {
          class: 'window-card__name',
          type: 'text',
          value: title,
          'aria-label': '窗口名',
          dataset: { windowName: String(win.windowId) },
          onInput: (e) => {
            state.windowNames.set(win.windowId, e.target.value);
          },
          onBlur: () => {
            if (state.deferred) {
              state.deferred = false;
              if (active) render();
            }
          },
        }),
        h('span', { class: 'window-card__meta' }, meta),
      ),
      h(
        'div',
        { class: 'window-card__actions' },
        h(
          'button',
          { class: 'btn btn--sm btn--primary', type: 'button', dataset: { act: 'save-window', windowId: String(win.windowId) }, disabled: saving },
          '保存窗口',
        ),
        h(
          'button',
          { class: 'btn btn--sm', type: 'button', dataset: { act: 'save-close-window', windowId: String(win.windowId) }, disabled: saving },
          '保存并关闭',
        ),
      ),
    ),
    h(
      'div',
      { class: 'window-card__groups' },
      win.groups.map((g, gi) => renderGroup(g, win, groupKeyFor(win, g, gi))),
    ),
  );
}

function render() {
  if (!active || !container) return;
  state.deferred = false;
  const prevActive = document.activeElement;
  const refocusSearch = !!(prevActive && prevActive.id === 'current-search');
  const prevSelection = refocusSearch
    ? { start: prevActive.selectionStart, end: prevActive.selectionEnd }
    : null;

  if (state.loading && !state.windows.length) {
    mount(container, h('section', { class: 'section' }, h('p', { class: 'empty' }, '正在读取标签页…')));
    return;
  }

  if (state.error && !state.windows.length) {
    mount(
      container,
      h(
        'section',
        { class: 'section' },
        h('p', { class: 'section__kicker' }, '01 / 当前标签'),
        h('h2', { class: 'section__title' }, '当前标签'),
        h('p', { class: 'empty empty--error' }, `读取标签页失败：${state.error.message || state.error}`),
        h('div', {}, h('button', { class: 'btn', type: 'button', dataset: { act: 'retry' } }, '重试')),
      ),
    );
    return;
  }

  const head = h(
    'header',
    { class: 'section-head' },
    h('p', { class: 'section__kicker' }, '01 / 当前标签'),
    h('h2', { class: 'section__title' }, '当前标签'),
    h(
      'p',
      { class: 'section__desc' },
      '实时查看所有 Chrome 窗口的标签页，按窗口与原生分组展示，支持搜索筛选，勾选后保存或保存并关闭。',
    ),
  );

  if (!state.windows.length) {
    state.activeGroupKey = null;
    state.query = '';
    state.searchCollapsed.clear();
    mount(container, h('section', { class: 'section' }, head, h('p', { class: 'empty' }, '当前没有打开的标签页。')));
    return;
  }

  const searching = isSearching();
  const windows = searching ? filteredWindows() : state.windows;
  const totalTabs = countTabs(state.windows);
  const matchedTabs = searching ? countTabs(windows) : totalTabs;

  mount(
    container,
    h(
      'section',
      { class: 'section current-section' },
      head,
      state.error ? h('p', { class: 'inline-error' }, `刷新失败：${state.error.message || state.error}`) : null,
      h(
        'div',
        { class: 'current-layout' },
        h(
          'div',
          { class: 'current-main' },
          buildToolbar({ matchedTabs, totalTabs }),
          windows.length
            ? h(
                'div',
                { class: 'window-list' },
                windows.map((win, wi) => renderWindow(win, wi, { filtered: searching })),
              )
            : h('p', { class: 'empty' }, '没有匹配的标签页。'),
        ),
        buildGroupRail(windows),
      ),
    ),
  );

  if (refocusSearch) {
    const input = container.querySelector('#current-search');
    if (input) {
      input.focus();
      const pos = input.value.length;
      const start = prevSelection && typeof prevSelection.start === 'number' ? prevSelection.start : pos;
      const end = prevSelection && typeof prevSelection.end === 'number' ? prevSelection.end : pos;
      try {
        input.setSelectionRange(start, end);
      } catch {}
    }
  }

  updateScrollSpy();
}

function pickFromSelection(selectedIds) {
  const picked = [];
  for (const win of state.windows) {
    const groups = [];
    for (const g of win.groups) {
      const tabs = g.tabs.filter((t) => selectedIds.has(t.tabId));
      if (tabs.length) groups.push({ ...g, tabs });
    }
    if (groups.length) picked.push({ win, title: windowTitleFor(win), groups });
  }
  return picked;
}

async function executeSave({ picked, name, closeAfterSave }) {
  if (saving) return;
  if (!picked.length) {
    showToast({ message: '没有可保存的标签页', type: 'error', duration: 3000 });
    return;
  }
  saving = true;
  setSavingUi(true);
  try {
    const { record, closedTabs } = await saveSelection({ picked, name, closeAfterSave });
    const total = picked.reduce((n, p) => n + p.groups.reduce((m, g) => m + g.tabs.length, 0), 0);

    if (closeAfterSave && closedTabs.length) {
      showToast({
        message: `已保存 ${total} 个标签，关闭 ${closedTabs.length} 个`,
        type: 'success',
        actionLabel: '撤销',
        duration: 6000,
        onAction: async () => {
          const res = await undoSave(record.id, closedTabs);
          if (res.failures.length) {
            showToast({
              message: `已重开 ${res.restoredCount} 个，${res.failures.length} 个无法重开，记录已保留`,
              type: 'error',
              duration: 8000,
            });
          } else {
            showToast({ message: `已撤销，重新打开 ${res.restoredCount} 个标签`, type: 'success', duration: 4000 });
          }
          refresh();
        },
      });
    } else {
      showToast({
        message: `已保存 ${total} 个标签`,
        type: 'success',
        actionLabel: '撤销',
        duration: 5000,
        onAction: async () => {
          await undoSave(record.id, []);
          showToast({ message: '已撤销保存', type: 'success', duration: 3000 });
          refresh();
        },
      });
    }

    state.selected.clear();
    await refresh();
  } catch (err) {
    console.error('[TabStow] save failed', err);
    showToast({ message: `保存失败：${err.message}，未关闭任何标签`, type: 'error', duration: 8000 });
  } finally {
    saving = false;
    setSavingUi(false);
    updateToolbarState();
  }
}

function doSaveForSelection(scope, closeAfterSave) {
  if (scope === 'all') {
    const picked = state.windows.map((win) => ({ win, title: windowTitleFor(win), groups: win.groups }));
    executeSave({
      picked,
      name: `全部窗口 · ${formatStamp()}`,
      closeAfterSave,
    });
    return;
  }

  if (!state.selected.size) return;
  const picked = pickFromSelection(state.selected);
  let name;
  if (picked.length === 1) {
    name = picked[0].title;
  } else {
    const total = picked.reduce((n, p) => n + p.groups.reduce((m, g) => m + g.tabs.length, 0), 0);
    name = `跨窗口 · ${total} 个标签`;
  }
  executeSave({ picked, name, closeAfterSave });
}

function doSaveWindow(windowId, closeAfterSave) {
  const win = state.windows.find((w) => w.windowId === windowId);
  if (!win) return;
  const title = windowTitleFor(win);
  executeSave({
    picked: [{ win, title, groups: win.groups }],
    name: title,
    closeAfterSave,
  });
}

function doSaveSingleTab(tabId, closeAfterSave) {
  for (const win of state.windows) {
    for (const g of win.groups) {
      const tab = g.tabs.find((t) => t.tabId === tabId);
      if (!tab) continue;
      const name = (tab.title || '').slice(0, 60).trim() || '已保存的标签';
      executeSave({
        picked: [{ win, title: windowTitleFor(win), groups: [{ ...g, tabs: [tab] }] }],
        name,
        closeAfterSave,
      });
      return;
    }
  }
}

async function activateTab(tabId, windowId) {
  try {
    await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(windowId, { focused: true });
  } catch (err) {
    showToast({ message: `无法切换到该标签：${err.message}`, type: 'error', duration: 4000 });
  }
}

async function closeTab(tabId) {
  try {
    await chrome.tabs.remove(tabId);
  } catch (err) {
    console.error('[TabStow] close tab failed', err);
    showToast({ message: `关闭标签失败：${err.message}`, type: 'error', duration: 4000 });
  }
}

function onChange(e) {
  const target = e.target;
  if (!(target instanceof HTMLInputElement)) return;
  if (target.dataset.act !== 'toggle-tab') return;
  const tabId = Number(target.dataset.tabId);
  if (target.checked) state.selected.add(tabId);
  else state.selected.delete(tabId);
  const row = target.closest('.tab-row');
  if (row) row.classList.toggle('is-selected', target.checked);
  updateToolbarState();
}

function onClick(e) {
  const btn = e.target.closest('[data-act]');
  if (!btn || !container.contains(btn)) return;
  const act = btn.dataset.act;

  switch (act) {
    case 'select-all':
      state.selected = new Set(allTabIds());
      render();
      break;
    case 'clear-selection':
      state.selected.clear();
      render();
      break;
    case 'save-selected':
      doSaveForSelection('selection', false);
      break;
    case 'save-close-selected':
      doSaveForSelection('selection', true);
      break;
    case 'save-all':
      doSaveForSelection('all', false);
      break;
    case 'save-window':
      doSaveWindow(Number(btn.dataset.windowId), false);
      break;
    case 'save-close-window':
      doSaveWindow(Number(btn.dataset.windowId), true);
      break;
    case 'save-tab':
      doSaveSingleTab(Number(btn.dataset.tabId), false);
      break;
    case 'save-close-tab':
      doSaveSingleTab(Number(btn.dataset.tabId), true);
      break;
    case 'close-tab':
      closeTab(Number(btn.dataset.tabId));
      break;
    case 'open-tab':
      activateTab(Number(btn.dataset.tabId), Number(btn.dataset.windowId));
      break;
    case 'toggle-group': {
      const groupEl = btn.closest('.group');
      if (groupEl) toggleGroupCollapsed(groupEl, btn.dataset.groupKey);
      break;
    }
    case 'jump-group':
      jumpToGroup(btn.dataset.groupKey);
      break;
    case 'retry':
      state.loading = true;
      state.error = null;
      render();
      refresh();
      break;
    default:
      break;
  }
}

export function attachCurrentView(el) {
  container = el;
  active = true;

  if (boundContainer !== el) {
    boundContainer = el;
    el.addEventListener('click', onClick);
    el.addEventListener('change', onChange);
  }

  bindChromeListeners();
  render();
  refresh();
}

export function detachCurrentView() {
  active = false;
  clearTimeout(renderTimer);
  clearTimeout(refreshTimer);
  if (spyRaf) {
    cancelAnimationFrame(spyRaf);
    spyRaf = null;
  }
  if (jumpTimer) {
    clearTimeout(jumpTimer);
    jumpTimer = null;
  }
  clearTimeout(searchTimer);
  searchTimer = null;
  composing = false;
  jumpKey = null;
}
