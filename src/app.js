import { initDb } from './db.js';
import { h, mount } from './dom.js';
import { attachCurrentView, detachCurrentView } from './current-view.js';
import { attachRecordsView, detachRecordsView } from './records-view.js';
import { attachRulesView, detachRulesView } from './rules-view.js';
import { attachBackupView, detachBackupView } from './backup-view.js';
import { attachTrashView, detachTrashView } from './trash-view.js';
import { attachSettingsView, detachSettingsView } from './settings-view.js';
import { attachRecentClosedView, detachRecentClosedView } from './recent-closed-view.js';
import { getBackupReminder } from './backup.js';
import { clearCrashPrompt, getCrashPromptRecord } from './session.js';
import { countWindowsTabs } from './snapshots.js';
import { openRecordInNewWindows } from './restore.js';
import { showToast } from './toast.js';

const ROUTES = [
  {
    id: 'current',
    no: '01',
    title: '当前标签',
    desc: '实时查看所有 Chrome 窗口的标签页，按窗口与原生分组展示，勾选后保存或保存并关闭。',
    next: 'M2',
    placeholder: '窗口 → 原生分组 → 未分组的实时列表、保存 / 保存并关闭 / 保存全部窗口、撤销 toast。',
  },
  {
    id: 'manual',
    no: '02',
    title: '我的保存',
    desc: '按时间浏览你主动保存的标签记录，支持搜索、按组筛选、重命名与恢复。',
    next: 'M3',
    placeholder: '记录列表（默认折叠、每页 50 条）、标题/URL 搜索、恢复三模式、重命名与删除进回收站。',
  },
  {
    id: 'rules',
    no: '03',
    title: '分组规则',
    desc: '配置域名 → 组名的自动分组规则，仅影响之后保存的记录。',
    next: 'M4',
    placeholder: '规则列表、新增 / 编辑 / 启用停用 / 删除 / 排序；原生组名优先于规则。',
  },
  {
    id: 'records',
    no: '04',
    title: '自动快照',
    desc: '查看自动快照、崩溃恢复与导入等系统记录，可管理保留策略并清空自动快照。',
    next: 'M8',
    placeholder: '自动快照列表、保留策略与清理入口。',
  },
  {
    id: 'trash',
    no: '05',
    title: '回收站',
    desc: '存放被删除的记录与单个标签页，可恢复或彻底清空。',
    next: 'M7',
    placeholder: '',
  },
  {
    id: 'backup',
    no: '06',
    title: '备份与恢复',
    desc: '把全部本地数据手动备份到自选文件夹，或从备份文件恢复。',
    next: 'M5',
    placeholder: '',
  },
  {
    id: 'settings',
    no: '07',
    title: '设置',
    desc: '自动快照、最近关闭、保护置顶、备份提醒与回收站保留天数。',
    next: 'M8',
    placeholder: '',
  },
];

const DEFAULT_ROUTE = 'current';
const routeIds = new Set(ROUTES.map((r) => r.id));

