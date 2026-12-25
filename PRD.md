# TabStow — 轻量 PRD

版本：v1.0（M9 已实现）
日期：2026-12-25

## 1. 定位与约束

- **定位**：Chrome 扩展（MV3），一键保存当前窗口/全部标签页、自动按窗口与分组归档、可搜索、可恢复、可备份到本地文件夹。
- **自用**：不做账号、团队协作、分享链接、商店上架适配。
- **纯本地**：数据主存 IndexedDB；不引入后端，不自动上传任何数据。
- **平台**：Chrome 优先（Manifest V3），不做 Firefox/Safari。
- **AI**：低优先级、可选、BYOK（用户自填 OpenAI 兼容接口的 Base URL / Key / Model）。未配置或调用失败时回退规则分组，不影响主流程。放在 v1.0。

### 权限清单

| 权限 | 用途 |
|------|------|
| `tabs` | 读取所有窗口标签页的标题/URL/favicon/窗口/分组 |
| `tabGroups` | 读取原生标签组名称与颜色 |
| `storage` | 设置与少量元数据（IndexedDB 为主数据） |
| `alarms` | 定时自动快照（v0.2） |
| `downloads` | 导出 HTML/Markdown/JSON 与“下载备份文件”备选 |
| `notifications` | 快捷键保存并收起后的系统通知与撤销按钮 |
| `optional_host_permissions` | 仅当用户启用 AI 并填写自定义 Base URL 后申请对应域名 |

## 2. 界面结构

| 界面 | 形态 | 职责 |
|------|------|------|
| 管理首页 | 扩展页全屏标签页 `app.html` | 全部分区管理与设置，入口：popup 的“打开管理页”、右键图标→选项 |
| popup | 工具栏图标点击 | 快捷保存当前窗口、最近 3 条记录、打开管理页、备份逾期提示 |
| 快捷键 + toast | 全局快捷键（默认 `Cmd/Ctrl+Shift+S`） | 不打开界面执行“保存并收起当前窗口”，toast 可撤销 |

> v0.1 不做侧边栏。

### 首页分区（顶部导航）

`当前标签`（默认）｜`已保存记录`｜`分组规则`｜`回收站`｜`备份与恢复`｜`设置`

### 2.1 当前标签

- 实时列出所有 Chrome 窗口：**窗口卡片 → 原生 tab 组 → 未分组 → tab 项**。
- 窗口卡片标题 = 该窗口活动 tab 的标题，显示 tab 数量；卡片操作：`保存窗口`、`保存并关闭`。
- 原生分组显示名称与颜色；未分组归入“未分组”区。
- 每个 tab 显示 favicon、标题、域名、`活跃`标记、勾选框；点击标题可切到该 tab。
- 顶部操作栏：已选数量、`保存所选`、`保存并关闭所选`、`保存全部窗口`。
- 实时刷新：监听 `tabs.onCreated/onUpdated/onRemoved/onMoved/onAttached/onDetached`、`tabGroups.onCreated/onUpdated/onRemoved`、`windows.onCreated/onRemoved/onFocusChanged`；页面可见时切换也会做一次全量对齐。
- 保存前可直接编辑窗口名（默认取活动 tab 标题）。
- 隐身窗口默认不显示。
- 特殊页面（`chrome://`、扩展页）可列出、保存、关闭；恢复时尽力重开。

### 2.2 保存与保存并关闭（统一逻辑）

1. 采集选中范围（单 tab / 窗口 / 全部窗口）→ 生成记录（分组优先级：原生组名 → 匹配用户规则 → “未分组”）。
2. 先写入 IndexedDB；**写入成功后才关闭标签页**，失败则保留现场并提示。
3. 默认不关闭 pinned tab（设置可改）；“保存并关闭”执行后弹 toast：「已保存 N 个标签，关闭 M 个」+「撤销」。
4. 撤销 = 删除该记录（或标记撤销）并重新打开被关闭的 tab，放回原窗口位置；窗口已无 tab 则重建窗口。
5. “保存全部窗口”合并为一条记录，多窗口用 `窗口 1/2/…` 段表达，可命名。
6. AI 增强（v1.0）：仅对手动保存（保存所选/窗口/全部、popup、快捷键）在写库与关闭后异步触发；请求仅含标签页标题与 URL，原生分组不改名；失败/超时/未配置/无权限时保持规则分组。自动快照、崩溃恢复、导入不调用 AI。

