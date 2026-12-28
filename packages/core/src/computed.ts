import type { FieldDef, RollupAggregate, TagSchema } from './types.js';

export const ROLLUP_AGGREGATES = ['sum', 'avg', 'min', 'max', 'count'] as const;

const NUMERIC_FIELD_TYPES = new Set<string>(['number', 'rating', 'formula', 'rollup']);
const RESULT_PRECISION = 12;

export function isComputedFieldType(type: unknown): boolean {
  return type === 'formula' || type === 'rollup';
}

export function isComputedField(def: Pick<FieldDef, 'type'> | null | undefined): boolean {
  return Boolean(def && isComputedFieldType(def.type));
}

export type FormulaSyntaxResult = { ok: true } | { ok: false; error: string };

type FormulaNode =
  | { kind: 'number'; value: number }
  | { kind: 'identifier'; key: string }
  | { kind: 'unary'; op: '+' | '-'; operand: FormulaNode }
  | { kind: 'binary'; op: '+' | '-' | '*' | '/'; left: FormulaNode; right: FormulaNode };

type Token =
  | { kind: 'number'; value: number }
  | { kind: 'identifier'; value: string }
  | { kind: 'op'; value: '+' | '-' | '*' | '/' }
  | { kind: '(' }
  | { kind: ')' };

function tokenize(source: string): Token[] | string {
  const tokens: Token[] = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if ((char >= '0' && char <= '9') || char === '.') {
      const match = /^(?:\d+(?:\.\d+)?|\.\d+)/.exec(source.slice(index));
      if (!match) return `Unexpected character "${char}"`;
      const value = Number(match[0]);
      if (!Number.isFinite(value)) return 'Number is too large';
      tokens.push({ kind: 'number', value });
      index += match[0].length;
      continue;
    }
    if (/[A-Za-z]/.test(char)) {
      const match = /^[A-Za-z][A-Za-z0-9_]*/.exec(source.slice(index));
      if (!match) return `Unexpected character "${char}"`;
      tokens.push({ kind: 'identifier', value: match[0] });
      index += match[0].length;
      continue;
    }
    if (char === '+' || char === '-' || char === '*' || char === '/') {
      tokens.push({ kind: 'op', value: char });
      index += 1;
      continue;
    }
    if (char === '(') {
      tokens.push({ kind: '(' });
      index += 1;
      continue;
    }
    if (char === ')') {
      tokens.push({ kind: ')' });
      index += 1;
      continue;
    }
    return `Unexpected character "${char}"`;
  }
  return tokens;
}

class FormulaParser {
  private position = 0;

  constructor(private readonly tokens: Token[]) {}

  parse(): FormulaNode {
    const node = this.expression();
    if (this.position < this.tokens.length) throw new Error('Unexpected token after the expression');
    return node;
  }

  private expression(): FormulaNode {
    let left = this.term();
    while (this.isOperator('+') || this.isOperator('-')) {
      const op = (this.tokens[this.position] as { kind: 'op'; value: '+' | '-' }).value;
      this.position += 1;
      left = { kind: 'binary', op, left, right: this.term() };
    }
    return left;
  }

  private term(): FormulaNode {
    let left = this.unary();
    while (this.isOperator('*') || this.isOperator('/')) {
      const op = (this.tokens[this.position] as { kind: 'op'; value: '*' | '/' }).value;
      this.position += 1;
      left = { kind: 'binary', op, left, right: this.unary() };
    }
    return left;
  }

  private unary(): FormulaNode {
    if (this.isOperator('+') || this.isOperator('-')) {
      const op = (this.tokens[this.position] as { kind: 'op'; value: '+' | '-' }).value;
      this.position += 1;
      return { kind: 'unary', op, operand: this.unary() };
    }
    return this.primary();
  }

  private primary(): FormulaNode {
    const token = this.tokens[this.position];
    if (!token) throw new Error('Unexpected end of formula');
    if (token.kind === 'number') {
      this.position += 1;
      return { kind: 'number', value: token.value };
    }
    if (token.kind === 'identifier') {
      this.position += 1;
      return { kind: 'identifier', key: token.value };
    }
    if (token.kind === '(') {
      this.position += 1;
      const node = this.expression();
      const closing = this.tokens[this.position];
      if (!closing || closing.kind !== ')') throw new Error('Missing closing parenthesis');
      this.position += 1;
      return node;
    }
    throw new Error(token.kind === 'op' ? 'Unexpected operator' : 'Unexpected token');
  }

