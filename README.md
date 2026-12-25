# TabStow

> 纯本地 Chrome 标签页收纳、归档与恢复扩展。  
> 当前版本：`1.0.0`。

TabStow 用于把当前窗口、选中标签或全部窗口保存成可搜索、可恢复的本地记录。数据只保存在浏览器本机，不依赖账号或后端；AI 增强为可选 BYOK 功能，默认关闭。

## 功能

- **保存与关闭**：保存所选、保存当前窗口、保存全部窗口；支持“保存并关闭”，先写入本地数据库成功后才关闭标签页；默认保护固定标签（pinned）；支持撤销。
- **记录管理**：按时间倒序查看记录，支持按标题 / URL / AI 摘要搜索、按组筛选、重命名、移动分组、删除进回收站、导出 HTML / Markdown。
- **恢复**：全部打开、当前窗口打开、预览列表（默认，点击才打开）。
- **自动分组**：原生标签组优先，其次按自定义规则（域名后缀 / 包含文本）分组。
- **分组规则**：新增、编辑、删除、启停、拖拽排序；仅影响之后保存的记录。
- **回收站**：恢复、清空、按保留天数自动清理（默认 30 天）。
- **自动快照与崩溃恢复**：定时快照、窗口关闭前快照、启动时快照；异常退出后提示恢复。
- **最近关闭留档**：记录最近关闭的标签页并可恢复。
- **备份与恢复**：备份到用户选择的本地文件夹（JSON 全量快照，不覆盖旧文件），或下载备份文件；支持合并 / 覆盖恢复。
- **Popup 与快捷键**：Popup 快速保存当前窗口、查看最近记录；快捷键 `Cmd/Ctrl+Shift+S` 保存并关闭当前窗口，通知可撤销。
- **AI 增强（可选）**：为手动保存的记录生成分组名称和一句话摘要；失败自动回退规则分组。

## 安装

项目使用原生 ES Modules，无需构建，也无需安装依赖。

1. 克隆仓库：

   ```bash
   git clone https://github.com/kay-refresh/TabStow.git
   ```

2. 在 Chrome 打开 `chrome://extensions`。
3. 打开右上角“开发者模式”。
4. 点击“加载已解压的扩展程序”，选择仓库根目录。
5. 建议将扩展固定到工具栏，方便使用 Popup 和快捷键。

## 打包与发布

生成用于 GitHub Release 的扩展压缩包：

```bash
bash scripts/package.sh
```

脚本会读取 `manifest.json` 的版本号，在 `dist/` 下生成 `TabStow-v<version>.zip`，只包含扩展运行所需文件，不包含文档、脚本和 `.git`。`dist/` 已被 `.gitignore` 忽略，不会提交进仓库。

从 GitHub Release 下载 zip 并解压后，在 `chrome://extensions` 开启开发者模式，点击“加载已解压的扩展程序”，选择解压后的目录即可。本项目不发布到 Chrome Web Store。

## 使用

### Popup

点击工具栏图标可以：

- 一键“保存当前窗口”；
- 查看最近 3 条记录；
- 打开完整管理页。

### 管理页

管理页顶部导航包含：

`当前标签`｜`已保存记录`｜`分组规则`｜`回收站`｜`备份与恢复`｜`设置`

- **当前标签**：按窗口、原生分组、未分组层级展示所有标签页，可勾选后保存、保存并关闭，或保存全部窗口。
- **已保存记录**：搜索、筛选、展开查看组与标签页、重命名、移动分组、恢复、删除、导出。
- **分组规则**：按域名后缀或包含文本匹配，原生组名优先于规则。
- **回收站**：恢复误删记录或标签页，支持彻底清空。
- **备份与恢复**：首次备份选择本地文件夹，之后可复用目录；支持从备份文件合并或覆盖恢复。
- **设置**：保存行为、自动快照、最近关闭留档、备份提醒、回收站保留天数、默认恢复方式、AI 增强。

### 快捷键

默认快捷键为 `Cmd/Ctrl+Shift+S`，执行“保存并关闭当前窗口”。执行后会弹出系统通知，可点击“撤销”重新打开被关闭的标签页。

## AI 增强（可选，BYOK）

AI 默认关闭。在“设置 → AI 增强”中填写：

- **Base URL**：OpenAI 兼容接口地址，例如 `https://api.openai.com/v1`；
- **Model**：模型名称；
- **API Key**。

点击“保存 AI 设置”后才会生效。启用时 Chrome 仅请求该 Base URL 域名的运行时访问权限。

