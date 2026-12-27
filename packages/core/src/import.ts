import type { FieldDef, ImportSkip, TagSchema } from './types.js';
import { isComputedField } from './computed.js';
import { isIsoDate } from './date.js';

/**
 * Browser-safe parsing helpers for CSV and Endpaper-shaped Markdown imports.
 * They only read text and tag schemas. Notebook owns the database writes.
 */

export const MAX_IMPORT_ROWS = 5000;

export interface CsvRecord {
  /** 1-based record number over non-empty records. The header is row 1. */
  row: number;
  cells: string[];
}

export interface MarkdownFieldPair {
  label: string;
  value: string;
}

export type MarkdownImportKind = 'paragraph' | 'heading' | 'bullet' | 'task' | 'quote' | 'code' | 'divider';

export interface MarkdownImportBlock {
  /** 1-based source line where this block starts. */
  line: number;
  kind: MarkdownImportKind;
  text: string;
  depth: number;
  tag: string | null;
  checked: boolean;
  pairs: MarkdownFieldPair[];
}

export interface MarkdownImportPage {
  line: number;
  title: string;
  blocks: MarkdownImportBlock[];
}

export interface ParsedMarkdownImport {
  pages: MarkdownImportPage[];
  skipped: ImportSkip[];
  warnings: string[];
}

export type ImportCellResult =
  | { status: 'blank' }
  | { status: 'ignore'; warning?: string }
  | { status: 'value'; value: unknown }
  | { status: 'invalid'; message: string };

const NUMERIC_CELL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const INTEGER_CELL = /^[+-]?\d+$/;

function invalid(message: string): ImportCellResult {
  return { status: 'invalid', message };
}

/**
 * Parse one CSV cell into a typed field value.
 * Blank cells are "missing" and keep the schema default. This function does not
 * resolve relation targets; Notebook does that against the target tag's rows.
 */
export function parseImportCell(def: FieldDef, raw: string): ImportCellResult {
  const value = typeof raw === 'string' ? raw : String(raw ?? '');
  const trimmed = value.trim();
  if (isComputedField(def)) {
    return { status: 'ignore', warning: `Field "${def.key}" is computed and read-only.` };
  }
  if (def.type === 'relation') {
    return trimmed === '' ? { status: 'blank' } : { status: 'value', value: trimmed };
  }
  if (trimmed === '') return { status: 'blank' };
  if (def.type === 'text') return { status: 'value', value };

  const name = `Field "${def.label || def.key}"`;
  if (def.type === 'number') {
    if (!NUMERIC_CELL.test(trimmed)) return invalid(`${name} expects a finite number (got "${trimmed}")`);
    const number = Number(trimmed);
    if (!Number.isFinite(number)) return invalid(`${name} expects a finite number (got "${trimmed}")`);
    return { status: 'value', value: number };
  }
  if (def.type === 'rating') {
    if (!INTEGER_CELL.test(trimmed)) {
      return invalid(`${name} expects an integer rating from 0 to 5 (got "${trimmed}")`);
    }
    const rating = Number(trimmed);
    if (!Number.isInteger(rating) || rating < 0 || rating > 5) {
      return invalid(`${name} expects an integer rating from 0 to 5 (got "${trimmed}")`);
    }
    return { status: 'value', value: rating };
  }
  if (def.type === 'checkbox') {
    const lower = trimmed.toLowerCase();
    if (lower === 'true' || lower === '1' || lower === 'yes') return { status: 'value', value: true };
    if (lower === 'false' || lower === '0' || lower === 'no') return { status: 'value', value: false };
    return invalid(`${name} expects true, false, 1, 0, yes, or no (got "${trimmed}")`);
  }
  if (def.type === 'choice') {
    const options = def.options ?? [];
    if (!options.includes(trimmed)) {
      return invalid(`${name} expects one of: ${options.join(', ')} (got "${trimmed}")`);
    }
    return { status: 'value', value: trimmed };
  }
  if (def.type === 'date') {
    if (!isIsoDate(trimmed)) {
      return invalid(`${name} expects a real date in YYYY-MM-DD format (got "${trimmed}")`);
    }
    return { status: 'value', value: trimmed };
  }
  return invalid(`${name} cannot be imported.`);
}