  private isOperator(op: string): boolean {
    const token = this.tokens[this.position];
    return token?.kind === 'op' && token.value === op;
  }
}

type ParsedFormula = { ast: FormulaNode | null; error: string | null };

// Formulas are pure strings. Parsing a formula field is repeated for every
// entity that uses the schema, so remember a bounded set of parsed ASTs.
const formulaParseCache = new Map<string, ParsedFormula>();
const FORMULA_PARSE_CACHE_LIMIT = 256;

function parseFormula(expression: string): ParsedFormula {
  const cached = formulaParseCache.get(expression);
  if (cached) return cached;
  const parsed = parseFormulaUncached(expression);
  if (formulaParseCache.size >= FORMULA_PARSE_CACHE_LIMIT) formulaParseCache.clear();
  formulaParseCache.set(expression, parsed);
  return parsed;
}

function parseFormulaUncached(expression: string): ParsedFormula {
  if (expression.trim() === '') return { ast: null, error: 'Formula is required' };
  const tokens = tokenize(expression);
  if (typeof tokens === 'string') return { ast: null, error: tokens };
  try {
    return { ast: new FormulaParser(tokens).parse(), error: null };
  } catch (error) {
    return { ast: null, error: error instanceof Error ? error.message : 'Invalid formula' };
  }
}

export function validateFormulaSyntax(expression: string): FormulaSyntaxResult {
  const source = typeof expression === 'string' ? expression.trim() : '';
  if (source === '') return { ok: false, error: 'Formula is required' };
  const parsed = parseFormula(source);
  return parsed.ast ? { ok: true } : { ok: false, error: parsed.error ?? 'Invalid formula' };
}

function cleanNumber(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  if (value === 0) return 0;
  const rounded = Number(value.toPrecision(RESULT_PRECISION));
  if (!Number.isFinite(rounded)) return null;
  return rounded === 0 ? 0 : rounded;
}

function evaluateNode(node: FormulaNode, resolve: (key: string) => number | null): number | null {
  switch (node.kind) {
    case 'number':
      return cleanNumber(node.value);
    case 'identifier': {
      const value = resolve(node.key);
      return typeof value === 'number' && Number.isFinite(value) ? cleanNumber(value) : null;
    }
    case 'unary': {
      const operand = evaluateNode(node.operand, resolve);
      if (operand === null) return null;
      return cleanNumber(node.op === '-' ? -operand : operand);
    }
    case 'binary': {
      const left = evaluateNode(node.left, resolve);
      if (left === null) return null;
      const right = evaluateNode(node.right, resolve);
      if (right === null) return null;
      if (node.op === '/') {
        if (right === 0) return null;
        return cleanNumber(left / right);
      }
      if (node.op === '+') return cleanNumber(left + right);
      if (node.op === '-') return cleanNumber(left - right);
      return cleanNumber(left * right);
    }
  }
}

/**
 * Evaluate arithmetic over numbers and named fields. Only decimal literals,
 * field identifiers, unary +/-, + - * / and parentheses are accepted. Any
 * missing, non-numeric, non-finite or divided-by-zero intermediate is null.
 * Results round to 12 significant digits to remove binary floating noise.
 */
export function evaluateFormula(
  expression: string,
  resolve: (key: string) => number | null = () => null,
): number | null {
  if (typeof expression !== 'string' || expression.trim() === '') return null;
  const parsed = parseFormula(expression.trim());
  if (!parsed.ast) return null;
  try {
    return evaluateNode(parsed.ast, resolve);
  } catch {
    return null;
  }
}

export interface ComputedEntityInput {
  id: string;
  tag: string;
  fields: Record<string, unknown>;
}

interface DerivationContext {
  entities: Map<string, ComputedEntityInput>;
  tags: Map<string, TagSchema>;
  cache: Map<string, number | null>;
  visiting: Set<string>;
}

function evaluateStoredNumeric(entity: ComputedEntityInput, key: string): number | null {
  const value = entity.fields[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function evaluateFieldReference(entity: ComputedEntityInput, key: string, ctx: DerivationContext): number | null {
  const schema = ctx.tags.get(entity.tag);
  const def = schema?.fields.find((field) => field.key === key);
  if (!def) return null;
  if (isComputedField(def)) return evaluateComputedField(entity, def, ctx);
  if (def.type === 'number' || def.type === 'rating') return evaluateStoredNumeric(entity, key);
  return null;
}

function evaluateTargetValue(
  target: ComputedEntityInput,
  def: FieldDef,
  ctx: DerivationContext,
): number | null {
  if (isComputedField(def)) return evaluateComputedField(target, def, ctx);
  if (def.type === 'number' || def.type === 'rating') return evaluateStoredNumeric(target, def.key);
  return null;
}

function relationIds(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === 'string' && entry !== '');
  }
  return typeof value === 'string' && value !== '' ? [value] : [];
}

