import type { FieldDef, TagSchema } from './types.js';
import { ROLLUP_AGGREGATES, isComputedField, validateFormulaSyntax } from './computed.js';
import { isIsoDate } from './date.js';

export const TAG_ICONS = ['tag', 'book', 'check', 'project', 'star', 'flag'] as const;
export const TAG_COLORS = ['gray', 'green', 'blue', 'orange', 'red', 'purple'] as const;

export function normalizeTagName(raw: string): string {
  const name = String(raw ?? '').trim().replace(/^#/, '').toLowerCase();
  if (!name) throw new Error('Tag name is required');
  if (!/^[\p{L}\p{N}_-]+$/u.test(name)) throw new Error(`Invalid tag name: ${raw}`);
  return name;
}

export const DEFAULT_TAGS: TagSchema[] = [
  {
    name: 'book',
    icon: 'book',
    color: 'green',
    fields: [
      { key: 'author', label: 'Author', type: 'text', default: '' },
      { key: 'status', label: 'Status', type: 'choice', options: ['Up next', 'Reading', 'Finished'], default: 'Up next' },
      { key: 'rating', label: 'Rating', type: 'rating', default: 0 },
    ],
  },
  {
    name: 'task',
    icon: 'check',
    color: 'blue',
    fields: [
      { key: 'status', label: 'Status', type: 'choice', options: ['To do', 'Doing', 'Done'], default: 'To do' },
      { key: 'due', label: 'Due', type: 'text', default: '' },
    ],
  },
  {
    name: 'project',
    icon: 'project',
    color: 'orange',
    fields: [
      { key: 'status', label: 'Status', type: 'choice', options: ['Planning', 'Active', 'Paused', 'Done'], default: 'Active' },
    ],
  },
];

export const BLOCK_KINDS = [
  'paragraph',
  'heading',
  'bullet',
  'task',
  'query',
  'attachment',
  'code',
  'quote',
  'divider',
] as const;
export const FIELD_TYPES = [
  'text',
  'number',
  'choice',
  'rating',
  'checkbox',
  'date',
  'relation',
  'formula',
  'rollup',
] as const;

export function emptyTagSchema(name: string): TagSchema {
  return { name, icon: 'tag', color: 'gray', fields: [] };
}

export function defaultFieldsFor(tag: TagSchema): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const def of tag.fields) {
    if (isComputedField(def)) continue;
    if (def.type === 'choice') fields[def.key] = def.default ?? def.options?.[0] ?? '';
    else if (def.type === 'rating' || def.type === 'number') fields[def.key] = def.default ?? 0;
    else if (def.type === 'checkbox') fields[def.key] = def.default ?? false;
    else if (def.type === 'relation') fields[def.key] = def.default ?? '';
    else fields[def.key] = def.default ?? '';
  }
  return fields;
}

export function coerceFieldValue(def: FieldDef, value: unknown): unknown {
  if (isComputedField(def)) throw new Error(`Field "${def.key}" is computed and read-only`);
  if (def.type === 'text') {
    if (typeof value !== 'string') throw new Error(`Field "${def.key}" expects text`);
    return value;
  }
  if (def.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`Field "${def.key}" expects a number`);
    return value;
  }
  if (def.type === 'rating') {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 5) {
      throw new Error(`Field "${def.key}" expects an integer rating from 0 to 5`);
    }
    return value;
  }
  if (def.type === 'checkbox') {
    if (typeof value !== 'boolean') throw new Error(`Field "${def.key}" expects true or false`);
    return value;
  }
  if (def.type === 'choice') {
    if (typeof value !== 'string' || !(def.options ?? []).includes(value)) {
      throw new Error(`Field "${def.key}" expects one of: ${(def.options ?? []).join(', ')}`);
    }
    return value;
  }
  if (def.type === 'date') {
    if (value !== '' && !isIsoDate(value)) {
      throw new Error(`Field "${def.key}" expects a real date in YYYY-MM-DD format or empty text`);
    }
    return value;
  }
  if (def.type === 'relation') {
    if (typeof value !== 'string') throw new Error(`Field "${def.key}" expects an entity id or empty text`);
    return value;
  }
  throw new Error(`Unknown field type for "${def.key}"`);
}

