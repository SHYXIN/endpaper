import { useContext } from 'react';
import { NodeViewContent, NodeViewWrapper, type NodeViewProps } from '@tiptap/react';
import { EditorContext } from './EditorContext';
import { useI18n } from '../i18n';
import { InlineQueryBlock } from './InlineQueryBlock';
import { AttachmentBlock } from './AttachmentBlock';
import { tagAppearance } from '../tagAppearance';
import { formatComputedValue, isComputedType } from '../computedDisplay';
import { BlockGutterControls } from './BlockChrome';

function stars(value: unknown): string {
  const n = Math.max(0, Math.min(5, Number(value) || 0));
  return '★'.repeat(n) + '☆'.repeat(5 - n);
}

export function BlockView(props: NodeViewProps) {
  const attrs = props.node.attrs as { kind: string };
  if (attrs.kind === 'query') return <InlineQueryBlock {...props} />;
  if (attrs.kind === 'attachment') return <AttachmentBlock {...props} />;
  if (attrs.kind === 'divider') return <DividerBlockView {...props} />;
  return <TextBlockView {...props} />;
}

function DividerBlockView({ node, updateAttributes }: NodeViewProps) {
  const { t } = useI18n();
  const attrs = node.attrs as { id: string; depth: number; folded: boolean };
  const depth = Number(attrs.depth) || 0;
  return (
    <NodeViewWrapper
      className={`blk blk-divider${attrs.folded ? ' is-folded' : ''}`}
      style={{ marginLeft: `${depth * 24}px` }}
      data-id={attrs.id}
      data-depth={depth}
      data-testid={`block-${attrs.id}`}
    >
      <div className="blk-gutter" contentEditable={false}>
        <BlockGutterControls
          id={attrs.id}
          folded={Boolean(attrs.folded)}
          onToggleFold={() => updateAttributes({ folded: !attrs.folded })}
        />
      </div>
      <div className="blk-main">
        <div className="blk-line divider-line" contentEditable={false}>
          <hr className="block-divider" data-testid={`divider-${attrs.id}`} aria-label={t('Divider')} />
        </div>
        <div className="divider-source" contentEditable={false} aria-hidden="true">
          <NodeViewContent className="divider-source-content" />
        </div>
      </div>
    </NodeViewWrapper>
  );
}

