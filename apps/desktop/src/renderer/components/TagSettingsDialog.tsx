import { useEffect, useRef, useState } from 'react';
import {
  TAG_COLORS,
  TAG_ICONS,
  type FieldDef,
  type RollupAggregate,
  type TagMeta,
  type TagSchema,
} from '@endpaper/core';
import { validateFormulaSyntax } from '@endpaper/core/computed';
import { useI18n } from '../i18n';
import { isNumericFieldType } from '../computedDisplay';
import {
  TAG_COLOR_LABELS,
  TAG_ICON_LABELS,
  isTagColor,
  isTagIcon,
  tagAppearance,
} from '../tagAppearance';

interface DraftField {
  label: string;
  key: string;
  type: FieldDef['type'];
  optionsText: string;
  targetTag: string;
  formula: string;
  rollupRelation: string;
  rollupField: string;
  rollupAggregate: RollupAggregate;
  defaultValue?: FieldDef['default'];
}

const FIELD_TYPES: FieldDef['type'][] = [
  'text',
  'number',
  'choice',
  'rating',
  'checkbox',
  'date',
  'relation',
  'formula',
  'rollup',
];

const ROLLUP_AGGREGATES: RollupAggregate[] = ['sum', 'avg', 'min', 'max', 'count'];
const ROLLUP_AGGREGATE_LABELS: Record<RollupAggregate, string> = {
  sum: 'Sum',
  avg: 'Average',
  min: 'Minimum',
  max: 'Maximum',
  count: 'Count',
};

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
  tags: TagSchema[];
  onClose: () => void;
  onSave: (fields: FieldDef[]) => Promise<void>;
  onRename: (name: string) => Promise<TagSchema>;
  onUpdateMeta: (meta: TagMeta) => Promise<TagSchema>;
  onDelete: () => Promise<void>;
}