- “测试连接”只发送最小测试消息，不包含标签页数据。
- “用 AI 测试命名当前分组”仅预览建议，不写入记录。
- “清除 Key”删除本机保存的 API Key。

行为与安全：

- 仅手动保存（保存所选 / 窗口 / 全部、Popup、快捷键）触发 AI；自动快照、崩溃恢复、导入不调用 AI。
- 请求仅包含标签页标题与 URL，不发送页面内容、Cookie、历史记录或 Key。
- Key 仅保存在本机 IndexedDB 的 `kv.aiApiKey`，只通过 `Authorization` 请求头发送，不回填显示，不写入日志、错误信息、备份或导出。
- 原生标签组不会被改名。
- AI 未配置、无权限、失败、超时或返回格式异常时，保留规则分组，不阻塞保存与关闭。

## 数据与隐私

- 主数据存储：IndexedDB，数据库名 `custom-tabs-record`。
- 纯本地运行：不引入后端，不自动上传任何数据。
- 备份 JSON 包含 `records`、`rules`、`settings`、`trash`、`recentClosed`，不包含 `aiApiKey`。
- 新备份写入 `app: "TabStow"`，同时兼容导入旧版 `app: "CustomTabsRecord"` 备份。
- 导出 HTML / Markdown 仅包含记录内容；如果记录有 AI 摘要，会一并导出。
- 自动快照、崩溃恢复、最近关闭留档等数据同样保存在本机。

## 权限说明

| 权限 | 用途 |
|------|------|
| `tabs` | 读取所有窗口标签页的标题 / URL / favicon / 窗口 / 分组 |
| `tabGroups` | 读取原生标签组名称与颜色 |
| `storage` | 设置与少量元数据（主数据仍存 IndexedDB） |
| `alarms` | 定时自动快照与清理任务 |
| `downloads` | 导出 HTML / Markdown / JSON 与下载备份文件 |
| `notifications` | 快捷键保存并收起后的系统通知与撤销按钮 |
| `optional_host_permissions` | 仅当用户启用 AI 并填写自定义 Base URL 后，申请对应域名权限 |

## 项目结构

```text
.
├── manifest.json          # MV3 扩展清单
├── background.js          # Service Worker：快照、会话、最近关闭、快捷键、通知
├── app.html               # 管理页入口
├── popup.html             # 工具栏 Popup
├── icons/                 # 扩展图标
├── src/
│   ├── app.js             # 管理页初始化与路由
│   ├── db.js              # IndexedDB 封装
│   ├── tabs-service.js    # 标签页读取与监听
│   ├── groups.js          # 分组规则与自动分组
│   ├── records.js         # 保存、撤销、记录数据操作
│   ├── records-view.js    # 已保存记录界面
│   ├── current-view.js    # 当前标签界面
│   ├── rules-view.js      # 分组规则界面
│   ├── trash.js           # 回收站数据操作
│   ├── trash-view.js      # 回收站界面
│   ├── backup.js          # 备份生成与解析
│   ├── backup-view.js     # 备份与恢复界面
│   ├── export.js          # HTML / Markdown 导出
│   ├── snapshots.js       # 自动快照
│   ├── session.js         # 会话心跳与崩溃检测
│   ├── recent-closed.js   # 最近关闭留档
│   ├── ai.js              # AI BYOK 请求、解析与记录增强
│   ├── settings-view.js   # 设置界面
│   ├── popup.js           # Popup 逻辑
│   └── *.css              # 设计 token 与界面样式
├── scripts/
│   └── package.sh         # 生成 GitHub Release 用扩展压缩包
├── PRD.md                 # 需求、数据模型与测试用例
└── README.md
```

## 开发

- 无构建步骤，直接修改源码后在 `chrome://extensions` 点击刷新即可。
- 修改 `manifest.json` 的权限、版本或入口后，需要重新加载扩展。
- 可用 `node --check <file>` 做基础语法检查，例如：

  ```bash
  node --check src/ai.js
  ```

- 详细需求、数据模型与测试用例见 [PRD.md](./PRD.md)。
- 当前未配置自动化测试脚本，功能验证以 Chrome 手动测试为主。

## 版本

- 当前版本：`1.0.0`
- 已完成模块：M1–M9（含 v1.0 AI BYOK）
- 侧边栏尚未实现，按需评估。

## 文档维护

后续每次功能、权限、配置项、快捷键或使用方式变更时，同步更新本 README；涉及需求、数据模型或测试用例的变更同时更新 [PRD.md](./PRD.md)。
