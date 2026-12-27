import { useContext, useMemo, useState } from 'react';
import { NodeViewContent, NodeViewWrapper, type NodeViewProps } from '@tiptap/react';
import { parseInlineQuery, runInlineQuery } from '@endpaper/core/inline-query';
import type { EntityRecord, FieldDef, InlineQuerySpec } from '@endpaper/core';
import { EditorContext } from './EditorContext';
import { useI18n } from '../i18n';
import { removeInlineQuery, updateInlineQuery } from './inlineQuery';
import { tagAppearance } from '../tagAppearance';
import { formatComputedValue, isComputedType } from '../computedDisplay';
import { BlockGutterControls } from './BlockChrome';

function stars(value: unknown): string {
  const n = Math.max(0, Math.min(5, Number(value) || 0));
  return '★'.repeat(n) + '☆'.repeat(5 - n);
}

function displayValue(
  value: unknown,
  type: FieldDef['type'] | undefined,
  entityById: Map<string, EntityRecord>,
  missingLabel: string,
): string {
  if (value === null || value === undefined || value === '') return '—';
  if (isComputedType(type)) return formatComputedValue(value);
  if (type === 'rating') return stars(value);
  if (type === 'checkbox') return value ? '✓' : '—';
  if (type === 'relation') {
    return typeof value === 'string' ? (entityById.get(value)?.name ?? missingLabel) : missingLabel;
  }
  return String(value);
}

interface Draft {
  tag: string;
  filter: string;
  sort: string;
  direction: 'asc' | 'desc';
  limit: string;
}

function draftFromSpec(spec: InlineQuerySpec): Draft {
  return { tag: spec.tag, filter: spec.filter, sort: spec.sort, direction: spec.direction, limit: String(spec.limit) };
}

function draftLimit(text: string): number {
  const parsed = Number(text);
  if (text.trim() === '' || !Number.isFinite(parsed)) return 10;
  return Math.min(50, Math.max(1, Math.floor(parsed)));
}