### 2.3 已保存记录

- 列表：按时间倒序，显示名称、时间、来源类型（手动/自动/导入）、窗口数、tab 数；可展开查看组与 tab；有 AI 摘要时在折叠行与展开详情显示。
- 操作：搜索（标题/URL/摘要关键词）、按组筛选、重命名、移动组、删除（进回收站）、按记录导出；HTML/Markdown 导出包含摘要。
- AI 重新命名/摘要：已保存记录操作区可手动触发，点击后自动展开并展示摘要与分组命名建议；支持勾选多个非原生分组及摘要，点击“确认替换”后才写回记录；原生分组不改名；失败或取消不改记录。
- 恢复：`全部打开` / `当前窗口` / `预览列表（点击才打开，默认）` 三选。
- 单条 tab 项可点击打开或删除。

### 2.4 分组规则

- 规则字段：匹配方式（`domain` 后缀 / `contains` 包含）、模式文本、组名、启用、优先级顺序、创建时间。
- 仅影响之后保存时的自动分组，不改已有记录；原生组名优先于规则。
- 可新增、编辑、删除、启停、拖拽排序；规则行显示创建时间。

### 2.5 回收站

- 存放被删记录与被删 tab 项，显示删除时间与来源。
- 可恢复、可彻底清空；按 `trashRetentionDays`（默认 30 天）自动清理。

### 2.6 备份与恢复

- 显示上次备份时间、备份文件夹名、逾期提醒（超过 `backupReminderDays` 默认 7 天则弹提示）。
- `立即备份`：首次弹系统目录选择器选文件夹，句柄存 IndexedDB；同浏览器会话内后续备份直接复用；重启后首次备份需再点一次授权，可选“沿用原目录”或“重新选择”。
- 每次备份生成 `backup-YYYYMMDD-HHmmss.json`（全量快照，不覆盖旧文件）。
- `从文件夹/文件恢复`：选择 JSON 文件 → 校验 `schemaVersion` → 选 `合并`（按记录 id 去重）或 `覆盖`。
- 备选：`下载备份文件`（`chrome.downloads` 到下载目录，格式相同）。
- 备份内容：records、rules、settings（**不含 AI Key**）、trash、recentClosed。

### 2.7 设置

- 保存行为：默认“保存并收起”、保护 pinned、保存全部窗口时合并/拆分。
- 自动快照（v0.2）：开关、间隔（默认 15 分钟）、保留份数（默认 10）。
- 最近关闭留档（v0.2）：保留条数（默认 100）。
- 备份提醒天数、回收站保留天数、默认恢复方式。
- AI 增强（v1.0，默认关闭）：启用开关、Base URL、Model、API Key、`保存 AI 设置`、`清除 Key`、`测试连接`、`用 AI 测试命名当前分组`（仅预览不写库）。
  - 已保存记录提供显式 `AI 重新命名/摘要` 操作：使用已保存的 AI 配置请求建议，预览后由用户勾选多个非原生分组与摘要并确认才写回；自动流程仍仅手动保存触发。
  - Key 仅存 `kv.aiApiKey`，不回填显示，不写入备份/导出；请求 Key 仅放 Authorization 请求头。
  - 启用时通过 `optional_host_permissions` 仅申请 Base URL 域名的运行时权限；拒绝则不保存启用状态。
  - AI 请求：连接测试超时 15 秒；分组命名/摘要超时 60 秒；每组最多 50 个标签、标题 100 字、URL 300 字，超出抽样/截断。

## 3. 数据模型（IndexedDB）

库名 `custom-tabs-record`，版本 1。

### 3.1 `records`（keyPath: `id`）

