/**
 * Browser-safe localization for core-generated, user-visible messages.
 *
 * Core data is never translated. Error strings thrown by core, operation
 * summaries built for History, import warnings, and sync result messages keep
 * their original English form in op_log, sync snapshots, exports, and tests.
 * The renderer passes those raw strings through this module with the current
 * interface language. English is always the identity. Unknown strings fall
 * back to the original text.
 *
 * Rules are anchored regular expressions with parameter-safe templates: a
 * captured value is inserted through a replacer function, so `$&`, `$1`,
 * braces, quotes, or other characters in names, block text, IDs, or values
 * are kept literally and are never re-interpreted as a template.
 */
import type {
  BlockKind,
  EntityRecord,
  OpRecord,
  PageInfo,
  PageSnapshot,
  TagSchema,
} from './types.js';
import { parseAttachment } from './attachments.js';

export type CoreLanguage = 'en' | 'zh';

type RuleRenderer = string | ((match: RegExpExecArray) => string);
type CoreRule = readonly [RegExp, RuleRenderer];

const TEMPLATE_VAR = /\{(\d+)\}/g;

function fillTemplate(template: string, args: RegExpExecArray): string {
  return template.replace(TEMPLATE_VAR, (whole, index: string) => {
    const value = args[Number(index)];
    return value === undefined ? whole : value;
  });
}

/** Same truncation as the summary builder: keep the first max-1 chars and an ellipsis. */
function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readTagChange(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (isObjectRecord(value) && typeof value.tag === 'string') return value.tag;
  return null;
}

const BLOCK_KIND_ZH: Record<string, string> = {
  paragraph: '段落',
  heading: '标题',
  bullet: '项目符号',
  task: '任务',
  query: '查询',
  attachment: '附件',
  code: '代码块',
  quote: '引用',
  divider: '分隔线',
  page: '页面',
  block: '块',
};

function blockKindZh(kind: string | undefined): string {
  if (!kind) return '块';
  return BLOCK_KIND_ZH[kind] ?? kind;
}

function formatValueZh(value: unknown): string {
  if (typeof value === 'string') return `"${clip(value, 40)}"`;
  if (value === null || value === undefined) return '空';
  return String(value);
}

function actorEnglish(op: Pick<OpRecord, 'actorKind' | 'actorName'>): string {
  return op.actorKind === 'human' ? 'You' : `Agent ${op.actorName}`;
}

function actorZh(op: Pick<OpRecord, 'actorKind' | 'actorName'>): string {
  return op.actorKind === 'human' ? '你' : `代理 ${op.actorName}`;
}

/** Slice the truncated current-block text out of an English summary. */
function currentTextFromSummary(op: OpRecord, verb: 'untagged' | 'tagged', suffix: string): string | null {
  const prefix = `${actorEnglish(op)} ${verb} "`;
  if (!op.summary.startsWith(prefix) || !op.summary.endsWith(suffix)) return null;
  // An empty string is valid here: a deleted block's current text is read as
  // empty by describeBasicOp and renders as `""` in the English summary.
  return op.summary.slice(prefix.length, op.summary.length - suffix.length);
}

function currentTextFromMovedSummary(op: OpRecord): string | null {
  const prefix = `${actorEnglish(op)} moved "`;
  if (!op.summary.startsWith(prefix) || !op.summary.endsWith('"')) return null;
  return op.summary.slice(prefix.length, -1);
}

/** Resolved notebook names supplied by the renderer when rendering History. */
export interface OpSummaryContext {
  tags?: readonly Pick<TagSchema, 'name' | 'fields'>[];
  entities?: readonly Pick<EntityRecord, 'id' | 'tag' | 'name'>[];
  pages?: readonly Pick<PageInfo, 'id' | 'title'>[];
  /** Every op visible to History, plus any referenced original row. */
  ops?: readonly OpRecord[];
}