export function InlineQueryBlock({ node, editor, getPos, updateAttributes }: NodeViewProps) {
  const ctx = useContext(EditorContext);
  const { t } = useI18n();
  const attrs = node.attrs as { id: string; depth: number; folded: boolean };
  const text = node.textContent;
  const spec = parseInlineQuery(text);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<Draft>(() =>
    draftFromSpec(spec ?? { version: 1, tag: ctx.tags[0]?.name ?? '', filter: '', sort: 'name', direction: 'asc', limit: 10 }),
  );

  const entities = useMemo(() => [...ctx.entities.values()], [ctx.entities]);
  const results = useMemo(() => (spec ? runInlineQuery(spec, entities, ctx.tags) : []), [text, entities, ctx.tags]);

  const tagSchema = spec ? ctx.tags.find((tag) => tag.name === spec.tag) : undefined;
  const appearance = tagAppearance(tagSchema);
  const fieldDefs = tagSchema?.fields ?? [];
  const depth = Number(attrs.depth) || 0;
  const draftSchema = ctx.tags.find((tag) => tag.name === draft.tag);
  const draftFields = draftSchema?.fields ?? [];
  const tagOptions = ctx.tags.map((tag) => tag.name);
  if (draft.tag && !tagOptions.includes(draft.tag)) tagOptions.unshift(draft.tag);
  const sortLabel =
    spec && spec.sort !== 'name'
      ? (tagSchema?.fields.find((field) => field.key === spec.sort)?.label ?? spec.sort)
      : t('Name');

  function beginEdit() {
    if (!spec) return;
    setDraft(draftFromSpec(spec));
    setEditing(true);
  }

  function changeDraftTag(nextTag: string) {
    const nextSchema = ctx.tags.find((tag) => tag.name === nextTag);
    setDraft((prev) => ({
      ...prev,
      tag: nextTag,
      sort:
        prev.sort !== 'name' && !nextSchema?.fields.some((field) => field.key === prev.sort) ? 'name' : prev.sort,
    }));
  }

  function saveDraft() {
    if (!spec) return;
    const pos = getPos();
    if (typeof pos !== 'number') return;
    const next: InlineQuerySpec = {
      version: 1,
      tag: draft.tag || spec.tag,
      filter: draft.filter,
      sort: draft.sort || 'name',
      direction: draft.direction === 'desc' ? 'desc' : 'asc',
      limit: draftLimit(draft.limit),
    };
    updateInlineQuery(editor, pos, node.nodeSize, JSON.stringify(next));
    setEditing(false);
  }

  function remove() {
    const pos = getPos();
    if (typeof pos !== 'number') return;
    removeInlineQuery(editor, pos, node.nodeSize);
  }

  return (
    <NodeViewWrapper
      className={`blk blk-query${attrs.folded ? ' is-folded' : ''}`}
      style={{ marginLeft: `${depth * 24}px` }}
      data-id={attrs.id}
      data-depth={depth}
      data-testid={`block-${attrs.id}`}
    >
      <div className="blk-gutter" contentEditable={false}>
        <BlockGutterControls
          id={attrs.id}
          folded={Boolean(attrs.folded)}
          onToggleFold={() => updateAttributes({ folded: !attrs.folded })}
        />
      </div>
      <div className="blk-main">
        <div className="inline-query" data-testid={`inline-query-${attrs.id}`} contentEditable={false}>
          <header className="iq-head">
            <div className="iq-title">
              <span className="iq-kicker">{t('Inline view')}</span>
              <span
                className="tag tag-tint tag-glyph iq-tag"
                data-color={appearance.color}
                data-icon={appearance.icon}
              >
                #{spec ? spec.tag : '?'}
              </span>
              <span className="iq-count" data-testid={`inline-query-count-${attrs.id}`}>
                {results.length} {results.length === 1 ? t('result') : t('results')}
              </span>
            </div>
            <div className="iq-actions">
              {spec ? (
                <button
                  type="button"
                  className="btn-small"
                  contentEditable={false}
                  data-testid={`query-edit-${attrs.id}`}
                  aria-label={t('Edit inline view')}
                  onClick={beginEdit}
                >
                  {t('Edit')}
                </button>
              ) : null}
              <button
                type="button"
                className="btn-small"
                contentEditable={false}
                data-testid={`query-remove-${attrs.id}`}
                aria-label={t('Remove inline view')}
                onClick={remove}
              >
                {t('Remove')}
              </button>
            </div>
          </header>

          {spec ? (
            <p className="iq-summary">
              <span>
                {t('Filter')}: {spec.filter.trim() ? spec.filter : t('Any')}
              </span>
              <span>
                {t('Sort')}: {sortLabel} · {spec.direction === 'asc' ? t('Ascending') : t('Descending')}
              </span>
              <span>
                {t('Limit')}: {spec.limit}
              </span>
            </p>
          ) : (
            <p className="iq-error" role="alert">
              {t('Could not read this inline view.')}
            </p>
          )}

          {spec && !tagSchema ? (
            <p className="iq-empty" data-testid={`inline-query-empty-${attrs.id}`}>
              {t('Unknown tag #{tag}.', { tag: spec.tag })}
            </p>
          ) : spec && results.length === 0 ? (
            <p className="iq-empty" data-testid={`inline-query-empty-${attrs.id}`}>
              {t('No matching #{tag} entities.', { tag: spec.tag })}
            </p>
          ) : spec ? (
            <div className="iq-scroll">
              <table className="iq-table">
                <caption className="sr-only">{t('Inline results for #{tag}', { tag: spec.tag })}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t('Name')}</th>
                    {fieldDefs.map((field) => (
                      <th key={field.key} scope="col">
                        {field.label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {results.map((entity) => (
                    <tr
                      key={entity.id}
                      className="iq-row"
                      data-testid={`inline-query-row-${attrs.id}-${entity.id}`}
                      onClick={() => ctx.onEditEntity(entity.id)}
                    >
                      <td>
                        <button
                          type="button"
                          className="iq-name"
                          contentEditable={false}
                          aria-label={t('Edit {name}', { name: entity.name })}
                          onClick={(event) => {
                            event.stopPropagation();
                            ctx.onEditEntity(entity.id);
                          }}
                        >
                          {entity.name}
                        </button>
                      </td>
                      {fieldDefs.map((field) => {
                        const raw = entity.fields[field.key];
                        const target =
                          field.type === 'relation' && typeof raw === 'string' && raw
                            ? ctx.entities.get(raw)
                            : undefined;
                        const missing =
                          field.type === 'relation' &&
                          typeof raw === 'string' &&
                          raw !== '' &&
                          !target;
                        const computed = isComputedType(field.type);
                        return (
                          <td key={field.key} className={`iq-cell${computed ? ' iq-cell-computed' : ''}`}>
                            {target ? (
                              <button
                                type="button"
                                className="relation-link"
                                contentEditable={false}
                                data-testid={`inline-query-relation-${attrs.id}-${entity.id}-${field.key}`}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  ctx.onEditEntity(target.id);
                                }}
                              >
                                {target.name}
                              </button>
                            ) : missing ? (
                              <span className="relation-missing">{t('Missing entity')}</span>
                            ) : computed ? (
                              <span
                                className="computed-value"
                                data-testid={`inline-query-computed-${attrs.id}-${entity.id}-${field.key}`}
                              >
                                {displayValue(raw, field.type, ctx.entities, t('Missing entity'))}
                              </span>
                            ) : (
                              displayValue(raw, field.type, ctx.entities, t('Missing entity'))
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}

          {spec && editing ? (
            <div className="iq-form">
              <div className="iq-form-grid">
                <label className="iq-field">
                  <span className="field-label">{t('Tag')}</span>
                  <select
                    contentEditable={false}
                    data-testid={`query-tag-${attrs.id}`}
                    value={draft.tag}
                    onChange={(event) => changeDraftTag(event.target.value)}
                  >
                    {tagOptions.map((name) => (
                      <option key={name} value={name}>
                        #{name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="iq-field">
                  <span className="field-label">{t('Filter')}</span>
                  <input
                    type="text"
                    contentEditable={false}
                    data-testid={`query-filter-${attrs.id}`}
                    autoComplete="off"
                    value={draft.filter}
                    onChange={(event) => setDraft((prev) => ({ ...prev, filter: event.target.value }))}
                  />
                </label>
                <label className="iq-field">
                  <span className="field-label">{t('Sort')}</span>
                  <select
                    contentEditable={false}
                    data-testid={`query-sort-${attrs.id}`}
                    value={draft.sort}
                    onChange={(event) => setDraft((prev) => ({ ...prev, sort: event.target.value }))}
                  >
                    <option value="name">{t('Name')}</option>
                    {draftFields.map((field) => (
                      <option key={field.key} value={field.key}>
                        {field.label}
                      </option>
                    ))}
                    {draft.sort !== 'name' && !draftFields.some((field) => field.key === draft.sort) ? (
                      <option value={draft.sort}>{draft.sort}</option>
                    ) : null}
                  </select>
                </label>
                <label className="iq-field">
                  <span className="field-label">{t('Direction')}</span>
                  <select
                    contentEditable={false}
                    data-testid={`query-direction-${attrs.id}`}
                    value={draft.direction}
                    onChange={(event) =>
                      setDraft((prev) => ({ ...prev, direction: event.target.value === 'desc' ? 'desc' : 'asc' }))
                    }
                  >
                    <option value="asc">{t('Ascending')}</option>
                    <option value="desc">{t('Descending')}</option>
                  </select>
                </label>
                <label className="iq-field">
                  <span className="field-label">{t('Limit')}</span>
                  <input
                    type="number"
                    contentEditable={false}
                    min={1}
                    max={50}
                    step={1}
                    data-testid={`query-limit-${attrs.id}`}
                    value={draft.limit}
                    onChange={(event) => setDraft((prev) => ({ ...prev, limit: event.target.value }))}
                  />
                </label>
              </div>
              <div className="iq-form-actions">
                <button
                  type="button"
                  className="btn-small"
                  contentEditable={false}
                  data-testid={`query-cancel-${attrs.id}`}
                  onClick={() => setEditing(false)}
                >
                  {t('Cancel')}
                </button>
                <button
                  type="button"
                  className="btn-small primary"
                  contentEditable={false}
                  data-testid={`query-save-${attrs.id}`}
                  onClick={saveDraft}
                >
                  {t('Save')}
                </button>
              </div>
            </div>
          ) : null}
        </div>
        <div className="query-source" contentEditable={false} aria-hidden="true">
          <NodeViewContent className="query-source-content" />
        </div>
      </div>
    </NodeViewWrapper>
  );
}
