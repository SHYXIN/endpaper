import { TAG_COLORS, TAG_ICONS, type TagSchema } from '@endpaper/core';

export type TagIconId = (typeof TAG_ICONS)[number];
export type TagColorId = (typeof TAG_COLORS)[number];

export const TAG_ICON_LABELS: Record<TagIconId, string> = {
  tag: 'Tag',
  book: 'Book',
  check: 'Check',
  project: 'Project',
  star: 'Star',
  flag: 'Flag',
};

export const TAG_COLOR_LABELS: Record<TagColorId, string> = {
  gray: 'Gray',
  green: 'Green',
  blue: 'Blue',
  orange: 'Orange',
  red: 'Red',
  purple: 'Purple',
};

const TAG_ICON_GLYPHS: Record<TagIconId, string> = {
  tag: '◇',
  book: '▤',
  check: '✓',
  project: '◈',
  star: '★',
  flag: '⚑',
};

const FALLBACK_GLYPH = '▤';

export function isTagIcon(value: string): value is TagIconId {
  return (TAG_ICONS as readonly string[]).includes(value);
}

export function isTagColor(value: string): value is TagColorId {
  return (TAG_COLORS as readonly string[]).includes(value);
}

export interface TagAppearance {
  icon: string;
  color: string;
  glyph: string;
}

/**
 * Palette values are the only new writes. Stored legacy values are kept as-is
 * for display and fall back to the neutral look until the user picks a palette value.
 */
export function tagAppearance(tag: Pick<TagSchema, 'icon' | 'color'> | null | undefined): TagAppearance {
  const icon = tag?.icon ?? 'tag';
  const color = tag?.color ?? 'gray';
  return {
    icon,
    color,
    glyph: isTagIcon(icon) ? TAG_ICON_GLYPHS[icon] : FALLBACK_GLYPH,
  };
}
