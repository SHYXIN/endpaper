import { useEffect, useRef, useState } from 'react';
import type { FieldDef, TagSchema } from '@endpaper/core';
import { useI18n } from '../i18n';

interface DraftField {
  label: string;
  key: string;
  type: FieldDef['type'];
  optionsText: string;
}

const FIELD_TYPES: FieldDef['type'][] = ['text', 'number', 'choice', 'rating', 'checkbox'];

function slugify(text: string): string {
  let slug = text.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (!slug) slug = 'field';
  if (/^[0-9]/.test(slug)) slug = `f_${slug}`;
  return slug.slice(0, 40);
}

function uniqueKey(base: string, taken: Set<string>): string {
  let key = base;
  let n = 2;
  while (taken.has(key)) {
    key = `${base.slice(0, 36)}_${n}`;
    n += 1;
  }
  return key;
}

interface Props {
  schema: TagSchema;
  onClose: () => void;
  onSave: (fields: FieldDef[]) => Promise<void>;
}

export function TagSettingsDialog({ schema, onClose, onSave }: Props) {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [rows, setRows] = useState<DraftField[]>(() =>
    schema.fields.map((def) => ({
      label: def.label,
      key: def.key,
      type: def.type,
      optionsText: (def.options ?? []).join(', '),
    })),
  );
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

  const updateRow = (index: number, patch: Partial<DraftField>) =>
    setRows((prev) => prev.map((row, i) => (i === index ? { ...row, ...patch } : row)));

  function handleTypeChange(index: number, type: FieldDef['type']) {
    setRows((prev) =>
      prev.map((row, i) => {
        if (i !== index) return row;
        if (type === 'choice') return { ...row, type, optionsText: row.optionsText || 'Option 1, Option 2' };
        return { ...row, type, optionsText: '' };
      }),
    );
  }

  async function handleSave() {
    setSaving(true);
    setError('');
    try {
      const taken = new Set<string>();
      const fields: FieldDef[] = rows.map((row, index) => {
        const label = row.label.trim();
        if (!label) throw new Error(t('Field {number} needs a label', { number: index + 1 }));
        const key = uniqueKey(row.key.trim() ? row.key.trim() : slugify(label), taken);
        taken.add(key);
        if (row.type === 'choice') {
          const options = [...new Set(row.optionsText.split(',').map((o) => o.trim()).filter(Boolean))];
          if (options.length === 0) throw new Error(t('Choice field "{label}" needs at least one option', { label }));
          return { key, label, type: 'choice', options, default: options[0] };
        }
        if (row.type === 'number' || row.type === 'rating') return { key, label, type: row.type };
        if (row.type === 'checkbox') return { key, label, type: 'checkbox' };
        return { key, label, type: 'text' };
      });
      await onSave(fields);
      dialogRef.current?.close();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="field-dialog tag-dialog"
      data-testid="tag-settings-dialog"
      aria-labelledby="tag-dialog-title"
      onClose={onClose}
      onCancel={onClose}
    >
      <header className="dialog-head">
        <div>
          <p className="dialog-kicker">{t('Tag schema')}</p>
          <h2 id="tag-dialog-title">{t('Fields for #{tag}', { tag: schema.name })}</h2>
        </div>
        <button type="button" className="icon-btn" aria-label={t('Close tag settings')} data-testid="tag-settings-close" onClick={() => dialogRef.current?.close()}>
          ✕
        </button>
      </header>
      <div className="dialog-fields">
        <p className="dialog-note">
          {t('Fields apply to every #{tag} entity. Values stay when the key and type still fit.', { tag: schema.name })}
        </p>
        <div className="tag-field-list">
          {rows.length === 0 ? <p className="empty-note">{t('No fields yet. Add one below.')}</p> : null}
          {rows.map((row, index) => (
            <div className="tag-field-row" key={index} data-testid={`tag-field-row-${index}`}>
              <label className="field">
                <span className="field-label">{t('Label')}</span>
                <input
                  data-testid={`field-label-${index}`}
                  type="text"
                  value={row.label}
                  placeholder={t('Status')}
                  onChange={(event) => updateRow(index, { label: event.target.value })}
                />
              </label>
              <label className="field">
                <span className="field-label">{t('Key')}</span>
                <input
                  data-testid={`field-key-${index}`}
                  type="text"
                  value={row.key}
                  placeholder={t('auto')}
                  onChange={(event) => updateRow(index, { key: event.target.value })}
                />
              </label>
              <label className="field">
                <span className="field-label">{t('Type')}</span>
                <select data-testid={`field-type-${index}`} value={row.type} onChange={(event) => handleTypeChange(index, event.target.value as FieldDef['type'])}>
                  {FIELD_TYPES.map((type) => (
                    <option key={type} value={type}>
                    {t(type)}
                    </option>
                  ))}
                </select>
              </label>
              {row.type === 'choice' ? (
                <label className="field tag-field-options">
                  <span className="field-label">{t('Options (comma separated)')}</span>
                  <input
                    data-testid={`field-options-${index}`}
                    type="text"
                    value={row.optionsText}
                    onChange={(event) => updateRow(index, { optionsText: event.target.value })}
                  />
                </label>
              ) : null}
              <button
                type="button"
                className="btn-small tag-field-remove"
                data-testid={`field-remove-${index}`}
                onClick={() => setRows((prev) => prev.filter((_, i) => i !== index))}
              >
                {t('Remove')}
              </button>
            </div>
          ))}
        </div>
        <button
          type="button"
          className="btn-secondary tag-field-add"
          data-testid="tag-field-add"
          onClick={() => setRows((prev) => [...prev, { label: '', key: '', type: 'text', optionsText: '' }])}
        >
          {t('＋ Add field')}
        </button>
        {error ? (
          <p className="dialog-error" role="alert" data-testid="tag-settings-error">
            {error}
          </p>
        ) : null}
      </div>
      <footer className="dialog-foot">
        <span className="dialog-note">{t('Changes are logged in History and can be undone.')}</span>
        <div className="dialog-actions">
          <button type="button" className="btn-secondary" data-testid="tag-settings-cancel" onClick={() => dialogRef.current?.close()}>
            {t('Cancel')}
          </button>
          <button type="button" className="btn-primary" data-testid="tag-settings-save" disabled={saving} onClick={() => void handleSave()}>
            {saving ? t('Saving…') : t('Save fields')}
          </button>
        </div>
      </footer>
    </dialog>
  );
}