function baseSummaryZh(op: OpRecord, context: OpSummaryContext): string | null {
  const actor = actorZh(op);
  switch (op.action) {
    case 'update_field': {
      const entity = context.entities?.find((candidate) => candidate.id === op.targetId);
      const tagName = entity?.tag ?? '';
      const fieldDef = context.tags
        ?.find((tag) => tag.name === tagName)
        ?.fields.find((field) => field.key === op.field);
      const fieldLabel = fieldDef?.label ?? op.field ?? '字段';
      const subject = entity ? `#${entity.tag} "${clip(entity.name, 36)}"` : op.targetId;
      return `${actor}将 ${subject} 的 ${fieldLabel} 从 ${formatValueZh(op.oldValue)} 改为 ${formatValueZh(op.newValue)}`;
    }
    case 'create_entity': {
      const snap = (op.newValue ?? op.oldValue) as { tag?: string; text?: string } | null;
      const tag = snap?.tag ?? '实体';
      return `${actor}创建了 #${tag} “${clip(String(snap?.text ?? op.targetId), 40)}”`;
    }
    case 'create_block': {
      const snap = op.newValue as { kind?: string; text?: string } | null;
      const label = snap?.text ? `“${clip(snap.text, 40)}”` : op.targetId;
      return `${actor}添加了${blockKindZh(snap?.kind)} ${label}`;
    }
    case 'update_block': {
      if (op.field === 'tag') {
        const before = readTagChange(op.oldValue);
        const after = readTagChange(op.newValue);
        if (before && after) return `${actor}将 ${op.targetId} 从 #${before} 改为 #${after}`;
        if (before) {
          const text = currentTextFromSummary(op, 'untagged', `" from #${before}`);
          if (text === null) return null;
          return `${actor}取消了 “${text}” 的 #${before} 标签`;
        }
        if (after) {
          const text = currentTextFromSummary(op, 'tagged', `" as #${after}`);
          if (text === null) return null;
          return `${actor}将 “${text}” 标记为 #${after}`;
        }
        return `${actor}更新了块 ${op.targetId}`;
      }
      if (op.field === 'kind') {
        return `${actor}将块类型从 ${blockKindZh(String(op.oldValue))} 改为 ${blockKindZh(String(op.newValue))}`;
      }
      if (op.field === 'text') {
        const beforeSpec = parseAttachment(String(op.oldValue ?? ''));
        const afterSpec = parseAttachment(String(op.newValue ?? ''));
        if (beforeSpec || afterSpec) {
          const fileName = (afterSpec ?? beforeSpec)?.fileName ?? '';
          if (beforeSpec?.version === 1 && afterSpec?.version === 2) {
            return `${actor}将附件 “${fileName}” 移入数据块存储`;
          }
          return `${actor}更新了附件 “${fileName}”`;
        }
        return `${actor}将 “${clip(String(op.oldValue ?? ''), 32)}” 改为 “${clip(String(op.newValue ?? ''), 32)}”`;
      }
      return `${actor}更新了块 ${op.targetId}`;
    }
    case 'delete_block': {
      const snap = op.oldValue as { tag?: string; text?: string; blocks?: unknown[] } | null;
      const descendants = snap?.blocks?.length ?? 0;
      const tail = descendants > 0 ? `及 ${descendants} 个后代块` : '';
      const name = `“${clip(String(snap?.text ?? op.targetId), 40)}”`;
      return snap?.tag ? `${actor}删除了 #${snap.tag} ${name}${tail}` : `${actor}删除了块 ${name}${tail}`;
    }
    case 'move_block': {
      const text = currentTextFromMovedSummary(op);
      if (text === null) return null;
      return `${actor}移动了 “${text}”`;
    }
    case 'create_page': {
      const snap = (op.newValue ?? op.oldValue) as PageSnapshot | null;
      return `${actor}创建了页面 “${clip(String(snap?.page?.text ?? op.targetId), 40)}”`;
    }
    case 'rename_page':
      return `${actor}将页面 “${clip(String(op.oldValue ?? ''), 32)}” 重命名为 “${clip(String(op.newValue ?? ''), 32)}”`;
    case 'delete_page': {
      const snap = op.oldValue as PageSnapshot | null;
      return `${actor}删除了页面 “${clip(String(snap?.page?.text ?? op.targetId), 40)}”（${snap?.blocks?.length ?? 0} 个块）`;
    }
    case 'restore_trash_page': {
      const entry = op.oldValue as { title?: string } | null;
      return `${actor}从回收站恢复了页面 “${clip(String(entry?.title ?? op.targetId), 40)}”`;
    }
    case 'purge_trash_page': {
      const entry = op.oldValue as { title?: string } | null;
      return `${actor}从回收站永久删除了页面 “${clip(String(entry?.title ?? op.targetId), 40)}”`;
    }
    case 'move_page': {
      const page = context.pages?.find((candidate) => candidate.id === op.targetId);
      const title = clip(page?.title ?? op.targetId, 40);
      const move = op.newValue as { direction?: string; parentId?: string | null } | null;
      if (move?.direction) {
        const direction = move.direction === 'up' ? '上移' : move.direction === 'down' ? '下移' : move.direction;
        return `${actor}将页面 “${title}” ${direction}`;
      }
      if (!move?.parentId) return `${actor}将页面 “${title}” 移到顶层`;
      const parent = context.pages?.find((candidate) => candidate.id === move.parentId);
      return `${actor}将页面 “${title}” 移到 “${clip(parent?.title ?? move.parentId, 40)}” 之下`;
    }
    case 'update_tag_schema': {
      const before = op.oldValue as { fields?: unknown[] } | null;
      const after = op.newValue as { fields?: unknown[] } | null;
      return `${actor}更新了 #${op.targetId} 的字段（${before?.fields?.length ?? 0} 到 ${after?.fields?.length ?? 0} 个字段）`;
    }
    case 'rename_tag': {
      const before = op.oldValue as { name?: string } | null;
      const after = op.newValue as { name?: string } | null;
      return `${actor}将标签 #${before?.name ?? op.targetId} 重命名为 #${after?.name ?? op.targetId}`;
    }
    case 'delete_tag': {
      const snapshot = op.oldValue as { tag?: { name?: string }; blocks?: unknown[]; entities?: unknown[] } | null;
      const blockCount = snapshot?.blocks?.length ?? 0;
      const entityCount = snapshot?.entities?.length ?? 0;
      return `${actor}删除了标签 #${snapshot?.tag?.name ?? op.targetId}，包含 ${blockCount} 个块和 ${entityCount} 个实体`;
    }
    case 'update_tag_meta': {
      const before = op.oldValue as { icon?: string; color?: string } | null;
      const after = op.newValue as { icon?: string; color?: string } | null;
      const changes: string[] = [];
      if (before?.icon !== after?.icon) changes.push(`图标从 ${before?.icon ?? '?'} 改为 ${after?.icon ?? '?'}`);
      if (before?.color !== after?.color) changes.push(`颜色从 ${before?.color ?? '?'} 改为 ${after?.color ?? '?'}`);
      return `${actor}更改了 #${op.targetId} 的${changes.length > 0 ? changes.join('，') : '外观'}`;
    }
    case 'bulk_update_field': {
      const payload = (op.newValue ?? op.oldValue) as {
        tag?: string;
        fieldKey?: string;
        entityIds?: string[];
        values?: Record<string, unknown>;
      } | null;
      const ids = payload?.entityIds ?? [];
      const def = payload?.tag
        ? context.tags?.find((tag) => tag.name === payload.tag)?.fields.find((field) => field.key === payload.fieldKey)
        : undefined;
      const label = def?.label ?? payload?.fieldKey ?? op.field ?? '字段';
      const shown = payload && ids.length > 0 ? payload.values?.[ids[0]] : undefined;
      return `${actor}将 ${ids.length} 个实体的 ${label} 设为 ${formatValueZh(shown)}`;
    }
    case 'bulk_set_tag': {
      const payload = op.newValue as { newTag?: string | null; changes?: unknown[] } | null;
      const count = payload?.changes?.length ?? 0;
      if (payload?.newTag) return `${actor}将 ${count} 个实体的标签设为 #${payload.newTag}`;
      return `${actor}移除了 ${count} 个实体的标签`;
    }
    case 'bulk_delete_entities': {
      const snapshot = op.oldValue as { entities?: unknown[]; blocks?: unknown[] } | null;
      return `${actor}删除了 ${snapshot?.entities?.length ?? 0} 个实体和 ${snapshot?.blocks?.length ?? 0} 个块`;
    }
    case 'add_comment': {
      const comment = (op.newValue ?? op.oldValue) as { body?: string } | null;
      const page = context.pages?.find((candidate) => candidate.id === op.targetId);
      return `${actor}评论了页面 “${clip(page?.title ?? op.targetId, 40)}”：“${clip(String(comment?.body ?? ''), 40)}”`;
    }
    case 'restore_version': {
      const restored = op.newValue as { versionName?: string } | null;
      return `${actor}恢复了版本 “${clip(String(restored?.versionName ?? op.targetId), 60)}”`;
    }
    case 'create_saved_view': {
      const view = (op.newValue ?? op.oldValue) as { name?: string; tag?: string } | null;
      const tag = view?.tag ? ` #${view.tag} 的` : '';
      return `${actor}创建了${tag}已保存视图 “${clip(String(view?.name ?? op.targetId), 60)}”`;
    }
    case 'delete_saved_view': {
      const view = (op.oldValue ?? op.newValue) as { name?: string; tag?: string } | null;
      const tag = view?.tag ? ` #${view.tag} 的` : '';
      return `${actor}删除了${tag}已保存视图 “${clip(String(view?.name ?? op.targetId), 60)}”`;
    }
    default:
      return `${actor}更改了 ${op.targetId}`;
  }
}

