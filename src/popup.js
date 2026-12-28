import { h, mount } from './dom.js';
import { getAll } from './db.js';
import { getBackupReminder } from './backup.js';
import { saveWindowById } from './window-save.js';

const saveBtn = document.getElementById('save-window');
const saveStatus = document.getElementById('save-status');
const recentList = document.getElementById('recent-list');
const backupBanner = document.getElementById('backup-banner');
const openAppBtn = document.getElementById('open-app');

let saving = false;

function formatStamp(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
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

function openApp(hash = '') {
  chrome.tabs.create({ url: chrome.runtime.getURL('app.html') + hash });
  window.close();
}

function setStatus(message, isError = false) {
  if (!message) {
    saveStatus.hidden = true;
    saveStatus.textContent = '';
    saveStatus.classList.remove('popup__status--error');
    return;
  }
  saveStatus.textContent = message;
  saveStatus.classList.toggle('popup__status--error', isError);
  saveStatus.hidden = false;
}

async function loadBackupBanner() {
  try {
    const reminder = await getBackupReminder();
    if (!reminder || reminder.status === 'ok') {
      backupBanner.hidden = true;
      backupBanner.replaceChildren();
      return;
    }
    const warn = reminder.status === 'overdue';
    const text = warn ? `备份已逾期 ${reminder.days} 天` : '尚未备份';
    backupBanner.classList.toggle('popup__banner--warn', warn);
    mount(
      backupBanner,
      h('span', { class: 'popup__banner-text' }, text),
      h(
        'button',
        {
          class: 'popup__link',
          type: 'button',
          onClick: () => openApp('#backup'),
        },
        '去备份',
      ),
    );
    backupBanner.hidden = false;
  } catch (err) {
    console.error('[TabStow] read backup reminder failed', err);
    backupBanner.hidden = true;
  }
}

async function loadRecent() {
  try {
    const records = await getAll('records');
    records.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const recent = records.slice(0, 3);
    if (!recent.length) {
      mount(recentList, h('p', { class: 'popup__empty' }, '还没有保存记录。'));
      return;
    }
    mount(
      recentList,
      recent.map((record) => {
        const { windows, tabs } = recordStats(record);
        const isManual = record.kind === 'manual' || !record.kind;
        return h(
          'button',
          {
            class: 'popup__record',
            type: 'button',
            title: record.name || '未命名记录',
            onClick: () => openApp(`#${isManual ? 'manual' : 'records'}?record=${encodeURIComponent(record.id)}`),
          },
          h('span', { class: 'popup__record-name' }, record.name || '未命名记录'),
          h(
            'span',
            { class: 'popup__record-meta' },
            `${formatStamp(record.createdAt)} · ${windows} 个窗口 · ${tabs} 个标签`,
          ),
        );
      }),
    );
  } catch (err) {
    console.error('[TabStow] read recent records failed', err);
    mount(recentList, h('p', { class: 'popup__empty popup__status--error' }, `读取记录失败：${err.message || err}`));
  }
}

async function resolveCurrentWindowId() {
  try {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (active && active.windowId != null) return active.windowId;
  } catch {
    /* ignore */
  }
  try {
    const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    if (win && win.id != null) return win.id;
  } catch {
    /* ignore */
  }
  try {
    const win = await chrome.windows.getLastFocused();
    if (win && win.id != null) return win.id;
  } catch {
    /* ignore */
  }
  return null;
}

async function doSave() {
  if (saving) return;
  saving = true;
  saveBtn.disabled = true;
  saveBtn.textContent = '正在保存…';
  setStatus('');
  try {
    const windowId = await resolveCurrentWindowId();
    if (windowId == null) throw new Error('无法确定当前窗口');
    const { total } = await saveWindowById(windowId, { closeAfterSave: false });
    setStatus(`已保存 ${total} 个标签`);
    await loadRecent();
  } catch (err) {
    console.error('[TabStow] popup save failed', err);
    setStatus(`保存失败：${err.message || err}`, true);
  } finally {
    saving = false;
    saveBtn.disabled = false;
    saveBtn.textContent = '保存当前窗口';
  }
}

saveBtn.addEventListener('click', doSave);
openAppBtn.addEventListener('click', () => openApp());

loadBackupBanner();
loadRecent();
