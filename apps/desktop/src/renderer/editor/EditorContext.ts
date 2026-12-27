import { createContext } from 'react';
import type { EntityRecord, PageInfo, TagSchema } from '@endpaper/core';

export interface EditorContextValue {
  entities: Map<string, EntityRecord>;
  tags: TagSchema[];
  pages: PageInfo[];
  activePageId: string | null;
  onEditEntity: (entityId: string) => void;
  onOpenTag: (tag: string) => void;
  onToggleTask: (entityId: string) => void;
  onOpenMention: (kind: 'page' | 'entity', id: string) => void;
  onOpenLink: (href: string) => void;
}

export const EditorContext = createContext<EditorContextValue>({
  entities: new Map(),
  tags: [],
  pages: [],
  activePageId: null,
  onEditEntity: () => {},
  onOpenTag: () => {},
  onToggleTask: () => {},
  onOpenMention: () => {},
  onOpenLink: () => {},
});
