import type { ShareRole } from './accounts.js';

export interface ShareLandingDetails {
  notebookId: string;
  role: ShareRole;
  expiresAt: string | null;
  token: string;
  serverUrl: string;
}

export type ShareUnavailableReason = 'not-found' | 'expired' | 'revoked';

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

const styles = `
    :root {
      --paper: #f3ede1;
      --surface: #fffdf7;
      --ink: #262019;
      --muted: #5d5347;
      --line: #cdbfa9;
      --line-strong: #84745e;
      --accent: #a23e1c;
      --accent-dark: #783016;
      --accent-soft: #f7e5da;
      --header: #2b241c;
      --header-text: #fbf4e7;
      --serif: Georgia, "Iowan Old Style", "Palatino Linotype", "Times New Roman", serif;
      --sans: "Segoe UI", Aptos, "Helvetica Neue", Arial, sans-serif;
      --mono: ui-monospace, "Cascadia Mono", Consolas, "Liberation Mono", monospace;
    }
    *, *::before, *::after { box-sizing: border-box; }
    [hidden] { display: none !important; }
    body {
      margin: 0;
      min-inline-size: 320px;
      background: var(--paper);
      color: var(--ink);
      font-family: var(--sans);
      line-height: 1.5;
    }
    ::selection { background: #e9c1a8; color: #1f1913; }
    button, input { font: inherit; }
    button { cursor: pointer; }
    :where(button, input):focus-visible { outline: 3px solid var(--ink); outline-offset: 3px; }
    .masthead {
      background: var(--header);
      color: var(--header-text);
      border-block-end: 4px solid var(--accent);
    }
    .masthead-inner {
      inline-size: min(100%, 64rem);
      margin-inline: auto;
      padding: 0.95rem clamp(1.1rem, 4vw, 3rem);
      display: flex;
      align-items: center;
      gap: 0.7rem;
      font-family: var(--serif);
      font-size: 1.35rem;
    }
    .brand-mark {
      display: grid;
      place-items: center;
      inline-size: 2.25rem;
      block-size: 2.25rem;
      border: 1px solid #d7c4a7;
      border-radius: 2px;
      font-size: 1.4rem;
      line-height: 1;
    }
    .brand-suffix {
      color: #e7d9c4;
      font-family: var(--mono);
      font-size: 0.72rem;
      letter-spacing: 0.08em;
      text-transform: uppercase;
    }
    .page-shell {
      inline-size: min(100%, 64rem);
      margin-inline: auto;
      padding: clamp(2rem, 4vw, 3.5rem) clamp(1.1rem, 4vw, 3rem) 2rem;
    }
    .eyebrow {
      margin: 0 0 0.5rem;
      color: var(--accent-dark);
      font-family: var(--mono);
      font-size: 0.78rem;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
    }
    h1, h2 {
      margin: 0 0 0.75rem;
      font-family: var(--serif);
      font-weight: 500;
      line-height: 1.05;
      letter-spacing: -0.025em;
    }
    h1 { font-size: clamp(2.2rem, 5vw, 3.8rem); }
    h2 { font-size: 1.6rem; letter-spacing: -0.015em; }
    p { margin: 0 0 0.8rem; }
    .intro { max-inline-size: 44rem; color: #43392f; font-size: clamp(1rem, 1.4vw, 1.15rem); }
    .panel {
      min-inline-size: 0;
      margin-block-start: 1.5rem;
      padding: clamp(1.2rem, 2.5vw, 2rem);
      border: 1px solid var(--line);
      border-block-start: 4px solid var(--accent);
      border-radius: 6px;
      background: var(--surface);
    }
    .details {
      display: grid;
      grid-template-columns: max-content minmax(0, 1fr);
      gap: 0.55rem 1rem;
      margin: 1rem 0 1.25rem;
    }
    .details dt { color: var(--muted); font-weight: 650; }
    .details dd { min-inline-size: 0; margin: 0; overflow-wrap: anywhere; }
    code {
      font-family: var(--mono);
      font-size: 0.86rem;
      overflow-wrap: anywhere;
    }
    .role {
      display: inline-block;
      padding: 0.1rem 0.45rem;
      border: 1px solid currentColor;
      border-radius: 2px;
      color: var(--accent-dark);
      font-weight: 700;
    }
    .notice {
      margin-block: 1rem;
      padding: 0.8rem 1rem;
      border: 1px solid var(--line-strong);
      border-radius: 4px;
      background: #f9f4ea;
      overflow-wrap: anywhere;
    }
    .notice.error {
      border-color: var(--accent);
      background: var(--accent-soft);
      color: #541c0b;
    }
    .field { display: grid; gap: 0.35rem; min-inline-size: 0; }
    .field label { font-size: 0.93rem; font-weight: 650; }
    .token-row {
      display: flex;
      flex-wrap: wrap;
      align-items: stretch;
      gap: 0.5rem;
    }
    input {
      flex: 1 1 14rem;
      inline-size: 100%;
      min-inline-size: 0;
      min-block-size: 2.75rem;
      padding: 0.55rem 0.7rem;
      border: 1px solid var(--line-strong);
      border-radius: 4px;
      background: #f4eee2;
      color: #42372b;
      font-family: var(--mono);
      font-size: 0.82rem;
    }
    .btn {
      flex: 0 0 auto;
      min-block-size: 2.75rem;
      padding: 0.55rem 0.95rem;
      border: 1px solid var(--accent);
      border-radius: 4px;
      background: var(--accent);
      color: #fffaf2;
      font-weight: 650;
      line-height: 1.2;
    }
    .btn:hover { border-color: var(--accent-dark); background: var(--accent-dark); }
    .btn:active { transform: translateY(1px); }
    .hint { margin: 0; color: var(--muted); font-size: 0.88rem; }
    .instructions {
      margin: 0.75rem 0 1rem;
      padding-inline-start: 1.35rem;
    }
    .instructions li { margin-block: 0.45rem; }
    .footnote { color: var(--muted); font-size: 0.92rem; }
    .site-footer {
      inline-size: min(100%, 64rem);
      margin-inline: auto;
      padding: 1.25rem clamp(1.1rem, 4vw, 3rem) 2rem;
      border-block-start: 1px solid var(--line);
      color: var(--muted);
      font-size: 0.86rem;
    }
    @media (max-width: 40rem) {
      .details { grid-template-columns: minmax(0, 1fr); gap: 0.15rem; }
      .details dd { margin-block-end: 0.55rem; }
    }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { scroll-behavior: auto !important; transition: none !important; animation: none !important; }
    }
`;

