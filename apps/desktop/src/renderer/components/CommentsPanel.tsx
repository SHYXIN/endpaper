import { useState } from 'react';
import type { Comment } from '@endpaper/core';
import { languageLocale, useI18n, type Translate } from '../i18n';

interface Props {
  pageId: string;
  comments: Comment[];
  onAdd: (pageId: string, body: string) => Promise<Comment>;
  onClose: () => void;
}

const MAX_COMMENT_LENGTH = 2000;

function commentErrorMessage(error: unknown, t: Translate): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/Comment body is required/i.test(message)) return t('Write a comment first.');
  if (/Comment body is too long/i.test(message)) return t('Comments can be up to 2000 characters.');
  if (/^Page not found/i.test(message)) return t('This page no longer exists.');
  return t('Could not post comment: {error}', { error: message });
}

function commentTime(comment: Comment, locale: string): string {
  const date = new Date(comment.createdAt);
  return Number.isNaN(date.getTime()) ? comment.createdAt : date.toLocaleString(locale);
}

export function CommentsPanel({ pageId, comments, onAdd, onClose }: Props) {
  const { t, language } = useI18n();
  const locale = languageLocale(language);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    const body = draft.trim();
    if (!body) {
      setError(t('Write a comment first.'));
      return;
    }
    if (body.length > MAX_COMMENT_LENGTH) {
      setError(t('Comments can be up to 2000 characters.'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      await onAdd(pageId, body);
      setDraft('');
    } catch (caught) {
      setError(commentErrorMessage(caught, t));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className="comments-panel"
      id="comments-panel"
      data-testid="comments-panel"
      data-page-id={pageId}
      aria-label={t('Comments')}
    >
      <div className="comments-head">
        <div className="comments-head-text">
          <h2 className="comments-title">
            {t('Comments')} <span className="comments-count-inline">{comments.length}</span>
          </h2>
          <p className="comments-hint">{t('Page comments. They sync inside the encrypted snapshot.')}</p>
        </div>
        <button
          type="button"
          className="icon-btn"
          data-testid="comments-close"
          aria-label={t('Close comments')}
          onClick={onClose}
        >
          ✕
        </button>
      </div>

      <div className="comment-list" data-testid="comment-list" data-count={comments.length}>
        {comments.length === 0 ? (
          <p className="comment-empty" data-testid="comment-empty">
            {t('No comments on this page yet.')}
          </p>
        ) : (
          comments.map((comment) => (
            <article className="comment" data-testid={`comment-${comment.id}`} key={comment.id}>
              <header className="comment-head">
                <span className="comment-author" data-testid={`comment-author-${comment.id}`}>
                  {comment.author}
                </span>
                <time
                  className="comment-time"
                  data-testid={`comment-time-${comment.id}`}
                  dateTime={comment.createdAt}
                  title={comment.createdAt}
                >
                  {commentTime(comment, locale)}
                </time>
              </header>
              <p className="comment-body" data-testid={`comment-body-${comment.id}`}>
                {comment.body}
              </p>
            </article>
          ))
        )}
      </div>

      <form className="comment-form" data-testid="comment-form" onSubmit={(event) => void handleSubmit(event)}>
        <label className="comment-field-label" htmlFor="comment-input">
          {t('Add a comment')}
        </label>
        <textarea
          id="comment-input"
          className="comment-input"
          data-testid="comment-input"
          rows={3}
          maxLength={MAX_COMMENT_LENGTH}
          value={draft}
          placeholder={t('Write a comment…')}
          disabled={busy}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
        />
        {error ? (
          <p className="comment-error" data-testid="comment-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="comment-form-foot">
          <span className="comment-length">
            {t('{count}/2000 characters', { count: draft.trim().length })}
          </span>
          <button type="submit" className="btn-primary comment-submit" data-testid="comment-submit" disabled={busy}>
            {busy ? t('Posting…') : t('Post comment')}
          </button>
        </div>
      </form>
    </section>
  );
}
