import { useContext, useEffect, useState } from 'react';
import type { Backlink, PageLinks } from '@endpaper/core/mentions';
import { EditorContext } from '../editor/EditorContext';
import { useI18n } from '../i18n';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function PageLinksPanel({
  pageId,
  refreshKey,
  onOpenBacklink,
}: {
  pageId: string;
  refreshKey: unknown;
  onOpenBacklink: (backlink: Backlink) => void;
}) {
  const { t, tc } = useI18n();
  const ctx = useContext(EditorContext);
  const [links, setLinks] = useState<PageLinks | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLinks(null);
    setError('');
    window.endpaper
      .getPageLinks(pageId)
      .then((result) => {
        if (!cancelled) setLinks(result);
      })
      .catch((reason) => {
        if (!cancelled) setError(errorText(reason));
      });
    return () => {
      cancelled = true;
    };
  }, [pageId, refreshKey]);

  return (
    <section className="page-links" data-testid="page-links" aria-label={t('Page links')}>
      <div className="page-links-head">
        <h2 className="page-links-title">{t('Links')}</h2>
        <p className="page-links-hint">{t('Type @ in a block to mention a page or entity.')}</p>
      </div>
      {error ? (
        <p className="page-links-error" role="alert" data-testid="page-links-error">
          {t('Could not load links: {error}', { error: tc(error) })}
        </p>
      ) : null}
      {!error && links === null ? (
        <p className="page-links-loading" data-testid="page-links-loading">
          {t('Loading links…')}
        </p>
      ) : null}
      {links ? (
        <div className="page-links-groups">
          <div className="page-links-group">
            <h3 className="page-links-heading">{t('Outgoing links')}</h3>
            {links.outgoing.length === 0 ? (
              <p className="page-links-empty" data-testid="page-links-outgoing-empty">
                {t('No outgoing links yet.')}
              </p>
            ) : (
              <ul className="page-link-list">
                {links.outgoing.map((link) => (
                  <li key={`${link.kind}-${link.id}`}>
                    <button
                      type="button"
                      className={`outgoing-link${link.exists ? '' : ' is-missing'}`}
                      data-testid={`outgoing-link-${link.kind}-${link.id}`}
                      data-missing={link.exists ? 'false' : 'true'}
                      disabled={!link.exists}
                      title={link.exists ? t('Open {label}', { label: `@${link.label}` }) : undefined}
                      onClick={() => ctx.onOpenMention(link.kind, link.id)}
                    >
                      <span className={`outgoing-dot kind-${link.kind}`} aria-hidden="true" />
                      <span className="outgoing-label">@{link.label}</span>
                      <span className="outgoing-kind">{t(link.kind === 'page' ? 'Page' : 'Entity')}</span>
                      {!link.exists ? <span className="outgoing-missing">{t('Missing')}</span> : null}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="page-links-group">
            <h3 className="page-links-heading">{t('Backlinks')}</h3>
            {links.backlinks.length === 0 ? (
              <p className="page-links-empty" data-testid="page-links-backlinks-empty">
                {t('No backlinks yet.')}
              </p>
            ) : (
              <ul className="page-link-list">
                {links.backlinks.map((backlink) => (
                  <li key={backlink.blockId}>
                    <button
                      type="button"
                      className="backlink"
                      data-testid={`backlink-${backlink.blockId}`}
                      title={t('Open backlink from {title}', { title: backlink.pageTitle })}
                      onClick={() => onOpenBacklink(backlink)}
                    >
                      <span className="backlink-title">{backlink.pageTitle}</span>
                      <span className="backlink-snippet">{backlink.snippet}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      ) : null}
    </section>
  );
}
