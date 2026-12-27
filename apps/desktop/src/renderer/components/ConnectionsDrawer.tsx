import { useState } from 'react';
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
}

export function ConnectionsDrawer({ connections, info, onClose, onCreate, onSetPolicy, onDelete }: Props) {
  const { t } = useI18n();
  const [name, setName] = useState('');
  const [policy, setPolicy] = useState<ConnectionPolicy>('approval');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const notebookPath = info?.notebookPath ?? '<path-to-Notebook.sqlite>';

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
            {error}
          </p>
        ) : null}

        <div className="connection-list">
          {connections.length === 0 ? (
            <p className="empty-note">
              {t('No connections yet. Add one above, then point your MCP client at the command below.')}
            </p>
          ) : null}
          {connections.map((connection) => (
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
                    void onDelete(connection.name).catch((err) => setError(err.message));
                  }}
                >
                  {t('Remove')}
                </button>
              </div>
              <pre className="mcp-command" data-testid={`mcp-command-${connection.name}`}>
                {commandFor(connection.name)}
              </pre>
            </article>
          ))}
        </div>

        <div className="connection-help">
          <p className="field-label">{t('MCP client config')}</p>
          <p className="drawer-sub">
            {t(
              'Register the command above as a stdio MCP server in your agent client. Tools: list_tags, search_entities, get_entity, create_entity, update_entity_fields, get_recent_changes.',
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
