import { readWindowById } from './tabs-service.js';
import { loadRules, applyRulesToWindow } from './groups.js';
import { saveSelection } from './records.js';

export async function saveWindowById(windowId, { closeAfterSave = false } = {}) {
  const model = await readWindowById(windowId);
  const rules = await loadRules();
  const groups = applyRulesToWindow(model, rules);
  const win = { ...model, groups };
  const title = (model.defaultTitle || '').trim() || '未命名窗口';
  const picked = [{ win, title, groups }];
  const total = groups.reduce((n, g) => n + ((g.tabs && g.tabs.length) || 0), 0);
  const { record, closedTabs } = await saveSelection({ picked, name: title, closeAfterSave });
  return { record, closedTabs, total, name: title };
}
