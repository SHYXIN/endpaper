import { useEffect, useMemo, useRef, useState } from 'react';
import {
  earliestIsoDate,
  getCalendarMonthGrid,
  isIsoDate,
  monthOfIsoDate,
  shiftCalendarMonth,
  type EntityRecord,
  type TagSchema,
} from '@endpaper/core';
import { languageLocale, useI18n } from '../i18n';
import { tagAppearance } from '../tagAppearance';

interface Props {
  entities: EntityRecord[];
  schema: TagSchema;
  onOpenEntity: (entityId: string) => void;
  onOpenTagSettings: () => void;
}

interface CalendarMonth {
  year: number;
  month: number;
}

/** Undated entities rendered before Show more adds another chunk (P3-06). */
const CALENDAR_UNDATED_CHUNK = 50;

function currentCalendarMonth(): CalendarMonth {
  const now = new Date();
  return { year: now.getFullYear(), month: now.getMonth() + 1 };
}

function utcDate(year: number, month: number, day = 1): Date {
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month - 1, day);
  return date;
}

export function CalendarView({ entities, schema, onOpenEntity, onOpenTagSettings }: Props) {
  const { t, language } = useI18n();
  const locale = languageLocale(language);
  const dateFields = useMemo(() => schema.fields.filter((field) => field.type === 'date'), [schema.fields]);
  const [selectedDateKey, setSelectedDateKey] = useState(dateFields[0]?.key ?? '');
  const dateField = dateFields.find((field) => field.key === selectedDateKey) ?? dateFields[0] ?? null;
  const [visibleUndatedCount, setVisibleUndatedCount] = useState(CALENDAR_UNDATED_CHUNK);
  const [month, setMonth] = useState<CalendarMonth>(() => {
    const firstField = dateFields[0];
    const earliest = firstField
      ? earliestIsoDate(entities.map((entity) => entity.fields[firstField.key]))
      : null;
    return earliest ? (monthOfIsoDate(earliest) ?? currentCalendarMonth()) : currentCalendarMonth();
  });
  const lastDateFieldKey = useRef(dateField?.key ?? null);

  useEffect(() => {
    const nextKey = dateField?.key ?? null;
    if (lastDateFieldKey.current === nextKey) return;
    lastDateFieldKey.current = nextKey;
    if (!dateField) {
      setSelectedDateKey('');
      return;
    }
    setSelectedDateKey(dateField.key);
    const earliest = earliestIsoDate(entities.map((entity) => entity.fields[dateField.key]));
    setMonth(earliest ? (monthOfIsoDate(earliest) ?? currentCalendarMonth()) : currentCalendarMonth());
  }, [dateField, entities]);

  const byDate = useMemo(() => {
    const map = new Map<string, EntityRecord[]>();
    if (!dateField) return map;
    for (const entity of entities) {
      const value = entity.fields[dateField.key];
      if (!isIsoDate(value)) continue;
      const group = map.get(value);
      if (group) group.push(entity);
      else map.set(value, [entity]);
    }
    return map;
  }, [dateField, entities]);

  const undated = useMemo(() => {
    if (!dateField) return [];
    return entities.filter((entity) => !isIsoDate(entity.fields[dateField.key]));
  }, [dateField, entities]);
  useEffect(() => {
    setVisibleUndatedCount(CALENDAR_UNDATED_CHUNK);
  }, [dateField]);
  const visibleUndated = undated.slice(0, visibleUndatedCount);

  const grid = useMemo(() => getCalendarMonthGrid(month.year, month.month), [month]);
  const weeks = useMemo(() => {
    const cells: Array<string | null> = [
      ...Array.from({ length: grid.leadingBlanks }, () => null),
      ...grid.days,
    ];
    while (cells.length % 7 !== 0) cells.push(null);
    const result: Array<Array<string | null>> = [];
    for (let index = 0; index < cells.length; index += 7) result.push(cells.slice(index, index + 7));
    return result;
  }, [grid]);
  const weekdayLabels = useMemo(() => {
    const formatter = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' });
    return Array.from({ length: 7 }, (_, index) =>
      formatter.format(new Date(Date.UTC(2024, 0, 1 + index))),
    );
  }, [locale]);
  const monthLabel = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(
        utcDate(month.year, month.month),
      ),
    [locale, month],
  );
  const appearance = tagAppearance(schema);
  const noun = entities.length === 1 ? t('entity') : t('entities');
  const description = dateField
    ? t('{count} {noun} by {field}. Select an entity to edit its fields.', {
        count: entities.length,
        noun,
        field: dateField.label,
      })
    : t('{count} {noun}. Select an entity to edit its fields.', { count: entities.length, noun });

  function moveMonth(delta: number) {
    setMonth((current) => shiftCalendarMonth(current.year, current.month, delta));
  }

  function entityButton(entity: EntityRecord) {
    return (
      <button
        key={entity.id}
        type="button"
        className="calendar-chip"
        data-testid={`calendar-entity-${entity.id}`}
        title={t('Edit {name}', { name: entity.name })}
        onClick={() => onOpenEntity(entity.id)}
      >
        {entity.name}
      </button>
    );
  }

  return (
    <div className="data-inner" data-testid="calendar-view">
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

      {!dateField ? (
        <div className="calendar-empty" data-testid="calendar-no-date-field">
          {t('No date field in this tag yet. Add a date field in Tag settings to place entities by date.')}
        </div>
      ) : (
        <>
          <div className="data-toolbar calendar-toolbar">
            {dateFields.length > 1 ? (
              <label className="calendar-field-picker">
                <span className="calendar-field-label">{t('Date field')}</span>
                <select
                  className="toolbar-select"
                  data-testid="calendar-date-field"
                  aria-label={t('Date field')}
                  value={dateField.key}
                  onChange={(event) => setSelectedDateKey(event.target.value)}
                >
                  {dateFields.map((field) => (
                    <option key={field.key} value={field.key}>
                      {field.label}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <div className="calendar-month-nav">
              <button
                type="button"
                className="calendar-nav-btn"
                data-testid="calendar-prev"
                aria-label={t('Previous month')}
                title={t('Previous month')}
                onClick={() => moveMonth(-1)}
              >
                ‹
              </button>
              <h2 className="calendar-title" data-testid="calendar-title" aria-live="polite">
                {monthLabel}
              </h2>
              <button
                type="button"
                className="calendar-nav-btn"
                data-testid="calendar-next"
                aria-label={t('Next month')}
                title={t('Next month')}
                onClick={() => moveMonth(1)}
              >
                ›
              </button>
            </div>
          </div>

          <div className="calendar-grid-wrap">
            <table className="calendar-grid" aria-label={monthLabel}>
              <thead>
                <tr>
                  {weekdayLabels.map((label, index) => (
                    <th key={index} scope="col">
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {weeks.map((week, weekIndex) => (
                  <tr key={weekIndex}>
                    {week.map((iso, dayIndex) =>
                      iso ? (
                        <td key={iso} className="calendar-day" data-testid={`calendar-day-${iso}`}>
                          <span className="calendar-day-number">{Number(iso.slice(8, 10))}</span>
                          <div className="calendar-chips">{(byDate.get(iso) ?? []).map(entityButton)}</div>
                        </td>
                      ) : (
                        <td
                          key={`blank-${weekIndex}-${dayIndex}`}
                          className="calendar-day is-blank"
                          aria-hidden="true"
                        />
                      ),
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <section className="calendar-undated" data-testid="calendar-undated" aria-labelledby="calendar-undated-title">
            <h3 id="calendar-undated-title" className="calendar-undated-title">
              {t('Undated')}
            </h3>
            {undated.length === 0 ? (
              <p className="calendar-undated-empty">{t('No undated entities.')}</p>
            ) : (
              <>
                <div className="calendar-undated-list">{visibleUndated.map(entityButton)}</div>
                {undated.length > visibleUndated.length ? (
                  <div className="show-more-row">
                    <button
                      type="button"
                      className="btn-secondary"
                      data-testid="calendar-undated-show-more"
                      onClick={() => setVisibleUndatedCount((count) => count + CALENDAR_UNDATED_CHUNK)}
                    >
                      {t('Show more ({remaining} remaining)', {
                        remaining: undated.length - visibleUndated.length,
                      })}
                    </button>
                  </div>
                ) : null}
              </>
            )}
          </section>
        </>
      )}
    </div>
  );
}
