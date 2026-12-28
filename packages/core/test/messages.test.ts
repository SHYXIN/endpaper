import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  Notebook,
  coerceFieldValue,
  localizeCoreError,
  localizeCoreMessage,
  localizeOpSummaries,
  normalizeTagName,
  parseImportCell,
  type OpRecord,
  type OpSummaryContext,
} from '../src/index.js';

let dir: string;
let nb: Notebook;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'endpaper-messages-'));
  nb = Notebook.open(path.join(dir, 'Notebook.sqlite'));
});

afterEach(() => {
  try {
    nb.close();
  } catch {
    // already closed
  }
  rmSync(dir, { recursive: true, force: true });
});

function context(): OpSummaryContext {
  const state = nb.getState();
  return { tags: state.tags, entities: state.entities, pages: state.pages, ops: nb.listOps(500) };
}

function localize(op: OpRecord): string {
  return localizeOpSummaries(nb.listOps(500), 'zh', context()).get(op.id) ?? op.summary;
}

function latestOp(): OpRecord {
  const op = nb.listOps(500)[0];
  if (!op) throw new Error('expected at least one op');
  return op;
}

/** Assert a zh summary is translated, names its values, and keeps the raw text. */
function expectTranslated(op: OpRecord, includes: string[] = []): string {
  const zh = localize(op);
  expect(zh, `not translated: ${op.summary}`).not.toBe(op.summary);
  for (const value of includes) expect(zh, `missing ${JSON.stringify(value)} in ${zh}`).toContain(value);
  expect(localizeOpSummaries([op], 'en', context()).get(op.id)).toBe(op.summary);
  return zh;
}

function pageBlocks(pageId: string) {
  return nb.getPage(pageId).blocks.map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth }));
}

