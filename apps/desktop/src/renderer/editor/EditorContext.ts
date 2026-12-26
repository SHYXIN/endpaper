import { createContext } from 'react';
import type { EntityRecord, TagSchema } from '@endpaper/core';

export interface EditorContextValue {
  entities: Map<string, EntityRecord>;
  tags: TagSchema[];
  onEditEntity: (entityId: string) => void;
  onOpenTag: (tag: string) => void;
  onToggleTask: (entityId: string) => void;
}

export const EditorContext = createContext<EditorContextValue>({
  entities: new Map(),
  tags: [],
  onEditEntity: () => {},
  onOpenTag: () => {},
  onToggleTask: () => {},
});