export function TagSettingsDialog({ schema, tags, onClose, onSave, onRename, onUpdateMeta, onDelete }: Props) {
  const { t, tc } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [rows, setRows] = useState<DraftField[]>(() =>
    schema.fields.map((def) => ({
      label: def.label,
      key: def.key,
      type: def.type,
      optionsText: (def.options ?? []).join(', '),
      targetTag: def.targetTag ?? '',
      formula: def.formula ?? '',
      rollupRelation: def.rollup?.relationKey ?? '',
      rollupField: def.rollup?.fieldKey ?? '',
      rollupAggregate: def.rollup?.aggregate ?? 'sum',
      defaultValue: def.default,
    })),
  );
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [nameDraft, setNameDraft] = useState(schema.name);
  const [iconDraft, setIconDraft] = useState(schema.icon);
  const [colorDraft, setColorDraft] = useState(schema.color);
  const [renaming, setRenaming] = useState(false);
  const [savingMeta, setSavingMeta] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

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
    setNameDraft(schema.name);
  }, [schema.name]);

  useEffect(() => {
    setIconDraft(schema.icon);
    setColorDraft(schema.color);
  }, [schema.icon, schema.color]);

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
        const sameType = row.type === type;
        return {
          ...row,
          type,
          optionsText: type === 'choice' ? (sameType ? row.optionsText : row.optionsText || 'Option 1, Option 2') : '',
          targetTag: type === 'relation' ? (sameType ? row.targetTag : row.targetTag) : '',
          formula: type === 'formula' ? (sameType ? row.formula : '') : '',
          rollupRelation: type === 'rollup' ? (sameType ? row.rollupRelation : '') : '',
          rollupField: type === 'rollup' ? (sameType ? row.rollupField : '') : '',
          rollupAggregate: type === 'rollup' ? (sameType ? row.rollupAggregate : 'sum') : 'sum',
          defaultValue: sameType ? row.defaultValue : undefined,
        };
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
        if (row.type === 'relation') {
          if (!row.targetTag) {
            throw new Error(t('Relation field "{label}" needs a target tag', { label }));
          }
          return { key, label, type: 'relation', targetTag: row.targetTag, default: '' };
        }
        if (row.type === 'formula') {
          const formula = row.formula.trim();
          if (!formula) {
            throw new Error(t('Formula field "{label}" needs an expression', { label }));
          }
          if (!validateFormulaSyntax(formula).ok) {
            throw new Error(t('Formula field "{label}" has invalid syntax', { label }));
          }
          return { key, label, type: 'formula', formula };
        }
        if (row.type === 'rollup') {
          const relationKey = row.rollupRelation.trim();
          const fieldKey = row.rollupField.trim();
          if (!relationKey) {
            throw new Error(t('Rollup field "{label}" needs a relation field', { label }));
          }
          if (!fieldKey) {
            throw new Error(t('Rollup field "{label}" needs a target field', { label }));
          }
          return {
            key,
            label,
            type: 'rollup',
            rollup: { relationKey, fieldKey, aggregate: row.rollupAggregate },
          };
        }
        const withDefault = (def: FieldDef): FieldDef =>
          row.defaultValue !== undefined ? { ...def, default: row.defaultValue } : def;
        if (row.type === 'number' || row.type === 'rating') return withDefault({ key, label, type: row.type });
        if (row.type === 'checkbox') return withDefault({ key, label, type: 'checkbox' });
        if (row.type === 'date') return withDefault({ key, label, type: 'date' });
        return withDefault({ key, label, type: 'text' });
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

  async function handleRename() {
    if (renaming) return;
    setRenaming(true);
    setError('');
    try {
      const tag = await onRename(nameDraft);
      setNameDraft(tag.name);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRenaming(false);
    }
  }

  async function saveMeta(next: TagMeta) {
    if (savingMeta) return;
    const previous = { icon: iconDraft, color: colorDraft };
    setIconDraft(next.icon);
    setColorDraft(next.color);
    setSavingMeta(true);
    setError('');
    try {
      const tag = await onUpdateMeta(next);
      setIconDraft(tag.icon);
      setColorDraft(tag.color);
    } catch (err) {
      setIconDraft(previous.icon);
      setColorDraft(previous.color);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingMeta(false);
    }
  }

  function handleIconChange(icon: string) {
    void saveMeta({ icon, color: isTagColor(colorDraft) ? colorDraft : 'gray' });
  }

  function handleColorChange(color: string) {
    void saveMeta({ icon: isTagIcon(iconDraft) ? iconDraft : 'tag', color });
  }

  async function handleDelete() {
    if (deleting) return;
    setDeleting(true);
    setError('');
    try {
      await onDelete();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setDeleting(false);
    }
  }

  const busy = saving || renaming || savingMeta || deleting;
  const relationOptions = new Map<string, { label: string; targetTag: string }>();
  for (const def of schema.fields) {
    if (def.type === 'relation' && def.targetTag) {
      relationOptions.set(def.key, { label: def.label, targetTag: def.targetTag });
    }
  }
  for (const row of rows) {
    if (row.type === 'relation' && row.targetTag) {
      const key = row.key.trim();
      if (key) relationOptions.set(key, { label: row.label.trim() || key, targetTag: row.targetTag });
    }
  }
  const targetFieldOptionsByRow = rows.map((row) => {
    if (row.type !== 'rollup') return [];
    const relationInfo = relationOptions.get(row.rollupRelation);
    const targetSchema = relationInfo ? tags.find((tag) => tag.name === relationInfo.targetTag) : undefined;
    return (targetSchema?.fields ?? []).filter((field) => isNumericFieldType(field.type));
  });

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
        <section className="tag-manage" aria-labelledby="tag-manage-title">
          <h3 id="tag-manage-title" className="tag-manage-title">
            {t('Tag name and appearance')}
          </h3>
          <div className="tag-name-row">
            <label className="field">
              <span className="field-label">{t('Tag name')}</span>
              <input
                type="text"
                data-testid="tag-name-input"
                aria-label={t('Tag name')}
                autoComplete="off"
                value={nameDraft}
                onChange={(event) => {
                  setNameDraft(event.target.value);
                  setError('');
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    void handleRename();
                  }
                }}
              />
            </label>
            <button
              type="button"
              className="btn-secondary"
              data-testid="tag-rename-button"
              disabled={busy}
              onClick={() => void handleRename()}
            >
              {renaming ? t('Saving…') : t('Rename tag')}
            </button>
          </div>
          <div className="tag-appearance-grid">
            <label className="field">
              <span className="field-label">{t('Icon')}</span>
              <select
                data-testid="tag-icon-select"
                aria-label={t('Tag icon')}
                value={iconDraft}
                disabled={busy}
                onChange={(event) => handleIconChange(event.target.value)}
              >
                {TAG_ICONS.map((icon) => (
                  <option key={icon} value={icon}>
                    {tagAppearance({ icon, color: 'gray' }).glyph} {t(TAG_ICON_LABELS[icon])}
                  </option>
                ))}
                {!isTagIcon(iconDraft) ? (
                  <option value={iconDraft}>{t('{value} (current)', { value: iconDraft || '—' })}</option>
                ) : null}
              </select>
            </label>
            <label className="field">
              <span className="field-label">{t('Color')}</span>
              <select
                data-testid="tag-color-select"
                aria-label={t('Tag color')}
                value={colorDraft}
                disabled={busy}
                onChange={(event) => handleColorChange(event.target.value)}
              >
                {TAG_COLORS.map((color) => (
                  <option key={color} value={color}>
                    {t(TAG_COLOR_LABELS[color])}
                  </option>
                ))}
                {!isTagColor(colorDraft) ? (
                  <option value={colorDraft}>{t('{value} (current)', { value: colorDraft || '—' })}</option>
                ) : null}
              </select>
            </label>
          </div>
          <p className="dialog-note">{t('Icon and color changes save right away and can be undone in History.')}</p>
        </section>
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
              {row.type === 'relation' ? (
                <label className="field tag-field-relation-target">
                  <span className="field-label">{t('Target tag')}</span>
                  <select
                    data-testid={`field-relation-target-${index}`}
                    aria-label={t('Target tag')}
                    value={row.targetTag}
                    onChange={(event) => updateRow(index, { targetTag: event.target.value })}
                  >
                    <option value="">{t('Choose a tag')}</option>
                    {tags.map((tag) => (
                      <option key={tag.name} value={tag.name}>
                        #{tag.name}
                      </option>
                    ))}
                    {row.targetTag && !tags.some((tag) => tag.name === row.targetTag) ? (
                      <option value={row.targetTag}>
                        {t('{value} (current)', { value: `#${row.targetTag}` })}
                      </option>
                    ) : null}
                  </select>
                </label>
              ) : null}
              {row.type === 'formula' ? (
                <label className="field tag-field-formula">
                  <span className="field-label">{t('Expression')}</span>
                  <input
                    data-testid={`field-formula-${index}`}
                    type="text"
                    aria-label={t('Expression')}
                    autoComplete="off"
                    placeholder={t('rating * 2')}
                    value={row.formula}
                    onChange={(event) => updateRow(index, { formula: event.target.value })}
                  />
                  <span className="field-hint">{t('Use field keys, numbers, parentheses, and + - * /')}</span>
                </label>
              ) : null}
              {row.type === 'rollup' ? (
                <div className="field tag-field-rollup">
                  <div className="tag-field-rollup-grid">
                    <label className="field">
                      <span className="field-label">{t('Relation field')}</span>
                      <select
                        data-testid={`field-rollup-relation-${index}`}
                        aria-label={t('Relation field')}
                        value={row.rollupRelation}
                        onChange={(event) =>
                          updateRow(index, { rollupRelation: event.target.value, rollupField: '' })
                        }
                      >
                        <option value="">{t('Choose a relation field')}</option>
                        {[...relationOptions.entries()].map(([key, info]) => (
                          <option key={key} value={key}>
                            {info.label} (#{key})
                          </option>
                        ))}
                        {row.rollupRelation && !relationOptions.has(row.rollupRelation) ? (
                          <option value={row.rollupRelation}>
                            {t('{value} (current)', { value: row.rollupRelation })}
                          </option>
                        ) : null}
                      </select>
                    </label>
                    <label className="field">
                      <span className="field-label">{t('Target field')}</span>
                      <select
                        data-testid={`field-rollup-field-${index}`}
                        aria-label={t('Target field')}
                        value={row.rollupField}
                        onChange={(event) => updateRow(index, { rollupField: event.target.value })}
                      >
                        <option value="">{t('Choose a target field')}</option>
                        {targetFieldOptionsByRow[index].map((field) => (
                          <option key={field.key} value={field.key}>
                            {field.label} (#{field.key})
                          </option>
                        ))}
                        {row.rollupField &&
                        !targetFieldOptionsByRow[index].some((field) => field.key === row.rollupField) ? (
                          <option value={row.rollupField}>
                            {t('{value} (current)', { value: row.rollupField })}
                          </option>
                        ) : null}
                      </select>
                    </label>
                    <label className="field">
                      <span className="field-label">{t('Aggregate')}</span>
                      <select
                        data-testid={`field-rollup-aggregate-${index}`}
                        aria-label={t('Aggregate')}
                        value={row.rollupAggregate}
                        onChange={(event) =>
                          updateRow(index, { rollupAggregate: event.target.value as RollupAggregate })
                        }
                      >
                        {ROLLUP_AGGREGATES.map((aggregate) => (
                          <option key={aggregate} value={aggregate}>
                            {t(ROLLUP_AGGREGATE_LABELS[aggregate])}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                </div>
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
          onClick={() =>
            setRows((prev) => [
              ...prev,
              {
                label: '',
                key: '',
                type: 'text',
                optionsText: '',
                targetTag: '',
                formula: '',
                rollupRelation: '',
                rollupField: '',
                rollupAggregate: 'sum',
              },
            ])
          }
        >
          {t('＋ Add field')}
        </button>
        <div className="tag-delete-zone">
          {!confirmingDelete ? (
            <button
              type="button"
              className="btn-secondary danger-outline"
              data-testid="tag-delete-button"
              disabled={busy}
              onClick={() => {
                setConfirmingDelete(true);
                setError('');
              }}
            >
              {t('Delete tag')}
            </button>
          ) : (
            <div
              className="tag-delete-confirm"
              role="group"
              data-testid="tag-delete-confirm-panel"
              aria-label={t('Delete tag #{tag}?', { tag: schema.name })}
            >
              <p>
                {t('Delete tag #{tag}? Its blocks stay, but lose the tag and its entity fields are removed. You can undo this in History.', {
                  tag: schema.name,
                })}
              </p>
              <div className="tag-delete-actions">
                <button
                  type="button"
                  className="btn-small"
                  data-testid="tag-delete-cancel"
                  disabled={deleting}
                  onClick={() => setConfirmingDelete(false)}
                >
                  {t('Cancel')}
                </button>
                <button
                  type="button"
                  className="btn-small danger"
                  data-testid="tag-delete-confirm"
                  disabled={deleting}
                  onClick={() => void handleDelete()}
                >
                  {deleting ? t('Deleting…') : t('Delete tag')}
                </button>
              </div>
            </div>
          )}
        </div>
        {error ? (
          <p className="dialog-error" role="alert" data-testid="tag-settings-error">
            {tc(error)}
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
