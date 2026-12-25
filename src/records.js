import { put, del, getSettings } from './db.js';
import { enrichRecordWithAI } from './ai.js';

function uid() {
  return crypto.randomUUID();
}

export async function saveSelection({ picked, name, closeAfterSave }) {
  const now = Date.now();
  const record = {
    id: uid(),
    name,
    kind: 'manual',
    createdAt: now,
    updatedAt: now,
    windows: picked.map((p) => ({
      id: uid(),
      title: p.title,
      groups: p.groups.map((g) => ({
        id: uid(),
        name: g.name,
        color: g.color || undefined,
        source: g.source,
        tabs: g.tabs.map((t) => ({
          id: uid(),
          title: t.title,
          url: t.url,
          favIconUrl: t.favIconUrl || '',
          pinned: !!t.pinned,
        })),
      })),
    })),
  };

  await put('records', record);

  let closedTabs = [];
  if (closeAfterSave) {
    const settings = await getSettings();
    for (const p of picked) {
      for (const g of p.groups) {
        for (const t of g.tabs) {
          if (t.pinned && settings.protectPinned) continue;
          closedTabs.push({
            tabId: t.tabId,
            windowId: t.windowId,
            url: t.url,
            title: t.title,
            pinned: !!t.pinned,
          });
        }
      }
    }

    if (closedTabs.length) {
      try {
        await chrome.tabs.remove(closedTabs.map((t) => t.tabId));
      } catch (err) {
        console.warn('[CustomTabsRecord] bulk tab close failed, retrying one by one', err);
        const closed = [];
        for (const t of closedTabs) {
          try {
            await chrome.tabs.remove(t.tabId);
            closed.push(t);
          } catch (e) {
            console.warn('[CustomTabsRecord] couldn\'t close tab', t.tabId, e);
          }
        }
        closedTabs = closed;
      }
    }
  }

  void enrichRecordWithAI(record.id);

  return { record, closedTabs };
}

export async function undoSave(recordId, closedTabs) {
  const failures = [];
  let restoredCount = 0;

  const byWindow = new Map();
  for (const t of closedTabs) {
    if (!byWindow.has(t.windowId)) byWindow.set(t.windowId, []);
    byWindow.get(t.windowId).push(t);
  }

  for (const [windowId, tabs] of byWindow) {
    let targetWindowId = null;
    try {
      await chrome.windows.get(windowId);
      targetWindowId = windowId;
    } catch {
      targetWindowId = null;
    }

    for (const t of tabs) {
      const url = t.url || 'about:blank';
      try {
        if (targetWindowId == null) {
          const win = await chrome.windows.create({ url, focused: false });
          targetWindowId = win.id;
          const createdTab = win.tabs && win.tabs[0];
          if (createdTab && t.pinned) {
            await chrome.tabs.update(createdTab.id, { pinned: true });
          }
        } else {
          await chrome.tabs.create({ windowId: targetWindowId, url, active: false, pinned: !!t.pinned });
        }
        restoredCount += 1;
      } catch (err) {
        failures.push({ ...t, error: err.message });
      }
    }
  }

  if (failures.length === 0) {
    await del('records', recordId);
  }

  return { restoredCount, failures };
}
