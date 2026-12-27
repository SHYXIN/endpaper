import { createContext, useContext, type DragEvent as ReactDragEvent } from 'react';
import { useI18n } from '../i18n';

export interface BlockChromeValue {
  selectedBlockIds: ReadonlySet<string>;
  onToggleBlockSelection: (id: string) => void;
  onBlockDragStart: (id: string, event: ReactDragEvent<HTMLElement>) => void;
  onBlockDragEnd: () => void;
}

export const BlockChromeContext = createContext<BlockChromeValue>({
  selectedBlockIds: new Set<string>(),
  onToggleBlockSelection: () => {},
  onBlockDragStart: () => {},
  onBlockDragEnd: () => {},
});

export function useBlockChrome(): BlockChromeValue {
  return useContext(BlockChromeContext);
}

/**
 * The per-block gutter shared by every block kind. The checkbox toggles
 * block-selection mode for this block; the drag handle starts an HTML5 drag
 * that the editor's DOM handlers turn into one reorder transaction.
 */
export function BlockGutterControls({
  id,
  folded,
  onToggleFold,
}: {
  id: string;
  folded: boolean;
  onToggleFold: () => void;
}) {
  const { t } = useI18n();
  const chrome = useBlockChrome();
  const selected = chrome.selectedBlockIds.has(id);
  return (
    <>
      <button
        type="button"
        className="fold"
        aria-expanded={!folded}
        aria-label={t('Fold block')}
        contentEditable={false}
        onClick={(event) => {
          event.stopPropagation();
          onToggleFold();
        }}
      >
        ›
      </button>
      <input
        type="checkbox"
        className="block-select"
        data-testid={`block-select-${id}`}
        aria-label={t('Select block')}
        title={t('Select block')}
        contentEditable={false}
        checked={selected}
        onChange={() => chrome.onToggleBlockSelection(id)}
        onClick={(event) => event.stopPropagation()}
      />
      <span
        className="drag-handle"
        draggable
        role="button"
        tabIndex={-1}
        data-testid={`drag-handle-${id}`}
        data-block-drag-handle={id}
        aria-label={t('Drag to reorder block')}
        title={t('Drag to reorder block')}
        contentEditable={false}
        onMouseDown={(event) => event.stopPropagation()}
        onDragStart={(event) => {
          event.stopPropagation();
          chrome.onBlockDragStart(id, event);
        }}
        onDragEnd={() => chrome.onBlockDragEnd()}
        onClick={(event) => event.stopPropagation()}
      >
        ⋮⋮
      </span>
    </>
  );
}
