import { describe, expect, it } from 'vitest';
import {
  LANGUAGE_PREFERENCE_KEY,
  LEGACY_LANGUAGE_KEY,
  browserLocales,
  loadLanguagePreference,
  persistLanguagePreference,
  resolveLanguage,
  resolveLanguagePreference,
  resolveSystemLanguage,
  type LanguageStorage,
} from '../src/shared/locale';

class MemoryStorage implements LanguageStorage {
  values = new Map<string, string>();
  writes: string[] = [];

  constructor(initial: Record<string, string> = {}) {
    for (const [key, value] of Object.entries(initial)) this.values.set(key, value);
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.writes.push(key);
    this.values.set(key, value);
  }
}

describe('system locale resolution', () => {
  it('resolves every zh primary subtag to Simplified Chinese', () => {
    for (const locale of ['zh', 'zh-CN', 'zh-Hans', 'zh-Hans-CN', 'zh-TW', 'zh-Hant', 'zh-HK', 'ZH-hant-tw', 'zh_CN']) {
      expect(resolveSystemLanguage([locale])).toBe('zh');
      expect(resolveSystemLanguage(locale)).toBe('zh');
      expect(resolveLanguage('system', [locale])).toBe('zh');
    }
  });

  it('resolves English locales and falls back to English for unsupported ones', () => {
    for (const locale of ['en', 'en-US', 'en-GB', 'EN-au']) {
      expect(resolveSystemLanguage([locale])).toBe('en');
    }
    for (const locale of ['fr-FR', 'de', 'ja-JP', 'es', 'pt-BR']) {
      expect(resolveSystemLanguage([locale])).toBe('en');
    }
    expect(resolveSystemLanguage([])).toBe('en');
    expect(resolveSystemLanguage(undefined)).toBe('en');
    expect(resolveSystemLanguage(null)).toBe('en');
  });

  it('walks the ordered browser locale list for the first supported language', () => {
    expect(resolveSystemLanguage(['fr-FR', 'zh-Hant-TW', 'en-US'])).toBe('zh');
    expect(resolveSystemLanguage(['fr-FR', 'en-GB', 'zh-CN'])).toBe('en');
    expect(resolveSystemLanguage(['ja-JP', 'de-DE'])).toBe('en');
  });

  it('skips empty, non-string, and malformed entries without crashing', () => {
    expect(resolveSystemLanguage([null, 42, {}, [], '', '   ', undefined, 'de-DE', 'zh-CN'])).toBe('zh');
    expect(resolveSystemLanguage([null, '', 7, { language: 'zh-CN' }, 'zh-Hant'])).toBe('zh');
    expect(resolveSystemLanguage([null, false, ['zh-CN'], '???', 'fr'])).toBe('en');
    expect(resolveSystemLanguage({ languages: ['zh-CN'] })).toBe('en');
    expect(resolveSystemLanguage([123, '】【', 'zh'])).toBe('zh');
    expect(resolveSystemLanguage(['zh-Hant-TW;q=0.9'])).toBe('zh');
  });

  it('explicit en and zh preferences override the locale list', () => {
    expect(resolveLanguage('en', ['zh-CN', 'zh-Hant'])).toBe('en');
    expect(resolveLanguage('zh', ['en-US', 'fr-FR'])).toBe('zh');
    expect(resolveLanguage('en', [])).toBe('en');
    expect(resolveLanguage('zh', undefined)).toBe('zh');
  });

  it('reads languages first and falls back to language, tolerating missing fields', () => {
    expect(browserLocales({ languages: ['zh-TW', 'en'], language: 'en' })).toEqual(['zh-TW', 'en']);
    expect(browserLocales({ languages: [], language: 'zh-CN' })).toEqual(['zh-CN']);
    expect(browserLocales({ language: 'fr-FR' })).toEqual(['fr-FR']);
    expect(browserLocales(null)).toEqual([]);
    expect(browserLocales({})).toEqual([]);
  });
});