/**
 * Localize a list of op summaries for History. English summaries are returned
 * exactly as core produced them. Chinese summaries rebuild the wording from the
 * structured op payload and the supplied tag/entity/page lookups; an op that
 * cannot be rebuilt safely keeps its original English summary.
 */
export function localizeOpSummaries(
  ops: readonly OpRecord[],
  language: CoreLanguage,
  context: OpSummaryContext = {},
): Map<number, string> {
  const result = new Map<number, string>();
  if (language === 'en') {
    for (const op of ops) result.set(op.id, op.summary);
    return result;
  }
  const lookup = new Map<number, OpRecord>();
  for (const op of context.ops ?? []) lookup.set(op.id, op);
  for (const op of ops) lookup.set(op.id, op);
  const baseCache = new Map<number, string>();
  const finalCache = new Map<number, string>();
  const baseFor = (op: OpRecord): string => {
    const cached = baseCache.get(op.id);
    if (cached !== undefined) return cached;
    const rendered = baseSummaryZh(op, context) ?? op.summary;
    baseCache.set(op.id, rendered);
    return rendered;
  };
  const finalFor = (op: OpRecord): string => {
    const cached = finalCache.get(op.id);
    if (cached !== undefined) return cached;
    let rendered: string;
    if (op.revertOf !== null) {
      const original = lookup.get(op.revertOf);
      rendered =
        original && original.revertOf === null
          ? `撤销 #${op.revertOf}：${baseFor(original)}`
          : `撤销 #${op.revertOf}`;
    } else if (op.redoOf !== null) {
      rendered = `重做 #${op.redoOf}：${baseFor(op)}`;
    } else {
      rendered = baseFor(op);
    }
    finalCache.set(op.id, rendered);
    return rendered;
  };
  for (const op of ops) result.set(op.id, finalFor(op));
  return result;
}

/** Localize one op summary (including its undo/redo prefix when present). */
export function localizeOpSummary(op: OpRecord, language: CoreLanguage, context: OpSummaryContext = {}): string {
  if (language === 'en') return op.summary;
  const lookup = new Map<number, OpRecord>();
  for (const candidate of context.ops ?? []) lookup.set(candidate.id, candidate);
  lookup.set(op.id, op);
  const base = baseSummaryZh(op, context) ?? op.summary;
  if (op.revertOf !== null) {
    const original = lookup.get(op.revertOf);
    return original && original.revertOf === null
      ? `撤销 #${op.revertOf}：${baseSummaryZh(original, context) ?? original.summary}`
      : `撤销 #${op.revertOf}`;
  }
  if (op.redoOf !== null) return `重做 #${op.redoOf}：${base}`;
  return base;
}

/* -------------------------------------------------------------------------- */
/* Error and status message rules                                              */
/* -------------------------------------------------------------------------- */