function evaluateRollup(entity: ComputedEntityInput, def: FieldDef, ctx: DerivationContext): number | null {
  const rollup = def.rollup;
  if (!rollup || !(ROLLUP_AGGREGATES as readonly string[]).includes(rollup.aggregate)) return null;
  const schema = ctx.tags.get(entity.tag);
  if (!schema) return null;
  const relationDef = schema.fields.find((field) => field.key === rollup.relationKey);
  if (!relationDef || relationDef.type !== 'relation' || !relationDef.targetTag) return null;
  const targetSchema = ctx.tags.get(relationDef.targetTag);
  const targetDef = targetSchema?.fields.find((field) => field.key === rollup.fieldKey);
  if (!targetDef || !NUMERIC_FIELD_TYPES.has(targetDef.type)) return null;

  const targets: ComputedEntityInput[] = [];
  for (const id of relationIds(entity.fields[rollup.relationKey])) {
    const target = ctx.entities.get(id);
    if (target && target.tag === relationDef.targetTag) targets.push(target);
  }
  if (rollup.aggregate === 'count') return targets.length;
  if (targets.length === 0) return null;
  const values: number[] = [];
  for (const target of targets) {
    const value = evaluateTargetValue(target, targetDef, ctx);
    if (value === null) return null;
    values.push(value);
  }
  switch (rollup.aggregate) {
    case 'sum':
      return cleanNumber(values.reduce((total, value) => total + value, 0));
    case 'avg':
      return cleanNumber(values.reduce((total, value) => total + value, 0) / values.length);
    case 'min':
      return cleanNumber(Math.min(...values));
    case 'max':
      return cleanNumber(Math.max(...values));
    default:
      return null;
  }
}

function evaluateComputedField(entity: ComputedEntityInput, def: FieldDef, ctx: DerivationContext): number | null {
  const nodeKey = `${entity.id}\u0000${def.key}`;
  if (ctx.cache.has(nodeKey)) return ctx.cache.get(nodeKey) ?? null;
  if (ctx.visiting.has(nodeKey)) return null;
  ctx.visiting.add(nodeKey);
  let value: number | null = null;
  try {
    if (def.type === 'formula') {
      if (typeof def.formula === 'string' && def.formula.trim() !== '') {
        value = evaluateFormula(def.formula, (key) => evaluateFieldReference(entity, key, ctx));
      }
    } else if (def.type === 'rollup') {
      value = evaluateRollup(entity, def, ctx);
    }
  } catch {
    value = null;
  }
  ctx.visiting.delete(nodeKey);
  ctx.cache.set(nodeKey, value);
  return value;
}

/**
 * Derive every formula and rollup value for the given entities in one pass over
 * one consistent entity map. Returned maps hold computed keys only; callers
 * merge them into read models and never persist them. Cycles yield null.
 */
export function deriveComputedFields(
  entities: ReadonlyArray<ComputedEntityInput>,
  tags: ReadonlyArray<TagSchema>,
  onlyIds?: ReadonlySet<string>,
): Map<string, Record<string, number | null>> {
  const entitiesById = new Map<string, ComputedEntityInput>();
  for (const entity of entities) entitiesById.set(entity.id, entity);
  const ctx: DerivationContext = {
    entities: entitiesById,
    tags: new Map(tags.map((tag) => [tag.name, tag])),
    cache: new Map(),
    visiting: new Set(),
  };
  const result = new Map<string, Record<string, number | null>>();
  // Filter the schema once per tag instead of once per entity.
  const computedDefsByTag = new Map<string, FieldDef[]>();
  for (const tag of tags) {
    const computedDefs = tag.fields.filter((def) => isComputedField(def));
    if (computedDefs.length > 0) computedDefsByTag.set(tag.name, computedDefs);
  }
  for (const entity of entities) {
    if (onlyIds && !onlyIds.has(entity.id)) continue;
    const computedDefs = computedDefsByTag.get(entity.tag);
    if (!computedDefs) continue;
    const values: Record<string, number | null> = {};
    for (const def of computedDefs) values[def.key] = evaluateComputedField(entity, def, ctx);
    result.set(entity.id, values);
  }
  return result;
}

export type { RollupAggregate };