export function shareLandingHtml(details: ShareLandingDetails): string {
  const role =
    details.role === 'viewer'
      ? 'Viewer: read-only'
      : 'Editor: can read and upload encrypted snapshots';
  const roleDetail =
    details.role === 'viewer'
      ? 'This link can read notebook metadata and encrypted snapshots. It cannot upload snapshots.'
      : 'This link can read notebook metadata and encrypted snapshots, and it can upload new encrypted snapshots.';
  const expires = details.expiresAt ? `Expires ${details.expiresAt}` : 'Never expires';
  const expiresAttribute = details.expiresAt ?? '';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light">
  <title>Notebook share link | Endpaper Sync</title>
  <link rel="icon" href="data:,">
  <style>${styles}</style>
</head>
<body>
  <header class="masthead">
    <div class="masthead-inner">
      <span class="brand-mark" aria-hidden="true">E</span>
      <span>Endpaper</span>
      <span class="brand-suffix">Sync</span>
    </div>
  </header>
  <main id="main" class="page-shell" data-testid="share-landing" data-role="${escapeHtml(details.role)}" data-status="active">
    <p class="eyebrow">Notebook share link</p>
    <h1>A notebook was shared with you.</h1>
    <p class="intro">Use this link with the Endpaper desktop app. The server stores end-to-end encrypted snapshots only. The notebook passphrase is shared separately, out of band.</p>
    <section class="panel" aria-labelledby="share-details-heading">
      <h2 id="share-details-heading">Access details</h2>
      <dl class="details">
        <dt>Role</dt>
        <dd><span id="share-role" class="role" data-testid="share-role">${escapeHtml(role)}</span></dd>
        <dt>Notebook id</dt>
        <dd><code id="share-notebook-id" data-testid="share-notebook-id">${escapeHtml(details.notebookId)}</code></dd>
        <dt>Server URL</dt>
        <dd><code id="share-server-url" data-testid="share-server-url">${escapeHtml(details.serverUrl)}</code></dd>
        <dt>Expiry</dt>
        <dd><span id="share-expires" data-testid="share-expires" data-expires="${escapeHtml(expiresAttribute)}">${escapeHtml(expires)}</span></dd>
      </dl>
      <p class="notice" id="share-role-detail">${escapeHtml(roleDetail)}</p>
      <div class="field">
        <label for="share-token-value">Share token</label>
        <div class="token-row">
          <input id="share-token-value" data-testid="share-token-value" type="text" readonly autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" value="${escapeHtml(details.token)}" aria-describedby="share-token-hint">
          <button id="share-token-copy" class="btn" type="button" data-testid="share-token-copy">Copy token</button>
        </div>
        <p id="share-token-hint" class="hint">Treat this link as a password. Anyone holding it can use this role until it expires or is revoked. The owner will not see the token again after creating the link.</p>
      </div>
      <p id="share-copy-status" class="notice" role="status" aria-live="polite" data-testid="share-copy-status" hidden></p>
    </section>
    <section class="panel" aria-labelledby="share-instructions-heading">
      <h2 id="share-instructions-heading">Set up sync in the desktop app</h2>
      <p class="footnote">You need Endpaper desktop and the notebook passphrase shared out of band. This page does not edit or decrypt notebooks in the browser.</p>
      <ol id="share-instructions" class="instructions" data-testid="share-instructions">
        <li>Open Endpaper desktop and click <strong>Sync</strong> to open the Sync drawer.</li>
        <li>Enter the server URL shown above and notebook id <code>${escapeHtml(details.notebookId)}</code> in the Sync drawer.</li>
        <li>Paste the share token shown above as the <strong>Bearer token</strong>.</li>
        <li>Enter the notebook passphrase shared out of band, then enable sync. Viewer links are read-only; only Editor links can upload snapshots.</li>
      </ol>
      <p class="footnote">The server never receives the passphrase or notebook plaintext. Accounts and share links only gate who can fetch or submit ciphertext.</p>
    </section>
  </main>
  <footer class="site-footer">Endpaper Sync share link</footer>
  <script>
    (function () {
      'use strict';

      var serverNode = document.getElementById('share-server-url');
      if (serverNode && window.location.origin && window.location.origin !== 'null') {
        serverNode.textContent = window.location.origin;
      }

      var expiresNode = document.getElementById('share-expires');
      if (expiresNode) {
        var expiresValue = expiresNode.getAttribute('data-expires');
        if (expiresValue) {
          var expiresDate = new Date(expiresValue);
          expiresNode.textContent = Number.isNaN(expiresDate.getTime())
            ? expiresValue
            : 'Expires ' + expiresDate.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
        } else {
          expiresNode.textContent = 'Never expires';
        }
      }

      var tokenInput = document.getElementById('share-token-value');
      var copyButton = document.getElementById('share-token-copy');
      var copyStatus = document.getElementById('share-copy-status');

      function reportCopy(message, isError) {
        if (!copyStatus) return;
        copyStatus.textContent = message || '';
        copyStatus.hidden = !message;
        copyStatus.className = isError ? 'notice error' : 'notice';
      }

      async function copyToken() {
        if (!tokenInput) return;
        tokenInput.focus();
        tokenInput.select();
        var copied = false;
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(tokenInput.value);
            copied = true;
          }
        } catch (error) {
          copied = false;
        }
        if (!copied) {
          try {
            copied = document.execCommand('copy');
          } catch (error) {
            copied = false;
          }
        }
        if (copied) reportCopy('Share token copied.', false);
        else reportCopy('Copy failed. The token is selected so you can copy it manually.', true);
      }

      if (copyButton) copyButton.addEventListener('click', copyToken);
    })();
  </script>