/**
 * RFC-4180-style CSV tokenizer. Quoted cells keep commas, newlines and doubled
 * quotes. Whitespace around unquoted cells is trimmed. Fully empty records are
 * ignored and do not consume a row number; the first non-empty record is row 1.
 */
export function parseCsvRecords(input: string): CsvRecord[] {
  const text = (typeof input === 'string' ? input : '').replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let cells: string[] = [];
  let field = '';
  let quoted = false;
  let inQuotes = false;
  let afterQuote = false;

  const endField = () => {
    cells.push(quoted ? field : field.trim());
    field = '';
    quoted = false;
    afterQuote = false;
  };
  const endRow = () => {
    endField();
    if (!cells.every((cell) => cell.trim() === '')) rows.push(cells);
    cells = [];
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        afterQuote = true;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }
    if (afterQuote) {
      if (ch === ',') {
        endField();
        i += 1;
        continue;
      }
      if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && text[i + 1] === '\n') i += 1;
        i += 1;
        endRow();
        continue;
      }
      if (ch === ' ' || ch === '\t') {
        i += 1;
        continue;
      }
      // Text after a closing quote is unusual; keep it instead of dropping data.
      field += ch;
      afterQuote = false;
      i += 1;
      continue;
    }
    if (ch === '"' && field.trim() === '') {
      field = '';
      quoted = true;
      inQuotes = true;
      i += 1;
      continue;
    }
    if (ch === ',') {
      endField();
      i += 1;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      i += 1;
      endRow();
      continue;
    }
    field += ch;
    i += 1;
  }
  if (inQuotes || afterQuote || field !== '' || cells.length > 0) endRow();
  return rows.map((cells, index) => ({ row: index + 1, cells }));
}

/** Find a schema field by key or label, case-insensitively. Keys win ties. */
export function findImportField(schema: TagSchema, name: string): FieldDef | undefined {
  const needle = String(name ?? '').trim().toLowerCase();
  if (!needle) return undefined;
  return (
    schema.fields.find((def) => def.key.toLowerCase() === needle) ??
    schema.fields.find((def) => def.label.trim().toLowerCase() === needle)
  );
}

/** Safe label for a field created by an import. */
export function importFieldLabel(raw: string): string {
  const label = String(raw ?? '').trim().slice(0, 60).trim();
  return label || 'Field';
}

/** Make a valid, unique field key from a column or label. */
export function importFieldKey(label: string, taken: Set<string>): string {
  let slug = String(label ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!slug) slug = 'field';
  if (/^[0-9]/.test(slug)) slug = `f_${slug}`;
  if (!/^[a-zA-Z]/.test(slug)) slug = `field_${slug}`;
  slug = slug.slice(0, 40);
  let key = slug;
  let n = 2;
  while (taken.has(key.toLowerCase())) {
    key = `${slug.slice(0, 36)}_${n}`;
    n += 1;
  }
  taken.add(key.toLowerCase());
  return key;
}

export interface MarkdownSuffix {
  text: string;
  tag: string | null;
  fieldsRaw: string | null;
  malformed?: boolean;
}

/**
 * Split the exported ` #tag [Label: value, ...]` suffix from a block line.
 * A bracket suffix is recognised even when the tag does not exist yet. A bare
 * trailing `#tag` only counts when the tag already exists, so ordinary prose
 * hashtags stay text unless they are an Endpaper entity suffix.
 */
