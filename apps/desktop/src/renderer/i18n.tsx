import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { localizeCoreMessage, type CoreLanguage } from '@endpaper/core/messages';
import {
  browserLocales,
  loadLanguagePreference,
  persistLanguagePreference,
  resolveLanguage,
  type Language,
  type LanguagePreference,
} from '../shared/locale';

export type { Language, LanguagePreference } from '../shared/locale';
export { LANGUAGE_PREFERENCE_KEY, LEGACY_LANGUAGE_KEY } from '../shared/locale';

export type Translate = (text: string, vars?: Record<string, string | number>) => string;
export type TranslateCore = (message: string) => string;

interface I18nValue {
  language: Language;
  preference: LanguagePreference;
  setLanguagePreference: (preference: LanguagePreference) => void;
  t: Translate;
  /** Localize a core-generated message (error, summary, warning) for the current language. */
  tc: TranslateCore;
}

// Message keys are the English source strings. A missing key falls back to the key.
const zh: Record<string, string> = {
  // App shell
  Language: '语言',
  Settings: '设置',
  'Open settings': '打开设置',
  'Close settings': '关闭设置',
  'Choose the interface language. The choice is saved on this device.': '选择界面语言。此选择保存在本设备上。',
  'System (follow system locale)': '跟随系统语言',
  'Following the system locale: {language}': '正在跟随系统语言：{language}',
  'Using explicit language: {language}': '当前使用指定语言：{language}',
  'This setting changes interface copy only. Notebook data is not modified.': '此设置只更改界面文案，不会修改笔记本数据。',
  Done: '完成',
  English: 'English',
  'Simplified Chinese': '简体中文',
  Search: '搜索',
  'Search notebook': '搜索笔记本',
  'Search results': '搜索结果',
  'Searching…': '正在搜索…',
  'Clear search': '清除搜索',
  'No matches for "{query}"': '没有与“{query}”匹配的结果',
  'Search failed: {error}': '搜索失败：{error}',
  'Could not open search result: {error}': '无法打开搜索结果：{error}',
  Page: '页面',
  Entity: '实体',
  Block: '块',
  Views: '视图',
  Today: '今天',
  Library: '资料库',
  Board: '看板',
  Calendar: '日历',
  Gallery: '画廊',
  'Date field': '日期字段',
  'Previous month': '上个月',
  'Next month': '下个月',
  Undated: '无日期',
  Pages: '页面',
  Tags: '标签',
  'Notebook navigation': '笔记本导航',
  'Local SQLite file · offline': '本地 SQLite 文件 · 离线',
  'Rename {title}': '重命名 {title}',
  'Rename page': '重命名页面',
  'Delete {title}': '删除 {title}',
  'Delete page': '删除页面',
  'New page': '新建页面',
  'Top level': '顶层',
  'Move {title} up': '上移 {title}',
  'Move {title} down': '下移 {title}',
  'Parent page for {title}': '{title} 的父页面',
  Trash: '回收站',
  'Loading trash…': '正在加载回收站…',
  'Could not load trash: {error}': '无法加载回收站：{error}',
  'Trash is empty.': '回收站是空的。',
  'Deleted {time}': '删除于 {time}',
  Restore: '恢复',
  'Delete forever': '永久删除',
  Retry: '重试',
  'Delete "{title}"?': '删除“{title}”？',
  Delete: '删除',
  Cancel: '取消',
  Document: '文档',
  Table: '表格',
  Saved: '已保存',
  'Saving…': '保存中…',
  'Save failed': '保存失败',
  Sync: '同步',
  'Sync conflict': '同步冲突',
  'Sync enabled': '同步已开启',
  Updates: '更新',
  'Update available': '有可用更新',
  'Update downloaded': '更新已下载',
  'Current version {version}': '当前版本 {version}',
  'Update checks are available in packaged builds.': '打包版本中可检查更新。',
  'Checking for updates…': '正在检查更新…',
  'Version {version} is available.': '发现新版本 {version}。',
  "You're on the latest version.": '已是最新版本。',
  'Downloading update… {percent}%': '正在下载更新… {percent}%',
  'Version {version} is ready to install.': '版本 {version} 已可安装。',
  'Updates have not been checked yet.': '尚未检查更新。',
  'Packaged builds check GitHub Releases for updates. Download and installation require your action.':
    '打包版本会从 GitHub Releases 检查更新。下载和安装都需要你手动确认。',
  'Check for updates': '检查更新',
  'Download update': '下载更新',
  'Install and restart': '安装并重启',
  'Export MD + JSON': '导出 MD + JSON',
  Connections: '连接',
  History: '历史',
  'Sync needs attention: {message}': '同步需要注意：{message}',
  'Open Sync': '打开同步',
  'Notebook › {title}': '笔记本 › {title}',
  'Enter new block · Tab indent · Shift+Tab outdent · type #book or #task at the end of a block to make it an entity · type @ to mention a page or entity · start a block with > for a quote, ``` for code, or --- for a divider':
    'Enter 新建块 · Tab 缩进 · Shift+Tab 取消缩进 · 在块末尾输入 #book 或 #task 将其变为实体 · 输入 @ 可提及页面或实体 · 以 > 开头可创建引用，以 ``` 开头可创建代码块，输入 --- 可创建分隔线',
  'Loading page…': '正在加载页面…',
  'Endpaper could not open this notebook': 'Endpaper 无法打开此笔记本',
  'Opening notebook…': '正在打开笔记本…',
  'Untitled page': '未命名页面',
  'Save failed: {error}': '保存失败：{error}',
  'Could not create a page: {error}': '无法创建页面：{error}',
  'Rename failed: {error}': '重命名失败：{error}',
  'Delete failed: {error}': '删除失败：{error}',
  'Move failed: {error}': '移动失败：{error}',
  'Restore failed: {error}': '恢复失败：{error}',
  'Purge failed: {error}': '永久删除失败：{error}',
  'Approve failed: {error}': '批准失败：{error}',
  'Reject failed: {error}': '拒绝失败：{error}',
  'Undo failed: {error}': '撤销失败：{error}',
  'Update failed: {error}': '更新失败：{error}',
  'Exported Markdown and JSON:\n{markdownPath}\n{jsonPath}': '已导出 Markdown 和 JSON：\n{markdownPath}\n{jsonPath}',
  'Export failed: {error}': '导出失败：{error}',
  'Sync conflict: {message}': '同步冲突：{message}',
  'Could not open link: {error}': '无法打开链接：{error}',
  'This page no longer exists.': '此页面已不存在。',
  'This entity no longer exists.': '此实体已不存在。',

  // Table and board views
  All: '全部',
  'Tags ›': '标签 ›',
  entity: '实体',
  entities: '实体',
  '{count} {noun} grouped by {field}. Change a status in the sentence or table and the card moves.':
    '{count} 个{noun}，按 {field} 分组。在句子或表格中更改状态，卡片会随之移动。',
  '{count} {noun}. Change a status in the sentence or table and the card moves.':
    '{count} 个{noun}。在句子或表格中更改状态，卡片会随之移动。',
  '{count} {noun} by {field}. Select an entity to edit its fields.':
    '{count} 个{noun}，按 {field} 排列。选择实体可编辑其字段。',
  '{count} {noun}. Select an entity to edit its fields.':
    '{count} 个{noun}。选择实体可编辑其字段。',
  '{count} {noun} shown as cards. Select a card to edit its fields.':
    '{count} 个{noun}以卡片显示。选择卡片可编辑其字段。',
  'No #{tag} entities yet.': '还没有 #{tag} 实体。',
  'No date field in this tag yet. Add a date field in Tag settings to place entities by date.':
    '此标签还没有日期字段。请在标签设置中添加日期字段，以便按日期排列实体。',
  'No undated entities.': '没有未标注日期的实体。',
  'Tag settings': '标签设置',
  'Filter #{tag}…': '筛选 #{tag}…',
  'Filter #{tag}': '筛选 #{tag}',
  '{shown} of {total}': '{shown} / 共 {total}',
  'No #{tag} here': '这里没有 #{tag}',
  Name: '名称',
  '{count} {noun} in one local SQLite file. Edit a field here or in the sentence; both read the same rows.':
    '{count} 个{noun}，位于一个本地 SQLite 文件中。在这里或句子中编辑字段，两者读取相同的行。',
  '#{tag} entities, sortable by column': '#{tag} 实体，可按列排序',
  Sortable: '可排序',
  '{label} for {name}': '{name} 的 {label}',
  'No #{tag} entities match this filter.': '没有 #{tag} 实体匹配此筛选条件。',
  'Saved views': '已保存的视图',
  'No saved views yet.': '还没有已保存的视图。',
  'Save view': '保存视图',
  'View name': '视图名称',
  Columns: '列',
  'Visible columns': '可见列',
  'Always shown': '始终显示',
  'Delete view {name}': '删除视图 {name}',
  'Could not update saved views on this device.': '无法在此设备上更新已保存的视图。',
  'Enter a view name of 1 to {max} characters.': '请输入 1 到 {max} 个字符的视图名称。',
  'Bulk actions': '批量操作',
  Field: '字段',
  'Bulk edit field': '批量编辑字段',
  'Bulk field value': '批量字段值',
  'Bulk edit tag': '批量编辑标签',
  'Apply to selected': '应用到所选',
  'Delete selected entities': '删除所选实体',
  'Select {name}': '选择 {name}',
  'Select all filtered entities': '选择所有筛选结果',

  // Connections
  'Agent access': '代理访问',
  'Each connection names an agent and decides whether its writes apply at once or wait for approval in History.':
    '每个连接对应一个代理，并决定其写入立即生效，还是在历史中等待批准。',
  'Close connections': '关闭连接',
  'Connection name': '连接名称',
  'Write policy': '写入策略',
  'Approval required (default)': '需要批准（默认）',
  'Direct write': '直接写入',
  'Adding…': '添加中…',
  'Add connection': '添加连接',
  'No connections yet. Add one above, then point your MCP client at the command below.':
    '还没有连接。请在上方添加一个，然后让 MCP 客户端使用下面的命令。',
  'Approval required': '需要批准',
  Remove: '移除',
  'MCP client config': 'MCP 客户端配置',
  'Register the command above as a stdio MCP server in your agent client. Tools: list_tags, search_entities, get_entity, create_entity, update_entity_fields, get_recent_changes, list_pages, get_page, get_tag_schema, update_tag_schema.':
    '在代理客户端中，将上面的命令注册为 stdio MCP 服务器。工具：list_tags、search_entities、get_entity、create_entity、update_entity_fields、get_recent_changes、list_pages、get_page、get_tag_schema、update_tag_schema。',
  'MCP CLI not built yet. Run: pnpm --filter @endpaper/mcp build':
    'MCP CLI 尚未构建。请运行：pnpm --filter @endpaper/mcp build',
  'Token active': '令牌已启用',
  'No token set': '未设置令牌',
  'Generate token': '生成令牌',
  'Rotate token': '轮换令牌',
  'Generating…': '正在生成…',
  'Revoke token': '撤销令牌',
  'Revoking…': '正在撤销…',
  'One-time connection token': '一次性连接令牌',
  'Copy token': '复制令牌',
  'Token copied.': '令牌已复制。',
  'Copy failed. The token is selected; copy it manually.': '复制失败。已选中令牌，请手动复制。',
  'This token is shown only in this Connections session. Close or reload to hide it. Store it somewhere safe; it cannot be recovered.':
    '此令牌仅在本次连接面板会话中显示，关闭或重新加载后将隐藏。请妥善保存；遗失后无法找回。',
  'Use --token "<your token>" or ENDPAPER_CONNECTION_TOKEN in the MCP command. Tokens are local to this device, stored only as a SHA-256 hash, and never synced or exported.':
    '在 MCP 命令中使用 --token "<your token>" 或设置 ENDPAPER_CONNECTION_TOKEN。令牌仅保存在本机，以 SHA-256 哈希存储，不会同步或导出。',
  'Generate a token to require it on every MCP tool call. Tokens are local to this device, stored only as a SHA-256 hash, and never synced or exported. Connections without a token accept unauthenticated local MCP calls.':
    '生成令牌后，每次 MCP 工具调用都需要提供它。令牌仅保存在本机，以 SHA-256 哈希存储，不会同步或导出。未设置令牌的连接接受未经身份验证的本地 MCP 调用。',

  // Field dialog
  '#{tag} · block fields': '#{tag} · 块字段',
  '(untitled)': '（未命名）',
  'Close field editor': '关闭字段编辑器',
  None: '无',
  'This tag has no typed fields yet.': '此标签还没有类型化字段。',
  'Changes sync to the sentence, table and board.': '更改会同步到句子、表格和看板。',
  Save: '保存',
  'Tag for this entity': '此实体的标签',
  'No tag': '无标签',
  'Changing the tag keeps field values that still fit the new schema.': '更改标签时会保留仍符合新结构的字段值。',
  'Computed field (read-only)': '计算字段（只读）',
  '{label}: {value} (computed)': '{label}：{value}（计算值）',
  "Calculated from this entity's fields.": '根据此实体的字段计算。',
  'Calculated from linked entities.': '根据关联实体计算。',

  // History
  Never: '从未',
  'Audit trail': '审计记录',
  'Every change by you and your agents. Undo or redo a change, restore a saved version, or approve agent writes.':
    '记录你和代理的每一次更改。可以撤销或重做更改、恢复已保存的版本，或批准代理的写入。',
  'Close history': '关闭历史',
  '{count} pending change needs review': '{count} 项待处理更改需要审核',
  '{count} pending changes need review': '{count} 项待处理更改需要审核',
  'Approve all': '全部批准',
  'Reject all': '全部拒绝',
  'No changes yet. Edit a block or connect an agent to see history here.':
    '还没有更改。编辑一个块或连接代理，即可在这里查看历史。',
  'Agent · {name}': '代理 · {name}',
  You: '你',
  Approve: '批准',
  Reject: '拒绝',
  'Undo this': '撤销此次更改',
  Redo: '重做',
  'Redo failed: {error}': '重做失败：{error}',
  'Could not load versions: {error}': '无法加载版本：{error}',
  'Local snapshots': '本地快照',
  Versions: '版本',
  'Named versions and restore points are saved only in this notebook file. They are not synced or exported.':
    '命名版本和还原点只保存在此笔记本文件中，不会同步或导出。',
  'Restoring replaces the current notebook content with the version and saves a restore point first. History is not rolled back.':
    '恢复会用该版本替换当前笔记本内容，并先保存一个还原点。历史记录不会回滚。',
  'Version name': '版本名称',
  'Name this version': '为此版本命名',
  'Save version': '保存版本',
  'No saved versions yet.': '还没有保存的版本。',
  'Restore point': '还原点',
  'Named version': '命名版本',
  'Saved automatically before restoring {name}': '在恢复 {name} 之前自动保存',
  pending: '待处理',
  applied: '已生效',
  rejected: '已拒绝',
  reverted: '已撤销',

  // Sync
  'Self-hosted, end-to-end encrypted': '自托管，端到端加密',
  'The server stores one encrypted snapshot per revision. Your passphrase stays on this computer and derives the encryption key locally.':
    '服务器为每个修订版本存储一个加密快照。你的口令短语保留在本机，并在本地派生加密密钥。',
  'Close sync': '关闭同步',
  'Server URL': '服务器 URL',
  'Notebook id': '笔记本 ID',
  'Passphrase (min 8 characters)': '口令短语（至少 8 个字符）',
  'Bearer token (optional)': 'Bearer 令牌（可选）',
  'Enabling…': '正在启用…',
  'Enable sync': '启用同步',
  'Use the same server URL, notebook id, and passphrase on another device to join. The first sync on a new device reports a conflict until you choose Pull remote.':
    '在另一台设备上使用相同的服务器 URL、笔记本 ID 和口令短语即可加入。新设备首次同步时会报告冲突，直到你选择“拉取远程”。',
  Server: '服务器',
  'Device id': '设备 ID',
  'Last synced revision': '上次同步的修订版本',
  'Last synced at': '上次同步时间',
  'Syncing…': '同步中…',
  'Sync now': '立即同步',
  'Pull remote (replace local)': '拉取远程（替换本地）',
  'Push local (overwrite remote)': '推送本地（覆盖远程）',
  'Auto-sync every {interval} while Endpaper is open': 'Endpaper 打开时，每 {interval} 自动同步',
  'Sync now pushes when only local files changed, pulls when only the server changed, and merges edits to different fields. When both sides changed the same field, it stops with a conflict. Local edits made before a forced pull are replaced by the remote snapshot.':
    '“立即同步”在只有本地更改时推送，在只有服务器更改时拉取，并合并对不同字段的编辑。当双方更改了同一字段时，会停下并报告冲突。强制拉取前所做的本地编辑会被远程快照替换。',
  'Disable sync on this device': '在此设备上停用同步',
  '{value} ms': '{value} 毫秒',
  '{value} s': '{value} 秒',
  'Same field': '同一字段',
  'Delete vs edit': '删除与编辑冲突',
  'Older change log': '较早的变更日志',
  'Other conflict': '其他冲突',
  'Deleted on this side': '此方已删除',
  '(empty)': '（空）',
  'Choose a side for every conflict before applying.': '应用前请先为每个冲突选择一方。',
  'Kept the newest {kept} server revisions. Pruned {pruned}. Latest revision: {latest}; oldest kept: {oldest}.':
    '已保留最新的 {kept} 个服务器修订，清理了 {pruned} 个。最新修订：{latest}；最早保留：{oldest}。',
  'Enter a whole number from 1 to 1000.': '请输入 1 到 1000 的整数。',
  'Use the same server URL, notebook id, and passphrase on another device to join. The first sync on a new device reports a conflict until you choose a whole-notebook side or start from remote.':
    '在另一台设备上使用相同的服务器 URL、笔记本 ID 和口令短语即可加入。新设备首次同步时会报告冲突，直到你选择整本笔记本的一方或从远程开始。',
  'Whole-notebook quick fixes': '整本笔记本快捷处理',
  'Use all remote (replace local)': '全部使用远程（替换本地）',
  'Use all local (overwrite remote)': '全部使用本地（覆盖远程）',
  'These two actions replace the whole notebook and discard the other side. Apply chosen sides merges only the conflicts you selected.':
    '这两个操作会替换整本笔记本并丢弃另一方。应用所选只会合并你选择的冲突。',
  'Pending conflict': '待解决冲突',
  'Choose what to keep for each conflict, then apply. Unrelated changes from both sides are kept.':
    '为每个冲突选择要保留的一方，然后应用。双方不相关的更改都会保留。',
  'This conflict can only be settled with Use all local or Use all remote.':
    '此冲突只能通过“全部使用本地”或“全部使用远程”解决。',
  Local: '本地',
  Remote: '远程',
  'For an older change log conflict, the chosen side keeps its history. Newer ops from the other side may be lost.':
    '对于较早的变更日志冲突，所选的一方会保留其历史。另一方较新的操作可能会丢失。',
  'Applying…': '正在应用…',
  'Apply chosen sides': '应用所选',
  'Sync now pushes when only local files changed, pulls when only the server changed, and merges edits to different fields and pages. When it stops on a conflict, choose a side for each conflict and apply. Local edits made before a forced pull are replaced by the remote snapshot.':
    '“立即同步”在只有本地更改时推送，在只有服务器更改时拉取，并合并对不同字段和页面的编辑。遇到冲突时，请为每个冲突选择一方并应用。强制拉取前所做的本地编辑会被远程快照替换。',
  'Server snapshot history': '服务器快照历史',
  'Pruning deletes older encrypted snapshots from the server. It cannot be undone. The latest revision is always kept.':
    '清理会从服务器删除较旧的加密快照，且无法撤销。始终保留最新修订。',
  'Keep newest revisions': '保留最新的修订数',
  'The newest revision and this many revisions in total stay on the server.':
    '最新修订以及总共这么多最新修订会保留在服务器上。',
  'Pruning…': '正在清理…',
  'Prune old snapshots': '清理旧快照',

  // Tag settings
  'Field {number} needs a label': '字段 {number} 需要一个标签',
  'Choice field "{label}" needs at least one option': '选择字段“{label}”至少需要一个选项',
  'Relation field "{label}" needs a target tag': '关联字段“{label}”需要一个目标标签',
  'Formula field "{label}" needs an expression': '公式字段“{label}”需要一个表达式',
  'Formula field "{label}" has invalid syntax': '公式字段“{label}”的语法无效',
  'Rollup field "{label}" needs a relation field': '汇总字段“{label}”需要一个关联字段',
  'Rollup field "{label}" needs a target field': '汇总字段“{label}”需要一个目标字段',
  'Field "{key}" expects a real date in YYYY-MM-DD format or empty text':
    '字段“{key}”必须是 YYYY-MM-DD 格式的真实日期，或留空',
  'Tag schema': '标签结构',
  'Fields for #{tag}': '#{tag} 的字段',
  'Close tag settings': '关闭标签设置',
  'Fields apply to every #{tag} entity. Values stay when the key and type still fit.':
    '字段适用于每个 #{tag} 实体。只要键和类型仍然匹配，值就会保留。',
  'No fields yet. Add one below.': '还没有字段。请在下方添加一个。',
  Label: '标签',
  Key: '键',
  Type: '类型',
  Status: '状态',
  auto: '自动',
  'Options (comma separated)': '选项（用逗号分隔）',
  'Target tag': '目标标签',
  'Choose a tag': '选择标签',
  'Relation field': '关联字段',
  'Choose a relation field': '选择关联字段',
  'Target field': '目标字段',
  'Choose a target field': '选择目标字段',
  Aggregate: '聚合方式',
  Sum: '求和',
  Average: '平均值',
  Minimum: '最小值',
  Maximum: '最大值',
  Count: '计数',
  Expression: '表达式',
  'rating * 2': 'rating * 2',
  'Use field keys, numbers, parentheses, and + - * /': '使用字段键、数字、括号和 + - * /',
  '＋ Add field': '＋ 添加字段',
  'Changes are logged in History and can be undone.': '更改会记录在历史中，并可撤销。',
  'Save fields': '保存字段',
  'Tag name and appearance': '标签名称与外观',
  'Tag name': '标签名称',
  'Rename tag': '重命名标签',
  'Icon': '图标',
  'Tag icon': '标签图标',
  'Color': '颜色',
  'Tag color': '标签颜色',
  'Icon and color changes save right away and can be undone in History.':
    '图标和颜色更改会立即保存，并可在历史中撤销。',
  '{value} (current)': '{value}（当前）',
  'Delete tag': '删除标签',
  'Delete tag #{tag}?': '删除标签 #{tag}？',
  'Delete tag #{tag}? Its blocks stay, but lose the tag and its entity fields are removed. You can undo this in History.':
    '删除标签 #{tag}？其块会保留，但会失去该标签；其实体字段将被移除。你可以在历史中撤销此次操作。',
  'Deleting…': '删除中…',
  Book: '书',
  Check: '勾选',
  Project: '项目',
  Star: '星标',
  Flag: '旗帜',
  Gray: '灰色',
  Green: '绿色',
  Blue: '蓝色',
  Orange: '橙色',
  Red: '红色',
  Purple: '紫色',
  text: '文本',
  number: '数字',
  choice: '选择',
  rating: '评分',
  checkbox: '复选框',
  relation: '关联',
  formula: '公式',
  rollup: '汇总',
  date: '日期',
  Yes: '是',
  No: '否',

  // Editor
  'Page editor': '页面编辑器',
  '＋ Add block': '＋ 添加块',
  'Fold block': '折叠块',
  'Select block': '选择块',
  'Drag to reorder block': '拖动以调整块顺序',
  'Block selection': '块选择',
  '{count} selected': '已选择 {count} 个',
  'Delete selected': '删除所选',
  'Clear selection': '清除选择',
  'Insert a link': '插入链接',
  '＋ Link': '＋ 链接',
  'Link text': '链接文字',
  URL: '网址',
  Insert: '插入',
  'Enter link text.': '请输入链接文字。',
  'Enter a valid http or https URL.': '请输入有效的 http 或 https 网址。',
  'Links cannot be added to code or divider blocks.': '代码块和分隔线中不能添加链接。',
  'Links cannot be added to this block.': '无法在此块中添加链接。',
  'Select text within one block to add a link.': '请在同一块内选择文字以添加链接。',
  Divider: '分隔线',
  'Toggle done': '切换完成状态',
  'Open #{tag}': '打开 #{tag}',
  '{label}: {value} of 5': '{label}：{value} / 5',
  'Edit fields': '编辑字段',
  'Missing page': '缺失页面',
  'Missing entity': '缺失实体',
  'Open {label}': '打开 {label}',
  'Insert @{label}': '插入 @{label}',
  'Mention suggestions': '提及建议',
  'No matching pages or entities.': '没有匹配的页面或实体。',
  'Page links': '页面链接',
  Links: '链接',
  'Type @ in a block to mention a page or entity.': '在块中输入 @ 可提及页面或实体。',
  'Loading links…': '正在加载链接…',
  'Could not load links: {error}': '无法加载链接：{error}',
  'Outgoing links': '出链',
  'No outgoing links yet.': '还没有出链。',
  Backlinks: '反向链接',
  'No backlinks yet.': '还没有反向链接。',
  Missing: '缺失',
  'Open backlink from {title}': '打开来自 {title} 的反向链接',

  // Inline views
  '＋ Inline view': '＋ 内联视图',
  'Insert an inline view of tagged entities': '插入已标记实体的内联视图',
  'Add a tag first to insert an inline view': '请先添加标签，再插入内联视图',
  'Inline view': '内联视图',
  'Edit inline view': '编辑内联视图',
  'Remove inline view': '移除内联视图',
  Edit: '编辑',
  result: '条结果',
  results: '条结果',
  Filter: '筛选',
  Sort: '排序',
  Limit: '上限',
  Any: '任意',
  Tag: '标签',
  Direction: '方向',
  Ascending: '升序',
  Descending: '降序',
  'Unknown tag #{tag}.': '未知标签 #{tag}。',
  'No matching #{tag} entities.': '没有匹配的 #{tag} 实体。',
  'Could not read this inline view.': '无法读取此内联视图。',
  'Inline results for #{tag}': '#{tag} 的内联结果',
  'Edit {name}': '编辑 {name}',

  // Attachments
  '＋ Attach file': '＋ 附加文件',
  'Attach a file to this page': '向此页面附加文件',
  'File is too large. The limit is 5 MB.': '文件过大。上限为 5 MB。',
  'The file name must be 1 to 200 characters.': '文件名长度必须为 1 到 200 个字符。',
  'Could not read the file.': '无法读取该文件。',
  'Could not read this attachment.': '无法读取此附件。',
  'Attachment file name': '附件文件名',
  'Could not open the attachment: {error}': '无法打开附件：{error}',
  'Unknown error': '未知错误',
  Image: '图片',
  File: '文件',
  Open: '打开',
  'Opening…': '正在打开…',
  Rename: '重命名',
  'Rename {name}': '重命名 {name}',
  'Remove {name}': '移除 {name}',
  'Remove attachment': '移除附件',

  // Import
  Import: '导入',
  'Import CSV or Markdown': '导入 CSV 或 Markdown',
  'Close import': '关闭导入',
  'Choose a .csv, .md, or .markdown file.': '选择 .csv、.md 或 .markdown 文件。',
  'CSV target tag': 'CSV 目标标签',
  'CSV rows become entities of this tag. Markdown uses the tags written in the file.':
    'CSV 行会成为此标签的实体。Markdown 使用文件中写明的标签。',
  'Page title (optional)': '页面标题（可选）',
  'Imported {tag}': '导入的 {tag}',
  'Unsupported file type. Choose a .csv, .md, or .markdown file.':
    '不支持的文件类型。请选择 .csv、.md 或 .markdown 文件。',
  'Choose a CSV or Markdown file to import.': '请选择要导入的 CSV 或 Markdown 文件。',
  'Importing…': '正在导入…',
  Close: '关闭',
  'Import creates new pages and keeps History, sync, and export working.':
    '导入会创建新页面，并保持历史、同步和导出正常工作。',
  'Imported {imported} rows. Pages: {pages}. Skipped: {skipped}. Warnings: {warnings}.':
    '已导入 {imported} 行。页面：{pages}。跳过：{skipped}。警告：{warnings}。',
  'Imported {imported} blocks. Pages: {pages}. Skipped: {skipped}. Warnings: {warnings}.':
    '已导入 {imported} 个块。页面：{pages}。跳过：{skipped}。警告：{warnings}。',
  'Row {row}: {message}': '第 {row} 行：{message}',
  'Line {row}: {message}': '第 {row} 行：{message}',

  // Comments and live updates
  Comments: '评论',
  'Close comments': '关闭评论',
  'Page comments. They sync inside the encrypted snapshot.': '页面评论会随加密快照同步。',
  'No comments on this page yet.': '此页面还没有评论。',
  'Add a comment': '添加评论',
  'Write a comment…': '写下评论…',
  'Write a comment first.': '请先写下评论。',
  'Comments can be up to 2000 characters.': '评论最多 2000 个字符。',
  'Could not post comment: {error}': '无法发表评论：{error}',
  'Post comment': '发表评论',
  'Posting…': '正在发表…',
  '{count}/2000 characters': '{count}/2000 个字符',
  'Live updates connected': '实时更新已连接',
  'Connecting live updates…': '正在连接实时更新…',
  'Live updates reconnecting…': '正在重新连接实时更新…',
  'Live updates stopped: {error}': '实时更新已停止：{error}',
  'Live updates off': '实时更新已关闭',

  // Scale views
  'Show more ({remaining} remaining)': '显示更多（还剩 {remaining} 项）',
  'Show more cards ({remaining} remaining)': '显示更多卡片（还剩 {remaining} 张）',
};

