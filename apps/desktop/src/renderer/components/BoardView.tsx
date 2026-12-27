import { useMemo, useState } from 'react';
import type { EntityRecord, TagSchema } from '@endpaper/core';
import { useI18n } from '../i18n';

interface Props {
  entities: EntityRecord[];
  schema: TagSchema;
  onOpenTagSettings: () => void;
}

function stars(value: unknown): string {
  const n = Math.max(0, Math.min(5, Number(value) || 0));
  return '★'.repeat(n) + '☆'.repeat(5 - n);
}

export function BoardView({ entities, schema, onOpenTagSettings }: Props) {
  const { t } = useI18n();
  const [filter, setFilter] = useState('');
  const groupDef = schema.fields.find((f) => f.type === 'choice');
  const extraDefs = schema.fields.filter((f) => f.type !== 'choice' && f.type !== 'rating');
  const ratingDef = schema.fields.find((f) => f.type === 'rating');

  const filtered = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!needle) return entities;
    return entities.filter((entity) => {
      if (entity.name.toLowerCase().includes(needle)) return true;
      return Object.values(entity.fields).some((value) => String(value).toLowerCase().includes(needle));
    });
  }, [entities, filter]);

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

  const noun = entities.length === 1 ? t('entity') : t('entities');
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
        <div className={`tag-icon tag-icon-${schema.name}`} aria-hidden="true">
          ▤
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
      </div>
      <div className="board">
        {columns.map((column) => {
          const items = groupDef ? filtered.filter((entity) => String(entity.fields[groupDef.key] ?? '') === column.key) : filtered;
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
              {items.map((entity) => (
                <article className="board-card" key={entity.id} tabIndex={0} data-testid={`board-card-${entity.id}`}>
                  <div className="card-title">
                    <span className="entity-glyph" aria-hidden="true">
                      ▤
                    </span>
                    <span>{entity.name}</span>
                  </div>
                  {extraDefs.length > 0 ? (
                    <p className="card-meta">
                      {extraDefs
                        .map((def) => `${def.label}: ${String(entity.fields[def.key] ?? '—') || '—'}`)
                        .join(' · ')}
                    </p>
                  ) : null}
                  <div className="card-foot">
                    <span className={`tag tag-${schema.name}`}>#{schema.name}</span>
                    {ratingDef ? <span className="card-rating">{stars(entity.fields[ratingDef.key])}</span> : null}
                  </div>
                </article>
              ))}
              {items.length === 0 ? <p className="board-empty">{t('No #{tag} here', { tag: schema.name })}</p> : null}
            </section>
          );
        })}
      </div>
    </div>
  );
}