function currentRouteId() {
  const raw = location.hash.replace(/^#/, '');
  const qIndex = raw.indexOf('?');
  const id = qIndex === -1 ? raw : raw.slice(0, qIndex);
  return routeIds.has(id) ? id : DEFAULT_ROUTE;
}

let hintToken = 0;

async function refreshBackupHint() {
  const el = document.getElementById('backup-hint');
  if (!el) return;
  const token = ++hintToken;
  try {
    const reminder = await getBackupReminder();
    if (token !== hintToken) return;
    if (!reminder || reminder.status === 'ok') {
      el.hidden = true;
      el.replaceChildren();
      el.classList.remove('masthead__status--warn');
      return;
    }
    const warn = reminder.status === 'overdue';
    const text = warn ? `备份已逾期 ${reminder.days} 天` : '尚未备份';
    el.classList.toggle('masthead__status--warn', warn);
    mount(el, text, ' · ', h('a', { class: 'masthead__status-link', href: '#backup' }, '去备份'));
    el.hidden = false;
  } catch (err) {
    console.error('[TabStow] backup reminder failed', err);
  }
}

let crashToken = 0;
let crashRecord = null;
let crashRestoring = false;

async function restoreCrashSession() {
  if (crashRestoring) return;
  crashRestoring = true;
  try {
    let record = crashRecord;
    if (!record) {
      const info = await getCrashPromptRecord();
      record = info && info.record;
    }
    if (!record) {
      await refreshCrashBanner();
      return;
    }
    const res = await openRecordInNewWindows(record);
    if (res.opened > 0) {
      await clearCrashPrompt();
      crashRecord = null;
      await refreshCrashBanner();
      if (res.failures.length) {
        showToast({
          message: `已恢复 ${res.opened} 个标签，${res.failures.length} 个失败`,
          type: 'error',
          duration: 7000,
        });
      } else {
        showToast({
          message: `已恢复上次会话（${res.opened} 个标签）`,
          type: 'success',
          duration: 4000,
        });
      }
    } else {
      showToast({ message: '恢复失败：未能打开任何标签', type: 'error', duration: 7000 });
    }
  } catch (err) {
    console.error('[TabStow] restore crash session failed', err);
    showToast({ message: `恢复失败：${err.message || err}`, type: 'error', duration: 7000 });
  } finally {
    crashRestoring = false;
  }
}

async function dismissCrashBanner() {
  try {
    await clearCrashPrompt();
  } catch (err) {
    console.error('[TabStow] clear crash prompt failed', err);
  }
  crashRecord = null;
  await refreshCrashBanner();
}

async function refreshCrashBanner() {
  const el = document.getElementById('crash-banner');
  if (!el) return;
  const token = ++crashToken;
  try {
    const info = await getCrashPromptRecord();
    if (token !== crashToken) return;
    if (!info) {
      crashRecord = null;
      el.hidden = true;
      el.replaceChildren();
      return;
    }
    crashRecord = info.record;
    const { tabCount, windowCount } = countWindowsTabs(info.record.windows);
    mount(
      el,
      h(
        'div',
        { class: 'crash-banner__text' },
        h('strong', { class: 'crash-banner__title' }, '检测到上次浏览器异常退出'),
        h(
          'span',
          { class: 'crash-banner__meta' },
          `已保留上次会话：${tabCount} 个标签 · ${windowCount} 个窗口`,
        ),
      ),
      h(
        'div',
        { class: 'crash-banner__actions' },
        h(
          'button',
          {
            class: 'btn btn--sm btn--primary',
            type: 'button',
            onClick: restoreCrashSession,
          },
          '恢复上次会话',
        ),
        h('a', { class: 'btn btn--sm', href: `#records?record=${info.record.id}` }, '查看记录'),
        h(
          'button',
          { class: 'btn btn--sm', type: 'button', onClick: dismissCrashBanner },
          '忽略',
        ),
      ),
    );
    el.hidden = false;
  } catch (err) {
    console.error('[TabStow] crash banner failed', err);
  }
}

function detachAllViews() {
  detachCurrentView();
  detachRecordsView();
  detachRulesView();
  detachBackupView();
  detachTrashView();
  detachSettingsView();
  detachRecentClosedView();
}

function renderRoute() {
  const route = ROUTES.find((r) => r.id === currentRouteId());

  for (const link of document.querySelectorAll('#nav a')) {
    if (link.dataset.route === route.id) {
      link.setAttribute('aria-current', 'page');
    } else {
      link.removeAttribute('aria-current');
    }
  }

  document.title = `${route.title} · TabStow`;

  const view = document.getElementById('view');
  const recentSlot = document.getElementById('recent-closed-slot');

  detachAllViews();
  if (recentSlot) {
    recentSlot.hidden = true;
    recentSlot.replaceChildren();
  }

  if (route.id === 'current') {
    attachCurrentView(view);
    if (recentSlot) {
      recentSlot.hidden = false;
      attachRecentClosedView(recentSlot);
    }
    return;
  }

  if (route.id === 'manual') {
    attachRecordsView(view, { mode: 'manual' });
    return;
  }

  if (route.id === 'records') {
    attachRecordsView(view, { mode: 'snapshots' });
    return;
  }

  if (route.id === 'rules') {
    attachRulesView(view);
    return;
  }

  if (route.id === 'trash') {
    attachTrashView(view);
    return;
  }

  if (route.id === 'backup') {
    attachBackupView(view);
    return;
  }

  if (route.id === 'settings') {
    attachSettingsView(view);
    return;
  }

  mount(
    view,
    h(
      'section',
      { class: 'section' },
      h('p', { class: 'section__kicker' }, `${route.no} / ${route.title}`),
      h('h2', { class: 'section__title' }, route.title),
      h('p', { class: 'section__desc' }, route.desc),
      h(
        'div',
        { class: 'placeholder' },
        h('p', { class: 'placeholder__label' }, `占位 · ${route.next} 实现`),
        h('p', { class: 'placeholder__text' }, route.placeholder),
      ),
    ),
  );
}

async function boot() {
  renderRoute();
  window.addEventListener('hashchange', renderRoute);
  window.addEventListener('hashchange', refreshBackupHint);
  window.addEventListener('hashchange', refreshCrashBanner);
  window.addEventListener('ctr:backup-meta', refreshBackupHint);
  window.addEventListener('focus', refreshBackupHint);
  window.addEventListener('focus', refreshCrashBanner);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      refreshBackupHint();
      refreshCrashBanner();
    }
  });

  const status = document.getElementById('db-status');
  try {
    const { schemaVersion } = await initDb();
    status.textContent = `数据已就绪 · IndexedDB schema v${schemaVersion}`;
  } catch (err) {
    console.error('[TabStow] db init failed', err);
    status.textContent = `数据初始化失败：${err.message}`;
    status.classList.add('foot__status--error');
  }
  await refreshBackupHint();
  await refreshCrashBanner();
}

boot();
