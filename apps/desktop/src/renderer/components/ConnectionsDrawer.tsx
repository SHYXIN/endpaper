import { useEffect, useRef, useState } from 'react';
import type { ConnectionPolicy, ConnectionRecord } from '@endpaper/core';
import type { AppInfo } from '../../preload/index';
import { useI18n } from '../i18n';

interface Props {
  connections: ConnectionRecord[];
  info: AppInfo | null;
  onClose: () => void;
  onCreate: (name: string, policy: ConnectionPolicy) => Promise<void>;
  onSetPolicy: (name: string, policy: ConnectionPolicy) => Promise<void>;
  onDelete: (name: string) => Promise<void>;
  onGenerateToken: (name: string) => Promise<string>;
  onRevokeToken: (name: string) => Promise<void>;
}

export function ConnectionsDrawer({
  connections,
  info,
  onClose,
  onCreate,
  onSetPolicy,
  onDelete,
  onGenerateToken,
  onRevokeToken,
}: Props) {
  const { t, tc } = useI18n();
  const [name, setName] = useState('');
  const [policy, setPolicy] = useState<ConnectionPolicy>('approval');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [tokenBusy, setTokenBusy] = useState<{ name: string; kind: 'generate' | 'revoke' } | null>(null);
  const [generatedTokens, setGeneratedTokens] = useState<Record<string, string>>({});
  const [tokenMessages, setTokenMessages] = useState<Record<string, string>>({});
  const tokenInputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const notebookPath = info?.notebookPath ?? '<path-to-Notebook.sqlite>';

  // The plaintext token lives only in this mounted drawer. Drop values for
  // connections that disappear while the drawer is open.
  useEffect(() => {
    setGeneratedTokens((previous) => {
      const next: Record<string, string> = {};
      for (const connection of connections) {
        if (previous[connection.name]) next[connection.name] = previous[connection.name];
      }
      return Object.keys(next).length === Object.keys(previous).length ? previous : next;
    });
  }, [connections]);

  function commandFor(connectionName: string): string {
    if (info?.mcpMode === 'bundled') {
      return `"${info.mcpExecutable}" --notebook "${notebookPath}" --connection "${connectionName}"`;
    }
    const cliPath = info?.mcpCliPath ?? '<path-to-endpaper-mcp>';
    return `node "${cliPath}" --notebook "${notebookPath}" --connection "${connectionName}"`;
  }

  async function handleCreate(event: React.FormEvent) {
    event.preventDefault();
    setError('');
    setBusy(true);
    try {
      await onCreate(name, policy);
      setName('');
      setPolicy('approval');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(connectionName: string) {
    setError('');
    try {
      await onDelete(connectionName);
      setGeneratedTokens((previous) => {
        const next = { ...previous };
        delete next[connectionName];
        return next;
      });
      setTokenMessages((previous) => {
        const next = { ...previous };
        delete next[connectionName];
        return next;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleGenerateToken(connectionName: string) {
    setError('');
    setTokenBusy({ name: connectionName, kind: 'generate' });
    setTokenMessages((previous) => {
      const next = { ...previous };
      delete next[connectionName];
      return next;
    });
    try {
      const token = await onGenerateToken(connectionName);
      setGeneratedTokens((previous) => ({ ...previous, [connectionName]: token }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTokenBusy(null);
    }
  }

  async function handleRevokeToken(connectionName: string) {
    setError('');
    setTokenBusy({ name: connectionName, kind: 'revoke' });
    try {
      await onRevokeToken(connectionName);
      setGeneratedTokens((previous) => {
        const next = { ...previous };
        delete next[connectionName];
        return next;
      });
      setTokenMessages((previous) => {
        const next = { ...previous };
        delete next[connectionName];
        return next;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTokenBusy(null);
    }
  }

  async function handleCopyToken(connectionName: string, token: string) {
    const input = tokenInputRefs.current[connectionName];
    if (input) {
      input.focus();
      input.select();
    }
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
        throw new Error('Clipboard unavailable');
      }
      await navigator.clipboard.writeText(token);
      setTokenMessages((previous) => ({ ...previous, [connectionName]: t('Token copied.') }));
    } catch {
      setTokenMessages((previous) => ({
        ...previous,
        [connectionName]: t('Copy failed. The token is selected; copy it manually.'),
      }));
    }
  }

  return (
    <div className="drawer-backdrop" onMouseDown={onClose}>
      <aside className="drawer" role="dialog" aria-label={t('Connections')} data-testid="connections-drawer" onMouseDown={(event) => event.stopPropagation()}>
        <header className="drawer-head">
          <div>
            <p className="eyebrow">{t('Agent access')}</p>
            <h2>{t('Connections')}</h2>
            <p className="drawer-sub">
              {t('Each connection names an agent and decides whether its writes apply at once or wait for approval in History.')}
            </p>
          </div>
          <button type="button" className="icon-btn" aria-label={t('Close connections')} data-testid="connections-close" onClick={onClose}>
            ✕
          </button>
        </header>

        <form className="connection-add" onSubmit={handleCreate}>
          <label className="field">
            <span className="field-label">{t('Connection name')}</span>
            <input
              data-testid="connection-name-input"
              type="text"
              placeholder="claude"
              value={name}
              autoComplete="off"
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">{t('Write policy')}</span>
            <select data-testid="connection-policy-input" value={policy} onChange={(event) => setPolicy(event.target.value as ConnectionPolicy)}>
              <option value="approval">{t('Approval required (default)')}</option>
              <option value="direct">{t('Direct write')}</option>
            </select>
          </label>
          <button type="submit" className="btn-primary" data-testid="connection-add" disabled={busy || !name.trim()}>
            {busy ? t('Adding…') : t('Add connection')}
          </button>
        </form>
        {error ? (
          <p className="dialog-error" role="alert" data-testid="connection-error">
            {tc(error)}
          </p>
        ) : null}

        <div className="connection-list">
          {connections.length === 0 ? (
            <p className="empty-note">
              {t('No connections yet. Add one above, then point your MCP client at the command below.')}
            </p>
          ) : null}
          {connections.map((connection) => {
            const generatedToken = generatedTokens[connection.name];
            const tokenMessage = tokenMessages[connection.name];
            const isBusy = tokenBusy?.name === connection.name;
            const busyKind = isBusy ? tokenBusy.kind : null;
            return (
              <article className="connection-card" key={connection.name} data-testid={`connection-${connection.name}`}>
                <div className="connection-top">
                  <strong>{connection.name}</strong>
                  <select
                    data-testid={`connection-policy-${connection.name}`}
                    value={connection.policy}
                    onChange={(event) => {
                      void onSetPolicy(connection.name, event.target.value as ConnectionPolicy).catch((err) => setError(err.message));
                    }}
                  >
                    <option value="approval">{t('Approval required')}</option>
                    <option value="direct">{t('Direct write')}</option>
                  </select>
                  <button
                    type="button"
                    className="btn-small"
                    data-testid={`connection-delete-${connection.name}`}
                    onClick={() => {
                      void handleDelete(connection.name);
                    }}
                  >
                    {t('Remove')}
                  </button>
                </div>
                <pre className="mcp-command" data-testid={`mcp-command-${connection.name}`}>
                  {commandFor(connection.name)}
                </pre>
                <div className="connection-token">
                  <div className="connection-token-row">
                    <span
                      className={`connection-token-state${connection.hasToken ? ' active' : ''}`}
                      data-testid={`connection-token-status-${connection.name}`}
                      data-state={connection.hasToken ? 'active' : 'none'}
                    >
                      {connection.hasToken ? t('Token active') : t('No token set')}
                    </span>
                    <button
                      type="button"
                      className="btn-small"
                      data-testid={`connection-token-generate-${connection.name}`}
                      disabled={isBusy}
                      onClick={() => void handleGenerateToken(connection.name)}
                    >
                      {busyKind === 'generate'
                        ? t('Generating…')
                        : connection.hasToken
                          ? t('Rotate token')
                          : t('Generate token')}
                    </button>
                    {connection.hasToken ? (
                      <button
                        type="button"
                        className="btn-small danger"
                        data-testid={`connection-token-revoke-${connection.name}`}
                        disabled={isBusy}
                        onClick={() => void handleRevokeToken(connection.name)}
                      >
                        {busyKind === 'revoke' ? t('Revoking…') : t('Revoke token')}
                      </button>
                    ) : null}
                  </div>
                  {generatedToken ? (
                    <div className="connection-token-secret">
                      <label className="field-label" htmlFor={`connection-token-input-${connection.name}`}>
                        {t('One-time connection token')}
                      </label>
                      <div className="connection-token-value-row">
                        <input
                          id={`connection-token-input-${connection.name}`}
                          ref={(element) => {
                            tokenInputRefs.current[connection.name] = element;
                          }}
                          data-testid={`connection-token-value-${connection.name}`}
                          type="text"
                          readOnly
                          spellCheck={false}
                          autoComplete="off"
                          aria-label={t('One-time connection token')}
                          value={generatedToken}
                          onFocus={(event) => event.currentTarget.select()}
                        />
                        <button
                          type="button"
                          className="btn-small primary"
                          data-testid={`connection-token-copy-${connection.name}`}
                          onClick={() => void handleCopyToken(connection.name, generatedToken)}
                        >
                          {t('Copy token')}
                        </button>
                      </div>
                      <p className="connection-token-note">
                        {t('This token is shown only in this Connections session. Close or reload to hide it. Store it somewhere safe; it cannot be recovered.')}
                      </p>
                    </div>
                  ) : null}
                  {tokenMessage ? (
                    <p className="connection-token-note" role="status" data-testid={`connection-token-copy-status-${connection.name}`}>
                      {tokenMessage}
                    </p>
                  ) : null}
                  <p className="connection-token-help" data-testid={`connection-token-help-${connection.name}`}>
                    {connection.hasToken
                      ? t('Use --token "<your token>" or ENDPAPER_CONNECTION_TOKEN in the MCP command. Tokens are local to this device, stored only as a SHA-256 hash, and never synced or exported.')
                      : t('Generate a token to require it on every MCP tool call. Tokens are local to this device, stored only as a SHA-256 hash, and never synced or exported. Connections without a token accept unauthenticated local MCP calls.')}
                  </p>
                </div>
              </article>
            );
          })}
        </div>

        <div className="connection-help">
          <p className="field-label">{t('MCP client config')}</p>
          <p className="drawer-sub">
            {t(
              'Register the command above as a stdio MCP server in your agent client. Tools: list_tags, search_entities, get_entity, create_entity, update_entity_fields, get_recent_changes, list_pages, get_page, get_tag_schema, update_tag_schema.',
            )}
          </p>
          {info && info.mcpMode !== 'bundled' && !info.mcpExists ? (
            <p className="dialog-error">{t('MCP CLI not built yet. Run: pnpm --filter @endpaper/mcp build')}</p>
          ) : null}
        </div>
      </aside>
    </div>
  );
}
