import { useEffect, useMemo, useState } from 'react';
import type { EntityRecord, SavedView, SavedViewInput, TagSchema } from '@endpaper/core';
import { languageLocale, useI18n } from '../i18n';
import type { SavedViewSnapshot } from '../savedViews';
import { tagAppearance } from '../tagAppearance';
import { formatComputedValue, isComputedType, isNumericFieldType } from '../computedDisplay';
import { SavedViewsBar } from './SavedViewsBar';

interface Props {
  entities: EntityRecord[];
  schema: TagSchema;
  savedViews: SavedView[];
  onCreateSavedView: (draft: SavedViewInput) => Promise<SavedView>;
  onDeleteSavedView: (id: string) => Promise<void>;
  entityLookup: Map<string, EntityRecord>;
  onOpenEntity: (entityId: string) => void;
  onOpenTagSettings: () => void;
}

/** Cards rendered per column before Show more adds another chunk (P3-06). */
const BOARD_CHUNK = 25;

function stars(value: unknown): string {
  const n = Math.max(0, Math.min(5, Number(value) || 0));
  return '★'.repeat(n) + '☆'.repeat(5 - n);
}

export function BoardView({
  entities,
  schema,
  savedViews,
  onCreateSavedView,
  onDeleteSavedView,
  entityLookup,
  onOpenEntity,
  onOpenTagSettings,
}: Props) {
  const { t, language } = useI18n();
  const [filter, setFilter] = useState('');
  const [sortField, setSortField] = useState('name');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('asc');
  const [hiddenColumns, setHiddenColumns] = useState<string[]>([]);
  const [visibleLimit, setVisibleLimit] = useState(BOARD_CHUNK);
  const groupDef = schema.fields.find((f) => f.type === 'choice');
  const ratingDef = schema.fields.find((f) => f.type === 'rating');
  const fieldByKey = useMemo(() => new Map(schema.fields.map((field) => [field.key, field])), [schema.fields]);
  const columnFields = useMemo(() => {
    const keys = new Set(
      schema.fields
        .filter((field) => field.type !== 'choice' && field.type !== 'rating')
        .map((field) => field.key),
    );
    if (ratingDef) keys.add(ratingDef.key);
    return schema.fields.filter((field) => keys.has(field.key));
  }, [schema.fields, ratingDef]);
  const extraDefs = useMemo(() => columnFields.filter((field) => field.type !== 'rating'), [columnFields]);
  const visibleFields = useMemo(
    () => columnFields.filter((field) => !hiddenColumns.includes(field.key)),
    [columnFields, hiddenColumns],
  );
  const visibleFieldKeys = useMemo(() => new Set(visibleFields.map((field) => field.key)), [visibleFields]);
  const visibleExtraDefs = extraDefs.filter((field) => visibleFieldKeys.has(field.key));
  const visibleRatingDef = ratingDef && visibleFieldKeys.has(ratingDef.key) ? ratingDef : null;
  const effectiveSortField =
    sortField === 'name' || visibleFieldKeys.has(sortField) ? sortField : 'name';
  const effectiveSortDirection: 'asc' | 'desc' =
    effectiveSortField === sortField ? sortDirection : 'asc';
  const snapshot = useMemo<SavedViewSnapshot>(
    () => ({
      filter,
      sortField: effectiveSortField,
      sortDirection: effectiveSortDirection,
      columns: ['name', ...visibleFields.map((field) => field.key)],
    }),
    [filter, effectiveSortField, effectiveSortDirection, visibleFields],
  );
  const collator = useMemo(() => new Intl.Collator(languageLocale(language), { numeric: true, sensitivity: 'base' }), [language]);

  const filtered = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    let rows = entities;
    if (needle) {
      rows = entities.filter((entity) => {
          if (entity.name.toLowerCase().includes(needle)) return true;
          return Object.entries(entity.fields).some(([key, value]) => {
            if (value === null || value === undefined) return false;
            const def = fieldByKey.get(key);
          const text =
            def?.type === 'relation' && typeof value === 'string' && value
              ? (entityLookup.get(value)?.name ?? value)
              : String(value);
          return text.toLowerCase().includes(needle);
        });
      });
    }
    const sortDef = effectiveSortField === 'name' ? null : fieldByKey.get(effectiveSortField);
    const numeric = isNumericFieldType(sortDef?.type);
    const factor = effectiveSortDirection === 'asc' ? 1 : -1;
    const valueOf = (entity: EntityRecord) => {
      if (effectiveSortField === 'name') return entity.name;
      const raw = entity.fields[effectiveSortField];
      if (sortDef?.type === 'relation') {
        return typeof raw === 'string' && raw ? (entityLookup.get(raw)?.name ?? '') : '';
      }
      return numeric ? Number(raw) || 0 : String(raw ?? '');
    };
    return [...rows].sort((a, b) => {
      const av = valueOf(a);
      const bv = valueOf(b);
      const primary = numeric ? Number(av) - Number(bv) : collator.compare(String(av), String(bv));
      if (primary !== 0) return factor * primary;
      const byName = collator.compare(a.name, b.name);
      if (byName !== 0) return factor * byName;
      if (a.id === b.id) return 0;
      return factor * (a.id < b.id ? -1 : 1);
    });
  }, [entities, filter, effectiveSortField, effectiveSortDirection, fieldByKey, collator, entityLookup]);

  useEffect(() => {
    setVisibleLimit(BOARD_CHUNK);
  }, [filter, effectiveSortField, effectiveSortDirection, hiddenColumns]);

  function toggleColumn(key: string) {
    if (key === 'name') return;
    const hiding = !hiddenColumns.includes(key);
    setHiddenColumns((prev) =>
      hiding ? [...prev.filter((item) => item !== key), key] : prev.filter((item) => item !== key),
    );
    if (hiding && sortField === key) {
      setSortField('name');
      setSortDirection('asc');
    }
  }

  function applySnapshot(next: SavedViewSnapshot) {
    setFilter(next.filter);
    setSortField(next.sortField);
    setSortDirection(next.sortDirection);
    setHiddenColumns(
      columnFields.filter((field) => !next.columns.includes(field.key)).map((field) => field.key),
    );
  }

  const columns = useMemo(() => {
    if (!groupDef) return [{ key: 'all', label: t('All') }];
    const options = [...(groupDef.options ?? [])];
    const seen = new Set(options);
    for (const entity of entities) {
      const value = String(entity.fields[groupDef.key] ?? '');
      if (value && !seen.has(value)) {
        seen.add(value);
        options.push(value);
      }
    }
    return options.map((option) => ({ key: option, label: option }));
  }, [entities, groupDef, t]);

  const grouped = useMemo(() => {
    if (!groupDef) return null;
    const map = new Map<string, EntityRecord[]>();
    for (const entity of filtered) {
      const key = String(entity.fields[groupDef.key] ?? '');
      const list = map.get(key);
      if (list) list.push(entity);
      else map.set(key, [entity]);
    }
    return map;
  }, [filtered, groupDef]);

  const boardRemaining = useMemo(() => {
    if (!grouped) return Math.max(0, filtered.length - visibleLimit);
    let remaining = 0;
    for (const column of columns) {
      remaining += Math.max(0, (grouped.get(column.key)?.length ?? 0) - visibleLimit);
    }
    return remaining;
  }, [columns, filtered.length, grouped, visibleLimit]);

  const noun = entities.length === 1 ? t('entity') : t('entities');
  const appearance = tagAppearance(schema);
  const description = groupDef
    ? t('{count} {noun} grouped by {field}. Change a status in the sentence or table and the card moves.', {
        count: entities.length,
        noun,
        field: groupDef.label,
      })
    : t('{count} {noun}. Change a status in the sentence or table and the card moves.', { count: entities.length, noun });

  return (
    <div className="data-inner" data-testid="board-view">
      <div className="tag-head">
        <div
          className="tag-icon tag-tint"
          data-testid="tag-header-icon"
          data-icon={appearance.icon}
          data-color={appearance.color}
          aria-hidden="true"
        >
          {appearance.glyph}
        </div>
        <div>
          <p className="eyebrow">{t('Tags ›')}</p>
          <h1>#{schema.name}</h1>
          <p className="tag-desc">{description}</p>
        </div>
        <div className="tag-head-actions">
          <button type="button" className="btn-secondary" data-testid="tag-settings-button" onClick={onOpenTagSettings}>
            {t('Tag settings')}
          </button>
        </div>
      </div>
      <SavedViewsBar
        schema={schema}
        fields={columnFields}
        savedViews={savedViews}
        onCreate={onCreateSavedView}
        onDelete={onDeleteSavedView}
        kind="board"
        snapshot={snapshot}
        onApply={applySnapshot}
        onToggleColumn={toggleColumn}
      />
      <div className="data-toolbar">
        <input
          className="filter-input"
          data-testid="board-filter"
          type="search"
          placeholder={t('Filter #{tag}…', { tag: schema.name })}
          aria-label={t('Filter #{tag}', { tag: schema.name })}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        <span className="toolbar-count" data-testid="board-count">
          {t('{shown} of {total}', { shown: filtered.length, total: entities.length })}
        </span>
        <div className="board-sort-controls">
          <label className="board-sort-field">
            <span className="board-sort-label">{t('Sort')}</span>
            <select
              className="toolbar-select"
              data-testid="board-sort-field"
              aria-label={t('Sort')}
              value={effectiveSortField}
              onChange={(event) => setSortField(event.target.value)}
            >
              <option value="name">{t('Name')}</option>
              {visibleFields.map((field) => (
                <option key={field.key} value={field.key}>
                  {field.label}
                </option>
              ))}
            </select>
          </label>
          <label className="board-sort-field">
            <span className="board-sort-label">{t('Direction')}</span>
            <select
              className="toolbar-select"
              data-testid="board-sort-direction"
              aria-label={t('Direction')}
              value={effectiveSortDirection}
              onChange={(event) => {
                if (sortField !== 'name' && !visibleFieldKeys.has(sortField)) setSortField('name');
                setSortDirection(event.target.value === 'desc' ? 'desc' : 'asc');
              }}
            >
              <option value="asc">{t('Ascending')}</option>
              <option value="desc">{t('Descending')}</option>
            </select>
          </label>
        </div>
      </div>
      <div className="board">
        {columns.map((column) => {
          const items = grouped ? grouped.get(column.key) ?? [] : filtered;
          const visibleItems = items.slice(0, visibleLimit);
          return (
            <section className="board-col" key={column.key} aria-label={column.label} data-testid={`board-col-${column.key}`}>
              <header className="board-col-head">
                <span className="chip chip-status" data-status={column.label}>
                  {column.label}
                </span>
                <span className="board-count" data-testid={`board-count-${column.key}`}>
                  {items.length}
                </span>
              </header>
              {visibleItems.map((entity) => (
                <article className="board-card" key={entity.id} tabIndex={0} data-testid={`board-card-${entity.id}`}>
                  <div className="card-title">
                    <span className="entity-glyph" data-color={appearance.color} aria-hidden="true">
                      {appearance.glyph}
                    </span>
                    <span>{entity.name}</span>
                  </div>
                  {visibleExtraDefs.length > 0 ? (
                    <p className="card-meta">
                      {visibleExtraDefs.map((def, index) => {
                        const raw = entity.fields[def.key];
                        const isRelation = def.type === 'relation';
                        const isComputed = isComputedType(def.type);
                        const target =
                          isRelation && typeof raw === 'string' && raw ? entityLookup.get(raw) : undefined;
                        const display = isComputed
                          ? formatComputedValue(raw)
                          : isRelation
                          ? raw === '' || raw === undefined || raw === null
                            ? '—'
                            : target
                              ? target.name
                              : t('Missing entity')
                          : String(raw ?? '—') || '—';
                        return (
                          <span key={def.key} className="card-meta-item">
                            {index > 0 ? ' · ' : ''}
                            {def.label}:{' '}
                            {isRelation && target ? (
                              <button
                                type="button"
                                className="relation-link"
                                data-testid={`board-relation-${entity.id}-${def.key}`}
                                title={t('Open {label}', { label: target.name })}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  onOpenEntity(target.id);
                                }}
                              >
                                {target.name}
                              </button>
                            ) : (
                              <span
                                className={
                                  isComputed
                                    ? 'computed-value'
                                    : isRelation && raw
                                      ? 'relation-missing'
                                      : undefined
                                }
                                data-testid={isComputed ? `board-computed-${entity.id}-${def.key}` : undefined}
                              >
                                {display}
                              </span>
                            )}
                          </span>
                        );
                      })}
                    </p>
                  ) : null}
                  <div className="card-foot">
                    <span className="tag tag-tint tag-glyph" data-color={appearance.color} data-icon={appearance.icon}>
                      #{schema.name}
                    </span>
                    {visibleRatingDef ? <span className="card-rating">{stars(entity.fields[visibleRatingDef.key])}</span> : null}
                  </div>
                </article>
              ))}
              {items.length === 0 ? <p className="board-empty">{t('No #{tag} here', { tag: schema.name })}</p> : null}
            </section>
          );
        })}
      </div>
      {boardRemaining > 0 ? (
        <div className="show-more-row">
          <button
            type="button"
            className="btn-secondary"
            data-testid="board-show-more"
            onClick={() => setVisibleLimit((count) => count + BOARD_CHUNK)}
          >
            {t('Show more cards ({remaining} remaining)', { remaining: boardRemaining })}
          </button>
        </div>
      ) : null}
    </div>
  );
}
