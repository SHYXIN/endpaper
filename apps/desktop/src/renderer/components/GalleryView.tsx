import { useEffect, useMemo, useState } from 'react';
import type { EntityRecord, TagSchema } from '@endpaper/core';
import { fieldDisplayValue } from '../fieldDisplay';
import { useI18n } from '../i18n';
import { tagAppearance } from '../tagAppearance';

interface Props {
  entities: EntityRecord[];
  schema: TagSchema;
  entityLookup: Map<string, EntityRecord>;
  onOpenEntity: (entityId: string) => void;
  onOpenTagSettings: () => void;
}

/** Cards rendered before Show more adds another chunk (P3-06). */
const GALLERY_CHUNK = 50;

export function GalleryView({
  entities,
  schema,
  entityLookup,
  onOpenEntity,
  onOpenTagSettings,
}: Props) {
  const { t } = useI18n();
  const [filter, setFilter] = useState('');
  const [visibleCount, setVisibleCount] = useState(GALLERY_CHUNK);
  const appearance = tagAppearance(schema);
  const labels = useMemo(
    () => ({ missing: t('Missing entity'), yes: t('Yes'), no: t('No') }),
    [t],
  );
  const filtered = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!needle) return entities;
    return entities.filter((entity) => {
      if (entity.name.toLowerCase().includes(needle)) return true;
      return schema.fields.some((def) => {
        const display = fieldDisplayValue(def, entity.fields[def.key], entityLookup, labels);
        return display !== '—' && display.toLowerCase().includes(needle);
      });
    });
  }, [entities, entityLookup, filter, labels, schema.fields]);
  useEffect(() => {
    setVisibleCount(GALLERY_CHUNK);
  }, [filter]);
  const visible = filtered.slice(0, visibleCount);
  const noun = entities.length === 1 ? t('entity') : t('entities');

  return (
    <div className="data-inner" data-testid="gallery-view">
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
            {t('{count} {noun} shown as cards. Select a card to edit its fields.', {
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

      <div className="data-toolbar">
        <input
          className="filter-input"
          data-testid="gallery-filter"
          type="search"
          placeholder={t('Filter #{tag}…', { tag: schema.name })}
          aria-label={t('Filter #{tag}', { tag: schema.name })}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        <span className="toolbar-count" data-testid="gallery-count">
          {t('{shown} of {total}', { shown: filtered.length, total: entities.length })}
        </span>
      </div>

      <div className="gallery-grid">
        {visible.map((entity) => (
          <button
            key={entity.id}
            type="button"
            className="gallery-card"
            data-testid={`gallery-card-${entity.id}`}
            aria-label={t('Edit {name}', { name: entity.name })}
            onClick={() => onOpenEntity(entity.id)}
          >
            <span className="gallery-card-head">
              <span className="entity-glyph gallery-card-icon" aria-hidden="true">
                {appearance.glyph}
              </span>
              <span className="gallery-card-title">{entity.name}</span>
            </span>
            <span className="gallery-fields">
              {schema.fields.map((def) => {
                const raw = entity.fields[def.key];
                const computed = def.type === 'formula' || def.type === 'rollup';
                const missingRelation =
                  def.type === 'relation' && typeof raw === 'string' && raw !== '' && !entityLookup.has(raw);
                return (
                  <span className="gallery-field" data-field={def.key} key={def.key}>
                    <span className="gallery-field-label">{def.label}</span>
                    <span
                      className={`gallery-field-value${computed ? ' is-computed' : ''}${missingRelation ? ' is-missing' : ''}`}
                      data-testid={`gallery-value-${entity.id}-${def.key}`}
                    >
                      {fieldDisplayValue(def, raw, entityLookup, labels)}
                    </span>
                  </span>
                );
              })}
              {schema.fields.length === 0 ? (
                <span className="gallery-no-fields">{t('This tag has no typed fields yet.')}</span>
              ) : null}
            </span>
            <span className="gallery-card-foot">
              <span
                className="tag tag-tint tag-glyph"
                data-color={appearance.color}
                data-icon={appearance.icon}
              >
                #{schema.name}
              </span>
            </span>
          </button>
        ))}
      </div>

      {filtered.length > visible.length ? (
        <div className="show-more-row">
          <button
            type="button"
            className="btn-secondary"
            data-testid="gallery-show-more"
            onClick={() => setVisibleCount((count) => count + GALLERY_CHUNK)}
          >
            {t('Show more cards ({remaining} remaining)', { remaining: filtered.length - visible.length })}
          </button>
        </div>
      ) : null}

      {filtered.length === 0 ? (
        <p className="empty-note gallery-empty" data-testid="gallery-empty">
          {entities.length === 0 || !filter.trim()
            ? t('No #{tag} entities yet.', { tag: schema.name })
            : t('No #{tag} entities match this filter.', { tag: schema.name })}
        </p>
      ) : null}
    </div>
  );
}
