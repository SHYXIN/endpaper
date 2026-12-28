import { useEffect, useState } from 'react';
import { NodeViewContent, NodeViewWrapper, type NodeViewProps } from '@tiptap/react';
import type { AttachmentSpec } from '@endpaper/core';
import {
  MAX_ATTACHMENT_PREVIEW_BYTES,
  MAX_ATTACHMENT_FILE_NAME_LENGTH,
  attachmentByteLength,
  isImageAttachment,
  parseAttachment,
} from '@endpaper/core/attachments';
import { useI18n } from '../i18n';
import { removeAttachment, updateAttachment } from './attachment';
import { BlockGutterControls } from './BlockChrome';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function AttachmentBlock({ node, editor, getPos, updateAttributes }: NodeViewProps) {
  const { t, tc } = useI18n();
  const attrs = node.attrs as { id: string; depth: number; folded: boolean };
  const spec: AttachmentSpec | null = parseAttachment(node.textContent);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(spec?.fileName ?? '');
  const [renameError, setRenameError] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const depth = Number(attrs.depth) || 0;
  const isImage = spec ? isImageAttachment(spec) : false;
  const bytes = spec ? attachmentByteLength(spec) : 0;
  const previewAllowed = Boolean(
    spec && isImage && (spec.version === 1 || spec.size <= MAX_ATTACHMENT_PREVIEW_BYTES),
  );
  const previewBlobId = spec?.version === 2 && previewAllowed ? spec.blobId : null;
  const previewMimeType = spec?.mimeType ?? '';

  useEffect(() => {
    if (!previewBlobId) {
      setPreviewUrl(null);
      return;
    }
    let cancelled = false;
    let objectUrl: string | null = null;
    setPreviewUrl(null);
    void (async () => {
      try {
        // Version 2 previews fetch the blob on demand; the block text never carries bytes.
        const result = await window.endpaper.getAttachmentBlobPreview(previewBlobId);
        if (cancelled || !result.ok || typeof result.base64 !== 'string') return;
        const binary = atob(result.base64);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
        objectUrl = URL.createObjectURL(new Blob([bytes], { type: previewMimeType }));
        if (cancelled) {
          URL.revokeObjectURL(objectUrl);
          objectUrl = null;
          return;
        }
        setPreviewUrl(objectUrl);
      } catch {
        if (!cancelled) setPreviewUrl(null);
      }
    })();
    return () => {
      cancelled = true;
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
        objectUrl = null;
      }
    };
  }, [previewBlobId, previewMimeType]);

  const imageSource = !spec || !isImage
    ? null
    : spec.version === 1
      ? `data:${spec.mimeType};base64,${spec.data}`
      : previewUrl;

  function beginRename() {
    if (!spec) return;
    setDraft(spec.fileName);
    setRenameError(null);
    setEditing(true);
  }

  function cancelRename() {
    setEditing(false);
    setRenameError(null);
  }

  function saveRename() {
    if (!spec) return;
    const nextName = draft.trim();
    if (nextName.length === 0 || nextName.length > MAX_ATTACHMENT_FILE_NAME_LENGTH) {
      setRenameError(t('The file name must be 1 to 200 characters.'));
      return;
    }
    if (nextName === spec.fileName) {
      cancelRename();
      return;
    }
    const pos = getPos();
    if (typeof pos !== 'number') return;
    updateAttachment(editor, pos, node.nodeSize, { ...spec, fileName: nextName });
    cancelRename();
  }

  function remove() {
    const pos = getPos();
    if (typeof pos !== 'number') return;
    removeAttachment(editor, pos, node.nodeSize);
  }

  async function open() {
    if (!spec) return;
    setOpenError(null);
    setOpening(true);
    try {
      const result = await window.endpaper.openAttachment(spec);
      if (!result.ok) setOpenError(result.error || t('Unknown error'));
    } catch (error) {
      setOpenError(error instanceof Error ? error.message : String(error));
    } finally {
      setOpening(false);
    }
  }

  return (
    <NodeViewWrapper
      className={`blk blk-attachment${attrs.folded ? ' is-folded' : ''}`}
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
        <div className="attachment-card" data-testid={`attachment-${attrs.id}`} contentEditable={false}>
          {spec ? (
            <>
              <header className="attachment-head">
                <span className="attachment-icon" aria-hidden="true">
                  {isImage ? '▧' : '▤'}
                </span>
                <div className="attachment-meta">
                  <span className="attachment-kicker">{isImage ? t('Image') : t('File')}</span>
                  <span className="attachment-name" data-testid={`attachment-name-${attrs.id}`}>
                    {spec.fileName}
                  </span>
                  <span className="attachment-size" data-testid={`attachment-size-${attrs.id}`}>
                    {formatBytes(bytes)}
                  </span>
                </div>
                <div className="attachment-actions">
                  <button
                    type="button"
                    className="btn-small"
                    contentEditable={false}
                    data-testid={`attachment-open-${attrs.id}`}
                    aria-label={t('Open {name}', { name: spec.fileName })}
                    disabled={opening}
                    onClick={() => void open()}
                  >
                    {opening ? t('Opening…') : t('Open')}
                  </button>
                  <button
                    type="button"
                    className="btn-small"
                    contentEditable={false}
                    data-testid={`attachment-rename-${attrs.id}`}
                    aria-label={t('Rename {name}', { name: spec.fileName })}
                    onClick={beginRename}
                  >
                    {t('Rename')}
                  </button>
                </div>
              </header>
              {isImage && imageSource ? (
                <div className="attachment-preview">
                  <img
                    className="attachment-image"
                    data-testid={`attachment-image-${attrs.id}`}
                    src={imageSource}
                    alt={spec.fileName}
                    draggable={false}
                  />
                </div>
              ) : null}
              {editing ? (
                <div className="attachment-rename">
                  <input
                    type="text"
                    data-testid={`attachment-rename-input-${attrs.id}`}
                    aria-label={t('Attachment file name')}
                    autoComplete="off"
                    autoFocus
                    value={draft}
                    onChange={(event) => {
                      setDraft(event.target.value);
                      if (renameError) setRenameError(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        saveRename();
                      } else if (event.key === 'Escape') {
                        event.preventDefault();
                        cancelRename();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="btn-small primary"
                    contentEditable={false}
                    data-testid={`attachment-rename-save-${attrs.id}`}
                    onClick={saveRename}
                  >
                    {t('Save')}
                  </button>
                  <button
                    type="button"
                    className="btn-small"
                    contentEditable={false}
                    data-testid={`attachment-rename-cancel-${attrs.id}`}
                    onClick={cancelRename}
                  >
                    {t('Cancel')}
                  </button>
                  {renameError ? (
                    <p className="attachment-error" role="alert" data-testid={`attachment-rename-error-${attrs.id}`}>
                      {tc(renameError)}
                    </p>
                  ) : null}
                </div>
              ) : null}
              {openError ? (
                <p className="attachment-error" role="alert" data-testid={`attachment-open-error-${attrs.id}`}>
                  {t('Could not open the attachment: {error}', { error: tc(openError) })}
                </p>
              ) : null}
            </>
          ) : (
            <p className="attachment-error" role="alert">
              {t('Could not read this attachment.')}
            </p>
          )}
          <div className="attachment-foot">
            <button
              type="button"
              className="btn-small"
              contentEditable={false}
              data-testid={`attachment-remove-${attrs.id}`}
              aria-label={spec ? t('Remove {name}', { name: spec.fileName }) : t('Remove attachment')}
              onClick={remove}
            >
              {t('Remove')}
            </button>
          </div>
        </div>
        <div className="attachment-source" contentEditable={false} aria-hidden="true">
          <NodeViewContent className="attachment-source-content" />
        </div>
      </div>
    </NodeViewWrapper>
  );
}
