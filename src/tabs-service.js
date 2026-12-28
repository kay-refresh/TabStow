export const GROUP_COLOR_HEX = {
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

function tabToModel(tab) {
  return {
    tabId: tab.id,
    windowId: tab.windowId,
    groupId: tab.groupId,
    index: tab.index,
    title: tab.title || tab.url || '无标题',
    url: tab.url || '',
    favIconUrl: tab.favIconUrl || '',
    pinned: !!tab.pinned,
    active: !!tab.active,
  };
}

function buildWindowModel(win, tabs, groupById) {
  const winTabs = (tabs || []).slice().sort((a, b) => a.index - b.index);
  if (!winTabs.length) return null;

  const nativeGroups = new Map();
  const ungrouped = [];
  for (const tab of winTabs) {
    const model = tabToModel(tab);
    if (tab.groupId >= 0 && groupById.has(tab.groupId)) {
      const info = groupById.get(tab.groupId);
      if (!nativeGroups.has(tab.groupId)) {
        nativeGroups.set(tab.groupId, {
          groupId: tab.groupId,
          name: info.title || '未命名分组',
          color: info.color || 'grey',
          colorHex: GROUP_COLOR_HEX[info.color] || GROUP_COLOR_HEX.grey,
          source: 'native',
          tabs: [],
        });
      }
      nativeGroups.get(tab.groupId).tabs.push(model);
    } else {
      ungrouped.push(model);
    }
  }

  const groupsOut = [...nativeGroups.values()];
  if (ungrouped.length) {
    groupsOut.push({
      groupId: -1,
      name: '未分组',
      color: null,
      colorHex: null,
      source: 'none',
      tabs: ungrouped,
    });
  }

  const activeTab = winTabs.find((t) => t.active) || winTabs[0];
  return {
    windowId: win.id,
    focused: !!win.focused,
    activeTabId: activeTab ? activeTab.id : null,
    defaultTitle: activeTab ? activeTab.title || activeTab.url || '未命名窗口' : '未命名窗口',
    tabCount: winTabs.length,
    groups: groupsOut,
  };
}

async function readTabGroups(tabs) {
  const groupIds = [
    ...new Set(
      (tabs || [])
        .map((tab) => tab.groupId)
        .filter((id) => typeof id === 'number' && id >= 0),
    ),
  ];
  if (!groupIds.length) return [];
  const groups = await Promise.all(
    groupIds.map((id) => chrome.tabGroups.get(id).catch(() => null)),
  );
  return groups.filter(Boolean);
}

export async function readOpenWindows() {
  const windows = await chrome.windows.getAll({ populate: true });
  const usableWindows = windows.filter((win) => win.type !== 'devtools');
  if (!usableWindows.length) return [];

  const tabs = await chrome.tabs.query({});
  const groups = await readTabGroups(tabs);
  const groupById = new Map(groups.map((g) => [g.id, g]));
  const tabsByWindow = new Map();
  for (const tab of tabs) {
    if (!tabsByWindow.has(tab.windowId)) tabsByWindow.set(tab.windowId, []);
    tabsByWindow.get(tab.windowId).push(tab);
  }

  const result = [];
  for (const win of usableWindows) {
    const model = buildWindowModel(win, tabsByWindow.get(win.id), groupById);
    if (model) result.push(model);
  }

  return result;
}

export async function readWindowById(windowId) {
  const [win, tabs] = await Promise.all([
    chrome.windows.get(windowId),
    chrome.tabs.query({ windowId }),
  ]);
  const groups = await readTabGroups(tabs);
  const groupById = new Map(groups.map((g) => [g.id, g]));
  const model = buildWindowModel(win, tabs, groupById);
  if (!model) throw new Error('当前窗口没有标签页');
  return model;
}
