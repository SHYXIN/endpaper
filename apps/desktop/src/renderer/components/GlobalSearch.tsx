import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { SearchHit, TagSchema } from '@endpaper/core';
import { useI18n } from '../i18n';
import { tagAppearance } from '../tagAppearance';

const SEARCH_DEBOUNCE_MS = 160;
const SEARCH_LOADING_DELAY_MS = 220;

interface PanelLayout {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function kindLabel(kind: SearchHit['kind']): string {
  if (kind === 'page') return 'Page';
  if (kind === 'entity') return 'Entity';
  return 'Block';
}

function optionId(hit: SearchHit): string {
  return `search-option-${hit.kind}-${hit.id}`;
}

export function GlobalSearch({ tags, onOpenHit }: { tags: TagSchema[]; onOpenHit: (hit: SearchHit) => void }) {
  const { t, tc } = useI18n();
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchHit[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [layout, setLayout] = useState<PanelLayout | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const seqRef = useRef(0);

  const trimmed = query.trim();
  const panelVisible = open && (loading || error !== '' || results !== null);
  const currentIndex = results && results.length > 0 ? Math.min(activeIndex, results.length - 1) : -1;
  const activeHit = currentIndex >= 0 && results ? results[currentIndex] : null;

  const clearSearch = useCallback(() => {
    seqRef.current += 1;
    setQuery('');
    setResults(null);
    setLoading(false);
    setError('');
    setOpen(false);
    setActiveIndex(0);
  }, []);

  useEffect(() => {
    seqRef.current += 1;
    const seq = seqRef.current;
    const text = query.trim();
    if (!text) {
      setResults(null);
      setLoading(false);
      setError('');
      setActiveIndex(0);
      setOpen(false);
      return;
    }
    setOpen(true);
    setResults(null);
    setLoading(false);
    setError('');
    setActiveIndex(0);
    const timer = setTimeout(async () => {
      let loadingTimer: ReturnType<typeof setTimeout> | null = null;
      loadingTimer = setTimeout(() => {
        if (seqRef.current === seq) setLoading(true);
      }, SEARCH_LOADING_DELAY_MS);
      try {
        const hits = await window.endpaper.search(text);
        if (seqRef.current !== seq) return;
        setResults(hits);
      } catch (err) {
        if (seqRef.current !== seq) return;
        setError(errorText(err));
      } finally {
        if (loadingTimer) clearTimeout(loadingTimer);
        if (seqRef.current === seq) setLoading(false);
      }
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      seqRef.current += 1;
    };
  }, [query]);

  useLayoutEffect(() => {
    if (!panelVisible) return;
    const update = () => {
      const field = fieldRef.current;
      if (!field) return;
      const rect = field.getBoundingClientRect();
      const margin = 12;
      const width = Math.max(220, Math.min(420, window.innerWidth - rect.left - margin));
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - margin));
      const top = rect.bottom + 6;
      const maxHeight = Math.max(140, Math.min(480, window.innerHeight - top - 16));
      setLayout((previous) =>
        previous &&
        previous.top === top &&
        previous.left === left &&
        previous.width === width &&
        previous.maxHeight === maxHeight
          ? previous
          : { top, left, width, maxHeight },
      );
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [panelVisible]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    return () => document.removeEventListener('pointerdown', handlePointerDown, true);
  }, [open]);

  useEffect(() => {
    if (!panelVisible || !activeHit) return;
    document.getElementById(optionId(activeHit))?.scrollIntoView({ block: 'nearest' });
  }, [panelVisible, activeHit]);

  const chooseHit = (hit: SearchHit) => {
    clearSearch();
    inputRef.current?.blur();
    onOpenHit(hit);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      clearSearch();
      return;
    }
    if (!trimmed) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!results || results.length === 0) return;
      event.preventDefault();
      setOpen(true);
      setActiveIndex((index) => {
        const current = Math.min(index, results.length - 1);
        return event.key === 'ArrowDown'
          ? (current + 1) % results.length
          : (current - 1 + results.length) % results.length;
      });
      return;
    }
    if (event.key === 'Enter') {
      if (!results || results.length === 0) return;
      const hit = results[Math.min(activeIndex, results.length - 1)];
      if (!hit) return;
      event.preventDefault();
      chooseHit(hit);
    }
  };

  return (
    <div className="search-box" role="search" ref={rootRef}>
      <div className="search-field" ref={fieldRef}>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="11" cy="11" r="6.2" fill="none" stroke="currentColor" strokeWidth="1.7" />
          <path d="m15.7 15.7 4 4" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
        </svg>
        <input
          ref={inputRef}
          className="search-input"
          data-testid="global-search"
          type="search"
          role="combobox"
          aria-label={t('Search notebook')}
          aria-expanded={panelVisible}
          aria-controls="global-search-results"
          aria-autocomplete="list"
          aria-activedescendant={panelVisible && layout && activeHit ? optionId(activeHit) : undefined}
          placeholder={t('Search notebook')}
          value={query}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setQuery(event.target.value)}
          onFocus={() => {
            if (trimmed && results !== null) setOpen(true);
          }}
          onKeyDown={handleKeyDown}
        />
        {query ? (
          <button
            type="button"
            className="search-clear"
            data-testid="global-search-clear"
            aria-label={t('Clear search')}
            onClick={() => {
              clearSearch();
              inputRef.current?.focus();
            }}
          >
            ×
          </button>
        ) : null}
      </div>
      {panelVisible && layout ? (
        <div
          id="global-search-results"
          className="search-results"
          data-testid="search-results"
          role="listbox"
          aria-label={t('Search results')}
          style={{ top: layout.top, left: layout.left, width: layout.width, maxHeight: layout.maxHeight }}
        >
          {error ? (
            <p className="search-note search-error" role="alert">
              {t('Search failed: {error}', { error: tc(error) })}
            </p>
          ) : null}
          {!error && loading && results === null ? (
            <p className="search-note" data-testid="search-loading">
              {t('Searching…')}
            </p>
          ) : null}
          {!error && results !== null && results.length === 0 ? (
            <p className="search-note" data-testid="search-empty">
              {t('No matches for "{query}"', { query: trimmed })}
            </p>
          ) : null}
          {!error && results !== null && results.length > 0
            ? results.map((hit, index) => {
                const active = index === currentIndex;
                const appearance = tagAppearance(hit.tag ? tags.find((tag) => tag.name === hit.tag) : undefined);
                return (
                  <button
                    key={`${hit.kind}-${hit.id}`}
                    id={optionId(hit)}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={`search-hit${active ? ' is-active' : ''}`}
                    data-testid={`search-hit-${hit.kind}-${hit.id}`}
                    title={hit.kind === 'block' ? hit.text : undefined}
                    onMouseEnter={() => setActiveIndex(index)}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => chooseHit(hit)}
                  >
                    <span className="search-hit-meta">
                      <span className="search-hit-kind">{t(kindLabel(hit.kind))}</span>
                      {hit.kind === 'entity' && hit.tag ? (
                        <span className="mini-tag tag-tint" data-color={appearance.color}>
                          #{hit.tag}
                        </span>
                      ) : null}
                      {hit.kind !== 'page' ? <span className="search-hit-page">{hit.pageTitle}</span> : null}
                    </span>
                    {hit.kind === 'block' ? (
                      <span className="search-hit-snippet">{hit.snippet}</span>
                    ) : (
                      <span className="search-hit-title">{hit.text}</span>
                    )}
                    {hit.kind === 'entity' && hit.snippet !== hit.text ? (
                      <span className="search-hit-snippet">{hit.snippet}</span>
                    ) : null}
                  </button>
                );
              })
            : null}
        </div>
      ) : null}
    </div>
  );
}
