import { h, mount } from './dom.js';
import { getSettings } from './db.js';
import { showToast } from './toast.js';
import {
  writeBackupToDirectory,
  downloadBackupFile,
  getBackupMeta,
  saveBackupMeta,
  getStoredDirHandle,
  storeDirHandle,
  queryDirPermission,
  requestDirPermission,
  listBackupFiles,
  readBackupFileFromDir,
  parseBackupText,
  restoreBackup,
} from './backup.js';

const state = {
  loading: true,
  error: null,
  meta: null,
  settings: null,
  dirHandle: null,
  busy: false,
  busyKind: '',
  reauth: false,
  reauthError: '',
  pendingImport: null,
  importError: '',
  confirmOverwrite: false,
  folderFiles: null,
  folderError: '',
  folderLoading: false,
};

let container = null;
let boundContainer = null;
let active = false;
let listenersBound = false;

function formatTime(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function errMessage(err) {
  return (err && err.message) || String(err);
}

function isAbort(err) {
  return !!err && err.name === 'AbortError';
}

function notifyBackupMetaChanged() {
  window.dispatchEvent(new Event('ctr:backup-meta'));
}

async function refresh() {
  try {
    const [meta, settings, dirHandle] = await Promise.all([
      getBackupMeta(),
      getSettings(),
      getStoredDirHandle(),
    ]);
    state.meta = meta;
    state.settings = settings;
    state.dirHandle = dirHandle;
    state.error = null;
  } catch (err) {
    console.error('[CustomTabsRecord] read backup state failed', err);
    state.error = err;
  }
  state.loading = false;
  if (active) render();
}

function render() {
  if (!active || !container) return;

  const head = h(
    'header',
    { class: 'section-head' },
    h('p', { class: 'section__kicker' }, '05 / 备份与恢复'),
    h('h2', { class: 'section__title' }, '备份与恢复'),
    h(
      'p',
      { class: 'section__desc' },
      '把全部本地数据（记录、规则、回收站、设置）手动备份到本机文件夹或下载为 JSON，也可从备份文件恢复。备份文件不包含 AI Key，数据不会上传。',
    ),
  );

  if (state.loading && !state.meta) {
    mount(
      container,
      h('section', { class: 'section backup-section' }, head, h('p', { class: 'empty' }, '正在读取备份信息…')),
    );
    return;
  }

  if (state.error && !state.meta) {
    mount(
      container,
      h(
        'section',
        { class: 'section backup-section' },
        head,
        h('p', { class: 'empty empty--error' }, `读取备份信息失败：${errMessage(state.error)}`),
        h('div', {}, h('button', { class: 'btn', type: 'button', dataset: { act: 'retry' } }, '重试')),
      ),
    );
    return;
  }

  mount(
    container,
    h(
      'section',
      { class: 'section backup-section' },
      head,
      state.error ? h('p', { class: 'inline-error' }, `刷新失败：${errMessage(state.error)}`) : null,
      buildStatusCard(),
      buildRestoreCard(),
    ),
  );
}

function buildStatusCard() {
  const meta = state.meta;
  const busy = state.busy;
  const reminderDays = Number.isFinite(state.settings?.backupReminderDays)
    ? state.settings.backupReminderDays
    : 7;
  const hasBackup = !!(meta && Number.isFinite(meta.lastBackupAt));
  const days = hasBackup ? Math.floor((Date.now() - meta.lastBackupAt) / 86400000) : 0;
  const overdue = hasBackup && days > reminderDays;

  const info = hasBackup
    ? h(
        'dl',
        { class: 'backup-meta' },
        h('div', { class: 'backup-meta__row' }, h('dt', {}, '上次备份'), h('dd', {}, formatTime(meta.lastBackupAt))),
        h(
          'div',
          { class: 'backup-meta__row' },
          h('dt', {}, '文件名'),
          h('dd', { class: 'backup-meta__file' }, meta.lastBackupFileName || '—'),
        ),
        h('div', { class: 'backup-meta__row' }, h('dt', {}, '位置'), h('dd', {}, meta.dirName || '—')),
      )
    : h('p', { class: 'backup-empty' }, '尚未备份过，建议先做一次备份。');

  const reauthPanel = state.reauth
    ? h(
        'div',
        { class: 'backup-reauth' },
        h(
          'p',
          { class: 'backup-reauth__text' },
          `上次的备份目录「${state.dirHandle?.name || '未知'}」需要重新授权才能写入（浏览器重启后授权失效）。`,
        ),
        state.reauthError ? h('p', { class: 'inline-error' }, state.reauthError) : null,
        h(
          'div',
          { class: 'backup-actions' },
          h(
            'button',
            {
              class: 'btn btn--primary',
              type: 'button',
              dataset: { act: 'reauth-use' },
              disabled: busy,
            },
            '沿用原目录',
          ),
          h(
            'button',
            { class: 'btn', type: 'button', dataset: { act: 'reauth-reselect' }, disabled: busy },
            '重新选择目录',
          ),
          h('button', { class: 'link-btn', type: 'button', dataset: { act: 'reauth-cancel' } }, '取消'),
        ),
      )
    : null;

  return h(
    'div',
    { class: 'backup-card' },
    h('h3', { class: 'backup-card__title' }, '备份状态'),
    info,
    overdue
      ? h(
          'p',
          { class: 'backup-warn' },
          `距上次备份已 ${days} 天，超过提醒阈值（${reminderDays} 天），建议尽快备份。`,
        )
      : null,
    h(
      'div',
      { class: 'backup-actions' },
      h(
        'button',
        {
          class: 'btn btn--primary',
          type: 'button',
          dataset: { act: 'backup-now' },
          disabled: busy,
        },
        busy && state.busyKind === 'backup' ? '正在备份…' : '立即备份',
      ),
      h(
        'button',
        { class: 'btn', type: 'button', dataset: { act: 'download' }, disabled: busy },
        busy && state.busyKind === 'download' ? '正在下载…' : '下载备份文件',
      ),
    ),
    h(
      'p',
      { class: 'backup-hint' },
      '首次备份会弹出文件夹选择；本次浏览器会话内后续备份复用该目录，重启后需重新授权或重选。每次生成新文件，不覆盖旧备份。',
    ),
    reauthPanel,
  );
}

function buildFolderPanel() {
  if (state.folderFiles === null) return null;
  const items = state.folderFiles.length
    ? state.folderFiles.map((name) =>
        h(
          'li',
          { class: 'backup-file-list__item' },
          h(
            'button',
            {
              class: 'backup-file-list__btn',
              type: 'button',
              dataset: { act: 'folder-file', name },
              disabled: state.busy,
            },
            name,
          ),
        ),
      )
    : [h('li', { class: 'backup-file-list__empty' }, '文件夹内没有 JSON 备份文件')];

  return h(
    'div',
    { class: 'backup-folder' },
    h(
      'div',
      { class: 'backup-folder__head' },
      h('span', { class: 'backup-folder__title' }, `备份文件夹：${state.dirHandle?.name || ''}`),
      h('button', { class: 'link-btn', type: 'button', dataset: { act: 'folder-close' } }, '关闭'),
    ),
    h('ul', { class: 'backup-file-list' }, items),
  );
}

function buildPreviewCard() {
  const pending = state.pendingImport;
  if (!pending) return null;
  const { fileName, summary } = pending;
  const busy = state.busy;

  const details = h(
    'dl',
    { class: 'backup-meta' },
    h(
      'div',
      { class: 'backup-meta__row' },
      h('dt', {}, '导出时间'),
      h('dd', {}, summary.exportedAt ? formatTime(summary.exportedAt) : '未知'),
    ),
    h(
      'div',
      { class: 'backup-meta__row' },
      h('dt', {}, '内容'),
      h(
        'dd',
        {},
        `${summary.records} 条记录 · ${summary.rules} 条规则 · ${summary.trash} 条回收站项 · 设置`,
      ),
    ),
  );

  if (state.confirmOverwrite) {
    return h(
      'div',
      { class: 'backup-preview backup-preview--confirm' },
      h('p', { class: 'backup-preview__file' }, `已选择：${fileName}`),
      details,
      h(
        'p',
        { class: 'backup-warn' },
        '确认覆盖？将清空现有记录、规则、回收站与设置，并按备份替换（AI Key 与备份目录信息不受影响）。此操作不可自动撤销。',
      ),
      h(
        'div',
        { class: 'backup-actions' },
        h(
          'button',
          {
            class: 'btn btn--accent',
            type: 'button',
            dataset: { act: 'confirm-overwrite' },
            disabled: busy,
          },
          busy && state.busyKind === 'import' ? '正在覆盖…' : '确认覆盖',
        ),
        h(
          'button',
          { class: 'btn', type: 'button', dataset: { act: 'cancel-overwrite' }, disabled: busy },
          '返回',
        ),
      ),
    );
  }

  return h(
    'div',
    { class: 'backup-preview' },
    h('p', { class: 'backup-preview__file' }, `已选择：${fileName || '备份文件'}`),
    details,
    h(
      'p',
      { class: 'backup-hint' },
      '合并：保留本地已有同 id 数据，仅加入新项；设置仅补本地缺失字段。覆盖：清空现有记录、规则、回收站与设置后按备份替换。',
    ),
    h(
      'div',
      { class: 'backup-actions' },
      h(
        'button',
        {
          class: 'btn btn--primary',
          type: 'button',
          dataset: { act: 'merge-import' },
          disabled: busy,
        },
        busy && state.busyKind === 'import' ? '正在合并…' : '合并导入',
      ),
      h(
        'button',
        { class: 'btn btn--accent', type: 'button', dataset: { act: 'overwrite-ask' }, disabled: busy },
        '覆盖导入',
      ),
      h('button', { class: 'link-btn', type: 'button', dataset: { act: 'cancel-import' }, disabled: busy }, '取消'),
    ),
  );
}

function buildRestoreCard() {
  const busy = state.busy;
  const pickBtn = h(
    'button',
    { class: 'btn', type: 'button', dataset: { act: 'pick-file' }, disabled: busy },
    '选择备份文件',
  );
  const fileInput = h('input', {
    id: 'backup-file-input',
    class: 'backup-file-input',
    type: 'file',
    accept: '.json,application/json',
    'aria-label': '选择备份文件',
    onChange: onFileChange,
  });

  return h(
    'div',
    { class: 'backup-card' },
    h('h3', { class: 'backup-card__title' }, '从备份恢复'),
    h(
      'p',
      { class: 'backup-card__desc' },
      '选择本机备份文件（JSON），或在已有备份文件夹时直接从中选取。校验通过后选择合并或覆盖恢复。',
    ),
    h(
      'div',
      { class: 'backup-actions' },
      pickBtn,
      fileInput,
      state.dirHandle
        ? h(
            'button',
            { class: 'btn', type: 'button', dataset: { act: 'folder-list' }, disabled: busy || state.folderLoading },
            state.folderLoading ? '正在读取文件夹…' : '从备份文件夹选择',
          )
        : null,
    ),
    state.folderError ? h('p', { class: 'inline-error' }, state.folderError) : null,
    buildFolderPanel(),
    state.importError ? h('p', { class: 'inline-error backup-import-error' }, `导入失败：${state.importError}`) : null,
    buildPreviewCard(),
  );
}

async function pickDirectorySync() {
  if (typeof globalThis.showDirectoryPicker !== 'function') {
    throw new Error('当前浏览器不支持选择文件夹，请改用「下载备份文件」');
  }
  return globalThis.showDirectoryPicker({ id: 'custom-tabs-record-backup', mode: 'readwrite' });
}

async function writeBackupToHandle(handle) {
  state.busy = true;
  state.busyKind = 'backup';
  state.reauthError = '';
  render();
  try {
    const { fileName, exportedAt } = await writeBackupToDirectory(handle);
    await saveBackupMeta({
      lastBackupAt: exportedAt,
      lastBackupFileName: fileName,
      dirName: handle.name || '备份目录',
    });
    notifyBackupMetaChanged();
    state.reauth = false;
    showToast({ message: `已备份到 ${handle.name}/${fileName}`, type: 'success', duration: 4000 });
  } catch (err) {
    console.error('[CustomTabsRecord] backup failed', err);
    showToast({ message: `备份失败：${errMessage(err)}`, type: 'error', duration: 6000 });
  } finally {
    state.busy = false;
    state.busyKind = '';
  }
  await refresh();
}

async function handleBackupNow() {
  if (state.busy) return;
  state.reauthError = '';
  const handle = state.dirHandle;

  if (!handle) {
    let pending;
    try {
      pending = pickDirectorySync();
    } catch (err) {
      showToast({ message: `无法选择备份目录：${errMessage(err)}`, type: 'error', duration: 6000 });
      return;
    }
    state.busy = true;
    state.busyKind = 'backup';
    render();
    let picked;
    try {
      picked = await pending;
    } catch (err) {
      state.busy = false;
      state.busyKind = '';
      if (!isAbort(err)) {
        showToast({ message: `无法选择备份目录：${errMessage(err)}`, type: 'error', duration: 6000 });
      }
      render();
      return;
    }
    if (!picked) {
      state.busy = false;
      state.busyKind = '';
      render();
      return;
    }
    try {
      await storeDirHandle(picked);
    } catch (err) {
      console.error('[CustomTabsRecord] save dir handle failed', err);
      state.busy = false;
      state.busyKind = '';
      showToast({ message: `保存目录授权失败：${errMessage(err)}`, type: 'error', duration: 6000 });
      render();
      return;
    }
    state.dirHandle = picked;
    state.busy = false;
    state.busyKind = '';
    await writeBackupToHandle(picked);
    return;
  }

  const perm = await queryDirPermission(handle);
  if (perm === 'granted') {
    await writeBackupToHandle(handle);
    return;
  }
  state.reauth = true;
  state.reauthError = '';
  render();
}

async function handleReauthUse() {
  if (state.busy || !state.dirHandle) return;
  state.reauthError = '';
  const handle = state.dirHandle;
  const perm = await requestDirPermission(handle);
  if (perm === 'granted') {
    state.reauth = false;
    await writeBackupToHandle(handle);
    return;
  }
  state.reauthError = '未获得目录写入权限，请重试或重新选择目录。';
  render();
}

async function handleReauthReselect() {
  if (state.busy) return;
  let pending;
  try {
    pending = pickDirectorySync();
  } catch (err) {
    state.reauthError = `无法选择备份目录：${errMessage(err)}`;
    render();
    return;
  }
  state.busy = true;
  state.busyKind = 'backup';
  state.reauthError = '';
  render();
  let picked;
  try {
    picked = await pending;
  } catch (err) {
    state.busy = false;
    state.busyKind = '';
    if (!isAbort(err)) state.reauthError = `无法选择备份目录：${errMessage(err)}`;
    render();
    return;
  }
  if (!picked) {
    state.busy = false;
    state.busyKind = '';
    render();
    return;
  }
  try {
    await storeDirHandle(picked);
  } catch (err) {
    state.busy = false;
    state.busyKind = '';
    state.reauthError = `保存目录授权失败：${errMessage(err)}`;
    render();
    return;
  }
  state.dirHandle = picked;
  state.busy = false;
  state.busyKind = '';
  state.reauth = false;
  await writeBackupToHandle(picked);
}

async function handleDownload() {
  if (state.busy) return;
  state.busy = true;
  state.busyKind = 'download';
  render();
  try {
    const { fileName, exportedAt } = await downloadBackupFile();
    await saveBackupMeta({
      lastBackupAt: exportedAt,
      lastBackupFileName: fileName,
      dirName: '下载目录',
    });
    notifyBackupMetaChanged();
    showToast({ message: `已下载 ${fileName}`, type: 'success', duration: 4000 });
  } catch (err) {
    console.error('[CustomTabsRecord] download backup failed', err);
    showToast({ message: `下载备份失败：${errMessage(err)}`, type: 'error', duration: 6000 });
  } finally {
    state.busy = false;
    state.busyKind = '';
  }
  await refresh();
}

function acceptImportText(text, fileName) {
  try {
    const parsed = parseBackupText(text, fileName);
    state.pendingImport = parsed;
    state.importError = '';
    state.confirmOverwrite = false;
    state.folderFiles = null;
    state.folderError = '';
  } catch (err) {
    state.pendingImport = null;
    state.confirmOverwrite = false;
    state.importError = errMessage(err);
  }
  render();
}

async function onFileChange(e) {
  const input = e.target;
  if (!input || input.id !== 'backup-file-input') return;
  const file = input.files && input.files[0];
  const fileName = file ? file.name : '';
  input.value = '';
  if (!file) return;
  if (file.size > 20 * 1024 * 1024) {
    state.pendingImport = null;
    state.confirmOverwrite = false;
    state.importError = '备份文件过大（超过 20MB）';
    render();
    return;
  }
  try {
    const text = await file.text();
    acceptImportText(text, fileName);
  } catch (err) {
    state.pendingImport = null;
    state.confirmOverwrite = false;
    state.importError = `读取文件失败：${errMessage(err)}`;
    render();
  }
}

async function handlePickFile() {
  if (state.busy || !container) return;
  const input = container.querySelector('#backup-file-input');
  if (input) input.click();
}

async function handleFolderList() {
  if (state.busy || state.folderLoading || !state.dirHandle) return;
  state.folderError = '';
  const handle = state.dirHandle;
  let perm = await queryDirPermission(handle);
  if (perm !== 'granted') {
    perm = await requestDirPermission(handle);
  }
  if (perm !== 'granted') {
    state.folderError = '无法访问备份文件夹（未授权），请改用「选择备份文件」。';
    state.folderFiles = null;
    render();
    return;
  }
  state.folderLoading = true;
  render();
  try {
    const files = await listBackupFiles(handle);
    state.folderFiles = files;
    if (!files.length) state.folderError = '备份文件夹中没有 JSON 备份文件。';
  } catch (err) {
    state.folderFiles = null;
    state.folderError = `读取备份文件夹失败：${errMessage(err)}`;
  } finally {
    state.folderLoading = false;
  }
  render();
}

async function handleFolderFile(name) {
  if (state.busy || !state.dirHandle || !name) return;
  state.folderError = '';
  try {
    const text = await readBackupFileFromDir(state.dirHandle, name);
    acceptImportText(text, name);
  } catch (err) {
    state.folderError = `读取备份文件失败：${errMessage(err)}`;
    render();
  }
}

async function executeImport(mode) {
  const pending = state.pendingImport;
  if (!pending || state.busy) return;
  state.busy = true;
  state.busyKind = 'import';
  state.importError = '';
  render();
  try {
    const result = await restoreBackup(pending.payload, mode);
    state.pendingImport = null;
    state.confirmOverwrite = false;
    if (mode === 'overwrite') {
      showToast({
        message: `已覆盖：已用备份替换现有数据（${result.records} 条记录、${result.rules} 条规则、${result.trash} 条回收站项、${result.recentClosed} 条最近关闭）`,
        type: 'success',
        duration: 5000,
      });
    } else {
      showToast({
        message: `已合并：新增 ${result.addedRecords} 条记录、${result.addedRules} 条规则、${result.addedTrash} 条回收站项、${result.addedRecentClosed} 条最近关闭`,
        type: 'success',
        duration: 5000,
      });
    }
  } catch (err) {
    console.error('[CustomTabsRecord] restore failed', err);
    state.confirmOverwrite = false;
    state.importError = `${mode === 'overwrite' ? '覆盖' : '合并'}恢复失败：${errMessage(err)}（现有数据未变更）`;
    showToast({ message: `恢复失败：${errMessage(err)}`, type: 'error', duration: 6000 });
  } finally {
    state.busy = false;
    state.busyKind = '';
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
    case 'backup-now':
      handleBackupNow();
      break;
    case 'download':
      handleDownload();
      break;
    case 'reauth-use':
      handleReauthUse();
      break;
    case 'reauth-reselect':
      handleReauthReselect();
      break;
    case 'reauth-cancel':
      state.reauth = false;
      state.reauthError = '';
      render();
      break;
    case 'pick-file':
      handlePickFile();
      break;
    case 'folder-list':
      handleFolderList();
      break;
    case 'folder-close':
      state.folderFiles = null;
      state.folderError = '';
      render();
      break;
    case 'folder-file':
      handleFolderFile(btn.dataset.name);
      break;
    case 'merge-import':
      executeImport('merge');
      break;
    case 'overwrite-ask':
      if (state.busy) return;
      state.confirmOverwrite = true;
      render();
      break;
    case 'cancel-overwrite':
      if (state.busy) return;
      state.confirmOverwrite = false;
      render();
      break;
    case 'confirm-overwrite':
      executeImport('overwrite');
      break;
    case 'cancel-import':
      if (state.busy) return;
      state.pendingImport = null;
      state.confirmOverwrite = false;
      state.importError = '';
      render();
      break;
    default:
      break;
  }
}

export function attachBackupView(el) {
  container = el;
  active = true;

  if (boundContainer !== el) {
    boundContainer = el;
    el.addEventListener('click', onClick);
    el.addEventListener('change', onFileChange);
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

export function detachBackupView() {
  active = false;
  state.reauth = false;
  state.reauthError = '';
  state.pendingImport = null;
  state.importError = '';
  state.confirmOverwrite = false;
  state.folderFiles = null;
  state.folderError = '';
  state.folderLoading = false;
}