/**
 * Build the field map for an entity that moves to a new tag. Values whose key
 * exists on the new schema and whose value passes that schema's coercion rule
 * are kept. Missing or incompatible values take the new default, and old keys
 * that the new schema does not define are dropped. The old schema is accepted
 * for call-site symmetry; validity is always judged by the new field
 * definitions, the same way updateTagSchema merges its fields.
 */
export function fieldsForTagChange(
  oldFields: Record<string, unknown> | null | undefined,
  oldSchema: TagSchema | undefined,
  newSchema: TagSchema,
): Record<string, unknown> {
  const defaults = defaultFieldsFor(newSchema);
  const source = oldFields ?? {};
  const fields: Record<string, unknown> = {};
  for (const def of newSchema.fields) {
    if (isComputedField(def)) continue;
    if (source[def.key] === undefined) {
      fields[def.key] = defaults[def.key];
      continue;
    }
    if (def.type === 'relation') {
      const oldDef = oldSchema?.fields.find((field) => field.key === def.key);
      const sameTarget =
        oldDef?.type === 'relation' &&
        oldDef.targetTag === def.targetTag &&
        typeof source[def.key] === 'string' &&
        source[def.key] !== '';
      if (sameTarget) {
        fields[def.key] = source[def.key];
      } else {
        fields[def.key] = defaults[def.key];
      }
      continue;
    }
    try {
      fields[def.key] = coerceFieldValue(def, source[def.key]);
    } catch {
      fields[def.key] = defaults[def.key];
    }
  }
  return fields;
}

/**
 * Keep only source values. Computed keys are derived on read and must never be
 * carried into fields_json by schema merges, retags, imports, or undo payloads.
 */
export function withoutComputedFields(
  tag: TagSchema | null | undefined,
  fields: Record<string, unknown>,
): Record<string, unknown> {
  if (!tag) return { ...fields };
  const computedKeys = new Set(tag.fields.filter((def) => isComputedField(def)).map((def) => def.key));
  if (computedKeys.size === 0) return { ...fields };
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!computedKeys.has(key)) out[key] = value;
  }
  return out;
}

export function validatePatch(tag: TagSchema, patch: Record<string, unknown>): Record<string, unknown> {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('Fields must be an object');
  }
  const out: Record<string, unknown> = {};
  for (const [key, rawValue] of Object.entries(patch)) {
    const def = tag.fields.find((f) => f.key === key);
    if (def) {
      out[key] = coerceFieldValue(def, rawValue);
      continue;
    }
    if (tag.fields.length === 0) {
      // Custom tags created by typing #tag have no schema yet; accept free-form text.
      if (rawValue === null || typeof rawValue === 'object') {
        throw new Error(`Field "${key}" must be a primitive value`);
      }
      out[key] = rawValue;
      continue;
    }
    throw new Error(`Unknown field "${key}" for tag #${tag.name}`);
  }
  return out;
}