export function splitMarkdownEntitySuffix(body: string, knownTags: ReadonlySet<string>): MarkdownSuffix {
  const text = body.replace(/[ \t]+$/, '');
  const bracketed = /(^|[ \t])#([\p{L}\p{N}_-]+)[ \t]+\[([\s\S]*)\]$/u.exec(text);
  if (bracketed) {
    return {
      text: text.slice(0, bracketed.index).replace(/[ \t]+$/, ''),
      tag: bracketed[2].toLowerCase(),
      fieldsRaw: bracketed[3],
    };
  }
  const malformed = /(^|[ \t])#([\p{L}\p{N}_-]+)[ \t]+\[([^\]]*)$/u.exec(text);
  if (malformed) {
    return { text, tag: null, fieldsRaw: null, malformed: true };
  }
  const bare = /(^|[ \t])#([\p{L}\p{N}_-]+)$/u.exec(text);
  if (bare && knownTags.has(bare[2].toLowerCase())) {
    return {
      text: text.slice(0, bare.index).replace(/[ \t]+$/, ''),
      tag: bare[2].toLowerCase(),
      fieldsRaw: null,
    };
  }
  return { text, tag: null, fieldsRaw: null };
}

/** Parse `Label: value, Label: value` from an exported entity suffix. */
export function parseMarkdownFieldSummary(raw: string): {
  pairs: MarkdownFieldPair[];
  malformed: string[];
} {
  const pairs: MarkdownFieldPair[] = [];
  const malformed: string[] = [];
  if (raw.trim() === '') return { pairs, malformed };
  // A new field starts at a comma followed by something that looks like
  // "Label: ". Requiring whitespace after the colon keeps URLs and times intact.
  const segments = raw.split(/,\s*(?=[^,:]+?:\s)/);
  for (const segment of segments) {
    const colon = segment.indexOf(':');
    if (colon <= 0) {
      malformed.push(segment.trim());
      continue;
    }
    const label = segment.slice(0, colon).trim();
    const value = segment.slice(colon + 1).trim();
    if (!label) {
      malformed.push(segment.trim());
      continue;
    }
    pairs.push({ label, value });
  }
  return { pairs, malformed };
}

function leadingWhitespace(line: string): string {
  const match = /^[ \t]*/.exec(line);
  return match ? match[0] : '';
}

function indentWidth(indent: string): number {
  let width = 0;
  for (const ch of indent) width += ch === '\t' ? 2 : 1;
  return width;
}

/**
 * Parse Endpaper-style Markdown into page and block drafts. The shape mirrors
 * exportMarkdown: `# Page` starts a page, `## ` is a heading, and entity blocks
 * end with ` #tag [Label: value, ...]`.
 */