</body>
</html>`;
}

export function shareUnavailableHtml(reason: ShareUnavailableReason): string {
  const gone = reason !== 'not-found';
  const message =
    reason === 'expired'
      ? 'This share link has expired. Ask the notebook owner for a new link.'
      : reason === 'revoked'
        ? 'This share link was revoked by the notebook owner.'
        : 'This share link is not valid. Check that the link is complete or ask the notebook owner for a new link.';
  const marker = gone
    ? `<p id="share-expired" class="notice error" data-testid="share-expired">${escapeHtml(message)}</p>`
    : `<p class="notice error">${escapeHtml(message)}</p>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light">
  <title>Share link unavailable | Endpaper Sync</title>
  <link rel="icon" href="data:,">
  <style>${styles}</style>
</head>
<body>
  <header class="masthead">
    <div class="masthead-inner">
      <span class="brand-mark" aria-hidden="true">E</span>
      <span>Endpaper</span>
      <span class="brand-suffix">Sync</span>
    </div>
  </header>
  <main id="main" class="page-shell" data-testid="share-unavailable" data-reason="${escapeHtml(reason)}">
    <p class="eyebrow">Notebook share link</p>
    <h1>This share link is unavailable.</h1>
    ${marker}
    <p class="intro">Share links can expire or be revoked by the notebook owner. A new link needs to come from the owner.</p>
  </main>
  <footer class="site-footer">Endpaper Sync share link</footer>
</body>
</html>`;
}
