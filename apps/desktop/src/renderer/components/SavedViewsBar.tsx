import { useMemo, useState, type FormEvent } from 'react';
import type { FieldDef, SavedView, SavedViewInput, TagSchema } from '@endpaper/core';
import { useI18n } from '../i18n';
import {
  SAVED_VIEW_NAME_MAX_LENGTH,
  resolveSavedView,
  savedViewMatchesSnapshot,
  type SavedViewKind,
  type SavedViewSnapshot,
} from '../savedViews';

interface Props {
  schema: TagSchema;
  fields: readonly FieldDef[];
  savedViews: SavedView[];
  onCreate: (draft: SavedViewInput) => Promise<SavedView>;
  onDelete: (id: string) => Promise<void>;
  kind: SavedViewKind;
  snapshot: SavedViewSnapshot;
  onApply: (snapshot: SavedViewSnapshot) => void;
  onToggleColumn: (key: string) => void;
}

export function SavedViewsBar({ schema, fields, savedViews, onCreate, onDelete, kind, snapshot, onApply, onToggleColumn }: Props) {
  const { t, tc } = useI18n();
  const views = useMemo(
    () => savedViews.filter((view) => view.tag === schema.name && view.kind === kind),
    [savedViews, schema.name, kind],
  );
  const [activeViewId, setActiveViewId] = useState<string | null>(null);
  const [saveOpen, setSaveOpen] = useState(false);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const trimmedName = name.trim();
  const nameValid = trimmedName.length > 0 && trimmedName.length <= SAVED_VIEW_NAME_MAX_LENGTH;

  function clearSaveForm() {
    setSaveOpen(false);
    setName('');
    setError('');
  }

  function applyView(view: SavedView) {
    setActiveViewId(view.id);
    clearSaveForm();
    onApply(resolveSavedView(view, fields));
  }

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!nameValid) {
      setError(t('Enter a view name of 1 to {max} characters.', { max: SAVED_VIEW_NAME_MAX_LENGTH }));
      return;
    }
    try {
      const created = await onCreate({
        tag: schema.name,
        kind,
        name: trimmedName,
        ...snapshot,
      });
      setActiveViewId(created.id);
      clearSaveForm();
    } catch (err) {
      setError(tc(err instanceof Error ? err.message : String(err)));
    }
  }

  async function deleteView(view: SavedView) {
    try {
      await onDelete(view.id);
    } catch (err) {
      setError(tc(err instanceof Error ? err.message : String(err)));
      return;
    }
    if (activeViewId === view.id) setActiveViewId(null);
    setError('');
  }

  return (
    <section className="saved-views-bar" data-testid="view-bar" aria-label={t('Saved views')}>
      <div className="saved-views-row">
        <span className="saved-views-label">{t('Saved views')}</span>
        <div className="saved-view-list">
          {views.length === 0 ? <span className="saved-views-empty">{t('No saved views yet.')}</span> : null}
          {views.map((view) => {
            const active = view.id === activeViewId && savedViewMatchesSnapshot(view, snapshot, fields);
            return (
              <span className={`saved-view-chip${active ? ' is-active' : ''}`} key={view.id}>
                <button
                  type="button"
                  className={`saved-view-button${active ? ' is-active' : ''}`}
                  data-testid={`saved-view-${view.id}`}
                  aria-pressed={active}
                  title={view.name}
                  onClick={() => applyView(view)}
                >
                  {view.name}
                </button>
                <button
                  type="button"
                  className="saved-view-delete"
                  data-testid={`view-delete-${view.id}`}
                  aria-label={t('Delete view {name}', { name: view.name })}
                  title={t('Delete view {name}', { name: view.name })}
                  onClick={() => deleteView(view)}
                >
                  <span aria-hidden="true">×</span>
                </button>
              </span>
            );
          })}
        </div>
        <div className="saved-view-actions">
          <button
            type="button"
            className="btn-small"
            data-testid="save-view-open"
            aria-expanded={saveOpen}
            onClick={() => {
              setSaveOpen(true);
              setError('');
            }}
          >
            {t('Save view')}
          </button>
          <details className="columns-menu">
            <summary className="btn-small columns-toggle" data-testid="columns-toggle">
              {t('Columns')}
            </summary>
            <div className="columns-popover" role="group" aria-label={t('Visible columns')}>
              <p className="columns-popover-title">{t('Visible columns')}</p>
              <label className="column-option">
                <input type="checkbox" checked disabled readOnly data-testid="column-checkbox-name" />
                <span>{t('Name')}</span>
                <span className="column-option-note">{t('Always shown')}</span>
              </label>
              {fields.map((field) => (
                <label className="column-option" key={field.key}>
                  <input
                    type="checkbox"
                    checked={snapshot.columns.includes(field.key)}
                    data-testid={`column-checkbox-${field.key}`}
                    onChange={() => onToggleColumn(field.key)}
                  />
                  <span>{field.label}</span>
                </label>
              ))}
            </div>
          </details>
        </div>
      </div>
      {saveOpen ? (
        <form className="saved-view-form" onSubmit={handleSave}>
          <label className="saved-view-name-field">
            <span className="saved-view-form-label">{t('View name')}</span>
            <input
              type="text"
              className="saved-view-name-input"
              data-testid="view-name-input"
              maxLength={SAVED_VIEW_NAME_MAX_LENGTH}
              autoFocus
              placeholder={t('View name')}
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                setError('');
              }}
            />
          </label>
          <div className="saved-view-form-actions">
            <button type="submit" className="btn-small primary" data-testid="view-save-submit" disabled={!nameValid}>
              {t('Save')}
            </button>
            <button type="button" className="btn-small" data-testid="view-cancel" onClick={clearSaveForm}>
              {t('Cancel')}
            </button>
          </div>
        </form>
      ) : null}
      {error ? (
        <p className="saved-view-error" role="alert" data-testid="view-error">
          {error}
        </p>
      ) : null}
    </section>
  );
}
