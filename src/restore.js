const CHROME_GROUP_COLORS = new Set([
  'grey',
  'blue',
  'red',
  'yellow',
  'green',
  'pink',
  'purple',
  'cyan',
  'orange',
]);

function isGrouped(group) {
  return group && group.source !== 'none' && group.name && group.name !== '未分组';
}

function normalizeColor(color) {
  return CHROME_GROUP_COLORS.has(color) ? color : null;
}

async function createOneTab(windowId, tab) {
  return chrome.tabs.create({
    windowId,
    url: tab.url || 'about:blank',
    active: false,
    pinned: !!tab.pinned,
  });
}

async function applyGroup(windowId, group, tabIds) {
  if (!isGrouped(group) || !tabIds.length) return;
  try {
    const groupId = await chrome.tabs.group({
      tabIds,
      createProperties: { windowId },
    });
    const props = { title: group.name };
    const color = normalizeColor(group.color);
    if (color) props.color = color;
    await chrome.tabGroups.update(groupId, props);
  } catch (err) {
    console.warn('[CustomTabsRecord] restore group failed', group.name, err);
  }
}

async function openGroupsIntoWindow(windowId, groups, failures, stats) {
  for (const group of groups || []) {
    const tabIds = [];
    for (const tab of group.tabs || []) {
      try {
        const created = await createOneTab(windowId, tab);
        tabIds.push(created.id);
        stats.opened += 1;
      } catch (err) {
        failures.push({ title: tab.title || tab.url || '未命名', url: tab.url || '', error: err.message });
      }
    }
    await applyGroup(windowId, group, tabIds);
  }
}

export async function openRecordInNewWindows(record) {
  const failures = [];
  const stats = { opened: 0 };

  for (const win of record.windows || []) {
    const hasTabs = (win.groups || []).some((g) => (g.tabs || []).length > 0);
    if (!hasTabs) continue;

    let chromeWindow;
    try {
      chromeWindow = await chrome.windows.create({ url: 'about:blank', focused: true });
    } catch (err) {
      for (const g of win.groups || []) {
        for (const tab of g.tabs || []) {
          failures.push({ title: tab.title || tab.url || '未命名', url: tab.url || '', error: err.message });
        }
      }
      continue;
    }

    const placeholderId = chromeWindow.tabs && chromeWindow.tabs[0] ? chromeWindow.tabs[0].id : null;
    const windowId = chromeWindow.id;

    await openGroupsIntoWindow(windowId, win.groups, failures, stats);

    if (placeholderId != null) {
      try {
        await chrome.tabs.remove(placeholderId);
      } catch {
        /* placeholder may already be gone */
      }
    }
  }

  return { opened: stats.opened, failures };
}

export async function openRecordInCurrentWindow(record) {
  const failures = [];
  const stats = { opened: 0 };
  const current = await chrome.windows.getCurrent();

  for (const win of record.windows || []) {
    await openGroupsIntoWindow(current.id, win.groups, failures, stats);
  }

  return { opened: stats.opened, failures };
}

export async function openRecordTab(url) {
  await chrome.tabs.create({ url: url || 'about:blank', active: true });
}