describe('core message localization: History summaries', () => {
  it('localizes every describeBasicOp summary branch from real notebook operations', () => {
    // Every branch exercised here maps to a branch in describeBasicOp.
    const checked: string[] = [];
    const cover = (name: string, op: OpRecord, includes: string[] = []) => {
      const zh = expectTranslated(op, includes);
      checked.push(name);
      return zh;
    };

    // create_page / create_block
    const page = nb.createPage('Messages {page} $&');
    cover('create_page', latestOp(), ['Messages {page} $&', '页面']);
    nb.savePage(page.id, [
      { id: 'm-p1', kind: 'paragraph', text: 'First block', tag: null, depth: 0 },
      { id: 'm-p2', kind: 'paragraph', text: 'Second block', tag: null, depth: 0 },
    ]);
    const createdBlocks = nb.listOps(500).filter((op) => op.action === 'create_block' && op.targetId.startsWith('m-'));
    expect(createdBlocks.length).toBe(2);
    for (const op of createdBlocks) expectTranslated(op, ['段落']);
    cover('create_block', createdBlocks.find((op) => op.targetId === 'm-p1')!, ['First block']);

    // move_block + update_block (text)
    nb.savePage(page.id, [
      { id: 'm-p2', kind: 'paragraph', text: 'Second block', tag: null, depth: 0 },
      { id: 'm-p1', kind: 'paragraph', text: 'Edited {text} $&', tag: null, depth: 0 },
    ]);
    const swapOps = nb.listOps(500).slice(0, 3);
    const moveOp = swapOps.find((op) => op.action === 'move_block');
    expect(moveOp).toBeTruthy();
    const moved = cover('move_block', moveOp!, ['Edited {text} $&']);
    expect(moved).toContain('移动');
    const textOp = swapOps.find((op) => op.action === 'update_block' && op.field === 'text');
    expect(textOp?.summary).toContain('First block');
    cover('update_block text', textOp!, ['First block', 'Edited {text} $&']);

    // update_block (kind)
    nb.savePage(page.id, [
      { id: 'm-p2', kind: 'heading', text: 'Second block', tag: null, depth: 0 },
      { id: 'm-p1', kind: 'paragraph', text: 'Edited {text} $&', tag: null, depth: 0 },
    ]);
    const kindOp = nb.listOps(500).find((op) => op.action === 'update_block' && op.field === 'kind');
    expect(kindOp?.summary).toContain('changed block type from paragraph to heading');
    cover('update_block kind', kindOp!, ['段落', '标题']);

    // update_block (tag): tagged / changed / untagged / generic fallback
    nb.setBlockTag('m-p1', 'spark');
    const tagOp = latestOp();
    expect(tagOp.summary).toBe('You tagged "Edited {text} $&" as #spark');
    cover('update_block tag after', tagOp, ['Edited {text} $&', '#spark']);
    nb.setBlockTag('m-p1', 'book');
    const retagOp = latestOp();
    expect(retagOp.summary).toBe('You changed m-p1 from #spark to #book');
    cover('update_block tag before+after', retagOp, ['m-p1', '#spark', '#book']);
    nb.setBlockTag('m-p1', null);
    const untagOp = latestOp();
    expect(untagOp.summary).toBe('You untagged "Edited {text} $&" from #book');
    cover('update_block tag before', untagOp, ['Edited {text} $&', '#book']);
    nb.setBlockTag('m-p1', 'book');
    const fallbackTagOp: OpRecord = {
      ...latestOp(),
      id: 999_001,
      field: 'tag',
      oldValue: { tag: null, fields: null },
      newValue: { tag: null, fields: null },
      summary: 'You updated block m-p1',
      revertOf: null,
      redoOf: null,
    };
    expect(localizeOpSummaries([fallbackTagOp], 'zh', context()).get(999_001)).toBe('你更新了块 m-p1');
    checked.push('update_block tag fallback');

    // update_field (human, then agent attribution on a pending write)
    nb.updateEntityFields('book-hobbit', { rating: 5 });
    const fieldOp = nb.listOps(500).find((op) => op.action === 'update_field')!;
    expect(fieldOp.summary).toBe('You changed Rating of #book "The Hobbit" from 4 to 5');
    cover('update_field', fieldOp, ['The Hobbit', 'Rating', '4', '5']);

    // create_entity (agent pending write)
    nb.createConnection('claude');
    nb.agentCreateEntity('claude', { tag: 'book', text: 'Agent {entity} $&' });
    const entityOp = nb.listOps(500).find((op) => op.action === 'create_entity')!;
    expect(entityOp.summary).toBe('Agent claude created #book "Agent {entity} $&"');
    cover('create_entity', entityOp, ['代理 claude', 'Agent {entity} $&', '#book']);

    // delete_block with descendants and without
    nb.savePage(page.id, [
      ...pageBlocks(page.id),
      { id: 'm-del-root', kind: 'paragraph', text: 'Delete root', tag: null, depth: 0 },
      { id: 'm-del-child', kind: 'paragraph', text: 'Delete child', tag: null, depth: 1 },
    ]);
    nb.savePage(page.id, pageBlocks(page.id).filter((block) => block.id !== 'm-del-root' && block.id !== 'm-del-child'));
    const deleteOp = nb.listOps(500).find((op) => op.action === 'delete_block' && op.targetId === 'm-del-root')!;
    expect(deleteOp.summary).toBe('You deleted block "Delete root" and 1 descendant block');
    cover('delete_block descendants', deleteOp, ['Delete root', '1 个后代块']);
    nb.savePage(page.id, [
      ...pageBlocks(page.id),
      { id: 'm-del-solo', kind: 'paragraph', text: 'Delete solo', tag: null, depth: 0 },
    ]);
    nb.savePage(page.id, pageBlocks(page.id).filter((block) => block.id !== 'm-del-solo'));
    const soloDelete = nb.listOps(500).find((op) => op.action === 'delete_block' && op.targetId === 'm-del-solo')!;
    cover('delete_block solo', soloDelete, ['Delete solo']);

    // rename_page
    const renamed = nb.renamePage(page.id, 'Renamed {page} $&');
    cover('rename_page', latestOp(), [renamed.title]);

    // create_page for hierarchy pages, then move_page directions and parents
    const alpha = nb.createPage('Alpha');
    const beta = nb.createPage('Beta');
    const gamma = nb.createPage('Gamma');
    nb.movePage(beta.id, 'down');
    cover('move_page direction down', latestOp(), ['Beta', '下移']);
    nb.movePage(beta.id, 'up');
    cover('move_page direction up', latestOp(), ['Beta', '上移']);
    nb.setPageParent(gamma.id, alpha.id);
    cover('move_page under parent', latestOp(), ['Gamma', 'Alpha', '之下']);
    nb.setPageParent(gamma.id, null);
    cover('move_page top level', latestOp(), ['Gamma', '顶层']);

    // delete_page
    const doomed = nb.createPage('Doomed page');
    nb.savePage(doomed.id, [{ id: 'm-doomed-block', kind: 'paragraph', text: 'In doomed', tag: null, depth: 0 }]);
    nb.deletePage(doomed.id);
    cover('delete_page', latestOp(), ['Doomed page', '1 个块']);
    nb.restoreTrashPage(doomed.id);
    cover('restore_trash_page', latestOp(), ['Doomed page', '回收站']);
    nb.deletePage(doomed.id);
    nb.purgeTrashPage(doomed.id);
    cover('purge_trash_page', latestOp(), ['Doomed page', '永久删除', '回收站']);

    // update_tag_schema
    const book = nb.getTag('book')!;
    nb.updateTagSchema('book', [...book.fields, { key: 'm_note', label: 'Note', type: 'text' }]);
    cover('update_tag_schema', latestOp(), ['#book', '3 到 4 个字段']);

    // rename_tag / delete_tag
    nb.renameTag('spark', 'spark-renamed');
    cover('rename_tag', latestOp(), ['#spark', '#spark-renamed']);
    nb.deleteTag('spark-renamed');
    cover('delete_tag', latestOp(), ['#spark-renamed']);

    // update_tag_meta: icon+color, icon only, color only
    nb.updateTagMeta('book', { icon: 'star', color: 'red' });
    cover('update_tag_meta both', latestOp(), ['#book', 'star', 'red']);
    nb.updateTagMeta('book', { icon: 'book', color: 'red' });
    const iconOnly = cover('update_tag_meta icon', latestOp(), ['图标从 star 改为 book']);
    expect(iconOnly).not.toContain('颜色');
    nb.updateTagMeta('book', { icon: 'book', color: 'blue' });
    const colorOnly = cover('update_tag_meta color', latestOp(), ['颜色从 red 改为 blue']);
    expect(colorOnly).not.toContain('图标');

    // bulk_update_field / bulk_set_tag / bulk_delete_entities
    const bookIds = nb.listEntities({ tag: 'book' }).map((entity) => entity.id);
    const bulkField = nb.bulkUpdateField(bookIds, 'rating', 2);
    const bulkFieldOp = nb.getOp(bulkField.opIds[0])!;
    expect(bulkFieldOp.summary).toBe(`You set Rating to 2 on ${bookIds.length} entities`);
    cover('bulk_update_field', bulkFieldOp, [String(bookIds.length), 'Rating', '2']);
    const bulkTag = nb.bulkSetTag(bookIds, 'project');
    cover('bulk_set_tag to tag', nb.getOp(bulkTag.opIds[0])!, [String(bookIds.length), '#project']);
    const bulkUntag = nb.bulkSetTag(bookIds, null);
    cover('bulk_set_tag remove tag', nb.getOp(bulkUntag.opIds[0])!, [String(bookIds.length)]);
    // Tagging m-p2 makes it an entity; this bulk delete removes that entity and
    // its block together.
    nb.setBlockTag('m-p2', 'book');
    const bulkDelete = nb.bulkDeleteEntities(['m-p2']);
    const bulkDeleteOp = nb.getOp(bulkDelete.opIds[0])!;
    expect(bulkDeleteOp.summary).toBe('You deleted 1 entity and 1 block');
    cover('bulk_delete_entities', bulkDeleteOp, ['1 个实体', '1 个块']);

    // add_comment
    nb.addComment(page.id, 'A comment body {x} $&');
    cover('add_comment', latestOp(), ['A comment body {x} $&', 'Renamed {page} $&']);

    // create_saved_view / delete_saved_view
    const hadSavedViewsVersion = nb.listSavedViews().length === 0;
    expect(hadSavedViewsVersion).toBe(true);
    const savedView = nb.createSavedView({
      tag: '#book',
      name: '  View {name} $&  ',
      kind: 'table',
      filter: 'the',
      sortField: 'rating',
      sortDirection: 'desc',
      columns: ['rating'],
    });
    cover('create_saved_view', latestOp(), ['View {name} $&', '#book']);
    nb.deleteSavedView(savedView.id);
    cover('delete_saved_view', latestOp(), ['View {name} $&', '#book']);

    // restore_version, Undo of #N: ..., Redo of #N: ...
    const version = nb.saveVersion('Version {v} $&');
    const restored = nb.restoreVersion(version.id);
    cover('restore_version', restored.op, ['Version {v} $&', '版本']);
    const undo = nb.undoOp(restored.op.id);
    expect(undo.summary.startsWith(`Undo of #${restored.op.id}:`)).toBe(true);
    const undoZh = expectTranslated(undo, [`#${restored.op.id}`, 'Version {v} $&']);
    expect(undoZh.startsWith(`撤销 #${restored.op.id}：`)).toBe(true);
    checked.push('undo prefix');
    const redo = nb.redoOp(undo.id);
    expect(redo.summary.startsWith(`Redo of #${undo.id}:`)).toBe(true);
    const redoZh = expectTranslated(redo, [`#${undo.id}`, 'Version {v} $&']);
    expect(redoZh.startsWith(`重做 #${undo.id}：`)).toBe(true);
    checked.push('redo prefix');

    // Every recorded summary must have localized output with the final state.
    const allOps = nb.listOps(500);
    const allZh = localizeOpSummaries(allOps, 'zh', context());
    const leftover = allOps.filter((op) => allZh.get(op.id) === op.summary);
    expect(leftover.map((op) => op.summary)).toEqual([]);
    // Every branch name was asserted above.
    for (const required of [
      'update_field',
      'create_entity',
      'create_block',
      'update_block text',
      'update_block kind',
      'update_block tag after',
      'update_block tag before+after',
      'update_block tag before',
      'update_block tag fallback',
      'delete_block descendants',
      'delete_block solo',
      'move_block',
      'create_page',
      'rename_page',
      'delete_page',
      'restore_trash_page',
      'purge_trash_page',
      'move_page direction down',
      'move_page direction up',
      'move_page under parent',
      'move_page top level',
      'update_tag_schema',
      'rename_tag',
      'delete_tag',
      'update_tag_meta both',
      'update_tag_meta icon',
      'update_tag_meta color',
      'bulk_update_field',
      'bulk_set_tag to tag',
      'bulk_set_tag remove tag',
      'bulk_delete_entities',
      'add_comment',
      'create_saved_view',
      'delete_saved_view',
      'restore_version',
      'undo prefix',
      'redo prefix',
    ]) {
      expect(checked, `missing branch ${required}`).toContain(required);
    }
    expect(checked.length).toBe(new Set(checked).size);
  });

  it('falls back safely for a missing undo original, unknown actions, and missing lookups', () => {
    const ctx = context();
    const template: OpRecord = {
      id: 990_000,
      ts: '2026-01-01T00:00:00.000Z',
      actorKind: 'human',
      actorName: 'You',
      action: 'update_field',
      targetTable: 'entities',
      targetId: 'base-target',
      field: 'rating',
      oldValue: 1,
      newValue: 2,
      status: 'applied',
      batchId: null,
      revertOf: null,
      revertedBy: null,
      redoOf: null,
      summary: 'You changed rating of base-target from 1 to 2',
    };
    const missingUndo = {
      ...template,
      id: 990_001,
      revertOf: 123_456,
      summary: 'Undo of #123456',
    } as OpRecord;
    expect(localizeOpSummaries([missingUndo], 'zh', ctx).get(990_001)).toBe('撤销 #123456');

    const unknownAction = {
      ...template,
      id: 990_002,
      action: 'mystery_action' as OpRecord['action'],
      targetId: 'target {x} $&',
      revertOf: null,
      redoOf: null,
      summary: 'You changed target {x} $&',
    } as OpRecord;
    expect(localizeOpSummaries([unknownAction], 'zh', ctx).get(990_002)).toBe('你更改了 target {x} $&');

    // Without tag/entity/page context, an update_field still localizes with the
    // exact fallbacks describeBasicOp uses (field key and target id).
    const update = {
      id: 990_003,
      ts: '2026-01-01T00:00:00.000Z',
      actorKind: 'human',
      actorName: 'You',
      action: 'update_field',
      targetTable: 'entities',
      targetId: 'missing-entity',
      field: 'rating',
      oldValue: 1,
      newValue: 2,
      status: 'applied',
      batchId: null,
      revertOf: null,
      revertedBy: null,
      redoOf: null,
      summary: 'You changed rating of missing-entity from 1 to 2',
    } satisfies OpRecord;
    expect(localizeOpSummaries([update], 'zh').get(990_003)).toBe('你将 missing-entity 的 rating 从 1 改为 2');

    // A tagged delete uses the "#tag name and descendants" form.
    const taggedDelete = {
      ...template,
      id: 990_005,
      action: 'delete_block',
      targetId: 'd1',
      field: null,
      oldValue: {
        id: 'd1',
        parentId: 'p1',
        position: 0,
        kind: 'bullet',
        text: 'Tagged {text} $&',
        tag: 'book',
        blocks: [{ id: 'd2', parentId: 'd1', position: 0, kind: 'paragraph', text: 'child', tag: null }],
      },
      newValue: null,
      summary: 'You deleted #book "Tagged {text} $&" and 1 descendant block',
    } satisfies OpRecord;
    expect(localizeOpSummaries([taggedDelete], 'zh', ctx).get(990_005)).toBe('你删除了 #book “Tagged {text} $&”及 1 个后代块');

    // A legacy tag appearance payload with no changed key still reads safely.
    const appearance = {
      ...template,
      id: 990_006,
      action: 'update_tag_meta',
      targetId: 'book',
      field: null,
      oldValue: { icon: 'book', color: 'green' },
      newValue: { icon: 'book', color: 'green' },
      summary: 'You changed #book appearance',
    } satisfies OpRecord;
    expect(localizeOpSummaries([appearance], 'zh', ctx).get(990_006)).toBe('你更改了 #book 的外观');

    // A move_block summary with an unexpected shape is passed through untouched.
    const oddMove = {
      ...update,
      id: 990_004,
      action: 'move_block',
      targetId: 'b1',
      field: null,
      summary: 'Something entirely new',
    } as OpRecord;
    expect(localizeOpSummaries([oddMove], 'zh').get(990_004)).toBe('Something entirely new');
  });
});

