import { useEffect, useRef } from 'react';
import { useI18n, type Language, type LanguagePreference } from '../i18n';

function languageName(language: Language): string {
  return language === 'zh' ? '简体中文' : 'English';
}

export function SettingsDialog({ onClose }: { onClose: () => void }) {
  const { t, language, preference, setLanguagePreference } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const languageSelectRef = useRef<HTMLSelectElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.setAttribute('closedby', 'any');
    if (!dialog.open) dialog.showModal();
    // showModal focuses the first focusable control by default (the close
    // button). Put keyboard focus straight on the language setting instead.
    languageSelectRef.current?.focus();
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

  return (
    <dialog
      ref={dialogRef}
      className="field-dialog settings-dialog"
      data-testid="settings-dialog"
      aria-labelledby="settings-dialog-title"
      onClose={onClose}
      onCancel={onClose}
    >
      <header className="dialog-head">
        <div>
          <p className="dialog-kicker">{t('Settings')}</p>
          <h2 id="settings-dialog-title">{t('Settings')}</h2>
        </div>
        <button
          type="button"
          className="icon-btn"
          aria-label={t('Close settings')}
          data-testid="settings-close"
          onClick={() => dialogRef.current?.close()}
        >
          ✕
        </button>
      </header>

      <div className="dialog-fields">
        <label className="field">
          <span className="field-label">{t('Language')}</span>
          <select
            ref={languageSelectRef}
            data-testid="language-select"
            aria-label={t('Language')}
            value={preference}
            onChange={(event) => setLanguagePreference(event.target.value as LanguagePreference)}
          >
            <option value="system">{t('System (follow system locale)')}</option>
            <option value="en">English</option>
            <option value="zh">简体中文</option>
          </select>
          <span
            className="field-hint"
            data-testid="settings-effective-language"
            data-effective-language={language}
            data-language-preference={preference}
            role="status"
          >
            {preference === 'system'
              ? t('Following the system locale: {language}', { language: languageName(language) })
              : t('Using explicit language: {language}', { language: languageName(language) })}
          </span>
          <span className="field-hint">{t('Choose the interface language. The choice is saved on this device.')}</span>
        </label>
      </div>

      <footer className="dialog-foot">
        <span className="dialog-note">{t('This setting changes interface copy only. Notebook data is not modified.')}</span>
        <div className="dialog-actions">
          <button type="button" className="btn-secondary" data-testid="settings-done" onClick={() => dialogRef.current?.close()}>
            {t('Done')}
          </button>
        </div>
      </footer>
    </dialog>
  );
}
