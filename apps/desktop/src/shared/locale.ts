/**
 * Browser-safe language preference rules shared by the renderer and unit tests.
 *
 * Supported interface languages are English ('en') and Simplified Chinese
 * ('zh'). A LanguagePreference is one of those two explicit choices plus
 * 'system', which follows the browser's preferred locale list.
 */

export type Language = 'en' | 'zh';
export type LanguagePreference = 'system' | 'en' | 'zh';

/** New preference key. Stored values are 'system', 'en', or 'zh'. */
export const LANGUAGE_PREFERENCE_KEY = 'endpaper.languagePreference';
/** Legacy explicit-language key read once for migration and never written here. */
export const LEGACY_LANGUAGE_KEY = 'endpaper.language';

export interface LanguageStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface BrowserLocales {
  languages?: unknown;
  language?: unknown;
}

export interface LoadedLanguage {
  preference: LanguagePreference;
  language: Language;
  /** True when an explicit legacy en/zh value was copied to the new preference key. */
  migratedFromLegacy: boolean;
}

export function isLanguage(value: unknown): value is Language {
  return value === 'en' || value === 'zh';
}

export function normalizeLanguagePreference(value: unknown): LanguagePreference | null {
  return value === 'system' || value === 'en' || value === 'zh' ? value : null;
}

function primarySubtag(value: string): string {
  return value.trim().toLowerCase().split(/[-_]/)[0] ?? '';
}

/**
 * Turn a browser locale list into the effective supported language.
 *
 * The ordered list is scanned for the first supported primary language
 * subtag. Any primary 'zh' (zh, zh-CN, zh-Hans, zh-TW, zh-Hant, ...) resolves
 * to 'zh', and primary 'en' resolves to 'en'. Unsupported, empty, or malformed
 * entries are skipped. When nothing is usable, the documented fallback is
 * English.
 */
export function resolveSystemLanguage(locales?: unknown): Language {
  const entries = Array.isArray(locales) ? locales : locales === undefined || locales === null ? [] : [locales];
  for (const entry of entries) {
    if (typeof entry !== 'string') continue;
    const primary = primarySubtag(entry);
    if (primary === 'zh') return 'zh';
    if (primary === 'en') return 'en';
  }
  return 'en';
}

/** Resolve the effective language for an explicit or system preference. */
export function resolveLanguage(preference: LanguagePreference, locales?: unknown): Language {
  if (preference === 'en' || preference === 'zh') return preference;
  return resolveSystemLanguage(locales);
}

/** Preferred browser locale list, tolerating missing navigator fields. */
export function browserLocales(source?: BrowserLocales | null): unknown[] {
  const nav = source === undefined ? (typeof navigator === 'undefined' ? null : navigator) : source;
  if (!nav) return [];
  if (Array.isArray(nav.languages) && nav.languages.length > 0) return nav.languages;
  return nav.language === undefined || nav.language === null ? [] : [nav.language];
}

export interface StoredLanguageResolution {
  preference: LanguagePreference;
  /** True when the legacy `endpaper.language` en/zh value was adopted. */
  migratedFromLegacy: boolean;
  /** True when the new preference key should be written ('system' on a fresh install or migration). */
  needsWrite: boolean;
}

/**
 * Resolve stored values into a preference.
 *
 * The new key wins when valid. Otherwise a legacy `endpaper.language` value of
 * exactly 'en' or 'zh' becomes that explicit preference, so existing users do
 * not silently move to system following. Anything else is a fresh 'system'
 * preference.
 */
export function resolveLanguagePreference(stored: unknown, legacy?: unknown): StoredLanguageResolution {
  const direct = normalizeLanguagePreference(stored);
  if (direct) return { preference: direct, migratedFromLegacy: false, needsWrite: false };
  if (legacy === 'en' || legacy === 'zh') {
    return { preference: legacy, migratedFromLegacy: true, needsWrite: true };
  }
  return { preference: 'system', migratedFromLegacy: false, needsWrite: true };
}

/**
 * Read the stored preference (migrating a legacy explicit choice) and resolve
 * the effective language against the given browser locale list. Persists the
 * new key when it is absent or only the legacy key existed. Storage failures
 * are tolerated: the in-memory resolution still works for this session.
 */
export function loadLanguagePreference(storage: LanguageStorage | null | undefined, locales?: unknown): LoadedLanguage {
  let stored: string | null = null;
  let legacy: string | null = null;
  try {
    stored = storage?.getItem(LANGUAGE_PREFERENCE_KEY) ?? null;
    legacy = storage?.getItem(LEGACY_LANGUAGE_KEY) ?? null;
  } catch {
    stored = null;
    legacy = null;
  }
  const resolution = resolveLanguagePreference(stored, legacy);
  if (resolution.needsWrite) {
    try {
      storage?.setItem(LANGUAGE_PREFERENCE_KEY, resolution.preference);
    } catch {
      // localStorage can be unavailable; the session still uses the resolved value.
    }
  }
  return {
    preference: resolution.preference,
    language: resolveLanguage(resolution.preference, locales),
    migratedFromLegacy: resolution.migratedFromLegacy,
  };
}

/** Persist an explicit or system preference in the new key. */
export function persistLanguagePreference(storage: LanguageStorage | null | undefined, preference: LanguagePreference): void {
  try {
    storage?.setItem(LANGUAGE_PREFERENCE_KEY, preference);
  } catch {
    // localStorage can be unavailable; the session still uses the chosen preference.
  }
}
