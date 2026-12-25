import { getAll } from './db.js';

export async function loadRules() {
  const rules = await getAll('rules');
  return rules
    .filter((r) => r && r.enabled !== false)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

function hostnameOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function matchRule(tab, rules) {
  const host = hostnameOf(tab.url);
  const haystack = `${tab.title || ''} ${tab.url || ''}`.toLowerCase();
  const activeRules = (rules || [])
    .filter((r) => r && r.enabled !== false)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  for (const rule of activeRules) {
    const pattern = (rule.pattern || '').trim().toLowerCase();
    if (!pattern) continue;
    if (rule.match === 'domain') {
      if (host && (host === pattern || host.endsWith(`.${pattern}`))) return rule;
    } else if (haystack.includes(pattern)) {
      return rule;
    }
  }
  return null;
}

export function applyRulesToWindow(windowModel, rules) {
  const activeRules = (rules || [])
    .filter((r) => r && r.enabled !== false)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  if (!activeRules.length) return windowModel.groups;

  const orderByGroup = new Map();
  activeRules.forEach((rule, i) => {
    if (!orderByGroup.has(rule.groupName)) orderByGroup.set(rule.groupName, rule.order ?? i);
  });

  const out = [];
  const buckets = new Map();

  for (const group of windowModel.groups) {
    if (group.source === 'native') {
      out.push(group);
      continue;
    }
    for (const tab of group.tabs) {
      const rule = matchRule(tab, rules);
      const key = rule ? `rule:${rule.groupName}` : 'none';
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = rule
          ? {
              groupId: null,
              name: rule.groupName,
              color: null,
              colorHex: null,
              source: 'rule',
              tabs: [],
            }
          : {
              groupId: -1,
              name: '未分组',
              color: null,
              colorHex: null,
              source: 'none',
              tabs: [],
            };
        buckets.set(key, bucket);
      }
      bucket.tabs.push(tab);
    }
  }

  const ruleBuckets = [...buckets.values()]
    .filter((b) => b.source === 'rule')
    .sort((a, b) => (orderByGroup.get(a.name) ?? 0) - (orderByGroup.get(b.name) ?? 0));
  out.push(...ruleBuckets);

  const none = buckets.get('none');
  if (none && none.tabs.length) out.push(none);

  return out;
}
