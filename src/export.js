import { triggerDownload } from './download.js';

const GROUP_COLOR_HEX = {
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

const KIND_LABEL = {
  manual: '手动',
  auto: '自动',
  crash: '崩溃恢复',
  closed: '最近关闭',
  import: '导入',
};

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatTime(ts) {
  if (!Number.isFinite(ts)) return '未知时间';
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(
    d.getMinutes(),
  )}`;
}

function stamp(date) {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}-${pad2(
    date.getHours(),
  )}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;
}

function kindLabel(kind) {
  return KIND_LABEL[kind] || kind || '手动';
}

function countTabs(record) {
  let n = 0;
  for (const w of record.windows || []) {
    for (const g of w.groups || []) n += (g.tabs || []).length;
  }
  return n;
}

function recordStats(record) {
  const windows = (record.windows || []).length;
  return `${windows} 个窗口 · ${countTabs(record)} 个标签`;
}

function recordMetaLine(record) {
  return `${formatTime(record.createdAt)} · ${kindLabel(record.kind)} · ${recordStats(record)}`;
}

function safeHref(url) {
  const raw = typeof url === 'string' ? url.trim() : '';
  if (!raw) return '';
  try {
    const u = new URL(raw);
    const proto = u.protocol.toLowerCase();
    if (proto === 'javascript:' || proto === 'data:' || proto === 'vbscript:') return '';
    return u.href;
  } catch {
    return '';
  }
}

function esc(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function groupColor(group) {
  return GROUP_COLOR_HEX[group.color] || (group.source === 'rule' ? '#111111' : '#c7c7c7');
}

const HTML_CSS = `
* { box-sizing: border-box; }
body { margin: 0; background: #ffffff; color: #111111; font-family: Inter, "Helvetica Neue", Arial, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif; font-size: 14px; line-height: 1.55; font-variant-numeric: tabular-nums; }
.wrap { max-width: 880px; margin: 0 auto; padding: 32px 24px 64px; }
.page-head { padding-bottom: 16px; border-bottom: 2px solid #111111; }
.kicker { margin: 0; font-size: 12px; letter-spacing: 0.08em; text-transform: uppercase; color: #6b6b6b; }
h1 { margin: 8px 0 6px; font-size: 28px; line-height: 1.25; font-weight: 700; overflow-wrap: anywhere; }
.meta { margin: 0; font-size: 12px; color: #6b6b6b; }
.record { margin-top: 28px; padding-top: 16px; border-top: 1px solid #111111; }
.record h2 { margin: 0 0 4px; font-size: 20px; line-height: 1.3; font-weight: 700; overflow-wrap: anywhere; }
.record-meta { margin: 0; font-size: 12px; color: #6b6b6b; }
.record-summary { margin: 8px 0 0; font-size: 13px; color: #333333; overflow-wrap: anywhere; }
.window { margin-top: 18px; }
.window-title { margin: 0; padding-bottom: 4px; border-bottom: 1px solid #e5e5e5; font-size: 12px; font-weight: 700; color: #6b6b6b; overflow-wrap: anywhere; }
.group { margin-top: 12px; }
.group-head { display: flex; align-items: center; gap: 8px; padding: 5px 0; border-bottom: 1px solid #e5e5e5; }
.group-bar { width: 4px; height: 14px; flex: none; }
.group-name { margin: 0; font-size: 14px; font-weight: 700; overflow-wrap: anywhere; }
.group-count { margin-left: auto; font-size: 12px; color: #6b6b6b; }
.tabs { list-style: none; margin: 0; padding: 0; }
.tabs li { padding: 6px 0; border-bottom: 1px solid #f0f0f0; overflow-wrap: anywhere; }
.tabs a { color: #111111; text-decoration: underline; text-underline-offset: 2px; }
.tabs a:hover { color: #e30613; }
.plain-title { color: #111111; }
.tag { display: inline-block; margin-left: 6px; padding: 0 4px; border: 1px solid #111111; font-size: 11px; line-height: 16px; vertical-align: 1px; }
.url { display: block; margin-top: 1px; font-size: 12px; color: #6b6b6b; }
.tab-desc { display: block; margin-top: 1px; font-size: 12px; color: #333333; }
.empty { margin: 12px 0 0; font-size: 13px; color: #6b6b6b; }
.page-foot { margin-top: 40px; padding-top: 12px; border-top: 1px solid #e5e5e5; font-size: 12px; color: #6b6b6b; }
@media print { .wrap { max-width: none; padding: 0; } a { color: #000000; } .tabs a:hover { color: #000000; } }
`;

function renderTabsHtml(group) {
  const tabs = group.tabs || [];
  if (!tabs.length) return '<p class="empty">无标签</p>';
  const items = tabs
    .map((tab) => {
      const title = tab.title || tab.url || '（无标题）';
      const href = safeHref(tab.url);
      const pin = tab.pinned ? '<span class="tag">置顶</span>' : '';
      const desc = typeof tab.description === 'string' ? tab.description.trim() : '';
      const descLine = desc ? `<span class="tab-desc">${esc(desc)}</span>` : '';
      const urlLine = tab.url ? `<span class="url">${esc(tab.url)}</span>` : '';
      if (href) {
        return `<li><a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(title)}</a>${pin}${descLine}${urlLine}</li>`;
      }
      return `<li><span class="plain-title">${esc(title)}</span>${pin}${descLine}${urlLine}</li>`;
    })
    .join('\n');
  return `<ul class="tabs">\n${items}\n</ul>`;
}

function renderGroupsHtml(win) {
  const groups = win.groups || [];
  if (!groups.length) return '<p class="empty">无分组</p>';
  return groups
    .map(
      (group) =>
        `<section class="group">\n<div class="group-head"><span class="group-bar" style="background:${groupColor(
          group,
        )}"></span><h4 class="group-name">${esc(group.name || '未分组')}</h4><span class="group-count">${
          (group.tabs || []).length
        }</span></div>\n${renderTabsHtml(group)}\n</section>`,
    )
    .join('\n');
}

function windowHeading(win, wi) {
  const base = `窗口 ${wi + 1}`;
  const title = (win.title || '').trim();
  if (!title || title === base) return base;
  return `${base} · ${title}`;
}

function renderSummaryHtml(record) {
  const summary = typeof record.summary === 'string' ? record.summary.trim() : '';
  return summary ? `<p class="record-summary">${esc(summary)}</p>\n` : '';
}

function renderRecordBodyHtml(record) {
  const windows = record.windows || [];
  if (!windows.length) return '<p class="empty">该记录没有标签页。</p>';
  return windows
    .map(
      (win, wi) =>
        `<section class="window">\n<h3 class="window-title">${esc(
          windowHeading(win, wi),
        )}</h3>\n${renderGroupsHtml(win)}\n</section>`,
    )
    .join('\n');
}

export function renderHtml(records, { generatedAt = Date.now(), scope = 'all' } = {}) {
  const single = scope === 'single';
  const list = single
    ? records.slice(0, 1)
    : [...records].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const record = single ? list[0] || null : null;
  const title = record ? record.name || '未命名记录' : 'TabStow 导出';
  const metaLine = record
    ? recordMetaLine(record)
    : `导出时间：${formatTime(generatedAt)} · 共 ${list.length} 条记录`;

  let body;
  if (single) {
    body = record
      ? `<section class="record">\n${renderSummaryHtml(record)}${renderRecordBodyHtml(record)}\n</section>`
      : '<p class="empty">没有已保存记录。</p>';
  } else if (!list.length) {
    body = '<p class="empty">没有已保存记录。</p>';
  } else {
    body = list
      .map(
        (r) =>
          `<section class="record">\n<h2>${esc(r.name || '未命名记录')}</h2>\n<p class="record-meta">${esc(
            recordMetaLine(r),
          )}</p>\n${renderSummaryHtml(r)}${renderRecordBodyHtml(r)}\n</section>`,
      )
      .join('\n');
  }

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>${HTML_CSS}</style>
</head>
<body>
<main class="wrap">
<header class="page-head">
<p class="kicker">TabStow</p>
<h1>${esc(title)}</h1>
<p class="meta">${esc(metaLine)}</p>
</header>
${body}
<footer class="page-foot">由 TabStow 本地导出 · 生成时间：${esc(formatTime(generatedAt))}</footer>
</main>
</body>
</html>
`;
}

function mdEscape(text) {
  return String(text ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/([\\`*_[\]<>])/g, '\\$1');
}

function mdUrl(href) {
  const map = { '(': '%28', ')': '%29', '<': '%3C', '>': '%3E', '"': '%22', '\\': '%5C' };
  return href.replace(/[()<>"\s\\]/g, (c) => map[c] || encodeURIComponent(c));
}

function mdTabLine(tab) {
  const title = tab.title || tab.url || '（无标题）';
  const pin = tab.pinned ? ' · 置顶' : '';
  const desc = typeof tab.description === 'string' ? tab.description.trim() : '';
  const descPart = desc ? ` · 描述：${mdEscape(desc)}` : '';
  const href = safeHref(tab.url);
  if (href) return `- [${mdEscape(title)}](${mdUrl(href)})${pin}${descPart}`;
  if (tab.url) return `- ${mdEscape(title)}（${mdEscape(tab.url)}）${pin}${descPart}`;
  return `- ${mdEscape(title)}${pin}${descPart}`;
}

function recordSummaryMd(record) {
  const summary = typeof record.summary === 'string' ? record.summary.trim() : '';
  return summary ? `- 摘要：${mdEscape(summary)}` : '';
}

function appendRecordBodyMd(lines, record) {
  const windows = record.windows || [];
  if (!windows.length) {
    lines.push('（该记录没有标签页。）', '');
    return;
  }
  windows.forEach((win, wi) => {
    lines.push(`### ${mdEscape(windowHeading(win, wi))}`, '');
    const groups = win.groups || [];
    if (!groups.length) {
      lines.push('（无分组）', '');
      return;
    }
    groups.forEach((group) => {
      const tabs = group.tabs || [];
      lines.push(`#### ${mdEscape(group.name || '未分组')}（${tabs.length}）`, '');
      if (!tabs.length) {
        lines.push('（无标签）', '');
        return;
      }
      tabs.forEach((tab) => lines.push(mdTabLine(tab)));
      lines.push('');
    });
  });
}

export function renderMarkdown(records, { generatedAt = Date.now(), scope = 'all' } = {}) {
  const single = scope === 'single';
  const list = single
    ? records.slice(0, 1)
    : [...records].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const lines = [];

  if (single) {
    const record = list[0];
    if (!record) {
      lines.push('# 未命名记录', '', '（没有已保存记录。）', '');
    } else {
      const summaryLine = recordSummaryMd(record);
      lines.push(
        `# ${mdEscape(record.name || '未命名记录')}`,
        '',
        `- 保存时间：${formatTime(record.createdAt)}`,
        `- 来源：${kindLabel(record.kind)}`,
        `- 统计：${recordStats(record)}`,
        ...(summaryLine ? [summaryLine] : []),
        '',
      );
      appendRecordBodyMd(lines, record);
    }
  } else {
    lines.push(
      '# TabStow 导出',
      '',
      `- 导出时间：${formatTime(generatedAt)}`,
      `- 记录数：${list.length}`,
      '',
    );
    if (!list.length) {
      lines.push('（没有已保存记录。）', '');
    }
    list.forEach((record, idx) => {
      if (idx > 0) lines.push('---', '');
      const summaryLine = recordSummaryMd(record);
      lines.push(
        `## ${mdEscape(record.name || '未命名记录')}`,
        '',
        `- 保存时间：${formatTime(record.createdAt)}`,
        `- 来源：${kindLabel(record.kind)}`,
        `- 统计：${recordStats(record)}`,
        ...(summaryLine ? [summaryLine] : []),
        '',
      );
      appendRecordBodyMd(lines, record);
    });
  }

  return `${lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd()}\n`;
}

function slugify(name) {
  const s = (name || '')
    .trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 40);
  return s || 'record';
}

export function buildExportFileName({ format, scope = 'all', recordName = '', generatedAt = Date.now() }) {
  const ext = format === 'markdown' ? 'md' : 'html';
  const ts = stamp(new Date(generatedAt));
  const base = scope === 'single' ? `tabs-${slugify(recordName)}` : 'tabs-all';
  return `${base}-${ts}.${ext}`;
}

export async function exportRecords(records, format, { scope = 'all', recordName = '' } = {}) {
  const generatedAt = Date.now();
  const isMd = format === 'markdown';
  const content = isMd
    ? renderMarkdown(records, { generatedAt, scope })
    : renderHtml(records, { generatedAt, scope });
  const name = recordName || (scope === 'single' && records[0] ? records[0].name : '');
  const fileName = buildExportFileName({ format: isMd ? 'markdown' : 'html', scope, recordName: name, generatedAt });
  const blob = new Blob([content], {
    type: isMd ? 'text/markdown;charset=utf-8' : 'text/html;charset=utf-8',
  });
  await triggerDownload(blob, fileName);
  return { fileName };
}