```ts
interface TabRecord {
  id: string;                 // crypto.randomUUID()
  name: string;               // 如「AI Agent 调研」
  kind: 'manual' | 'auto' | 'crash' | 'closed' | 'import';
  createdAt: number;
  updatedAt: number;
  note?: string;
  summary?: string;           // AI 生成的一句话摘要（v1.0，可选）
  windows: RecordWindow[];
}
interface RecordWindow {
  id: string;
  title: string;              // 窗口名，默认取活动 tab 标题
  groups: RecordGroup[];
}
interface RecordGroup {
  id: string;
  name: string;               // 原生组名 / 规则组名 / 未分组
  color?: string;             // 原生组颜色
  source: 'native' | 'rule' | 'manual' | 'none';
  tabs: RecordTab[];
}
interface RecordTab {
  id: string;
  title: string;
  url: string;
  favIconUrl?: string;
  pinned?: boolean;
}
```

索引：`createdAt`。

### 3.2 `rules`（keyPath: `id`）

```ts
interface GroupRule {
  id: string;
  match: 'domain' | 'contains';
  pattern: string;            // 如 "github.com" / "agent"
  groupName: string;
  enabled: boolean;
  order: number;
  createdAt: number;
}
```

匹配顺序：按 `order` 升序，先命中先用；`domain` 匹配 URL 主机名后缀。原生组名优先于规则。

### 3.3 `trash`（keyPath: `id`）

```ts
interface TrashItem {
  id: string;
  deletedAt: number;
  type: 'record' | 'tab';
  record?: TabRecord;         // type=record 时整条存
  tab?: RecordTab & { recordId: string; groupName: string; windowTitle: string };
}
```

索引：`deletedAt`。

### 3.4 `kv`（keyPath: `key`）

| key | 内容 |
|-----|------|
| `settings` | 见 3.5 |
| `aiApiKey` | AI Key，单独存放，备份与导出均排除 |
| `backupDirHandle` | `FileSystemDirectoryHandle`（结构化克隆） |
| `backupMeta` | `{ lastBackupAt, lastBackupFileName, dirName }` |
| `sessionState` | `{ sessionId, lastHeartbeatAt, cleanExit, updatedAt, windows }`（v0.2 崩溃检测） |
| `crashPrompt` | `{ recordId, createdAt, tabCount, windowCount }`（v0.2 崩溃恢复横幅） |
| `crashHandledSessionId` | 已处理崩溃会话 ID（v0.2 防重复提示） |
| `recentClosed` | 最近关闭标签留档列表（v0.2，随备份/恢复同步） |
| `schemaVersion` | 当前 1 |

### 3.5 `Settings`（默认值）

```ts
interface Settings {
  closeAfterSaveDefault: true;
  protectPinned: true;
  restoreModeDefault: 'lazy';          // 'all' | 'current' | 'lazy' | 'ask'
  autoSnapshotEnabled: true;           // v0.2
  autoSnapshotIntervalMin: 15;         // v0.2
  autoSnapshotKeep: 10;                // v0.2
  recentClosedKeep: 100;               // v0.2
  backupReminderDays: 7;
  trashRetentionDays: 30;
  ai: { enabled: false; baseUrl: ''; model: '' };
}
```

### 3.6 备份文件格式

```json
{
  "schemaVersion": 1,
  "app": "TabStow",
  "exportedAt": 1766550000000,
  "records": [],
  "rules": [],
  "settings": {},
  "trash": [],
  "recentClosed": []
}
```

恢复时校验 `app` 与 `schemaVersion`；不匹配则拒绝并提示。新备份写入 `app: "TabStow"`，同时兼容导入旧版 `app: "CustomTabsRecord"` 备份。

## 4. 版本范围

### v0.1（MVP，先做）
- 首页：当前标签（实时、勾选、窗口/组层级、保存、保存并关闭、保存全部窗口）
- 已保存记录（列表、搜索、筛选、重命名、恢复三模式、删除进回收站、单 tab 打开/删除）
- 分组规则（含自动分组引擎）
- 回收站（恢复、清空、到期清理）
- 备份与恢复（文件夹授权、JSON 备份、合并/覆盖恢复、下载备选、逾期提醒）
- 导出：按记录/全量导出 HTML（离线可读）、Markdown；JSON 复用备份格式
- popup（保存当前窗口、最近记录、打开管理页、备份提醒）
- 快捷键 + toast + 撤销
- 设置页（v0.1 生效字段）