export function languageLocale(language: Language): string {
  return language === 'zh' ? 'zh-CN' : 'en-US';
}

/** BCP 47 document language for a supported interface language. */
export function documentLanguage(language: Language): string {
  return language === 'zh' ? 'zh-CN' : 'en';
}

const I18nContext = createContext<I18nValue>({
  language: 'en',
  preference: 'system',
  setLanguagePreference: () => {},
  t: (text) => text,
  tc: (message) => message,
});

function readInitialLanguage(): { preference: LanguagePreference; language: Language } {
  const locales = browserLocales();
  try {
    const loaded = loadLanguagePreference(window.localStorage, locales);
    return { preference: loaded.preference, language: loaded.language };
  } catch {
    return { preference: 'system', language: resolveLanguage('system', locales) };
  }
}

export function I18nProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState(readInitialLanguage);
  const { preference, language } = state;

  const setLanguagePreference = useCallback((next: LanguagePreference) => {
    setState({ preference: next, language: resolveLanguage(next, browserLocales()) });
    try {
      persistLanguagePreference(window.localStorage, next);
    } catch {
      // localStorage can be unavailable; the in-memory preference still applies.
    }
  }, []);

  useEffect(() => {
    document.documentElement.lang = documentLanguage(language);
  }, [language]);

  const t = useCallback<Translate>(
    (text, vars) => {
      const template = language === 'zh' ? (zh[text] ?? text) : text;
      if (!vars) return template;
      return template.replace(/\{(\w+)\}/g, (match, name: string) =>
        Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match,
      );
    },
    [language],
  );

  const tc = useCallback<TranslateCore>(
    (message) => localizeCoreMessage(message, language as CoreLanguage),
    [language],
  );

  const value = useMemo(
    () => ({ language, preference, setLanguagePreference, t, tc }),
    [language, preference, setLanguagePreference, t, tc],
  );
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nValue {
  return useContext(I18nContext);
}
