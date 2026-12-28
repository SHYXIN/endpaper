import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { ImportResult, NotebookState, TagSchema } from '@endpaper/core';
import { useI18n } from '../i18n';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function importKindFor(fileName: string): 'csv' | 'markdown' | null {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.csv')) return 'csv';
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'markdown';
  return null;
}

interface Props {
  tags: TagSchema[];
  defaultTag: string;
  onClose: () => void;
  onImported: (state: NotebookState, result: ImportResult) => Promise<void> | void;
}

export function ImportDialog({ tags, defaultTag, onClose, onImported }: Props) {
  const { t, tc } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [tag, setTag] = useState(defaultTag || tags[0]?.name || '');
  const [pageTitle, setPageTitle] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [kind, setKind] = useState<'csv' | 'markdown' | null>(null);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);

  const selectedTag = tags.some((candidate) => candidate.name === tag) ? tag : (tags[0]?.name ?? '');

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
        rect.top <= event.clientY &&
        event.clientY <= rect.bottom &&
        rect.left <= event.clientX &&
        event.clientX <= rect.right;
      if (!inside) dialog.close();
    };
    dialog.addEventListener('click', handleClick);
    return () => dialog.removeEventListener('click', handleClick);
  }, []);

  async function handleFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const picked = event.target.files?.[0] ?? null;
    setError('');
    setResult(null);
    setFile(null);
    setKind(null);
    setText('');
    if (!picked) return;
    const nextKind = importKindFor(picked.name);
    if (!nextKind) {
      setError(t('Unsupported file type. Choose a .csv, .md, or .markdown file.'));
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }
    try {
      const content = await picked.text();
      setFile(picked);
      setKind(nextKind);
      setText(content);
    } catch {
      setError(t('Could not read the file.'));
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError('');
    if (!file || !kind) {
      setError(t('Choose a CSV or Markdown file to import.'));
      return;
    }
    setBusy(true);
    try {
      const response =
        kind === 'csv'
          ? await window.endpaper.importCsv({
              tag: selectedTag,
              csv: text,
              pageTitle: pageTitle.trim() === '' ? undefined : pageTitle.trim(),
            })
          : await window.endpaper.importMarkdown(text);
      setResult(response.result);
      await onImported(response.state, response.result);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const issueCount = result ? result.skipped.length + result.warnings.length : 0;

  return (
    <dialog
      ref={dialogRef}
      className="field-dialog import-dialog"
      data-testid="import-dialog"
      aria-labelledby="import-dialog-title"
      onClose={onClose}
      onCancel={onClose}
    >
      <header className="dialog-head">
        <div>
          <p className="dialog-kicker">{t('Import')}</p>
          <h2 id="import-dialog-title">{t('Import CSV or Markdown')}</h2>
        </div>
        <button
          type="button"
          className="icon-btn"
          aria-label={t('Close import')}
          data-testid="import-close"
          onClick={() => dialogRef.current?.close()}
        >
          ✕
        </button>
      </header>

      <form className="import-form" onSubmit={(event) => void handleSubmit(event)}>
        <div className="dialog-fields">
          <label className="field">
            <span className="field-label">{t('File')}</span>
            <input
              ref={fileInputRef}
              data-testid="import-file-input"
              type="file"
              accept=".csv,.md,.markdown,text/csv,text/markdown"
              disabled={busy}
              onChange={(event) => void handleFileChange(event)}
            />
            <span className="field-hint">{t('Choose a .csv, .md, or .markdown file.')}</span>
          </label>
          <label className="field">
            <span className="field-label">{t('CSV target tag')}</span>
            <select
              data-testid="import-tag-select"
              aria-label={t('CSV target tag')}
              value={selectedTag}
              disabled={busy}
              onChange={(event) => setTag(event.target.value)}
            >
              {tags.map((tagSchema) => (
                <option key={tagSchema.name} value={tagSchema.name}>
                  #{tagSchema.name}
                </option>
              ))}
            </select>
            <span className="field-hint">
              {t('CSV rows become entities of this tag. Markdown uses the tags written in the file.')}
            </span>
          </label>
          {kind !== 'markdown' ? (
            <label className="field">
              <span className="field-label">{t('Page title (optional)')}</span>
              <input
                data-testid="import-page-title"
                type="text"
                autoComplete="off"
                value={pageTitle}
                placeholder={t('Imported {tag}', { tag: selectedTag })}
                disabled={busy}
                onChange={(event) => setPageTitle(event.target.value)}
              />
            </label>
          ) : null}

          {error ? (
            <p className="dialog-error" role="alert" data-testid="import-error">
              {tc(error)}
            </p>
          ) : null}

          {result ? (
            <section
              className="import-result"
              data-testid="import-result"
              data-kind={result.kind}
              data-imported={result.imported}
              data-skipped={result.skipped.length}
              data-warnings={result.warnings.length}
              data-pages={result.pageIds.length}
              aria-live="polite"
            >
              <p className="import-result-summary">
                {result.kind === 'csv'
                  ? t('Imported {imported} rows. Pages: {pages}. Skipped: {skipped}. Warnings: {warnings}.', {
                      imported: result.imported,
                      pages: result.pageIds.length,
                      skipped: result.skipped.length,
                      warnings: result.warnings.length,
                    })
                  : t('Imported {imported} blocks. Pages: {pages}. Skipped: {skipped}. Warnings: {warnings}.', {
                      imported: result.imported,
                      pages: result.pageIds.length,
                      skipped: result.skipped.length,
                      warnings: result.warnings.length,
                    })}
              </p>
              {issueCount > 0 ? (
                <div className="import-issue-list">
                  {result.skipped.map((entry, index) => (
                    <p
                      key={`skip-${index}`}
                      className="import-issue import-issue-skip"
                      data-testid={`import-skipped-${index}`}
                      data-kind="skip"
                      data-row={entry.row}
                    >
                      {result.kind === 'csv'
                        ? t('Row {row}: {message}', { row: entry.row, message: tc(entry.message) })
                        : t('Line {row}: {message}', { row: entry.row, message: tc(entry.message) })}
                    </p>
                  ))}
                  {result.warnings.map((warning, warningIndex) => {
                    const index = result.skipped.length + warningIndex;
                    return (
                      <p
                        key={`warning-${warningIndex}`}
                        className="import-issue import-issue-warning"
                        data-testid={`import-skipped-${index}`}
                        data-kind="warning"
                      >
                        {tc(warning)}
                      </p>
                    );
                  })}
                </div>
              ) : null}
            </section>
          ) : null}
        </div>

        <footer className="dialog-foot">
          <span className="dialog-note">
            {t('Import creates new pages and keeps History, sync, and export working.')}
          </span>
          <div className="dialog-actions">
            {result ? (
              <button
                type="button"
                className="btn-primary"
                data-testid="import-result-close"
                onClick={() => dialogRef.current?.close()}
              >
                {t('Close')}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="btn-secondary"
                  data-testid="import-cancel"
                  disabled={busy}
                  onClick={() => dialogRef.current?.close()}
                >
                  {t('Cancel')}
                </button>
                <button
                  type="submit"
                  className="btn-primary"
                  data-testid="import-submit"
                  disabled={busy || !file || !kind || !selectedTag}
                >
                  {busy ? t('Importing…') : t('Import')}
                </button>
              </>
            )}
          </div>
        </footer>
      </form>
    </dialog>
  );
}