### v0.2
- 自动快照（定时 + 窗口关闭前 + 启动时）、异常退出提示恢复
- 最近关闭自动留档（`tabs.onRemoved`）
- 首页顶部崩溃恢复横幅
- 设置页补齐生效字段（自动快照、最近关闭、保存与清理；AI 字段留待 M9）
- 备份与恢复包含最近关闭留档（合并去重排序裁剪 / 覆盖替换）

### v1.0
- AI BYOK（M9，已完成）：分组命名、记录一句话摘要；请求仅含标题+URL；失败回退规则；Key 安全隔离
- 侧边栏（按需，未实现）

## 5. 模块切片（实现顺序）

| 切片 | 内容 |
|------|------|
| M1 | 扩展骨架（manifest、app.html 壳、导航、IDB 封装与默认设置、权限） |
| M2 | 当前标签页视图 + 分组引擎 + 保存 / 保存并关闭 / 保存全部窗口 + toast 撤销 |
| M3 | 已保存记录列表、搜索、重命名、恢复三模式、删除→回收站 |
| M4 | 分组规则 UI（增删改、启停、排序） |
| M5 | 备份与恢复（目录授权、备份、下载备选、导入合并/覆盖） |
| M6 | 导出 HTML / Markdown |
| M7 | 回收站完整功能 + popup + 快捷键 + 备份逾期提示 |
| M8（v0.2） | 自动快照、最近关闭留档、崩溃恢复提示 |
| M9（v1.0） | AI BYOK（已完成：设置页、保存后异步增强、摘要展示与导出、Key 隔离） |

## 6. 测试用例（开发前需与测试确认）

### v0.1（P0）

