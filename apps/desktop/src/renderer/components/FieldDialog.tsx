import { useEffect, useRef, useState } from 'react';
import type { EntityRecord, TagSchema } from '@endpaper/core';
import { useI18n } from '../i18n';
import { formatComputedValue, isComputedType } from '../computedDisplay';

// Keep the raw core error in state and localize it at render time so a
// language switch re-renders an error that is still showing.
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stars(value: unknown): string {
  const n = Math.max(0, Math.min(5, Number(value) || 0));
  return '★'.repeat(n) + '☆'.repeat(5 - n);
}

interface Props {
  entity: EntityRecord;
  schema: TagSchema;
  tags: TagSchema[];
  entities: EntityRecord[];
  onClose: () => void;
  onSave: (patch: Record<string, unknown>) => Promise<void>;
  onChangeTag: (newTag: string | null) => Promise<void>;
}

export function FieldDialog({ entity, schema, tags, entities, onClose, onSave, onChangeTag }: Props) {
  const { t, tc } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState<Record<string, unknown>>(() => {
    const computedKeys = new Set(schema.fields.filter((def) => isComputedType(def.type)).map((def) => def.key));
    const initial: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(entity.fields)) {
      if (!computedKeys.has(key)) initial[key] = value;
    }
    return initial;
  });
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.setAttribute('closedby', 'any');
    if (!dialog.open) dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if ('closedBy' in HTMLDialogElement.prototype) return;
    const handleClick = (event: MouseEvent) => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      const inside =
        rect.top <= event.clientY && event.clientY <= rect.bottom && rect.left <= event.clientX && event.clientX <= rect.right;
      if (!inside) dialog.close();
    };
    dialog.addEventListener('click', handleClick);
    return () => dialog.removeEventListener('click', handleClick);
  }, []);

  const setField = (key: string, value: unknown) => setDraft((prev) => ({ ...prev, [key]: value }));

  async function handleTagChange(next: string) {
    const nextTag = next === '' ? null : next;
    if (nextTag === entity.tag) return;
    setSaving(true);
    setError('');
    try {
      await onChangeTag(nextTag);
      dialogRef.current?.close();
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleSave() {
    setSaving(true);
    setError('');
    try {
      const computedKeys = new Set(schema.fields.filter((def) => isComputedType(def.type)).map((def) => def.key));
      const sourceDraft = Object.fromEntries(
        Object.entries(draft).filter(([key]) => !computedKeys.has(key)),
      );
      await onSave(sourceDraft);
      dialogRef.current?.close();
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="field-dialog"
      data-testid="field-dialog"
      aria-labelledby="field-dialog-title"
      onClose={onClose}
      onCancel={onClose}
    >
      <header className="dialog-head">
        <div>
          <p className="dialog-kicker">
            {t('#{tag} · block fields', { tag: entity.tag })}
          </p>
          <h2 id="field-dialog-title">{entity.name || t('(untitled)')}</h2>
        </div>
        <button type="button" className="icon-btn" aria-label={t('Close field editor')} data-testid="field-close" onClick={() => dialogRef.current?.close()}>
          ✕
        </button>
      </header>

      <div className="dialog-fields">
        <label className="field">
          <span className="field-label">{t('Tag')}</span>
          <select
            data-testid="field-tag-select"
            aria-label={t('Tag for this entity')}
            value={entity.tag}
            disabled={saving}
            onChange={(event) => void handleTagChange(event.target.value)}
          >
            {tags.map((tag) => (
              <option key={tag.name} value={tag.name}>
                #{tag.name}
              </option>
            ))}
            <option value="">{t('No tag')}</option>
          </select>
        </label>
        <p className="dialog-note">{t('Changing the tag keeps field values that still fit the new schema.')}</p>
        <div className="field-grid">
          {schema.fields.map((def) => {
            const value = draft[def.key];
            if (isComputedType(def.type)) {
              const shown = formatComputedValue(entity.fields[def.key]);
              return (
                <div className="field field-computed" key={def.key} data-field={def.key}>
                  <span className="field-label">{def.label}</span>
                  <output
                    className="computed-value"
                    data-testid={`field-computed-${def.key}`}
                    title={t('Computed field (read-only)')}
                    aria-label={t('{label}: {value} (computed)', { label: def.label, value: shown })}
                  >
                    {shown}
                  </output>
                  <span className="field-hint">
                    {def.type === 'formula'
                      ? t("Calculated from this entity's fields.")
                      : t('Calculated from linked entities.')}
                  </span>
                </div>
              );
            }
            if (def.type === 'relation') {
              const raw = typeof value === 'string' ? value : '';
              const candidates = entities.filter((candidate) => candidate.tag === def.targetTag);
              const current = raw ? entities.find((candidate) => candidate.id === raw) : undefined;
              const currentIsCandidate = raw !== '' && candidates.some((candidate) => candidate.id === raw);
              return (
                <label className="field" key={def.key}>
                  <span className="field-label">{def.label}</span>
                  <select
                    data-field={def.key}
                    data-testid="field-relation-select"
                    value={raw}
                    onChange={(event) => setField(def.key, event.target.value)}
                  >
                    <option value="">{t('None')}</option>
                    {candidates.map((candidate) => (
                      <option key={candidate.id} value={candidate.id}>
                        {candidate.name}
                      </option>
                    ))}
                    {raw !== '' && !currentIsCandidate ? (
                      <option value={raw}>
                        {current ? `${current.name} (#${current.tag})` : t('Missing entity')}
                      </option>
                    ) : null}
                  </select>
                </label>
              );
            }
            if (def.type === 'choice') {
              return (
                <label className="field" key={def.key}>
                  <span className="field-label">{def.label}</span>
                  <select data-field={def.key} value={String(value ?? '')} onChange={(event) => setField(def.key, event.target.value)}>
                    {(def.options ?? []).map((option) => (
                      <option key={option} value={option}>
                        {option}
                      </option>
                    ))}
                  </select>
                </label>
              );
            }
            if (def.type === 'rating') {
              return (
                <label className="field" key={def.key}>
                  <span className="field-label">{def.label}</span>
                  <select data-field={def.key} value={Number(value) || 0} onChange={(event) => setField(def.key, Number(event.target.value))}>
                    {[0, 1, 2, 3, 4, 5].map((n) => (
                      <option key={n} value={n}>
                        {n === 0 ? t('None') : stars(n)}
                      </option>
                    ))}
                  </select>
                </label>
              );
            }
            if (def.type === 'checkbox') {
              return (
                <label className="field field-check" key={def.key}>
                  <span className="field-label">{def.label}</span>
                  <input data-field={def.key} type="checkbox" checked={Boolean(value)} onChange={(event) => setField(def.key, event.target.checked)} />
                </label>
              );
            }
            if (def.type === 'number') {
              return (
                <label className="field" key={def.key}>
                  <span className="field-label">{def.label}</span>
                  <input data-field={def.key} type="number" value={Number(value) || 0} onChange={(event) => setField(def.key, event.target.value === '' ? 0 : Number(event.target.value))} />
                </label>
              );
            }
            if (def.type === 'date') {
              return (
                <label className="field" key={def.key}>
                  <span className="field-label">{def.label}</span>
                  <input
                    data-field={def.key}
                    type="date"
                    value={typeof value === 'string' ? value : ''}
                    onChange={(event) => setField(def.key, event.target.value)}
                  />
                </label>
              );
            }
            return (
              <label className="field" key={def.key}>
                <span className="field-label">{def.label}</span>
                <input data-field={def.key} type="text" value={String(value ?? '')} autoComplete="off" onChange={(event) => setField(def.key, event.target.value)} />
              </label>
            );
          })}
        </div>
        {schema.fields.length === 0 ? <p className="dialog-note">{t('This tag has no typed fields yet.')}</p> : null}
        {error ? (
          <p className="dialog-error" role="alert" data-testid="field-error">
            {tc(error)}
          </p>
        ) : null}
      </div>

      <footer className="dialog-foot">
        <span className="dialog-note">{t('Changes sync to the sentence, table and board.')}</span>
        <div className="dialog-actions">
          <button type="button" className="btn-secondary" data-testid="field-cancel" onClick={() => dialogRef.current?.close()}>
            {t('Cancel')}
          </button>
          <button type="button" className="btn-primary" data-testid="field-save" disabled={saving} onClick={handleSave}>
            {saving ? t('Saving…') : t('Save')}
          </button>
        </div>
      </footer>
    </dialog>
  );
}
