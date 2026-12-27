import { useMemo, useState } from 'react';
import type { EntityRecord, TagSchema } from '@endpaper/core';
import { languageLocale, useI18n } from '../i18n';
import type { SavedViewSnapshot } from '../savedViews';
import { tagAppearance } from '../tagAppearance';
import { formatComputedValue, isComputedType, isNumericFieldType } from '../computedDisplay';
import { SavedViewsBar } from './SavedViewsBar';

interface Props {
  notebookPath: string;
  entities: EntityRecord[];
  schema: TagSchema;
  entityLookup: Map<string, EntityRecord>;
  onOpenEntity: (entityId: string) => void;
  onOpenTagSettings: () => void;
  onPatchField: (entityId: string, field: string, value: unknown) => Promise<void>;
  onError: (message: string) => void;
}

interface SortState {
  key: string;
  dir: 'ascending' | 'descending';
}

function stars(value: unknown): string {
  const n = Math.max(0, Math.min(5, Number(value) || 0));
  return '★'.repeat(n) + '☆'.repeat(5 - n);
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '';
  return String(value);
}

export function TableView({
  notebookPath,
  entities,
  schema,
  entityLookup,
  onOpenEntity,
  onOpenTagSettings,
  onPatchField,
  onError,
}: Props) {
  const { t, language } = useI18n();
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState<SortState>({ key: 'name', dir: 'ascending' });
  const [hiddenColumns, setHiddenColumns] = useState<string[]>([]);
  const collator = useMemo(() => new Intl.Collator(languageLocale(language), { numeric: true, sensitivity: 'base' }), [language]);

  const columns = useMemo(
    () => [
      { key: 'name', label: t('Name'), type: 'text' as const },
      ...schema.fields.map((def) => ({ key: def.key, label: def.label, type: def.type, def })),
    ],
    [schema, t],
  );

  const visibleColumns = useMemo(
    () => columns.filter((column) => column.key === 'name' || !hiddenColumns.includes(column.key)),
    [columns, hiddenColumns],
  );
  const visibleFieldKeys = useMemo(() => new Set(visibleColumns.map((column) => column.key)), [visibleColumns]);
  const visibleFields = useMemo(
    () => schema.fields.filter((field) => visibleFieldKeys.has(field.key)),
    [schema.fields, visibleFieldKeys],
  );
  const effectiveSort = useMemo<SortState>(
    () =>
      visibleColumns.some((column) => column.key === sort.key)
        ? sort
        : { key: 'name', dir: 'ascending' },
    [visibleColumns, sort],
  );
  const snapshot = useMemo<SavedViewSnapshot>(
    () => ({
      filter,
      sortField: effectiveSort.key,
      sortDirection: effectiveSort.dir === 'ascending' ? 'asc' : 'desc',
      columns: visibleColumns.map((column) => column.key),
    }),
    [filter, effectiveSort, visibleColumns],
  );

  const noun = entities.length === 1 ? t('entity') : t('entities');
  const appearance = tagAppearance(schema);

  const filtered = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    let rows = entities;
    if (needle) {
      rows = rows.filter((entity) => {
        if (entity.name.toLowerCase().includes(needle)) return true;
        return Object.entries(entity.fields).some(([key, value]) => {
          if (value === null || value === undefined) return false;
          const def = schema.fields.find((field) => field.key === key);
          const text =
            def?.type === 'relation' && typeof value === 'string' && value
              ? (entityLookup.get(value)?.name ?? value)
              : String(value);
          return text.toLowerCase().includes(needle);
        });
      });
    }
    const factor = effectiveSort.dir === 'ascending' ? 1 : -1;
    const valueOf = (entity: EntityRecord) => {
      if (effectiveSort.key === 'name') return entity.name;
      const def = schema.fields.find((f) => f.key === effectiveSort.key);
      const raw = entity.fields[effectiveSort.key];
      if (isNumericFieldType(def?.type)) return Number(raw) || 0;
      if (def?.type === 'relation') {
        return typeof raw === 'string' && raw ? (entityLookup.get(raw)?.name ?? '') : '';
      }
      return String(raw ?? '');
    };
    const numeric =
      effectiveSort.key !== 'name' &&
      isNumericFieldType(schema.fields.find((f) => f.key === effectiveSort.key)?.type);
    return [...rows].sort((a, b) => {
      const av = valueOf(a);
      const bv = valueOf(b);
      if (numeric) return factor * (Number(av) - Number(bv));
      return factor * collator.compare(String(av), String(bv));
    });
  }, [entities, filter, effectiveSort, schema, collator, entityLookup]);

  function toggleSort(key: string) {
    setSort({ key, dir: effectiveSort.key === key && effectiveSort.dir === 'ascending' ? 'descending' : 'ascending' });
  }

  function toggleColumn(key: string) {
    if (key === 'name') return;
    const hiding = !hiddenColumns.includes(key);
    setHiddenColumns((prev) =>
      hiding ? [...prev.filter((item) => item !== key), key] : prev.filter((item) => item !== key),
    );
    if (hiding && sort.key === key) setSort({ key: 'name', dir: 'ascending' });
  }

  function applySnapshot(next: SavedViewSnapshot) {
    setFilter(next.filter);
    setSort({ key: next.sortField, dir: next.sortDirection === 'asc' ? 'ascending' : 'descending' });
    setHiddenColumns(
      columns
        .filter((column) => column.key !== 'name' && !next.columns.includes(column.key))
        .map((column) => column.key),
    );
  }

  function patch(entityId: string, field: string, value: unknown) {
    void onPatchField(entityId, field, value).catch((err) => onError(err instanceof Error ? err.message : String(err)));
  }

  return (
    <div className="data-inner" data-testid="table-view">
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
          <p className="tag-desc">
            {t('{count} {noun} in one local SQLite file. Edit a field here or in the sentence; both read the same rows.', {
              count: entities.length,
              noun,
            })}
          </p>
        </div>
        <div className="tag-head-actions">
          <button type="button" className="btn-secondary" data-testid="tag-settings-button" onClick={onOpenTagSettings}>
            {t('Tag settings')}
          </button>
        </div>
      </div>
      <SavedViewsBar
        notebookPath={notebookPath}
        schema={schema}
        fields={schema.fields}
        kind="table"
        snapshot={snapshot}
        onApply={applySnapshot}
        onToggleColumn={toggleColumn}
      />
      <div className="data-toolbar">
        <input
          className="filter-input"
          data-testid="table-filter"
          type="search"
          placeholder={t('Filter #{tag}…', { tag: schema.name })}
          aria-label={t('Filter #{tag}', { tag: schema.name })}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        <span className="toolbar-count" data-testid="table-count">
          {t('{shown} of {total}', { shown: filtered.length, total: entities.length })}
        </span>
      </div>
      <div className="table-scroll">
        <table className="data-table" id="bookTable">
          <caption className="sr-only">{t('#{tag} entities, sortable by column', { tag: schema.name })}</caption>
          <thead>
            <tr>
              {visibleColumns.map((column) => {
                const active = effectiveSort.key === column.key;
                return (
                  <th key={column.key} scope="col" data-type={isNumericFieldType(column.type) ? 'number' : 'text'} aria-sort={active ? effectiveSort.dir : undefined}>
                    <button type="button" data-testid={`sort-${column.key}`} aria-description={t('Sortable')} onClick={() => toggleSort(column.key)}>
                      {column.label}
                      {active ? <span aria-hidden="true">{effectiveSort.dir === 'ascending' ? ' ↑' : ' ↓'}</span> : null}
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {filtered.map((entity) => (
              <tr key={entity.id} data-entity-id={entity.id} data-testid={`table-row-${entity.id}`}>
                <td className="cell-name" data-bind={`${entity.id}.name`}>
                  {entity.name}
                </td>
                {visibleFields.map((def) => {
                  const value = entity.fields[def.key];
                  if (isComputedType(def.type)) {
                    return (
                      <td key={def.key} className="cell-computed" data-field={def.key} data-computed-type={def.type}>
                        <span
                          className="computed-value"
                          data-testid={`table-${entity.id}-${def.key}`}
                          title={t('Computed field (read-only)')}
                        >
                          {formatComputedValue(value)}
                        </span>
                      </td>
                    );
                  }
                  if (def.type === 'relation') {
                    const raw = typeof value === 'string' ? value : '';
                    const target = raw ? entityLookup.get(raw) : undefined;
                    const candidates = [...entityLookup.values()].filter((candidate) => candidate.tag === def.targetTag);
                    const currentIsCandidate = raw !== '' && candidates.some((candidate) => candidate.id === raw);
                    return (
                      <td key={def.key} data-field={def.key} className="cell-relation">
                        <div className="relation-cell">
                          {raw === '' ? (
                            <span className="relation-empty">—</span>
                          ) : target ? (
                            <button
                              type="button"
                              className="relation-link"
                              data-testid={`relation-${entity.id}-${def.key}`}
                              title={t('Open {label}', { label: target.name })}
                              onClick={() => onOpenEntity(target.id)}
                            >
                              {target.name}
                            </button>
                          ) : (
                            <span className="relation-missing" data-testid={`relation-${entity.id}-${def.key}`}>
                              {t('Missing entity')}
                            </span>
                          )}
                          <select
                            className="cell-select cell-select-relation"
                            data-field={def.key}
                            data-testid={`table-${entity.id}-${def.key}`}
                            aria-label={t('{label} for {name}', { label: def.label, name: entity.name })}
                            value={raw}
                            onChange={(event) => patch(entity.id, def.key, event.target.value)}
                          >
                            <option value="">{t('None')}</option>
                            {candidates.map((candidate) => (
                              <option key={candidate.id} value={candidate.id}>
                                {candidate.name}
                              </option>
                            ))}
                            {raw !== '' && !currentIsCandidate ? (
                              <option value={raw}>
                                {target ? `${target.name} (#${target.tag})` : t('Missing entity')}
                              </option>
                            ) : null}
                          </select>
                        </div>
                      </td>
                    );
                  }
                  if (def.type === 'choice') {
                    return (
                      <td key={def.key} data-field={def.key}>
                        <select
                          className="cell-select"
                          data-field={def.key}
                          data-testid={`table-${entity.id}-${def.key}`}
                          aria-label={t('{label} for {name}', { label: def.label, name: entity.name })}
                          value={String(value ?? '')}
                          onChange={(event) => patch(entity.id, def.key, event.target.value)}
                        >
                          {(def.options ?? []).map((option) => (
                            <option key={option} value={option}>
                              {option}
                            </option>
                          ))}
                        </select>
                      </td>
                    );
                  }
                  if (def.type === 'rating') {
                    return (
                      <td key={def.key} className="cell-rating" data-field={def.key} data-value={Number(value) || 0}>
                        <select
                          className="cell-select cell-select-rating"
                          data-field={def.key}
                          data-testid={`table-${entity.id}-${def.key}`}
                          aria-label={t('{label} for {name}', { label: def.label, name: entity.name })}
                          value={Number(value) || 0}
                          onChange={(event) => patch(entity.id, def.key, Number(event.target.value))}
                        >
                          {[0, 1, 2, 3, 4, 5].map((n) => (
                            <option key={n} value={n}>
                              {n === 0 ? t('None') : stars(n)}
                            </option>
                          ))}
                        </select>
                      </td>
                    );
                  }
                  if (def.type === 'checkbox') {
                    return (
                      <td key={def.key} data-field={def.key}>
                        <input
                          type="checkbox"
                          data-field={def.key}
                          data-testid={`table-${entity.id}-${def.key}`}
                          aria-label={t('{label} for {name}', { label: def.label, name: entity.name })}
                          checked={Boolean(value)}
                          onChange={(event) => patch(entity.id, def.key, event.target.checked)}
                        />
                      </td>
                    );
                  }
                  if (def.type === 'date') {
                    return (
                      <td key={def.key} data-field={def.key}>
                        <input
                          key={`${entity.id}-${def.key}-${formatValue(value)}`}
                          type="date"
                          className="cell-input cell-input-date"
                          data-field={def.key}
                          data-testid={`table-${entity.id}-${def.key}`}
                          aria-label={t('{label} for {name}', { label: def.label, name: entity.name })}
                          defaultValue={formatValue(value)}
                          onBlur={(event) => {
                            const next = event.target.value;
                            if (next !== formatValue(value)) patch(entity.id, def.key, next);
                          }}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') event.currentTarget.blur();
                          }}
                        />
                      </td>
                    );
                  }
                  return (
                    <td key={def.key} data-field={def.key}>
                      <input
                        key={`${entity.id}-${def.key}-${formatValue(value)}`}
                        className="cell-input"
                        data-field={def.key}
                        data-testid={`table-${entity.id}-${def.key}`}
                        aria-label={t('{label} for {name}', { label: def.label, name: entity.name })}
                        defaultValue={formatValue(value)}
                        onBlur={(event) => {
                          const next = def.type === 'number' ? Number(event.target.value) : event.target.value;
                          if (String(next) !== formatValue(value)) patch(entity.id, def.key, Number.isNaN(next) ? 0 : next);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') event.currentTarget.blur();
                        }}
                      />
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {filtered.length === 0 ? (
        <p className="empty-note table-empty">{t('No #{tag} entities match this filter.', { tag: schema.name })}</p>
      ) : null}
    </div>
  );
}
