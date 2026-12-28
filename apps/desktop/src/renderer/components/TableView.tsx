import { useEffect, useMemo, useRef, useState } from 'react';
import type { EntityRecord, FieldDef, TagSchema } from '@endpaper/core';
import { languageLocale, useI18n } from '../i18n';
import type { SavedViewSnapshot } from '../savedViews';
import { tagAppearance } from '../tagAppearance';
import { formatComputedValue, isComputedType, isNumericFieldType } from '../computedDisplay';
import { SavedViewsBar } from './SavedViewsBar';

interface Props {
  notebookPath: string;
  entities: EntityRecord[];
  schema: TagSchema;
  tags: TagSchema[];
  entityLookup: Map<string, EntityRecord>;
  onOpenEntity: (entityId: string) => void;
  onOpenTagSettings: () => void;
  onPatchField: (entityId: string, field: string, value: unknown) => Promise<void>;
  onBulkUpdateField: (entityIds: string[], fieldKey: string, value: unknown) => Promise<void>;
  onBulkSetTag: (entityIds: string[], newTag: string | null) => Promise<void>;
  onBulkDelete: (entityIds: string[]) => Promise<void>;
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

function defaultBulkValue(def: FieldDef | null): unknown {
  if (!def) return '';
  if (def.type === 'checkbox') return false;
  if (def.type === 'number' || def.type === 'rating') return 0;
  if (def.type === 'choice') return def.options?.[0] ?? '';
  return '';
}

export function TableView({
  notebookPath,
  entities,
  schema,
  tags,
  entityLookup,
  onOpenEntity,
  onOpenTagSettings,
  onPatchField,
  onBulkUpdateField,
  onBulkSetTag,
  onBulkDelete,
  onError,
}: Props) {
  const { t, tc, language } = useI18n();
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState<SortState>({ key: 'name', dir: 'ascending' });
  const [hiddenColumns, setHiddenColumns] = useState<string[]>([]);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [bulkError, setBulkError] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkFieldKey, setBulkFieldKey] = useState(
    () => schema.fields.find((def) => !isComputedType(def.type))?.key ?? '',
  );
  const [bulkValue, setBulkValue] = useState<unknown>(() =>
    defaultBulkValue(schema.fields.find((def) => !isComputedType(def.type)) ?? null),
  );
  const [bulkTag, setBulkTag] = useState('');
  const selectAllRef = useRef<HTMLInputElement>(null);
  const collator = useMemo(() => new Intl.Collator(languageLocale(language), { numeric: true, sensitivity: 'base' }), [language]);

  const columns = useMemo(
    () => [
      { key: 'name', label: t('Name'), type: 'text' as const },
      ...schema.fields.map((def) => ({ key: def.key, label: def.label, type: def.type, def })),
    ],
    [schema, t],
  );
  const editableFields = useMemo(
    () => schema.fields.filter((def) => !isComputedType(def.type)),
    [schema.fields],
  );
  const activeBulkField = editableFields.find((def) => def.key === bulkFieldKey) ?? editableFields[0] ?? null;

  useEffect(() => {
    if (editableFields.length === 0) return;
    if (editableFields.some((def) => def.key === bulkFieldKey)) return;
    const first = editableFields[0];
    setBulkFieldKey(first.key);
    setBulkValue(defaultBulkValue(first));
  }, [bulkFieldKey, editableFields]);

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