describe('stored preference and legacy migration', () => {
  it('gives a valid new preference priority over the legacy key', () => {
    expect(resolveLanguagePreference('system', 'zh')).toEqual({
      preference: 'system',
      migratedFromLegacy: false,
      needsWrite: false,
    });
    expect(resolveLanguagePreference('en', 'zh').preference).toBe('en');
    expect(resolveLanguagePreference('zh', 'en').preference).toBe('zh');
  });

  it('migrates a legacy value only when it is exactly en or zh', () => {
    expect(resolveLanguagePreference(null, 'en')).toEqual({
      preference: 'en',
      migratedFromLegacy: true,
      needsWrite: true,
    });
    expect(resolveLanguagePreference(undefined, 'zh').preference).toBe('zh');
    for (const legacy of ['zh-CN', 'EN', 'zh ', 'system', 'fr', '', null, undefined]) {
      const resolution = resolveLanguagePreference(null, legacy);
      expect(resolution.preference).toBe('system');
      expect(resolution.migratedFromLegacy).toBe(false);
      expect(resolution.needsWrite).toBe(true);
    }
  });

  it('treats no stored value, or an invalid new value, as system', () => {
    expect(resolveLanguagePreference(null, null).preference).toBe('system');
    expect(resolveLanguagePreference('bogus', null).preference).toBe('system');
    expect(resolveLanguagePreference('bogus', 'zh')).toEqual({
      preference: 'zh',
      migratedFromLegacy: true,
      needsWrite: true,
    });
  });

  it('loads a fresh profile as system, persists the new key, and follows zh locales', () => {
    const storage = new MemoryStorage();
    const loaded = loadLanguagePreference(storage, ['zh-Hans', 'en']);
    expect(loaded).toEqual({ preference: 'system', language: 'zh', migratedFromLegacy: false });
    expect(storage.getItem(LANGUAGE_PREFERENCE_KEY)).toBe('system');
    expect(storage.getItem(LEGACY_LANGUAGE_KEY)).toBeNull();
    expect(storage.writes).toEqual([LANGUAGE_PREFERENCE_KEY]);
  });

  it('copies a legacy explicit choice to the new key and keeps it explicit', () => {
    const storage = new MemoryStorage({ [LEGACY_LANGUAGE_KEY]: 'zh' });
    const loaded = loadLanguagePreference(storage, ['en-US']);
    expect(loaded).toEqual({ preference: 'zh', language: 'zh', migratedFromLegacy: true });
    expect(storage.getItem(LANGUAGE_PREFERENCE_KEY)).toBe('zh');
    expect(storage.getItem(LEGACY_LANGUAGE_KEY)).toBe('zh');
    expect(storage.writes).toEqual([LANGUAGE_PREFERENCE_KEY]);

    const english = new MemoryStorage({ [LEGACY_LANGUAGE_KEY]: 'en' });
    expect(loadLanguagePreference(english, ['zh-CN'])).toEqual({
      preference: 'en',
      language: 'en',
      migratedFromLegacy: true,
    });
    expect(english.getItem(LANGUAGE_PREFERENCE_KEY)).toBe('en');
  });

  it('lets an explicit new preference win over a legacy key on later loads', () => {
    const storage = new MemoryStorage({
      [LANGUAGE_PREFERENCE_KEY]: 'system',
      [LEGACY_LANGUAGE_KEY]: 'zh',
    });
    const loaded = loadLanguagePreference(storage, ['en-US']);
    expect(loaded).toEqual({ preference: 'system', language: 'en', migratedFromLegacy: false });
    expect(storage.writes).toEqual([]);
    expect(storage.getItem(LANGUAGE_PREFERENCE_KEY)).toBe('system');
  });

  it('persists explicit choices only under the new key and ignores the legacy key thereafter', () => {
    const storage = new MemoryStorage({ [LEGACY_LANGUAGE_KEY]: 'zh' });
    persistLanguagePreference(storage, 'en');
    expect(storage.getItem(LANGUAGE_PREFERENCE_KEY)).toBe('en');
    expect(loadLanguagePreference(storage, ['zh-CN'])).toEqual({
      preference: 'en',
      language: 'en',
      migratedFromLegacy: false,
    });
    persistLanguagePreference(storage, 'zh');
    expect(storage.getItem(LANGUAGE_PREFERENCE_KEY)).toBe('zh');
    expect(storage.getItem(LEGACY_LANGUAGE_KEY)).toBe('zh');
  });

  it('survives unavailable or throwing storage', () => {
    expect(loadLanguagePreference(null, ['zh-CN'])).toEqual({
      preference: 'system',
      language: 'zh',
      migratedFromLegacy: false,
    });
    expect(loadLanguagePreference(undefined, ['fr']).language).toBe('en');
    const throwing: LanguageStorage = {
      getItem() {
        throw new Error('storage unavailable');
      },
      setItem() {
        throw new Error('storage unavailable');
      },
    };
    expect(loadLanguagePreference(throwing, ['zh-CN'])).toEqual({
      preference: 'system',
      language: 'zh',
      migratedFromLegacy: false,
    });
    expect(() => persistLanguagePreference(throwing, 'en')).not.toThrow();
  });
});