export function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function normalizeTagFields(raw: unknown): FieldDef[] {
  if (!Array.isArray(raw)) throw new Error('Fields must be an array');
  if (raw.length > 40) throw new Error('A tag can have at most 40 fields');
  const seen = new Set<string>();
  const fields: FieldDef[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (item === null || typeof item !== 'object' || Array.isArray(item)) throw new Error(`Field ${i + 1} must be an object`);
    const source = item as Record<string, unknown>;
    const label = String(source.label ?? '').trim();
    if (!label) throw new Error(`Field ${i + 1} needs a label`);
    if (label.length > 60) throw new Error(`Field label is too long: ${label.slice(0, 20)}...`);
    const key = String(source.key ?? '').trim();
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(key)) {
      throw new Error(`Field key "${key}" must start with a letter and use letters, digits, or underscores`);
    }
    if (seen.has(key)) throw new Error(`Duplicate field key: ${key}`);
    seen.add(key);
    const type = String(source.type ?? '') as FieldDef['type'];
    if (!(FIELD_TYPES as readonly string[]).includes(type)) throw new Error(`Field "${key}" has an invalid type`);
    const def: FieldDef = { key, label, type };
    if (type === 'formula') {
      if (source.rollup !== undefined) throw new Error(`Formula field "${key}" cannot also set rollup`);
      if (source.targetTag !== undefined || source.options !== undefined || source.default !== undefined) {
        throw new Error(`Field "${key}" cannot set targetTag, options, or default on a formula field`);
      }
      if (typeof source.formula !== 'string' || source.formula.trim() === '') {
        throw new Error(`Formula field "${key}" needs an expression`);
      }
      const formula = source.formula.trim();
      const syntax = validateFormulaSyntax(formula);
      if (!syntax.ok) throw new Error(`Formula field "${key}" has invalid syntax: ${syntax.error}`);
      def.formula = formula;
    } else if (type === 'rollup') {
      if (source.formula !== undefined) throw new Error(`Rollup field "${key}" cannot also set formula`);
      if (source.targetTag !== undefined || source.options !== undefined || source.default !== undefined) {
        throw new Error(`Field "${key}" cannot set targetTag, options, or default on a rollup field`);
      }
      const payload = source.rollup;
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error(`Rollup field "${key}" needs a relation field and a target field`);
      }
      const raw = payload as Record<string, unknown>;
      const relationKey = typeof raw.relationKey === 'string' ? raw.relationKey.trim() : '';
      const fieldKey = typeof raw.fieldKey === 'string' ? raw.fieldKey.trim() : '';
      const aggregate = typeof raw.aggregate === 'string' ? raw.aggregate : '';
      if (relationKey === '') throw new Error(`Rollup field "${key}" needs a relation field`);
      if (fieldKey === '') throw new Error(`Rollup field "${key}" needs a target field`);
      if (!(ROLLUP_AGGREGATES as readonly string[]).includes(aggregate)) {
        throw new Error(`Rollup field "${key}" has an invalid aggregate`);
      }
      def.rollup = {
        relationKey,
        fieldKey,
        aggregate: aggregate as NonNullable<FieldDef['rollup']>['aggregate'],
      };
    } else if (type === 'choice') {
      if (!Array.isArray(source.options)) throw new Error(`Choice field "${key}" needs at least one option`);
      const options = [...new Set(source.options.map((option) => String(option ?? '').trim()).filter(Boolean))];
      if (options.length === 0) throw new Error(`Choice field "${key}" needs at least one option`);
      if (options.length > 40) throw new Error(`Choice field "${key}" has too many options`);
      def.options = options;
      def.default = options[0];
    } else if (type === 'relation') {
      if (typeof source.targetTag !== 'string' || source.targetTag.trim() === '') {
        throw new Error(`Relation field "${key}" needs a target tag`);
      }
      const targetTag = normalizeTagName(source.targetTag);
      def.targetTag = targetTag;
      def.default = '';
    } else if (type === 'date') {
      def.default = source.default === undefined ? '' : coerceFieldValue(def, source.default) as string;
    } else if (source.default !== undefined) {
      def.default = coerceFieldValue(def, source.default) as string | number | boolean;
    }
    if (type !== 'formula' && source.formula !== undefined) {
      throw new Error(`Field "${key}" can only set formula on a formula field`);
    }
    if (type !== 'rollup' && source.rollup !== undefined) {
      throw new Error(`Field "${key}" can only set rollup on a rollup field`);
    }
    if (type !== 'relation' && source.targetTag !== undefined) {
      throw new Error(`Field "${key}" can only set targetTag on a relation field`);
    }
    fields.push(def);
  }
  return fields;
}