| 编号 | 场景 | 步骤 | 预期 |
|------|------|------|------|
| TC-01 | 多窗口分组展示 | 打开 3 个 Chrome 窗口，每窗若干 tab，其中一个含原生组 | 首页按窗口 3 张卡片展示；原生组带组名颜色；其余归“未分组”；计数正确 |
| TC-02 | 实时刷新 | 在首页开启时新建/关闭/移动 tab、修改原生组 | 首页列表即时更新，无需手动刷新 |
| TC-03 | 保存所选 | 勾选 3 个 tab 点“保存所选” | 生成 1 条记录含 3 个 tab；tab 未被关闭；列表与当前标签页同步更新 |
| TC-04 | 保存并关闭所选（含撤销） | 勾选 3 个 tab 点“保存并关闭所选”，再点 toast“撤销” | 先写库成功再关闭；3 个 tab 回到原窗口；记录按撤销规则消失/标记 |
| TC-05 | 保存并关闭整窗 | 对窗口卡片点“保存并关闭” | 记录包含该窗口全部 tab 与组结构；非 pinned tab 关闭；pinned 保留；window 不消失若仍有 pinned |
| TC-06 | 保护 pinned | 设置开启 `protectPinned`，执行保存并关闭 | pinned tab 不关闭但仍被保存进记录 |
| TC-07 | 写库失败不关闭（模拟） | 注入 IndexedDB 写入失败后执行保存并关闭 | 提示失败；所有 tab 保持打开；不产生残留记录 |
| TC-08 | 保存全部窗口 | 3 个窗口点“保存全部窗口” | 生成 1 条记录，含 3 个窗口段，窗口名可编辑并可保存 |
| TC-09 | 自动分组优先级 | 同一 tab 同时符合原生组与规则 | 采用原生组名；无原生组时用首个命中的规则（按 order） |
| TC-10 | 规则 CRUD | 新增、编辑、停用、删除、调序规则 | 当前标签页展示/保存分组立即按最新规则生效；停用规则不参与匹配；已有记录不变 |
| TC-11 | 记录搜索 | 有多条记录，输入标题关键词 / URL 关键词 / 组名筛选 | 结果准确；清空搜索恢复全量；无结果有空态 |
| TC-12 | 恢复三模式 | 对 20 tab 记录分别用全部打开 / 当前窗口 / 预览列表 | 全部打开：新窗口 20 tab；当前窗口：加入当前窗；预览：仅列表，点击才开 |
| TC-13 | 重命名与删除进回收站 | 重命名记录；删除记录与删除单 tab | 名称持久化；删除项出现在回收站，原列表移除 |
| TC-14 | 回收站恢复与清理 | 恢复记录；清空回收站；把 `deletedAt` 调早于保留期后触发清理 | 恢复回列表；清空后不可见；过期项被清理 |
| TC-15 | 首次备份 | 点“立即备份”，选空文件夹 | 文件夹内生成 `backup-YYYYMMDD-HHmmss.json`；内容含 records/rules/settings/trash；**不含 aiApiKey** |
| TC-16 | 同会话复用目录 | 再次点“立即备份” | 不再弹目录选择器；生成新备份文件；旧文件保留 |
| TC-17 | 重启后授权 | 重启 Chrome 后首次备份 | 提示需重新授权，可选沿用原目录或重选；授权后正常写出 |
| TC-18 | 恢复：合并 | 导入含新记录 + 已有 id 的备份，选合并 | 已有 id 不重复；新记录加入；规则/设置按定义合并 |
| TC-19 | 恢复：覆盖与校验 | 选覆盖导入有效备份；再导入错误 `schemaVersion` / 非本应用文件 | 覆盖后与备份一致；非法文件被拒绝并提示，现有数据不变 |
| TC-20 | 下载备份备选 | 点“下载备份文件” | 下载目录出现同格式 JSON；可被恢复流程导入 |
| TC-21 | 导出 HTML / Markdown | 对单条记录与全量分别导出 | HTML 在无插件环境离线打开可读、链接可点；Markdown 结构清晰可贴文档 |
| TC-22 | 快捷键保存并收起 | 按快捷键 | 当前窗口执行保存并关闭（同 TC-05）；toast 可撤销 |
| TC-23 | popup | 点“保存当前窗口”；查看最近记录 | 保存成功；最近 3 条正确；点条目可跳首页对应记录 |
| TC-24 | 备份逾期提醒 | 将 `lastBackupAt` 设为 8 天前 | popup/首页出现备份提示；备份后消失 |
| TC-25 | 特殊页面 | 窗口含 `chrome://settings` 与扩展页 | 可列出、可保存、可关闭；恢复时尝试重开并给出失败提示不阻塞其余 tab |
| TC-32 | 大数据量渲染 | 造 1000 条记录（每条 20 tab）与 500 个当前标签页 | 首页首屏渲染 < 300ms、滚动与切换无明显卡顿；记录默认折叠且每页 50 条；展开才渲染 tab 行 |
| TC-33 | 搜索防抖 | 在搜索框连续快速输入 | 输入停止约 150ms 后过滤一次；结果正确；刷新过程不闪烁、无空白跳动 |

### v0.2 / v1.0（P1，后续开发前细化）

| 编号 | 场景 | 预期 |
|------|------|------|
| TC-26 | 定时自动快照 | 按间隔生成 `kind=auto` 记录，超出保留份数自动裁剪 |
| TC-27 | 崩溃恢复 | 强杀浏览器进程后重启，提示“恢复上次会话”，可恢复；正常关闭后重启不提示 |
| TC-28 | 最近关闭留档 | 关闭 tab 后出现在最近关闭列表并可恢复，超出上限裁剪 |
| TC-29 | AI 未配置 | 保存仍走规则分组，无报错无网络请求 |
| TC-30 | AI 分组命名 | 配置 key 且启用后，新记录组名由 AI 生成；请求仅含标题+URL；失败回退规则 |
| TC-31 | Key 安全 | key 仅存 `kv.aiApiKey`，所有导出/备份文件均不含 |
| TC-32 | 记录 AI 预览与确认替换 | 点击已保存记录上的 `AI 重新命名/摘要`，自动展开并显示摘要与多个非原生分组建议；取消不改记录；勾选部分分组/摘要确认后仅替换勾选项，原生组不变，刷新后持久化 |

