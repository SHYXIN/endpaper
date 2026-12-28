# Endpaper

[English](README.md) | **简体中文**

Endpaper 是一个开源、本地优先的笔记本应用。它把文档和大纲放在同一页上，把带标签的块变成有类型字段的实体，并把同一批实体显示成表格、看板、日历或画廊。每个笔记本就是一个由你掌控的 SQLite 文件。

当前状态：**v0.2 alpha**，协议为 AGPL-3.0。已经包含自托管加密同步、可选账号与角色、只读/可编辑分享链接、页面评论、实时修订通知、逐条重做、本地命名版本、可安装为 PWA 的只读网页阅读器，以及带更新管线的自定义 Windows 安装包。macOS 和 Linux 安装包由 GitHub Actions 构建，目前是未签名产物。尚未构建原生 iOS/Android 应用。

> 本文是面向中文用户的完整导览。精确的测试编号、接口契约和逐项 E2E 检查明细以 [English README](README.md) 为准；功能完成度追踪见 [docs/PARITY.md](docs/PARITY.md)。

![Endpaper 文档视图](docs/screenshots/document.png)

## v0.2 已具备的能力

- **本地优先的单文件笔记本**：一个 SQLite 文件即可使用，不需要账号，也不需要联网。可在任意 SQLite 工具里打开，`readme` 表会用明文描述各张表。
- **写作与编辑器**：段落、标题、列表、任务、引用、围栏代码块、分隔线、文本链接都在同一页。块可以缩进、折叠、随输入自动保存；支持多块选择后一次删除、拖动块及其子树重排。支持 `# ` 标题、`- ` 列表、`> ` 引用、三反引号代码块和 `---` 分隔线。
- **标签即实体**：在块尾输入 `#tag` 并敲空格、Tab、回车或点击外部，就会把块变成实体。内置 `#book`、`#task`、`#project` 带有类型字段；字段可以是文本、数字、选项、评分、复选框、日期、关系、公式和汇总。可以在文档里的字段芯片或表格中编辑同一行数据。
- **标签管理**：在 **Tag settings** 里改标签名、图标、颜色与字段结构，全部进入 History，可撤销；重命名会同步更新块、实体、行内查询、保存视图和关系字段指向的目标标签；删除标签会保留块文本、删除实体行、恢复时可一起撤回。
- **视图**：
  - 表格可以过滤、排序、直接编辑，并有批量操作：修改一个字段、批量改标签、批量删除实体，每个批次只产生一条 History 记录，可一次撤销整批。
  - 看板按标签的第一个选项字段分组，支持过滤和组内排序。
  - 日历按标签的第一个日期字段显示月视图，可切换日期字段，未定日期实体单独列出。
  - 画廊以卡片显示实体的所有字段；没有保存视图设置。
  - **保存视图**可以保存表格/看板的过滤、排序和列可见性。它们存于笔记本的 `saved_views` 表，随加密同步和 JSON 导出移动，不再只是本地浏览器配置。旧版 `endpaper.savedViews` 里的有效视图会在首次加载时迁入，随后只移除该笔记本路径的旧条目。