const errorRules: readonly CoreRule[] = [
  // Import cell messages (specific forms with the original value first).
  [/^Field "([\s\S]+?)" is computed and read-only\.?$/, '字段“{1}”为计算字段，只读。'],
  [/^Field "([\s\S]+?)" expects a finite number \(got "([\s\S]*)"\)$/, '字段“{1}”需要有限数字（实际为“{2}”）'],
  [/^Field "([\s\S]+?)" expects an integer rating from 0 to 5 \(got "([\s\S]*)"\)$/, '字段“{1}”需要 0 到 5 的整数评分（实际为“{2}”）'],
  [/^Field "([\s\S]+?)" expects true, false, 1, 0, yes, or no \(got "([\s\S]*)"\)$/, '字段“{1}”需要 true、false、1、0、yes 或 no（实际为“{2}”）'],
  [/^Field "([\s\S]+?)" expects one of: ([\s\S]+) \(got "([\s\S]*)"\)$/, '字段“{1}”必须是以下选项之一：{2}（实际为“{3}”）'],
  [/^Field "([\s\S]+?)" expects a real date in YYYY-MM-DD format \(got "([\s\S]*)"\)$/, '字段“{1}”需要 YYYY-MM-DD 格式的真实日期（实际为“{2}”）'],
  [/^Field "([\s\S]+?)" cannot be imported\.$/, '字段“{1}”无法导入。'],

  // Relation targets and import relation reasons.
  [/^matches (\d+) #([\s\S]+?) entities by the name "([\s\S]*)"$/, '按名称“{3}”匹配到 {1} 个 #{2} 实体'],
  [/^could not resolve "([\s\S]*)" to a #([\s\S]+?) entity$/, '无法将“{1}”解析为 #{2} 实体'],
  [/^Field "([\s\S]+?)" points to a missing entity: ([\s\S]+)$/, '字段“{1}”指向不存在的实体：{2}'],
  [/^Field "([\s\S]+?)" must point to a #([\s\S]+?) entity; ([\s\S]+) is #([\s\S]+)$/, '字段“{1}”必须指向 #{2} 实体；{3} 是 #{4}'],

  // Line/Row-prefixed import warnings and errors. Specific messages first.
  [/^Line (\d+): Inline query summaries are imported as a plain quote\.$/, '第 {1} 行：内联查询摘要会作为普通引用导入。'],
  [/^Line (\d+): Attachments are not imported; this line was imported as a plain paragraph\.$/, '第 {1} 行：附件不会被导入；此行已作为普通段落导入。'],
  [/^Line (\d+): Malformed entity field "([\s\S]*)" was ignored\.$/, '第 {1} 行：格式错误的实体字段“{2}”已忽略。'],
  [/^Line (\d+): Field "([\s\S]+?)" does not exist on #([\s\S]+?) and was ignored\.$/, '第 {1} 行：#{3} 没有字段“{2}”，已忽略。'],
  [/^Line (\d+): Field "([\s\S]+?)" appeared more than once; the later value was ignored\.$/, '第 {1} 行：字段“{2}”出现多次；后面的值已忽略。'],
  [/^Line (\d+): Field "([\s\S]+?)" is computed and read-only and was ignored\.$/, '第 {1} 行：字段“{2}”为计算字段且只读，已忽略。'],
  [/^Line (\d+): Unknown tag #([\s\S]+?) was ignored\.$/, '第 {1} 行：未知标签 #{2} 已忽略。'],
  [/^Line (\d+): Field "([\s\S]+?)" ([\s\S]+); the value was ignored\.$/, (match) => `第 ${match[1]} 行：字段“${match[2]}”${localizeCoreMessage(match[3], 'zh')}；该值已忽略。`],
  [/^Line (\d+): ([\s\S]+); the default was kept\.$/, (match) => `第 ${match[1]} 行：${localizeCoreMessage(match[2], 'zh')}；已保留默认值。`],
  [/^Row (\d+): Field "([\s\S]+?)" ([\s\S]+); the cell was left blank\.$/, (match) => `第 ${match[1]} 行：字段“${match[2]}”${localizeCoreMessage(match[3], 'zh')}；该单元格留空。`],

  // CSV and Markdown import warnings / skipped messages.
  [/^No header row found\.$/, '未找到标题行。'],
  [/^No Name or Title column was found; the first column was used as the entity name\.$/, '未找到 Name 或 Title 列；已使用第一列作为实体名称。'],
  [/^Column "([\s\S]+?)" does not match a field in #([\s\S]+?) and was ignored\.$/, '列“{1}”与 #{2} 中的字段不匹配，已忽略。'],
  [/^Column "([\s\S]+?)" maps to computed field "([\s\S]+?)" and was ignored\.$/, '列“{1}”映射到计算字段“{2}”，已忽略。'],
  [/^Column "([\s\S]+?)" maps to field "([\s\S]+?)", which was already mapped; the duplicate column was ignored\.$/, '列“{1}”映射到字段“{2}”，该字段已映射；重复的列已忽略。'],
  [/^Column "([\s\S]+?)" was ignored: an imported tag can have at most 40 fields\.$/, '列“{1}”已忽略：导入的标签最多有 40 个字段。'],
  [/^Tag #([\s\S]+?) did not exist; it was created with (\d+) text fields\. Typed preservation needs an existing tag schema\.$/, '标签 #{1} 不存在；已用 {2} 个文本字段创建。要保留类型化值，需要已有标签结构。'],
  [/^Tag #([\s\S]+?) has more than 40 imported fields; extra fields were ignored\.$/, '标签 #{1} 的导入字段超过 40 个；多出的字段已忽略。'],
  [/^CSV import handles at most (\d+) data rows; this row and later rows were not imported\.$/, 'CSV 导入最多处理 {1} 行数据；此行及之后的行未被导入。'],
  [/^CSV import stopped after (\d+) data rows\.$/, 'CSV 导入在 {1} 行数据后停止。'],
  [/^Row (\d+): (\d+) extra cell\(s\) beyond the header were ignored\.$/, '第 {1} 行：超出标题的 {2} 个单元格已忽略。'],
  [/^Page heading is missing a title\.$/, '页面标题缺失。'],
  [/^Unclosed code fence\.$/, '代码围栏未关闭。'],
  [/^Heading is missing text\.$/, '标题缺少文字。'],
  [/^Malformed entity fields: expected a tag and a closing "\]" after "\["; the block was imported as text\.$/, '实体字段格式错误：在 "[" 之后需要一个标签和闭合的 "]"; 该块已作为文本导入。'],
  [/^Missing name or title\.$/, '缺少名称或标题。'],
  [/^Markdown is empty\.$/, 'Markdown 为空。'],

  // Schema and field validation.
  [/^Tag name is required$/, '标签名称不能为空'],
  [/^Invalid tag name: ([\s\S]*)$/, '无效的标签名称：{1}'],
  [/^Tag not found: #([\s\S]+)$/, '未找到标签：#{1}'],
  [/^A tag named #([\s\S]+) already exists$/, '名为 #{1} 的标签已存在'],
  [/^Invalid tag icon: ([\s\S]+)$/, '无效的标签图标：{1}'],
  [/^Invalid tag color: ([\s\S]+)$/, '无效的标签颜色：{1}'],
  [/^Invalid tag schema change$/, '无效的标签结构更改'],
  [/^Invalid tag rename$/, '无效的标签重命名'],
  [/^Invalid deleted tag snapshot$/, '无效的已删除标签快照'],
  [/^Invalid tag appearance$/, '无效的标签外观'],
  [/^Field "([\s\S]+?)" expects text$/, '字段“{1}”需要文本'],
  [/^Field "([\s\S]+?)" expects a number$/, '字段“{1}”需要数字'],
  [/^Field "([\s\S]+?)" expects an integer rating from 0 to 5$/, '字段“{1}”需要 0 到 5 的整数评分'],
  [/^Field "([\s\S]+?)" expects true or false$/, '字段“{1}”需要 true 或 false'],
  [/^Field "([\s\S]+?)" expects one of: ([\s\S]+)$/, '字段“{1}”必须是以下选项之一：{2}'],
  [/^Field "([\s\S]+?)" expects a real date in YYYY-MM-DD format or empty text$/, '字段“{1}”需要 YYYY-MM-DD 格式的真实日期，或留空'],
  [/^Field "([\s\S]+?)" expects an entity id or empty text$/, '字段“{1}”需要实体 ID 或留空'],
  [/^Unknown field type for "([\s\S]+?)"$/, '字段“{1}”的类型未知'],
  [/^Fields must be an object$/, '字段必须是对象'],
  [/^Fields must be an array$/, '字段必须是数组'],
  [/^Field "([\s\S]+?)" must be a primitive value$/, '字段“{1}”必须是原始值'],
  [/^Unknown field "([\s\S]+?)" for tag #([\s\S]+)$/, '标签 #{2} 没有字段“{1}”'],
  [/^A tag can have at most 40 fields$/, '一个标签最多有 40 个字段'],
  [/^Field (\d+) must be an object$/, '字段 {1} 必须是对象'],
  [/^Field (\d+) needs a label$/, '字段 {1} 需要一个标签'],
  [/^Field label is too long: ([\s\S]*)$/, '字段标签过长：{1}'],
  [/^Field key "([\s\S]+?)" must start with a letter and use letters, digits, or underscores$/, '字段键“{1}”必须以字母开头，并且只能包含字母、数字或下划线'],
  [/^Duplicate field key: ([\s\S]+)$/, '字段键重复：{1}'],
  [/^Field "([\s\S]+?)" has an invalid type$/, '字段“{1}”的类型无效'],
  [/^Formula field "([\s\S]+?)" cannot also set rollup$/, '公式字段“{1}”不能再设置 rollup'],
  [/^Field "([\s\S]+?)" cannot set targetTag, options, or default on a formula field$/, '公式字段“{1}”不能设置 targetTag、options 或 default'],
  [/^Formula field "([\s\S]+?)" needs an expression$/, '公式字段“{1}”需要一个表达式'],
  [/^Formula field "([\s\S]+?)" has invalid syntax: ([\s\S]+)$/, (match) => `公式字段“${match[1]}”的语法无效：${localizeCoreMessage(match[2], 'zh')}`],
  [/^Rollup field "([\s\S]+?)" cannot also set formula$/, '汇总字段“{1}”不能再设置 formula'],
  [/^Field "([\s\S]+?)" cannot set targetTag, options, or default on a rollup field$/, '汇总字段“{1}”不能设置 targetTag、options 或 default'],
  [/^Rollup field "([\s\S]+?)" needs a relation field and a target field$/, '汇总字段“{1}”需要一个关联字段和一个目标字段'],
  [/^Rollup field "([\s\S]+?)" needs a relation field$/, '汇总字段“{1}”需要一个关联字段'],
  [/^Rollup field "([\s\S]+?)" needs a target field$/, '汇总字段“{1}”需要一个目标字段'],
  [/^Rollup field "([\s\S]+?)" has an invalid aggregate$/, '汇总字段“{1}”的聚合方式无效'],
  [/^Choice field "([\s\S]+?)" needs at least one option$/, '选择字段“{1}”至少需要一个选项'],
  [/^Choice field "([\s\S]+?)" has too many options$/, '选择字段“{1}”的选项过多'],
  [/^Relation field "([\s\S]+?)" needs a target tag$/, '关联字段“{1}”需要一个目标标签'],
  [/^Field "([\s\S]+?)" can only set formula on a formula field$/, '字段“{1}”只能在公式字段上设置 formula'],
  [/^Field "([\s\S]+?)" can only set rollup on a rollup field$/, '字段“{1}”只能在汇总字段上设置 rollup'],
  [/^Field "([\s\S]+?)" can only set targetTag on a relation field$/, '字段“{1}”只能在关联字段上设置 targetTag'],

  // Formula parser.
  [/^Unexpected token after the expression$/, '表达式后有多余的标记'],
  [/^Unexpected end of formula$/, '公式意外结束'],
  [/^Missing closing parenthesis$/, '缺少右括号'],
  [/^Unexpected operator$/, '意外的运算符'],
  [/^Unexpected token$/, '意外的标记'],
  [/^Formula is required$/, '公式不能为空'],
  [/^Invalid formula$/, '无效的公式'],

  // Mentions.
  [/^Unknown mention kind: ([\s\S]+)$/, '未知的提及类型：{1}'],
  [/^Mention id must be non-empty and contain no whitespace or "\]"$/, '提及 ID 不能为空，且不能包含空白或 "]"'],

  // Pages and blocks.
  [/^Page not found: ([\s\S]+)$/, '未找到页面：{1}'],
  [/^Parent page not found: ([\s\S]+)$/, '未找到父页面：{1}'],
  [/^Parent is not a page: ([\s\S]+)$/, '父级不是页面：{1}'],
  [/^Cannot delete a page while it has child pages\. Move or delete the child pages first\.$/, '页面还有子页面，无法删除。请先移动或删除子页面。'],
  [/^Page title is too long \(max 200 characters\)$/, '页面标题过长（最多 200 个字符）'],
  [/^Page title is required$/, '页面标题不能为空'],
  [/^A page cannot be its own parent$/, '页面不能作为自己的父页面'],
  [/^Cannot move a page under its descendant: ([\s\S]+)$/, '不能将页面移到其子页面之下：{1}'],
  [/^Invalid page move direction: ([\s\S]+)$/, '无效的页面移动方向：{1}'],
  [/^Cannot delete the last page$/, '不能删除最后一个页面'],
  [/^Invalid page move$/, '无效的页面移动'],
  [/^Cannot undo creating this page while it has blocks added later\. Undo the changes that added them first\.$/, '此页面之后又添加了块，无法撤销创建。请先撤销添加这些块的更改。'],
  [/^Cannot undo creating this block while it has child blocks\. Undo the changes that added its children first\.$/, '此块之后又添加了子块，无法撤销创建。请先撤销添加子块的更改。'],
  [/^Could not resolve the selected blocks$/, '无法解析所选块'],
  [/^Blocks must be an array$/, '块必须是数组'],
  [/^Block at index (\d+) has no id$/, '索引 {1} 处的块没有 ID'],
  [/^Duplicate block id: ([\s\S]+)$/, '块 ID 重复：{1}'],
  [/^Invalid block kind: ([\s\S]+)$/, '无效的块类型：{1}'],
  [/^Block ([\s\S]+?) belongs to another page$/, '块 {1} 属于另一个页面'],
  [/^Query block ([\s\S]+?) cannot have a tag$/, '查询块 {1} 不能带标签'],
  [/^Invalid inline query in block ([\s\S]+)$/, '块 {1} 中的内联查询无效'],
  [/^Attachment block ([\s\S]+?) cannot have a tag$/, '附件块 {1} 不能带标签'],
  [/^Invalid attachment in block ([\s\S]+)$/, '块 {1} 中的附件无效'],
  [/^Attachment blob not found: ([\s\S]+)$/, '未找到附件数据块：{1}'],
  [/^Attachment blob is damaged: ([\s\S]+)$/, '附件数据块已损坏：{1}'],
  [/^Attachment blob not found or damaged: ([\s\S]+)$/, '附件数据块缺失或已损坏：{1}'],
  [/^Attachment file name must be 1 to 200 characters\.$/, '附件文件名长度必须为 1 到 200 个字符。'],
  [/^File is too large\. The attachment limit is (\d+) MB\.$/, '文件过大。附件上限为 {1} MB。'],
  [/^File changed while it was being imported\.$/, '导入过程中文件已发生变化。'],
  [/^Invalid attachment file path\.$/, '无效的附件文件路径。'],
  [/^Invalid attachment blob snapshot\.$/, '无效的附件数据块快照。'],
  [/^Attachment blob checksum mismatch\.$/, '附件数据块校验和不匹配。'],
  [/^(Code|Quote) block ([\s\S]+?) cannot have a tag$/, (match) => `${match[1] === 'Code' ? '代码块' : '引用块'} ${match[2]} 不能带标签`],
  [/^Divider block ([\s\S]+?) cannot have a tag$/, '分隔线块 {1} 不能带标签'],
  [/^Divider block ([\s\S]+?) must be empty$/, '分隔线块 {1} 必须为空'],
  [/^Block not found: ([\s\S]+)$/, '未找到块：{1}'],
  [/^Block ([\s\S]+?) cannot have a tag$/, '块 {1} 不能带标签'],
  [/^Unsupported block field: ([\s\S]+)$/, '不支持的块字段：{1}'],

  // Entities, bulk edits, comments.
  [/^Entity not found: ([\s\S]+)$/, '未找到实体：{1}'],
  [/^Entity text is required$/, '实体文本不能为空'],
  [/^Notebook has no pages$/, '笔记本中没有页面'],
  [/^Select at least one entity$/, '请至少选择一个实体'],
  [/^Bulk field edits need entities that share one tag$/, '批量编辑字段要求实体共享同一个标签'],
  [/^Invalid bulk field change$/, '无效的批量字段更改'],
  [/^Invalid bulk tag change$/, '无效的批量标签更改'],
  [/^Invalid bulk delete snapshot$/, '无效的批量删除快照'],
  [/^Comment body is required$/, '评论内容不能为空'],
  [/^Comment body is too long \(max (\d+) characters\)$/, '评论内容过长（最多 {1} 个字符）'],
  [/^Comment author is too long \(max (\d+) characters\)$/, '评论作者过长（最多 {1} 个字符）'],
  [/^Invalid comment change$/, '无效的评论更改'],
  [/^Invalid comment\.?$/, '无效的评论。'],

  // Connections.
  [/^Connection "([\s\S]+?)" is not registered in this notebook\. Add it in Endpaper under Connections first\.$/, '连接“{1}”未在本笔记本中注册。请先在 Endpaper 的“连接”中添加它。'],
  [/^Connection name is required$/, '连接名称不能为空'],
  [/^Connection name is too long \(max 64 characters\)$/, '连接名称过长（最多 64 个字符）'],
  [/^Invalid connection policy: ([\s\S]+)$/, '无效的连接策略：{1}'],
  [/^Connection "([\s\S]+?)" already exists$/, '连接“{1}”已存在'],
  [/^That token is already assigned to another connection\. Generate a different token\.$/, '该令牌已分配给另一个连接。请生成其他令牌。'],
  [/^Could not generate a unique connection token\. Try again\.$/, '无法生成唯一的连接令牌。请重试。'],
  [/^Connection token must be (\d+) to (\d+) visible characters without whitespace\.$/, '连接令牌必须为 {1} 到 {2} 个可见字符，且不含空白。'],

  // Change log.
  [/^Change not found: #([\s\S]+)$/, '未找到更改：#{1}'],
  [/^Change #([\s\S]+?) is ([\s\S]+), not pending$/, '更改 #{1} 状态为 {2}，不是待处理'],
  [/^An undo change cannot itself be undone$/, '撤销更改不能再次被撤销'],
  [/^Change #([\s\S]+?) is ([\s\S]+); only applied changes can be undone$/, '更改 #{1} 状态为 {2}；只有已生效的更改可以撤销'],
  [/^Change #([\s\S]+?) is not an undo change; only an applied undo change can be redone$/, '更改 #{1} 不是撤销更改；只有已生效的撤销更改可以重做'],
  [/^Undo change #([\s\S]+?) is ([\s\S]+); only an applied undo change can be redone$/, '撤销更改 #{1} 状态为 {2}；只有已生效的撤销更改可以重做'],
  [/^Undo change #([\s\S]+?) is stale: change #([\s\S]+?) was applied after it\. Undo or redo in order\.$/, '撤销更改 #{1} 已过期：之后应用了更改 #{2}。请按顺序撤销或重做。'],
  [/^Undo change #([\s\S]+?) is stale: its original change is no longer reverted by it$/, '撤销更改 #{1} 已过期：它不再还原对应的原始更改'],
  [/^Undo change #([\s\S]+?) has already been redone as #([\s\S]+)$/, '撤销更改 #{1} 已被重做为 #{2}'],
  [/^Unsupported op action: ([\s\S]+)$/, '不支持的操作动作：{1}'],

  // Versions, trash, snapshots.
  [/^Trash entry not found: ([\s\S]+)$/, '未找到回收站条目：{1}'],
  [/^Invalid trash entry\.$/, '回收站条目无效。'],
  [/^Cannot restore page because its id is already in use: ([\s\S]+)$/, '无法恢复页面，因为其 ID 已被使用：{1}'],
  [/^Version name is required$/, '版本名称不能为空'],
  [/^Version name is too long \(max (\d+) characters\)$/, '版本名称过长（最多 {1} 个字符）'],
  [/^A version named "([\s\S]+)" already exists$/, '名为“{1}”的版本已存在'],
  [/^Version not found: ([\s\S]+)$/, '未找到版本：{1}'],
  [/^Invalid version restore$/, '无效的版本恢复'],
  [/^Invalid version snapshot$/, '无效的版本快照'],
  [/^Invalid tag in version snapshot$/, '版本快照中的标签无效'],
  [/^Invalid page in version snapshot$/, '版本快照中的页面无效'],
  [/^Version snapshot contains a block cycle\.$/, '版本快照包含块循环。'],
  [/^Version snapshot has a block with a missing parent\.$/, '版本快照中有块的父级缺失。'],
  [/^Invalid block in version snapshot$/, '版本快照中的块无效'],
  [/^Invalid entity in version snapshot$/, '版本快照中的实体无效'],
  [/^Invalid comment in version snapshot$/, '版本快照中的评论无效'],
  [/^Invalid sync snapshot\.$/, '同步快照无效。'],
  [/^Unsupported sync snapshot format\.$/, '不支持的同步快照格式。'],
  [/^Sync snapshot belongs to a different notebook id\.$/, '同步快照属于另一个笔记本 ID。'],
  [/^Sync snapshot is incomplete\.$/, '同步快照不完整。'],
  [/^Invalid tag in sync snapshot\.$/, '同步快照中的标签无效。'],
  [/^Invalid page in sync snapshot\.$/, '同步快照中的页面无效。'],
  [/^Sync snapshot contains a block cycle\.$/, '同步快照包含块循环。'],
  [/^Sync snapshot has a block with a missing parent\.$/, '同步快照中有块的父级缺失。'],
  [/^Invalid block in sync snapshot\.$/, '同步快照中的块无效。'],
  [/^Invalid entity in sync snapshot\.$/, '同步快照中的实体无效。'],
  [/^Invalid comment in sync snapshot\.$/, '同步快照中的评论无效。'],
  [/^Invalid trash entry in sync snapshot\.$/, '同步快照中的回收站条目无效。'],
  [/^Duplicate trash entry in sync snapshot: ([\s\S]+)$/, '同步快照中的回收站条目重复：{1}'],
  [/^Invalid saved view\.$/, '无效的已保存视图。'],
  [/^Saved view tag is required$/, '已保存视图需要标签'],
  [/^Saved view name is required$/, '已保存视图名称不能为空'],
  [/^Saved view name is too long \(max (\d+) characters\)$/, '已保存视图名称过长（最多 {1} 个字符）'],
  [/^Saved view kind must be table or board$/, '已保存视图类型必须是 table 或 board'],
  [/^Saved view filter must be a string$/, '已保存视图筛选条件必须是字符串'],
  [/^Saved view sort field is required$/, '已保存视图需要排序字段'],
  [/^Saved view sort direction must be asc or desc$/, '已保存视图排序方向必须是 asc 或 desc'],
  [/^Saved view columns must be an array of non-empty strings$/, '已保存视图的列必须是包含非空字符串的数组'],
  [/^Saved views must be an array\.$/, '已保存视图必须是一个数组。'],
  [/^Saved view id is required$/, '已保存视图 ID 不能为空'],
  [/^Saved view not found: ([\s\S]+)$/, '未找到已保存视图：{1}'],
  [/^Invalid saved view in version snapshot\.$/, '版本快照中的已保存视图无效。'],
  [/^Invalid saved view in sync snapshot\.$/, '同步快照中的已保存视图无效。'],

  // Sync errors and result messages.
  [/^Sync server returned an invalid encrypted snapshot\.$/, '同步服务器返回了无效的加密快照。'],
  [/^bad snapshot$/, '快照无效'],
  [/^Could not decrypt the remote snapshot\. Check the passphrase and notebook id\.$/, '无法解密远程快照。请检查口令短语和笔记本 ID。'],
  [/^Server URL is not valid\.$/, '服务器 URL 无效。'],
  [/^Server URL must start with http:\/\/ or https:\/\/$/, '服务器 URL 必须以 http:// 或 https:// 开头'],
  [/^Server URL must not include a query or fragment\.$/, '服务器 URL 不能包含查询参数或片段。'],
  [/^Notebook id must start with a letter or digit and use letters, digits, hyphens, or underscores \(max 64\)\.$/, '笔记本 ID 必须以字母或数字开头，并且只能包含字母、数字、连字符或下划线（最多 64 个字符）。'],
  [/^Passphrase must be at least 8 characters\.$/, '口令短语至少需要 8 个字符。'],
  [/^Sync server request failed: ([\s\S]+)$/, (match) => `同步服务器请求失败：${localizeCoreMessage(match[1], 'zh')}`],
  [/^The sync server has no snapshot for this notebook yet\.$/, '同步服务器还没有此笔记本的快照。'],
  [/^Sync server returned an invalid revision\.$/, '同步服务器返回了无效的修订版本。'],
  [/^Remote revision changed while pushing\. Run Sync now again\.$/, '推送时远程修订版本已更改。请再次运行“立即同步”。'],
  [/^Sync is not configured\. Set the server URL, notebook id, and passphrase first\.$/, '同步尚未配置。请先设置服务器 URL、笔记本 ID 和口令短语。'],
  [/^keep must be an integer from 1 to (\d+)\.$/, 'keep 必须是 1 到 {1} 的整数。'],
  [/^Sync server returned an invalid prune result\.$/, '同步服务器返回了无效的清理结果。'],
  [/^Sync server rejected the token \(HTTP 401\)\.$/, '同步服务器拒绝了令牌（HTTP 401）。'],
  [/^Sync server error: ([\s\S]+)$/, (match) => `同步服务器错误：${localizeCoreMessage(match[1], 'zh')}`],
  [/^Pulled revision (\d+) from the server\.$/, '已从服务器拉取修订版本 {1}。'],
  [/^Pushed local notebook as revision (\d+)\.$/, '已将本地笔记本推送为修订版本 {1}。'],
  [/^Already up to date\.$/, '已是最新版本。'],
  [/^Merged local and remote changes and pushed revision (\d+)\.$/, '已合并本地和远程更改并推送修订版本 {1}。'],
  [/^Conflict: local edits and remote revision (\d+) both exist\. Choose Push local or Pull remote\.$/, '冲突：本地编辑与远程修订版本 {1} 同时存在。请选择推送本地或拉取远程。'],
  [/^Conflict: ([\s\S]+)\. Choose a side for each conflict, or Push local or Pull remote\.$/, (match) => `冲突：${localizeCoreMessage(match[1], 'zh')}。请为每个冲突选择一方，或推送本地 / 拉取远程。`],

  // Main-process IPC validation and result messages surfaced in the renderer.
  [/^Invalid sync options\.$/, '无效的同步选项。'],
  [/^Invalid sync force option\.$/, '无效的同步强制选项。'],
  [/^Invalid sync resolutions\.$/, '无效的同步冲突解决选项。'],
  [/^Invalid sync resolution choice\.$/, '无效的同步冲突解决选择。'],
  [/^Notebook is not open yet$/, '笔记本尚未打开'],
  [/^Update service is not ready yet$/, '更新服务尚未就绪'],
  [/^Invalid page id\.$/, '无效的页面 ID。'],
  [/^Invalid version name\.$/, '无效的版本名称。'],
  [/^Invalid version id\.$/, '无效的版本 ID。'],
  [/^Invalid connection name\.$/, '无效的连接名称。'],
  [/^Invalid connection token\.$/, '无效的连接令牌。'],
  [/^Invalid sync watcher options\.$/, '无效的同步监视选项。'],
  [/^Invalid sync watcher token\.$/, '无效的同步监视令牌。'],
  [/^Invalid prune request\.$/, '无效的清理请求。'],
  [/^Invalid CSV import payload\.$/, '无效的 CSV 导入数据。'],
  [/^Invalid Markdown import payload\.$/, '无效的 Markdown 导入数据。'],
  [/^Invalid attachment\.$/, '无效的附件。'],
  [/^Invalid attachment import request\.$/, '无效的附件导入请求。'],
  [/^Invalid attachment upload\.$/, '无效的附件上传。'],
  [/^Invalid attachment upload chunk\.$/, '无效的附件上传分块。'],
  [/^Only http and https links can be opened\.$/, '只能打开 http 和 https 链接。'],

  // Shared generic UI fallback used inside composed renderer messages.
  [/^Unknown error$/, '未知错误'],
];

/**
 * Translate a core-generated English message for display. English returns the
 * input unchanged. Unknown messages pass through unchanged. A message made of
 * several core messages joined by "; " is translated part by part.
 */
export function localizeCoreMessage(message: string, language: CoreLanguage): string {
  if (language !== 'zh' || typeof message !== 'string' || message === '') return message;
  // Electron's ipcRenderer.invoke wraps a rejected main-process error as
  // "Error invoking remote method '<channel>': Error: <original message>".
  // Show the original message, localized, without that transport wrapper.
  const ipcWrapper = /^(?:Error: )?Error invoking remote method '[^']+': (?:Error: )?([\s\S]+)$/.exec(message);
  if (ipcWrapper) return localizeCoreMessage(ipcWrapper[1], language);
  for (const [pattern, renderer] of errorRules) {
    const match = pattern.exec(message);
    if (!match) continue;
    return typeof renderer === 'string' ? fillTemplate(renderer, match) : renderer(match);
  }
  if (message.includes('; ')) {
    const parts = message.split('; ');
    const translated = parts.map((part) => localizeCoreMessage(part, 'zh'));
    if (translated.some((part, index) => part !== parts[index])) return translated.join('；');
  }
  return message;
}

/** Render an unknown thrown value's message through the core catalog. */
export function localizeCoreError(error: unknown, language: CoreLanguage): string {
  const message = error instanceof Error ? error.message : String(error);
  return localizeCoreMessage(message, language);
}