function TextBlockView({ node, updateAttributes }: NodeViewProps) {
  const ctx = useContext(EditorContext);
  const { t } = useI18n();
  const attrs = node.attrs as {
    id: string;
    kind: string;
    tag: string | null;
    depth: number;
    folded: boolean;
  };
  const entity = attrs.tag ? ctx.entities.get(attrs.id) : undefined;
  const schema = attrs.tag ? ctx.tags.find((t) => t.name === attrs.tag) : undefined;
  const appearance = tagAppearance(schema);
  const isTask = attrs.tag === 'task' || attrs.kind === 'task';
  const isDone = isTask && entity?.fields.status === 'Done';
  const depth = Number(attrs.depth) || 0;

  return (
    <NodeViewWrapper
      className={`blk blk-${attrs.kind}${attrs.tag ? ' has-tag' : ''}${attrs.folded ? ' is-folded' : ''}`}
      style={{ marginLeft: `${depth * 24}px` }}
      data-id={attrs.id}
      data-depth={depth}
      data-testid={`block-${attrs.id}`}
    >
      <div className="blk-gutter" contentEditable={false}>
        <BlockGutterControls
          id={attrs.id}
          folded={Boolean(attrs.folded)}
          onToggleFold={() => updateAttributes({ folded: !attrs.folded })}
        />
      </div>
      <div className="blk-main">
        <div className="blk-line">
          {isTask ? (
            <button
              type="button"
              className={`check${isDone ? ' is-done' : ''}`}
              role="checkbox"
              aria-checked={isDone}
              aria-label={t('Toggle done')}
              contentEditable={false}
              data-testid={`check-${attrs.id}`}
              disabled={!entity}
              onClick={(event) => {
                event.stopPropagation();
                if (entity) ctx.onToggleTask(entity.id);
              }}
            >
              {isDone ? '✓' : ''}
            </button>
          ) : attrs.kind === 'bullet' ? (
            <span className="bullet" contentEditable={false} aria-hidden="true">
              •
            </span>
          ) : attrs.kind === 'heading' ? (
            <span className="heading-dot" contentEditable={false} aria-hidden="true" />
          ) : null}

          <NodeViewContent {...({ as: 'span', className: `blk-text${isDone ? ' is-done' : ''}` } as any)} />

          {attrs.tag ? (
            <>
              <button
                type="button"
                className="tag tag-tint tag-glyph"
                data-color={appearance.color}
                data-icon={appearance.icon}
                contentEditable={false}
                data-testid={`tag-${attrs.id}`}
                title={t('Open #{tag}', { tag: attrs.tag })}
                onClick={(event) => {
                  event.stopPropagation();
                  ctx.onOpenTag(attrs.tag!);
                }}
              >
                #{attrs.tag}
              </button>
              {entity && schema
                ? schema.fields.map((def) => {
                    const value = entity.fields[def.key];
                    if (def.type === 'relation') {
                      const raw = typeof value === 'string' ? value : '';
                      const target = raw ? ctx.entities.get(raw) : undefined;
                      const missing = raw !== '' && !target;
                      return (
                        <button
                          key={def.key}
                          type="button"
                          className={`chip chip-relation${missing ? ' is-missing' : ''}`}
                          contentEditable={false}
                          data-testid={`chip-${attrs.id}-${def.key}`}
                          aria-label={target ? t('Open {label}', { label: target.name }) : def.label}
                          onClick={(event) => {
                            event.stopPropagation();
                            if (target) ctx.onEditEntity(target.id);
                            else ctx.onEditEntity(entity.id);
                          }}
                        >
                          {raw === '' ? '—' : target ? target.name : t('Missing entity')}
                        </button>
                      );
                    }
                    if (def.type === 'choice') {
                      return (
                        <button
                          key={def.key}
                          type="button"
                          className="chip chip-status"
                          data-status={String(value ?? '')}
                          contentEditable={false}
                          data-testid={`chip-${attrs.id}-${def.key}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            ctx.onEditEntity(entity.id);
                          }}
                        >
                          {String(value ?? '')}
                        </button>
                      );
                    }
                    if (def.type === 'rating') {
                      return (
                        <button
                          key={def.key}
                          type="button"
                          className="chip chip-rating"
                          contentEditable={false}
                          data-testid={`chip-${attrs.id}-${def.key}`}
                          aria-label={t('{label}: {value} of 5', { label: def.label, value: Number(value) || 0 })}
                          onClick={(event) => {
                            event.stopPropagation();
                            ctx.onEditEntity(entity.id);
                          }}
                        >
                          {stars(value)}
                        </button>
                      );
                    }
                    if (isComputedType(def.type)) {
                      const display = formatComputedValue(value);
                      return (
                        <button
                          key={def.key}
                          type="button"
                          className="chip chip-computed"
                          contentEditable={false}
                          data-testid={`chip-${attrs.id}-${def.key}`}
                          data-computed-type={def.type}
                          aria-label={t('{label}: {value} (computed)', {
                            label: def.label,
                            value: display,
                          })}
                          title={t('Computed field (read-only)')}
                          onClick={(event) => {
                            event.stopPropagation();
                            ctx.onEditEntity(entity.id);
                          }}
                        >
                          {display}
                        </button>
                      );
                    }
                    const display = value === '' || value === undefined || value === null ? '—' : String(value);
                    return (
                      <button
                        key={def.key}
                        type="button"
                        className="chip"
                        contentEditable={false}
                        data-testid={`chip-${attrs.id}-${def.key}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          ctx.onEditEntity(entity.id);
                        }}
                      >
                        {display}
                      </button>
                    );
                  })
                : null}
              {entity && schema && schema.fields.length > 0 ? (
                <button
                  type="button"
                  className="chip chip-add"
                  contentEditable={false}
                  aria-label={t('Edit fields')}
                  data-testid={`edit-${attrs.id}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    ctx.onEditEntity(entity.id);
                  }}
                >
                  ＋
                </button>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
    </NodeViewWrapper>
  );
}