- **全局搜索**：对页面标题、块文本、实体名和字段值做大小写不敏感的包含匹配；结果显示在侧边栏，打开后滚动到对应块，支持方向键、回车和 Esc。
- **提及与双链**：在块里输入 `@` 可提及页面或实体，支持查询过滤、方向键和回车。文档下方的链接面板列出来链、出链；点击回到源块并高亮。标签文字来自当前页面标题或实体名，目标缺失会有标记。
- **附件**：使用 **＋ Attach file** 添加文件。新附件（version 2）在块文本里只保存 `{version:2, fileName, mimeType, blobId, size}` 引用，真实字节进入 `attachment_blobs` 和 `attachment_blob_chunks` 两张 SQLite 表，按 SHA-256 内容寻址、每块 1 MiB，最大支持 512 MB。相同内容只存一份，导入从磁盘流式读取；图片按需加载预览；打开时会按块写入临时文件，临时文件按 TTL 自动清理，应用退出时也会清理。旧的内联 version 1 附件仍可读取，并会在桌面端迁移为 blob 引用。块被删除后 blob 不会立刻回收，所以笔记本文件会随附件使用增长。
- **历史、撤销、重做和版本**：`op_log` 是只追加的变更日志；每次写入都可撤销。对最新的可重做撤销行可以做 Redo，Redo 本身也是一条普通可撤销变更。**Versions** 可以保存本地命名版本和自动恢复点，恢复前还会自动保存一个 `Before restoring …` 恢复点；恢复、撤销、重做都会留下操作历史。命名版本属于这个笔记本本地，不会同步。
- **页面层级与回收站**：页面可嵌套排序、移动到其他页面或顶层，拒绝自引用与循环；有子页的页面必须先处理子页才能删除。删除的页面以完整快照保存在 `trash_pages` 中，可以在侧栏 **Trash** 里恢复或永久删除。回收站随加密同步和 JSON 导出移动，可撤销，并且同步回来后打开的回收站面板会自动更新。
- **导入与导出**：顶栏 **Import** 支持 CSV 和 Endpaper 形式的 Markdown（页面标题、标题、段落、列表、任务、引用、代码、分隔线、实体后缀）；无效行/行号会列出并跳过，仍会导入其余有效内容。**Export MD + JSON** 导出两类文件：Markdown 适合阅读，JSON 是完整备份，包含标签、页面、块、实体、评论、保存视图、附件 blob 与回收站。当前没有 JSON 笔记本导入路径，JSON 只用于导出/交换；CSV/Markdown 导入是另外的路径。
- **中英双语界面**：桌面端支持 English 和简体中文。顶栏齿轮 **Settings** 里选择“跟随系统”、English 或简体中文；默认跟随系统语言，偏好保存在 `localStorage` 的 `endpaper.languagePreference`。核心层的 History 摘要、错误和状态消息也会显示中文；少数合并冲突内部摘要和服务器页面仍为英文。
- **MCP 与 Agent**：内置 stdio MCP 服务，共 10 个工具。Agent 写入按连接策略需要审批或直接生效，保留作者信息，可在 History 中撤销；每个连接还可以有自己的本地哈希 token；支持的页面/标签 schema 读取和写入见下文。
- **自托管加密同步**：每条修订是一个加密快照。服务器只存密文和元数据，永远不接收口令、派生密钥或明文。支持定时/SSE 实时自动同步、手动的推送/拉取、三方合并、逐项冲突解决、服务器旧快照清理，以及可选的账号、邀请、角色和分享链接。
- **评论和实时更新**：页面可添加纯文本评论，进入 History，可撤销单条评论，随加密快照同步。配置同步且开启 Auto-sync 时，桌面端用经过认证的 SSE 监听新修订，收到后走正常自动同步；编辑中不会覆盖正在输入的内容。
- **只读网页阅读器 / PWA**：同步服务器始终在 `/app/` 提供只读网页。浏览器在本地派生密钥并解密快照，显示页面、块、评论、搜索、标签、实体字段和在浏览器中计算的公式/汇总。可安装为 PWA，但只缓存应用外壳，不缓存笔记数据。
- **大笔记本与外部修改**：搜索语料按变更标记缓存；Table / Board / Gallery / 未定日期列表分批渲染，带 **Show more**。桌面端轮询 SQLite `data_version` 和 op-log revision，外部 Notebook、MCP 或直接 SQL 修改会在不重启的情况下刷新。完整数据与说明见 [Scale and external changes](README.md#scale-and-external-changes)。
- **平台发布**：自定义图标、Windows NSIS 安装包、macOS dmg/zip、Linux AppImage/deb 目标、GitHub Actions 发布流程、环境变量签名配置、`electron-updater` 更新 UI 和本地下载验证脚本均已具备。

![表格视图](docs/screenshots/table.png)
![看板视图](docs/screenshots/board.png)
![History 中等待审批的 Agent 变更](docs/screenshots/history-approval.png)

## 快速开始

需要 Node.js 24 或更高版本、pnpm 11。当前在 Windows 11、Node 24.24、Electron 45.8.2、SQLite 3.54 上验证。

在仓库根目录执行：

```powershell
pnpm install
pnpm build
pnpm start
```

如果 `pnpm install` 跳过了 Electron 下载，运行 `pnpm approve-builds --all`，再运行 `node apps/desktop/node_modules/electron/install.js`。

默认打开 `Documents/Endpaper/Notebook.sqlite`。也可以用 `ENDPAPER_NOTEBOOK` 指定文件：

```powershell
$env:ENDPAPER_NOTEBOOK = "D:\notes\Notebook.sqlite"
pnpm start
```

首次启动会打开一个带示例内容的笔记本。侧栏的 **New page** 可以新建页面。

### Windows 安装包

从 GitHub Releases 下载 Windows x64 安装包，或者从源码构建：

```powershell
pnpm install
pnpm package:win
```

安装包生成在 `apps/desktop/release/Endpaper-Setup-0.2.0-alpha.1.exe`（被 Git 忽略）。安装后的应用不需要单独安装 Node.js，并内置 MCP 服务；**Connections** 中显示的 MCP 命令会指向 `resources\endpaper-mcp.cmd`。同步服务器不在安装包内，需要单独用 Node.js 运行或部署。

打包后的快速检查：

```powershell
pnpm --filter @endpaper/desktop smoke:packaged
```

### 平台构建、签名与更新

```powershell
pnpm package:win        # Windows x64 NSIS 安装包
pnpm package:mac        # macOS x64 / arm64 dmg + zip
pnpm package:linux      # Linux x64 AppImage + deb
pnpm package:linux:dir  # 解开的 Linux x64 目录
pnpm dist:check         # 发布配置、图标、workflow 静态检查
pnpm verify:signing -- --platform all   # 检查签名凭据是否存在
pnpm verify:installer   # 干净 Windows 环境上的安装→smoke→卸载
pnpm verify:update-download  # 本地更新源下载真安装包，验证到 downloaded，不安装
```

- GitHub Actions `release.yml` 支持手动 `workflow_dispatch` 和 `v*` tag；匹配桌面版本号的 tag 会向 `SHYXIN/endpaper` 发布 prerelease，并上传三平台构建产物与 `latest*.yml`。
- CI run `52305404091` 在 Windows、macOS、Linux 三个原生 runner 上都成功：Windows 安装包并完成真实静默安装、应用和 MCP smoke、静默卸载；macOS 产出 x64/arm64 dmg+zip；Linux 产出 AppImage+deb。
- 较新的 CI run `52334879524`（提交 `235a52c`）中 Windows 打包/安装器生命周期和 Linux 打包成功；macOS job 两次因排队时未分配到 hosted runner 被取消，因此最新成功的 macOS 产物仍来自 run `52305404091`。
- 本地用临时自签名证书验证过 Windows 签名管线：exe、卸载器和安装包都被实际签名，`app-update.yml` 会写入派生出的 `publisherName`；但自签名的根证书不受信任，证书与密码已删除且从未提交。**当前没有公开受信任的 Windows 证书，也没有 notarized macOS 产物。**
- `electron-updater` 在打包应用启动时检查更新；UI 有三个操作：检查、下载、安装并重启，默认不自动下载或安装。`pnpm verify:update-download` 用本地更新源和真实 122,866,880 字节安装包验证到 `downloaded`，核对 SHA-512、大小并确认 Install 按钮启用，**不执行安装**。
- 尚未发布带 `latest*.yml` 的新 GitHub release，也没有实际从更新源安装过更新。正式分发前需要配置可信签名/notarization 凭据，并在干净机器上验证真实更新安装。详情见 [docs/RELEASE.md](docs/RELEASE.md)。

## 编辑器使用方法

- **Enter** 在当前块下方插入新块；**Tab** 缩进到上一块下面；**Shift+Tab** 取消缩进。块左侧的箭头折叠/展开子块。
- 侧栏页面可上下移动、改父页面或移到 **Top level**。**Trash** 面板可以恢复或永久删除，也随自动同步实时更新。
- 在块尾输入 `#book`、`#task`、`#project` 或其他 `#tag`，再按空格、Tab、Enter 或点击外部，块会变成实体。点击字段芯片打开字段编辑器；点击任务复选框可以在 `To do` 和 `Done` 间切换。
- 点击正文里的标签胶囊或侧栏标签会打开表格。顶部视图可切换 **Table / Board / Calendar / Gallery**。
- 在 Table 中可以直接编辑文本、选项和日期单元格，点击列头排序；过滤框只显示当前匹配行。批量操作前勾选行或表头全选框；批量改字段要求所有选中实体属于同一个标签，公式/汇总字段是只读的。批量操作只在表格视图提供。
- 表格有 **Save view** 与 **Columns**：保存当前过滤、排序和可见列，或隐藏列；名称列始终可见。日历和画廊不提供保存视图。
- 点击 **＋ Add block** 在文末追加段落；支持 `# ` 标题、`- ` 列表、`> ` 引用、三反引号加空格/换行进入代码块、`---` 分隔线。代码、引用和分隔线不能加标签，代码里不解析提及和链接。
- 点击 **＋ Link**：只接受 `http://`、`https://`，存储为 `[label](url)`，点击渲染后的链接会交给系统浏览器打开。
- 输入 `@` 可以提及页面或实体：继续输入过滤，方向键选择，回车插入，Esc 关闭。点击提及可跳到目标页面或实体的所属页面并滚动到对应块。
- 点击 **＋ Attach file** 在页面末尾添加附件；支持打开、重命名、移除。图片显示预览，其它文件显示文件卡片和大小。打开会把 blob 写到临时文件，TTL 到期或退出时清理。
- 每个块左侧有勾选框和拖动把手：可以只删除选中的块；拖动只移动被拖动块及其子树，多选不会让其它选中块跟随移动。
- **History** 里可以逐条撤销、重做，也可以管理命名版本。撤销删除块会恢复整棵子树，但如果之后已经增加了子块/子页面，相关撤销会被拒绝，并给出错误。
- 顶栏 **Export MD + JSON** 导出 Markdown 和完整 JSON 备份；**Import** 支持 `.csv`、`.md`、`.markdown`，且总是创建新页面，不会覆盖已有内容。

## MCP 与 Agent

顶栏 **Connections** 可以添加连接，例如 `claude`。默认策略是 **Approval required**：Agent 的写入先进入 History 等待 **Approve** / **Reject**；另一策略 **Direct write** 会立即生效，但仍会在 History 里标明作者并可撤销。连接名与策略保存在 `connections` 表中。

源码运行时的命令形状：

```text
node "<repo>/packages/mcp/dist/cli.js" --notebook "<path>/Notebook.sqlite" --connection "claude"
```

安装后的应用会在 Connections 中显示 `resources\endpaper-mcp.cmd` 包装命令。如果连接设置了 token，还要给 MCP 客户端加上 `--token "<你的 token>"`（别名 `--connection-token`），或者设置环境变量 `ENDPAPER_CONNECTION_TOKEN`。Connections 面板永远不显示实际 token 明文；生成的 token 只显示一次，本地只保存 SHA-256 哈希，并可通过 **Rotate token** / **Revoke token** 轮换或撤销。连接没有 token 时保持原有的本地无认证行为。

10 个工具：

| 工具 | 权限 | 输入 | 作用 |
|---|---|---|---|
| `list_tags` | 读 | 无 | 列出标签、字段定义与实体数量 |
| `search_entities` | 读 | `{ tag?, query?, limit? }` | 在实体中搜索，`limit` 默认 20 |
| `get_entity` | 读 | `{ id }` | 读取实体，包含公式/汇总派生值 |
| `create_entity` | 写 | `{ tag, text, fields? }` | 创建实体 |
| `update_entity_fields` | 写 | `{ id, fields }` | 更新实体的源字段 |
| `get_recent_changes` | 读 | `{ limit?, status? }` | 查看变更记录 |
| `list_pages` | 读 | 无 | 列出所有页面的层级信息 |
| `get_page` | 读 | `{ pageId }` | 读取页面的内容块（前序遍历） |
| `get_tag_schema` | 读 | `{ tag }` | 读取一个标签的字段结构 |
| `update_tag_schema` | 写 | `{ tag, fields }` | 替换已有标签的完整字段列表，不能创建/重命名/删除标签 |

写入是否立即生效取决于连接策略，所有工具调用都会重新读取最新 SQLite 状态，所以其他进程轮换/撤销 token 后无需重启 MCP 服务。MCP 通过 stdio 通信，日志只写 stderr。没有按工具、实体或角色细分的额外权限。

## 同步

Endpaper 把每个修订保存成一个加密快照。服务器只保存不透明密文；口令和派生密钥都留在设备上。

### 运行同步服务器

```powershell
node packages/sync-server/dist/cli.js --port 8787 --data .\sync-data\endpaper-sync.sqlite --token "change-me"
```

默认只监听 `127.0.0.1`；远程设备请放在 TLS 反向代理后，或者用 `--cert` 和 `--key` 直接提供 HTTPS：

```powershell
node packages/sync-server/dist/cli.js --host 0.0.0.0 --port 8787 --data .\sync-data\endpaper-sync.sqlite --cert .\tls\cert.pem --key .\tls\key.pem --token "change-me"
```

多个 token 可用 `--tokens tokens.json`：值 `"*"` 允许所有 notebook id，值数组只允许列出的 notebook id。未知/缺失 token 返回 401，已知但不允许该 notebook 返回 403。

### 账号与分享链接

加上 `--accounts` 后会启用 `/ui` 管理页面、用户、30 天会话、7 天一次性邀请、notebook 的 Owner/Editor/Viewer 角色与分享链接，共用同一个同步 SQLite 文件：

```powershell
node packages/sync-server/dist/cli.js --accounts --port 8787 --data .\sync-data\endpaper-sync.sqlite
```

打开 `http://127.0.0.1:8787/ui` 注册并登录，复制 **Session token**，填到桌面端 Sync 抽屉的 **Bearer token**。新 notebook 在首次上传前由第一个用户 claim 成 Owner；Owner 可生成邀请码（站外发给对方），也可生成 Viewer（只读）或 Editor（可读写）的分享链接，设 1 天/7 天/永不过期并撤销。服务器只存 token 的 SHA-256 哈希。账号/分享不会改变端到端加密：口令仍然必须单独分享。

### 在桌面端启用

在 **Sync** 里填写服务器 URL、notebook id、至少 8 位的 passphrase，以及可选 Bearer token，点击 **Enable sync**。新设备加入同一个 notebook 时会因为本地示例内容和远端不同而显示冲突，可以选择 **Use all remote (replace local)** 拉取远端。

### 同步规则

- 只有本地变化时推送，只有远端变化时拉取，两边都变化时用上次同步的 snapshot 做三方合并。
- 不同字段、不同块、不同页面、独立保存视图/回收站条目等可自动合并；op id 冲突会重新编号。
- 同字段改成不同值、删除对编辑、旧 op log 行发生变化、保存视图冲突等会停在冲突状态，不会悄悄写入；Sync 面板逐项显示 Local/Remote 选择，**Apply chosen sides** 后才合并并推送。整本覆盖仍可用 Use all local / Use all remote。
- Auto-sync 默认开启，每 15 秒以及收到实时修订时运行；输入框聚焦、正在保存、冲突未解决时会暂停等待。可用 `ENDPAPER_SYNC_INTERVAL_MS` 调整间隔。
- 服务器按 `baseRevision` 做乐观并发检查，过期写入返回 409。Owner 可在 Sync 抽屉里用 **Prune old snapshots** 删除旧修订，保留最新 N 个；不可恢复。没有本地 base snapshot 的设备无法字段级合并，会得到整本 Local/Remote 选择。
- 评论是页面级平铺纯文本（1–2000 字符），可添加、不能编辑/回复/标记解决；添加可作为一条 History 撤销，随加密快照同步。实时修订只通过已认证的 SSE 发送 revision 数字，不发送密文、token 或笔记明文。
- 加密方案：口令 + notebook id 用 scrypt 派生 32 字节密钥（N=16384, r=8, p=1），规范 JSON 先 deflate，再用 AES-256-GCM 加密（随机 96 位 IV，notebook id 作为 AAD）。本地 SQLite 文件本身不加密。passphrase 从不存储或发送。

### 网页阅读器（PWA）

同步服务器始终在 `/app/` 提供只读网页，打开 `http://<服务器>:<端口>/app/`，输入 notebook id、访问 token 和 passphrase 即可在浏览器中解密并阅读。它支持页面树、块、评论、搜索、实体卡片和浏览器内计算；可安装为 PWA，但只缓存应用外壳，不缓存笔记数据。没有网页编辑、评论提交、新建页面、导入导出或离线笔记缓存，也没有原生 iOS/Android 包。`/app`、`/ui`、`/share` 页面目前始终是英文。

## 数据文件

笔记本是 WAL 模式的单个 SQLite 文件，主要表：

| 表 | 内容 |
|---|---|
| `blocks` | 页面和内容块。`parent_id` 是块树，`page_parent_id` 是页面树，`position` 是同级顺序 |
| `tags` | 标签名、图标/颜色调色板和 `schema_json` 字段定义 |
| `entities` | 每个有标签的块对应一条实体，`fields_json` 只存源字段值；公式/汇总读取时计算 |
| `op_log` | 只追加的 History：操作者、动作、字段、旧/新值、状态、撤销/重做关联等 |
| `connections` | Agent 连接名、策略和本地 token 哈希（token 哈希不同步、不导出） |
| `comments` | 页面级评论，随加密快照同步 |
| `saved_views` | 保存的表格/看板视图，随加密快照与 JSON 导出 |
| `attachment_blobs` | 附件元数据：SHA-256 id、大小、分块数、创建时间 |
| `attachment_blob_chunks` | 附件字节，1 MiB 的 BLOB 分块 |
| `trash_pages` | 已删除页面的完整快照，随加密快照与 JSON 导出 |
| `sync_state` | 仅本地：同步设置、密钥、base 修订、本地命名版本等；不进入同步快照 |
| `readme` | 每张表一行的说明 |

## 项目结构

- `packages/core`：SQLite 数据模型、校验、History、同步快照、加密、合并、导入导出、搜索等核心逻辑。
- `packages/mcp`：stdio MCP 服务和 CLI；提供 10 个工具。
- `packages/sync-server`：加密快照同步服务器、账号/邀请/分享、SSE、只读 Web PWA。
- `apps/desktop`：Electron 45 + React + TipTap 桌面应用。`src/main` 管理窗口、IPC、更新和临时附件文件；`src/preload` 暴露 `window.endpaper`；`src/renderer` 是界面。
- `apps/desktop/e2e/verify.mjs`：真实 Electron、MCP 和同步服务器的验收测试。
- `docs/PARITY.md`：Fennick 功能对照清单；当前 27/27 项已勾选，并记录已知外部部署限制。
- `docs/RELEASE.md`：平台构建、签名、发布和更新流程的详细说明。

## 测试与验证

```powershell
pnpm typecheck
pnpm test        # 核心、MCP、同步、桌面单元/集成测试
pnpm test:e2e    # 真实 Electron + stdio MCP + 同步服务器
pnpm verify      # test + test:e2e
pnpm benchmark   # 规模性能基准
pnpm dist:check  # 发布配置静态检查
pnpm verify:signing -- --platform all
pnpm verify:installer
pnpm verify:update-download
```

最近一次完整验证（2026-12-29）：`pnpm test` **368/368 通过**（core 238、MCP 16、sync 72、desktop 42），`pnpm test:e2e` **42/42 通过**、0 条非预期控制台错误。E2E 覆盖断网启动、编辑器、标签/视图、导入导出、批量编辑、账号与分享链接、评论与实时同步、PWA、History/版本、冲突解决、连接 token、本地化、性能、外部改写、保存视图同步、大附件 blob 存储、回收站同步等场景。详细测试编号见英文 README 的 Tests 章节。

`pnpm verify:update-download` 还需已经构建的 Windows 安装包（先 `pnpm package:win`，或通过 `ENDPAPER_UPDATE_ARTIFACT` 指定）；它只测试本地更新源的下载与校验，不执行更新安装。`pnpm verify:installer` 在检测到机器已有 Endpaper 安装或进程时会拒绝运行，应使用干净的 CI runner 或虚拟机。

## 已知限制

- **平台发布仍未达到正式分发状态**：Windows 的可信代码签名证书、macOS notarization、带 `latest*.yml` 的 GitHub release 发布，以及真实更新安装都还没有完成。当前 CI 三平台产物是 unsigned；本地自签名证书只用于验证管线，根证书不被信任。最新提交的 macOS 构建还需要在可用 runner 上重新产出。
- 命名版本只保存在本地 `sync_state.versions`，不同步、不进入 JSON/Markdown 导出；版本恢复不包含回收站，但会保留当前回收站。版本没有自动数量上限或清理。
- 同步是快照级合并和 SSE 修订提示，不是 CRDT，也没有多人光标、选区或块级实时协同编辑。旧 op log 冲突选定一侧历史时，可能丢弃另一侧较新的 ops。
- 只读 Web PWA 没有编辑、评论提交、导入导出、离线数据缓存或桌面视图；没有原生移动应用。
- 搜索是大小写不敏感的包含匹配，没有模糊排名或全文索引。批量编辑只在 Table 提供。
- 附件 blob 没有垃圾回收；删除块或版本不会删除 blob 行。同步快照、JSON 导出和版本快照都包含完整 blob（base64），可能很大。大图片（>64 MB）不显示内联预览。
- JSON 导出没有对应的 JSON 导入恢复路径；CSV/Markdown 导入不还原附件字节或行内查询。Markdown 导出会省略评论、保存视图、blob 字节和回收站。
- 同步服务器没有密码重置、账号删除或会话列表界面；邀请码需要站外发送。分享链接是持有即用的 Bearer capability，不是个人账号成员身份。
- 桌面端界面只有 English / 简体中文；合并引擎的细节摘要以及 `/app`、`/ui`、`/share` 页面仍为英文。桌面端语言偏好的系统变化在下次加载时生效。
- 更细的边界（关系只支持单目标、公式仅支持受限算术、日期只有日期、导入不是流式、标签管理的撤销规则等）见英文 README 的 [Known limits and next steps](README.md#known-limits-and-next-steps)。

## 许可证

Endpaper 使用 AGPL-3.0-only 许可证，详见仓库的 `LICENSE` 文件。