  const selectedEntities = useMemo(
    () => entities.filter((entity) => selected.has(entity.id)),
    [entities, selected],
  );
  const selectedIds = selectedEntities.map((entity) => entity.id);
  const filteredSelected = filtered.filter((entity) => selected.has(entity.id)).length;
  const allFilteredSelected = filtered.length > 0 && filteredSelected === filtered.length;
  const someFilteredSelected = filteredSelected > 0 && !allFilteredSelected;
  const bulkRelationCandidates =
    activeBulkField?.type === 'relation'
      ? [...entityLookup.values()].filter((candidate) => candidate.tag === activeBulkField.targetTag)
      : [];

  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = someFilteredSelected;
  }, [someFilteredSelected]);

  useEffect(() => {
    setSelected((previous) => {
      if (previous.size === 0) return previous;
      const known = new Set(entities.map((entity) => entity.id));
      let changed = false;
      const next = new Set<string>();
      for (const id of previous) {
        if (known.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : previous;
    });
  }, [entities]);

  function toggleSelection(entityId: string, checked: boolean) {
    setBulkError('');
    setSelected((previous) => {
      const next = new Set(previous);
      if (checked) next.add(entityId);
      else next.delete(entityId);
      return next;
    });
  }

  function toggleSelectAll(checked: boolean) {
    setBulkError('');
    setSelected((previous) => {
      const next = new Set(previous);
      for (const entity of filtered) {
        if (checked) next.add(entity.id);
        else next.delete(entity.id);
      }
      return next;
    });
  }

  function changeBulkField(key: string) {
    setBulkError('');
    setBulkFieldKey(key);
    setBulkValue(defaultBulkValue(editableFields.find((def) => def.key === key) ?? null));
  }

  async function runBulk(action: () => Promise<void>) {
    setBulkBusy(true);
    setBulkError('');
    try {
      await action();
      setSelected(new Set());
    } catch (err) {
      setBulkError(err instanceof Error ? err.message : String(err));
    } finally {
      setBulkBusy(false);
    }
  }

  function applyBulkField() {
    if (!activeBulkField || selectedIds.length === 0) return;
    const raw = bulkValue;
    let value: unknown;
    switch (activeBulkField.type) {
      case 'number':
        value = Number(raw === '' || raw === undefined ? 0 : raw);
        break;
      case 'rating':
        value = Number(raw);
        break;
      case 'checkbox':
        value = Boolean(raw);
        break;
      default:
        value = String(raw ?? '');
    }
    void runBulk(() => onBulkUpdateField(selectedIds, activeBulkField.key, value));
  }

  function applyBulkTag() {
    if (selectedIds.length === 0) return;
    void runBulk(() => onBulkSetTag(selectedIds, bulkTag === '' ? null : bulkTag));
  }

  function deleteBulk() {
    if (selectedIds.length === 0) return;
    void runBulk(() => onBulkDelete(selectedIds));
  }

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
      {selectedEntities.length > 0 ? (
        <div className="bulk-bar" data-testid="bulk-bar" role="group" aria-label={t('Bulk actions')}>
          <div className="bulk-bar-head">
            <span className="bulk-count" data-testid="bulk-count">
              {t('{count} selected', { count: selectedEntities.length })}
            </span>
            <button
              type="button"
              className="btn-small"
              data-testid="bulk-clear"
              disabled={bulkBusy}
              onClick={() => {
                setSelected(new Set());
                setBulkError('');
              }}
            >
              {t('Clear selection')}
            </button>
          </div>
          <div className="bulk-groups">
            <div className="bulk-group">
              <span className="bulk-label">{t('Field')}</span>
              <select
                data-testid="bulk-field-select"
                aria-label={t('Bulk edit field')}
                value={activeBulkField?.key ?? ''}
                disabled={bulkBusy || editableFields.length === 0}
                onChange={(event) => changeBulkField(event.target.value)}
              >
                {editableFields.map((def) => (
                  <option key={def.key} value={def.key}>
                    {def.label}
                  </option>
                ))}
              </select>
              {activeBulkField ? (
                activeBulkField.type === 'checkbox' ? (
                  <input
                    type="checkbox"
                    data-testid="bulk-field-value"
                    aria-label={t('Bulk field value')}
                    checked={Boolean(bulkValue)}
                    disabled={bulkBusy}
                    onChange={(event) => setBulkValue(event.target.checked)}
                  />
                ) : activeBulkField.type === 'choice' ||
                  activeBulkField.type === 'rating' ||
                  activeBulkField.type === 'relation' ? (
                  <select
                    data-testid="bulk-field-value"
                    aria-label={t('Bulk field value')}
                    value={
                      activeBulkField.type === 'rating'
                        ? String(Number(bulkValue) || 0)
                        : String(bulkValue ?? '')
                    }
                    disabled={bulkBusy}
                    onChange={(event) =>
                      setBulkValue(
                        activeBulkField.type === 'rating' ? Number(event.target.value) : event.target.value,
                      )
                    }
                  >
                    {activeBulkField.type === 'choice'
                      ? (activeBulkField.options ?? []).map((option) => (
                          <option key={option} value={option}>
                            {option}
                          </option>
                        ))
                      : null}
                    {activeBulkField.type === 'rating'
                      ? [0, 1, 2, 3, 4, 5].map((n) => (
                          <option key={n} value={n}>
                            {n === 0 ? t('None') : stars(n)}
                          </option>
                        ))
                      : null}
                    {activeBulkField.type === 'relation' ? (
                      <>
                        <option value="">{t('None')}</option>
                        {bulkRelationCandidates.map((candidate) => (
                          <option key={candidate.id} value={candidate.id}>
                            {candidate.name}
                          </option>
                        ))}
                      </>
                    ) : null}
                  </select>
                ) : (
                  <input
                    type={
                      activeBulkField.type === 'number'
                        ? 'number'
                        : activeBulkField.type === 'date'
                          ? 'date'
                          : 'text'
                    }
                    data-testid="bulk-field-value"
                    aria-label={t('Bulk field value')}
                    value={String(bulkValue ?? '')}
                    disabled={bulkBusy}
                    onChange={(event) => setBulkValue(event.target.value)}
                  />
                )
              ) : (
                <input
                  type="text"
                  data-testid="bulk-field-value"
                  aria-label={t('Bulk field value')}
                  value=""
                  disabled
                  readOnly
                />
              )}
              <button
                type="button"
                className="btn-small primary"
                data-testid="bulk-apply-field"
                disabled={bulkBusy || !activeBulkField}
                onClick={applyBulkField}
              >
                {t('Apply to selected')}
              </button>
            </div>
            <div className="bulk-group">
              <span className="bulk-label">{t('Tag')}</span>
              <select
                data-testid="bulk-tag-select"
                aria-label={t('Bulk edit tag')}
                value={bulkTag}
                disabled={bulkBusy}
                onChange={(event) => {
                  setBulkTag(event.target.value);
                  setBulkError('');
                }}
              >
                <option value="">{t('No tag')}</option>
                {tags.map((tag) => (
                  <option key={tag.name} value={tag.name}>
                    #{tag.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn-small primary"
                data-testid="bulk-apply-tag"
                disabled={bulkBusy}
                onClick={applyBulkTag}
              >
                {t('Apply to selected')}
              </button>
            </div>
            <div className="bulk-group">
              <button
                type="button"
                className="btn-small danger"
                data-testid="bulk-delete"
                disabled={bulkBusy}
                onClick={deleteBulk}
              >
                {t('Delete selected entities')}
              </button>
            </div>
          </div>
          {bulkError ? (
            <p className="bulk-error" role="alert" data-testid="bulk-error">
              {tc(bulkError)}
            </p>
          ) : null}
        </div>
      ) : null}
      <div className="table-scroll">
        <table className="data-table" id="bookTable">
          <caption className="sr-only">{t('#{tag} entities, sortable by column', { tag: schema.name })}</caption>
          <thead>
            <tr>
              <th className="select-cell" scope="col">
                <input
                  ref={selectAllRef}
                  type="checkbox"
                  data-testid="select-all-entities"
                  aria-label={t('Select all filtered entities')}
                  checked={allFilteredSelected}
                  disabled={filtered.length === 0}
                  onChange={(event) => toggleSelectAll(event.target.checked)}
                />
              </th>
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
                <td className="select-cell">
                  <input
                    type="checkbox"
                    data-testid={`select-entity-${entity.id}`}
                    aria-label={t('Select {name}', { name: entity.name })}
                    checked={selected.has(entity.id)}
                    onChange={(event) => toggleSelection(entity.id, event.target.checked)}
                  />
                </td>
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
