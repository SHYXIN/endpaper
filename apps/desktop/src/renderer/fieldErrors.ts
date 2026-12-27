import type { Translate } from './i18n';

export function localizeFieldError(t: Translate, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const dateError = /^Field "(.+)" expects a real date in YYYY-MM-DD format or empty text$/.exec(message);
  if (dateError) {
    return t('Field "{key}" expects a real date in YYYY-MM-DD format or empty text', {
      key: dateError[1],
    });
  }
  return t(message);
}