export function parseMarkdownImport(markdown: string, tags: TagSchema[]): ParsedMarkdownImport {
  const knownTags = new Set(tags.map((tag) => tag.name));
  const lines = (typeof markdown === 'string' ? markdown : '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  const pages: MarkdownImportPage[] = [];
  const skipped: ImportSkip[] = [];
  const warnings: string[] = [];
  let current: MarkdownImportPage | null = null;

  const ensurePage = (): MarkdownImportPage => {
    if (!current) {
      current = { line: 1, title: 'Imported Markdown', blocks: [] };
      pages.push(current);
    }
    return current;
  };

  let i = 0;
  while (i < lines.length) {
    const raw = lines[i];
    const lineNo = i + 1;
    if (raw.trim() === '') {
      i += 1;
      continue;
    }
    const indent = leadingWhitespace(raw);
    const depth = Math.floor(indentWidth(indent) / 2);
    const content = raw.slice(indent.length);

    if (indent.length === 0 && (raw.startsWith('# ') || raw.trim() === '#')) {
      const title = raw.startsWith('# ') ? raw.slice(2).trim() : '';
      if (!title) {
        skipped.push({ row: lineNo, message: 'Page heading is missing a title.' });
        i += 1;
        continue;
      }
      current = { line: lineNo, title, blocks: [] };
      pages.push(current);
      i += 1;
      continue;
    }

    const fence = /^(`{3,})/.exec(content);
    if (fence) {
      const fenceLength = fence[1].length;
      const codeLines: string[] = [];
      let j = i + 1;
      let closed = false;
      for (; j < lines.length; j += 1) {
        const line = lines[j];
        const trimmed = line.trim();
        if (/^`{3,}$/.test(trimmed) && trimmed.length >= fenceLength) {
          closed = true;
          break;
        }
        // Export prefixes every code line with the block's indentation.
        codeLines.push(indent.length > 0 && line.startsWith(indent) ? line.slice(indent.length) : line);
      }
      if (!closed) skipped.push({ row: lineNo, message: 'Unclosed code fence.' });
      ensurePage().blocks.push({
        line: lineNo,
        kind: 'code',
        text: codeLines.join('\n'),
        depth,
        tag: null,
        checked: false,
        pairs: [],
      });
      i = closed ? j + 1 : lines.length;
      continue;
    }

    if (content.trim() === '---') {
      ensurePage().blocks.push({
        line: lineNo,
        kind: 'divider',
        text: '',
        depth,
        tag: null,
        checked: false,
        pairs: [],
      });
      i += 1;
      continue;
    }

    if (content.startsWith('>')) {
      const quoteLines: string[] = [];
      let j = i;
      while (j < lines.length) {
        const line = lines[j];
        const lineIndent = leadingWhitespace(line);
        const lineContent = line.slice(lineIndent.length);
        if (lineIndent.length !== indent.length || !lineContent.startsWith('>')) break;
        quoteLines.push(lineContent === '>' ? '' : lineContent.startsWith('> ') ? lineContent.slice(2) : lineContent.slice(1));
        j += 1;
      }
      const text = quoteLines.join('\n');
      if (/^Inline query (?:·|\\(invalid\\))/.test(text)) {
        warnings.push(`Line ${lineNo}: Inline query summaries are imported as a plain quote.`);
      }
      ensurePage().blocks.push({
        line: lineNo,
        kind: 'quote',
        text,
        depth,
        tag: null,
        checked: false,
        pairs: [],
      });
      i = j;
      continue;
    }

    if (content.startsWith('Attachment: ')) {
      warnings.push(`Line ${lineNo}: Attachments are not imported; this line was imported as a plain paragraph.`);
      ensurePage().blocks.push({
        line: lineNo,
        kind: 'paragraph',
        text: content.replace(/[ \t]+$/, ''),
        depth,
        tag: null,
        checked: false,
        pairs: [],
      });
      i += 1;
      continue;
    }

    let kind: MarkdownImportKind;
    let body: string;
    let checked = false;
    const task = /^- \[([ xX])\](?: |$)(.*)$/.exec(content);
    if (task) {
      kind = 'task';
      checked = task[1].toLowerCase() === 'x';
      body = task[2];
    } else if (content.startsWith('- ')) {
      kind = 'bullet';
      body = content.slice(2);
    } else if (content.startsWith('## ')) {
      kind = 'heading';
      body = content.slice(3);
    } else if (content.trim() === '##') {
      skipped.push({ row: lineNo, message: 'Heading is missing text.' });
      i += 1;
      continue;
    } else {
      kind = 'paragraph';
      body = content;
    }
    body = body.replace(/[ \t]+$/, '');
    if (kind === 'heading' && body === '') {
      skipped.push({ row: lineNo, message: 'Heading is missing text.' });
      i += 1;
      continue;
    }

    const suffix = splitMarkdownEntitySuffix(body, knownTags);
    if (suffix.malformed) {
      skipped.push({
        row: lineNo,
        message: 'Malformed entity fields: expected a tag and a closing "]" after "["; the block was imported as text.',
      });
      ensurePage().blocks.push({
        line: lineNo,
        kind,
        text: body,
        depth,
        tag: null,
        checked,
        pairs: [],
      });
      i += 1;
      continue;
    }

    let pairs: MarkdownFieldPair[] = [];
    if (suffix.fieldsRaw !== null) {
      const summary = parseMarkdownFieldSummary(suffix.fieldsRaw);
      pairs = summary.pairs;
      for (const segment of summary.malformed) {
        warnings.push(`Line ${lineNo}: Malformed entity field "${segment.slice(0, 80)}" was ignored.`);
      }
    }
    ensurePage().blocks.push({
      line: lineNo,
      kind,
      text: suffix.text,
      depth,
      tag: suffix.tag,
      checked,
      pairs,
    });
    i += 1;
  }

  return { pages, skipped, warnings };
}