describe('core message localization: thrown errors and other core messages', () => {
  it('keeps English as identity and passes unknown messages through', () => {
    expect(localizeCoreMessage('Tag name is required', 'en')).toBe('Tag name is required');
    expect(localizeCoreMessage('Totally new {message} $&', 'zh')).toBe('Totally new {message} $&');
    expect(localizeCoreMessage('', 'zh')).toBe('');
    expect(localizeCoreMessage('Tag name is required', 'zh')).toBe('标签名称不能为空');
    expect(
      localizeCoreMessage(
        "Error invoking remote method 'endpaper:renameTag': Error: A tag named #task already exists",
        'zh',
      ),
    ).toBe('名为 #task 的标签已存在');
    expect(
      localizeCoreMessage("Error invoking remote method 'endpaper:renameTag': Error: A brand new failure", 'zh'),
    ).toBe('A brand new failure');
  });

  it('translates field/type/value errors and preserves parameter values literally', () => {
    const key = 'price $& {value}';
    expect(() => normalizeTagName('')).toThrow('Tag name is required');
    expect(localizeCoreMessage('Tag name is required', 'zh')).toBe('标签名称不能为空');

    const cases: Array<[string, string]> = [
      [`Field "${key}" expects a number`, '需要数字'],
      [`Field "${key}" expects an integer rating from 0 to 5`, '整数评分'],
      [`Field "${key}" expects text`, '需要文本'],
      [`Field "${key}" expects true or false`, 'true 或 false'],
      [`Field "${key}" expects one of: Up next, Reading`, 'Up next, Reading'],
      [`Field "${key}" expects a real date in YYYY-MM-DD format or empty text`, '真实日期'],
      [`Field "${key}" expects an entity id or empty text`, '实体 ID'],
      [`Field "${key}" is computed and read-only`, '只读'],
      [`Field "${key}" expects one of: a, b (got "c")`, '（实际为“c”）'],
      [`Field "${key}" expects a finite number (got "many")`, '有限数字'],
      [`Field "${key}" cannot be imported.`, '无法导入。'],
    ];
    for (const [message, expected] of cases) {
      const zh = localizeCoreMessage(message, 'zh');
      expect(zh).not.toBe(message);
      expect(zh).toContain(key);
      expect(zh).toContain(expected);
    }

    // String replacement is not `$`-template expansion: captured values stay verbatim.
    expect(localizeCoreMessage('Field "price $& $1 {value}" expects a number', 'zh')).toBe(
      '字段“price $& $1 {value}”需要数字',
    );

    expect(() => coerceFieldValue({ key: 'rating', label: 'Rating', type: 'rating' }, 9)).toThrow(
      'Field "rating" expects an integer rating from 0 to 5',
    );
    try {
      coerceFieldValue({ key: key, label: 'Price', type: 'number' }, 'many');
      throw new Error('expected coerceFieldValue to throw');
    } catch (error) {
      expect(localizeCoreError(error, 'zh')).toBe(`字段“${key}”需要数字`);
    }
  });

  it('translates schema validation errors, including nested formula syntax errors', () => {
    const messages: Array<[string, string]> = [
      ['Fields must be an array', '字段必须是数组'],
      ['A tag can have at most 40 fields', '最多有 40 个字段'],
      ['Field 2 must be an object', '字段 2 必须是对象'],
      ['Field 2 needs a label', '需要一个标签'],
      ['Field label is too long: abcdefghijklmnopqrst...', '字段标签过长'],
      ['Field key "9bad" must start with a letter and use letters, digits, or underscores', '必须以字母开头'],
      ['Duplicate field key: rating', '字段键重复：rating'],
      ['Field "x" has an invalid type', '类型无效'],
      ['Formula field "x" cannot also set rollup', '不能再设置 rollup'],
      ['Field "x" cannot set targetTag, options, or default on a formula field', '不能设置 targetTag'],
      ['Formula field "x" needs an expression', '需要一个表达式'],
      ['Rollup field "x" cannot also set formula', '不能再设置 formula'],
      ['Field "x" cannot set targetTag, options, or default on a rollup field', '不能设置 targetTag'],
      ['Rollup field "x" needs a relation field and a target field', '关联字段和一个目标字段'],
      ['Rollup field "x" needs a relation field', '需要一个关联字段'],
      ['Rollup field "x" needs a target field', '需要一个目标字段'],
      ['Rollup field "x" has an invalid aggregate', '聚合方式无效'],
      ['Choice field "x" needs at least one option', '至少需要一个选项'],
      ['Choice field "x" has too many options', '选项过多'],
      ['Relation field "x" needs a target tag', '需要一个目标标签'],
      ['Field "x" can only set formula on a formula field', '只能在公式字段上设置 formula'],
      ['Field "x" can only set rollup on a rollup field', '只能在汇总字段上设置 rollup'],
      ['Field "x" can only set targetTag on a relation field', '只能在关联字段上设置 targetTag'],
      ['Unknown field "x" for tag #book', '标签 #book 没有字段“x”'],
      ['Field "x" must be a primitive value', '必须是原始值'],
      ['Fields must be an object', '字段必须是对象'],
      ['Unknown field type for "x"', '类型未知'],
    ];
    for (const [message, expected] of messages) {
      const zh = localizeCoreMessage(message, 'zh');
      expect(zh, message).not.toBe(message);
      expect(zh, message).toContain(expected);
    }

    const syntax: Array<[string, string]> = [
      ['Unexpected token after the expression', '多余的标记'],
      ['Unexpected end of formula', '意外结束'],
      ['Missing closing parenthesis', '缺少右括号'],
      ['Unexpected operator', '意外的运算符'],
      ['Unexpected token', '意外的标记'],
      ['Formula is required', '公式不能为空'],
      ['Invalid formula', '无效的公式'],
    ];
    for (const [message, expected] of syntax) {
      expect(localizeCoreMessage(message, 'zh')).toContain(expected);
    }
    const nested = localizeCoreMessage('Formula field "double" has invalid syntax: Missing closing parenthesis', 'zh');
    expect(nested).toBe('公式字段“double”的语法无效：缺少右括号');

    expect(() =>
      nb.updateTagSchema('book', [{ key: 'broken', label: 'Broken', type: 'formula', formula: '1 +' }]),
    ).toThrow(/has invalid syntax: Missing closing parenthesis|has invalid syntax: Unexpected end of formula/);
  });

  it('translates real thrown notebook errors: tags, pages, fields, relations, versions, comments, bulk, connections', async () => {
    const rawMessage = (fn: () => unknown): string => {
      try {
        fn();
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
      throw new Error('expected the call to throw');
    };

    // Tag errors.
    expect(localizeCoreMessage(rawMessage(() => nb.renameTag('book', 'task')), 'zh')).toBe('名为 #task 的标签已存在');
    expect(localizeCoreMessage(rawMessage(() => nb.renameTag('missing', 'other')), 'zh')).toBe('未找到标签：#missing');
    expect(
      localizeCoreMessage(rawMessage(() => nb.updateTagMeta('book', { icon: 'nope' as never, color: 'green' })), 'zh'),
    ).toContain('无效的标签图标');

    // Page errors.
    expect(localizeCoreMessage(rawMessage(() => nb.getPage('missing-page')), 'zh')).toBe('未找到页面：missing-page');
    const parent = nb.createPage('Parent page');
    nb.createPage('Child page', parent.id);
    expect(localizeCoreMessage(rawMessage(() => nb.deletePage(parent.id)), 'zh')).toBe(
      '页面还有子页面，无法删除。请先移动或删除子页面。',
    );
    expect(localizeCoreMessage(rawMessage(() => nb.setPageParent(parent.id, parent.id)), 'zh')).toBe(
      '页面不能作为自己的父页面',
    );
    expect(localizeCoreMessage(rawMessage(() => nb.renamePage(parent.id, '')), 'zh')).toBe('页面标题不能为空');
    expect(localizeCoreMessage(rawMessage(() => nb.renamePage(parent.id, 'x'.repeat(201))), 'zh')).toBe(
      '页面标题过长（最多 200 个字符）',
    );

    // Field value error.
    expect(
      localizeCoreMessage(rawMessage(() => nb.updateEntityFields('book-hobbit', { rating: 99 })), 'zh'),
    ).toBe('字段“rating”需要 0 到 5 的整数评分');

    // Relation target errors.
    const book = nb.getTag('book')!;
    nb.updateTagSchema('book', [
      ...book.fields,
      { key: 'related', label: 'Related', type: 'relation', targetTag: 'book' },
    ]);
    // task-library is a #task entity, so pointing a #book relation at it is rejected.
    expect(
      localizeCoreMessage(rawMessage(() => nb.updateEntityFields('book-hobbit', { related: 'task-library' })), 'zh'),
    ).toBe('字段“related”必须指向 #book 实体；task-library 是 #task');
    expect(localizeCoreMessage('Field "related" points to a missing entity: ghost', 'zh')).toBe(
      '字段“related”指向不存在的实体：ghost',
    );

    // Computed field read-only.
    nb.updateTagSchema('book', [
      ...nb.getTag('book')!.fields,
      { key: 'double_rating', label: 'Double', type: 'formula', formula: 'rating * 2' },
    ]);
    expect(
      localizeCoreMessage(rawMessage(() => nb.updateEntityFields('book-hobbit', { double_rating: 4 })), 'zh'),
    ).toBe('字段“double_rating”为计算字段，只读。');

    // Bulk validation.
    expect(localizeCoreMessage(rawMessage(() => nb.bulkUpdateField([], 'rating', 1)), 'zh')).toBe('请至少选择一个实体');
    expect(
      localizeCoreMessage(rawMessage(() => nb.bulkUpdateField(['book-hobbit', 'task-library'], 'rating', 1)), 'zh'),
    ).toBe('批量编辑字段要求实体共享同一个标签');
    expect(localizeCoreMessage(rawMessage(() => nb.bulkUpdateField(['book-hobbit'], 'nope', 1)), 'zh')).toBe(
      '标签 #book 没有字段“nope”',
    );
    expect(localizeCoreMessage(rawMessage(() => nb.bulkDeleteEntities(['missing'])), 'zh')).toBe('未找到实体：missing');
    expect(localizeCoreMessage(rawMessage(() => nb.bulkSetTag(['book-hobbit'], 42 as never)), 'zh')).toBe(
      '标签名称不能为空',
    );

    // Comments.
    expect(localizeCoreMessage(rawMessage(() => nb.addComment('page-today', '')), 'zh')).toBe('评论内容不能为空');
    expect(localizeCoreMessage(rawMessage(() => nb.addComment('page-today', 'x'.repeat(2001))), 'zh')).toBe(
      '评论内容过长（最多 2000 个字符）',
    );
    expect(localizeCoreMessage(rawMessage(() => nb.addComment('missing-page', 'hi')), 'zh')).toBe(
      '未找到页面：missing-page',
    );

    // Saved views.
    expect(
      localizeCoreMessage(
        rawMessage(() =>
          nb.createSavedView({
            tag: 'book',
            name: '   ',
            kind: 'table',
            filter: '',
            sortField: 'name',
            sortDirection: 'asc',
            columns: ['name'],
          }),
        ),
        'zh',
      ),
    ).toBe('已保存视图名称不能为空');
    expect(localizeCoreMessage(rawMessage(() => nb.deleteSavedView('missing-view')), 'zh')).toBe(
      '未找到已保存视图：missing-view',
    );

    // Versions.
    expect(localizeCoreMessage(rawMessage(() => nb.saveVersion('')), 'zh')).toBe('版本名称不能为空');
    nb.saveVersion('Named version');
    expect(localizeCoreMessage(rawMessage(() => nb.saveVersion('named version')), 'zh')).toBe(
      '名为“named version”的版本已存在',
    );
    expect(localizeCoreMessage(rawMessage(() => nb.saveVersion('x'.repeat(121))), 'zh')).toBe(
      '版本名称过长（最多 120 个字符）',
    );
    expect(localizeCoreMessage(rawMessage(() => nb.restoreVersion('missing-version')), 'zh')).toBe(
      '未找到版本：missing-version',
    );

    // Connections and tokens.
    expect(localizeCoreMessage(rawMessage(() => nb.createConnection('   ')), 'zh')).toBe('连接名称不能为空');
    nb.createConnection('claude');
    expect(localizeCoreMessage(rawMessage(() => nb.createConnection('claude')), 'zh')).toBe('连接“claude”已存在');
    expect(localizeCoreMessage(rawMessage(() => nb.setConnectionToken('claude', 'short')), 'zh')).toContain(
      '连接令牌必须为',
    );
    expect(localizeCoreMessage(rawMessage(() => nb.setConnectionPolicy('missing', 'direct')), 'zh')).toBe(
      '连接“missing”未在本笔记本中注册。请先在 Endpaper 的“连接”中添加它。',
    );

    // Undo / redo rules.
    const created = nb.createPage('Undo-able page');
    const createPageOp = nb.listOps(500).find((op) => op.action === 'create_page' && op.targetId === created.id)!;
    const undo = nb.undoOp(createPageOp.id);
    expect(localizeCoreMessage(rawMessage(() => nb.undoOp(undo.id)), 'zh')).toBe('撤销更改不能再次被撤销');
    expect(localizeCoreMessage(rawMessage(() => nb.undoOp(999_999)), 'zh')).toBe('未找到更改：#999999');
    const redo = nb.redoOp(undo.id);
    expect(localizeCoreMessage(rawMessage(() => nb.redoOp(undo.id)), 'zh')).toBe(
      `撤销更改 #${undo.id} 状态为 reverted；只有已生效的撤销更改可以重做`,
    );
    expect(redo.summary).toContain(`Redo of #${undo.id}:`);
    expect(localizeCoreMessage(rawMessage(() => nb.redoOp(999_998)), 'zh')).toBe('未找到更改：#999998');
    expect(localizeCoreMessage(rawMessage(() => nb.redoOp(createPageOp.id)), 'zh')).toBe(
      `更改 #${createPageOp.id} 不是撤销更改；只有已生效的撤销更改可以重做`,
    );

    // Sync configuration errors.
    expect(
      localizeCoreMessage(rawMessage(() => nb.configureSync({ serverUrl: 'not a url', notebookId: 'nb', passphrase: 'longenough' })), 'zh'),
    ).toBe('服务器 URL 无效。');
    expect(
      localizeCoreMessage(rawMessage(() => nb.configureSync({ serverUrl: 'ftp://x', notebookId: 'nb', passphrase: 'longenough' })), 'zh'),
    ).toBe('服务器 URL 必须以 http:// 或 https:// 开头');
    expect(
      localizeCoreMessage(rawMessage(() => nb.configureSync({ serverUrl: 'http://x/?q=1', notebookId: 'nb', passphrase: 'longenough' })), 'zh'),
    ).toBe('服务器 URL 不能包含查询参数或片段。');
    expect(
      localizeCoreMessage(rawMessage(() => nb.configureSync({ serverUrl: 'http://x', notebookId: '!!', passphrase: 'longenough' })), 'zh'),
    ).toContain('笔记本 ID 必须以字母或数字开头');
    expect(
      localizeCoreMessage(rawMessage(() => nb.configureSync({ serverUrl: 'http://x', notebookId: 'nb', passphrase: 'short' })), 'zh'),
    ).toBe('口令短语至少需要 8 个字符。');
    await expect(nb.syncNow()).rejects.toThrow('Sync is not configured');
    let unconfigured = '';
    try {
      await nb.syncNow();
    } catch (error) {
      unconfigured = localizeCoreError(error, 'zh');
    }
    expect(unconfigured).toBe('同步尚未配置。请先设置服务器 URL、笔记本 ID 和口令短语。');
  });

  it('translates import cell errors, skipped entries and warnings', () => {
    const def = { key: 'rating', label: 'Rating', type: 'rating' as const };
    expect(parseImportCell(def, '9')).toEqual({
      status: 'invalid',
      message: 'Field "Rating" expects an integer rating from 0 to 5 (got "9")',
    });
    expect(localizeCoreMessage('Field "Rating" expects an integer rating from 0 to 5 (got "9")', 'zh')).toBe(
      '字段“Rating”需要 0 到 5 的整数评分（实际为“9”）',
    );
    expect(localizeCoreMessage('Field "Rating" expects one of: Up next, Reading (got "Nope")', 'zh')).toBe(
      '字段“Rating”必须是以下选项之一：Up next, Reading（实际为“Nope”）',
    );
    const csv = nb.importCsv({ tag: 'book', csv: 'Name,Rating\n"{brace} $&",9\n' });
    expect(csv.imported).toBe(0);
    expect(csv.skipped.length).toBe(1);
    expect(localizeCoreMessage(csv.skipped[0].message, 'zh')).toBe(
      '字段“Rating”需要 0 到 5 的整数评分（实际为“9”）',
    );
    const csvOk = nb.importCsv({ tag: 'mystery', csv: 'Name,Extra\nAlpha,x\n' });
    expect(csvOk.skipped).toEqual([]);
    expect(localizeCoreMessage(csvOk.warnings[0], 'zh')).toContain('标签 #mystery 不存在');
    expect(localizeCoreMessage('Tag #mystery did not exist; it was created with 1 text fields. Typed preservation needs an existing tag schema.', 'zh')).toBe(
      '标签 #mystery 不存在；已用 1 个文本字段创建。要保留类型化值，需要已有标签结构。',
    );
    expect(localizeCoreMessage('Line 4: Field "Rating" expects a real date in YYYY-MM-DD format (got "nope"); the default was kept.', 'zh')).toBe(
      '第 4 行：字段“Rating”需要 YYYY-MM-DD 格式的真实日期（实际为“nope”）；已保留默认值。',
    );
    expect(localizeCoreMessage('Page heading is missing a title.', 'zh')).toBe('页面标题缺失。');
    expect(localizeCoreMessage('Column "Extra" was ignored: an imported tag can have at most 40 fields.', 'zh')).toBe(
      '列“Extra”已忽略：导入的标签最多有 40 个字段。',
    );
  });

  it('translates sync results and rejects unknown messages by falling back', () => {
    const messages: Array<[string, string]> = [
      ['Pulled revision 7 from the server.', '已从服务器拉取修订版本 7。'],
      ['Pushed local notebook as revision 8.', '已将本地笔记本推送为修订版本 8。'],
      ['Already up to date.', '已是最新版本。'],
      ['Merged local and remote changes and pushed revision 9.', '已合并本地和远程更改并推送修订版本 9。'],
      ['Sync server rejected the token (HTTP 401).', '同步服务器拒绝了令牌（HTTP 401）。'],
      ['Remote revision changed while pushing. Run Sync now again.', '推送时远程修订版本已更改。请再次运行“立即同步”。'],
      ['The sync server has no snapshot for this notebook yet.', '同步服务器还没有此笔记本的快照。'],
      ['Sync server returned an invalid revision.', '同步服务器返回了无效的修订版本。'],
      ['keep must be an integer from 1 to 1000.', 'keep 必须是 1 到 1000 的整数。'],
      ['The sync server has a brand new failure message.', 'The sync server has a brand new failure message.'],
    ];
    for (const [message, expected] of messages) {
      expect(localizeCoreMessage(message, 'zh')).toBe(expected);
    }
  });
});