## 7. 风险与防阻塞

| 风险 | 应对 |
|------|------|
| 目录授权重启后失效 | 备份前检测权限，一键重授/重选；保留“下载备份文件”备选 |
| 写库失败导致数据/现场不一致 | 永远先写成功再关闭 tab；失败保留现场 |
| 误关标签页 | toast 撤销 + 保护 pinned + 回收站 |
| 恢复一次打开过多卡顿 | 默认“预览列表”懒加载恢复 |
| 备份丢失 | 逾期提醒；每次备份新文件不覆盖 |
| 部分 tab 恢复失败（特殊页） | 逐条尝试，失败列出提示，不阻塞其余 |
| 大数据量卡顿 | 记录默认折叠 + 每页 50 条加载更多；展开才渲染子项；500+ 行用 `content-visibility: auto`；搜索 150ms 防抖；事件委托 + `DocumentFragment`；仅在必要时加原生虚拟列表（折叠态固定行高） |

## 8. 待确认

- 备份时 `settings` 是否随恢复覆盖（当前按 TC-18 定义：合并模式下仅补缺省，覆盖模式整体替换）。
- 保存全部窗口：默认合并为一条记录（可在设置改为每窗一条）。

## 9. 视觉风格：Swiss Style（瑞士国际主义）

选型原因：管理页是高密度文本列表（窗口 → 组 → tab），需要强网格、清晰排版层级、单一强调色；无阴影直角更轻更快，适合自用工具。

### 设计 Token

| 项 | 值 |
|----|----|
| 画布 | `#ffffff`（纸白）；分区背景可 `#fafafa` |
| 主墨色 | `#111111`；次要文字 `#6b6b6b`；分隔线 `#e5e5e5` |
| 唯一强调色 | 瑞士红 `#e30613`（主操作、激活标记、焦点环、危险操作） |
| 字体 | `Inter, "Helvetica Neue", Arial, system-ui, sans-serif`；数字 `font-variant-numeric: tabular-nums` |
| 字号 | 页面标题 28px/700；分区标题 16px/700；正文 13–14px/400；元信息 12px/400 灰 |
| 布局 | 12 栏网格，8px 节奏；左对齐、右侧参差；留白 16/24/32 |
| 几何 | 直角 `border-radius: 0`；1px 分隔线；**无阴影、无渐变** |
| 原生 tab 组颜色 | 仅作数据标记：12px 小色块，不作大面积装饰 |
| 焦点 | `outline: 2px solid #e30613; outline-offset: 2px` |
| 动效 | 仅 120–150ms 透明度/位移动画；尊重 `prefers-reduced-motion` |

> 不照搬展示型超大标题（72–96px），只在首页标题保留层级逻辑（28px 即可）。

### 组件规则

- **顶部导航**：文字标签左对齐，激活项下方 2px 红色下划线；右侧放"打开管理页"等入口。
- **按钮**：主操作 `#111` 实心白字（保存类）；危险/强调可用 `#e30613` 实心白字（保存并关闭）；次操作白底 `1px solid #111`；hover 反色；无圆角无阴影。
- **窗口卡片**：不作浮起卡片，用 1px 顶部分隔线 + 留白区分；标题 16px/700，副信息 12px 灰。
- **组**：左侧 3px 原生组色条 + 组名 13px/500；"未分组"用灰色。
- **tab 行**：16px favicon + 标题（单行省略）+ 域名灰字 + 活跃标记（红色小方块/红字 `●活跃`）；hover 显示行尾操作；勾选框为直角小方块。
- **toast**：左下角黑底白字横条 + 红色进度细线 + "撤销"文字按钮。
- **空态/错误态**：左对齐短句 + 一个明确操作，不配插画。

### 验收

- 所有文字对比度 ≥ 4.5:1；键盘焦点可见；无阴影无圆角；页面在 1280px 宽下按 12 栏对齐。
