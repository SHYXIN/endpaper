export const accountsUiHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light">
  <title>Accounts and roles | Endpaper Sync</title>
  <link rel="icon" href="data:,">
  <style>
    :root {
      --paper: #f3ede1;
      --paper-deep: #e8decc;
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

    *,
    *::before,
    *::after {
      box-sizing: border-box;
    }

    [hidden] {
      display: none !important;
    }

    html {
      -webkit-text-size-adjust: 100%;
    }

    body {
      margin: 0;
      min-inline-size: 320px;
      background: var(--paper);
      color: var(--ink);
      font-family: var(--sans);
      line-height: 1.5;
    }

    ::selection {
      background: #e9c1a8;
      color: #1f1913;
    }

    button,
    input,
    select {
      font: inherit;
    }

    button {
      cursor: pointer;
    }

    button:disabled {
      cursor: not-allowed;
    }

    a {
      color: inherit;
    }

    :where(a, button, input, select):focus-visible {
      outline: 3px solid var(--ink);
      outline-offset: 3px;
    }

    .visually-hidden {
      position: absolute !important;
      inline-size: 1px !important;
      block-size: 1px !important;
      padding: 0 !important;
      margin: -1px !important;
      overflow: hidden !important;
      clip-path: inset(50%) !important;
      white-space: nowrap !important;
      border: 0 !important;
    }

    .skip-link {
      position: absolute;
      inset-block-start: 0.5rem;
      inset-inline-start: 0.5rem;
      z-index: 10;
      padding: 0.65rem 0.9rem;
      background: var(--surface);
      color: var(--ink);
      border: 2px solid var(--ink);
      font-weight: 700;
      transform: translateY(-150%);
    }

    .skip-link:focus {
      transform: translateY(0);
    }

    .masthead {
      background: var(--header);
      color: var(--header-text);
      border-block-end: 4px solid var(--accent);
    }

    .masthead-inner {
      inline-size: min(100%, 78rem);
      margin-inline: auto;
      padding: 0.95rem clamp(1.1rem, 4vw, 3rem);
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem 1.5rem;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 0.7rem;
      font-family: var(--serif);
      font-size: 1.35rem;
      letter-spacing: 0.01em;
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

    .masthead nav {
      display: flex;
      flex-wrap: wrap;
      gap: 0.5rem 1.25rem;
      font-size: 0.9rem;
    }

    .masthead nav a {
      text-decoration-thickness: 1px;
      text-underline-offset: 0.2em;
      padding-block: 0.3rem;
    }

    .masthead nav a:hover {
      text-decoration-thickness: 2px;
      color: #ffffff;
    }

    .masthead nav a:focus-visible {
      outline-color: #f3d6aa;
    }

    .page-shell {
      inline-size: 100%;
      max-inline-size: 78rem;
      margin-inline: auto;
      padding: clamp(2rem, 4vw, 3.5rem) clamp(1.1rem, 4vw, 3rem) 2rem;
    }

    .hero {
      display: grid;
      grid-template-columns: minmax(0, 1.15fr) minmax(18rem, 0.85fr);
      gap: clamp(1.5rem, 4vw, 4rem);
      align-items: start;
      margin-block-end: 2.5rem;
    }

    .page-title {
      margin: 0 0 1rem;
      max-inline-size: 12ch;
      font-family: var(--serif);
      font-size: clamp(2.45rem, 5vw, 4.3rem);
      font-weight: 500;
      line-height: 0.98;
      letter-spacing: -0.035em;
    }

    .page-intro {
      max-inline-size: 44rem;
      margin: 0;
      color: #43392f;
      font-size: clamp(1rem, 1.4vw, 1.15rem);
    }

    .trust-note {
      padding-block-start: 0.9rem;
      border-block-start: 2px solid var(--ink);
    }

    .trust-note h2 {
      margin: 0 0 0.5rem;
      font-family: var(--serif);
      font-size: 1.35rem;
      font-weight: 600;
      line-height: 1.15;
    }

    .trust-note p {
      margin: 0 0 0.65rem;
      font-size: 0.94rem;
    }

    .trust-note p:last-child {
      margin-block-end: 0;
    }

    .notice {
      margin-block: 1.25rem;
      padding: 0.85rem 1rem;
      border: 1px solid var(--line-strong);
      border-radius: 4px;
      background: var(--surface);
      font-weight: 600;
      overflow-wrap: anywhere;
    }

    .notice.error {
      border-color: var(--accent);
      background: var(--accent-soft);
      color: #541c0b;
    }

    .auth-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: clamp(1rem, 3vw, 2rem);
      align-items: start;
    }

    .auth-card,
    .panel {
      min-inline-size: 0;
      border: 1px solid var(--line);
      border-radius: 6px;
      background: var(--surface);
    }

    .auth-card {
      padding: clamp(1.4rem, 2.5vw, 2.2rem);
    }

    .register-card {
      border-block-start: 4px solid var(--accent);
    }

    .signin-card {
      background: #f9f4ea;
      border-block-start: 4px solid var(--ink);
    }

    .auth-card h2,
    .panel h2,
    .panel h3 {
      margin: 0 0 0.45rem;
      font-family: var(--serif);
      font-weight: 600;
      line-height: 1.15;
    }

    .auth-card h2,
    .panel h2 {
      font-size: 1.65rem;
    }

    .panel h3 {
      font-size: 1.25rem;
    }

    .section-copy,
    .field-hint,
    .empty-state {
      color: var(--muted);
    }

    .section-copy {
      margin: 0;
      font-size: 0.94rem;
    }

    .form-stack {
      display: grid;
      gap: 1rem;
      margin-block-start: 1.25rem;
    }

    .field {
      display: grid;
      gap: 0.35rem;
      min-inline-size: 0;
    }

    .field label {
      font-size: 0.93rem;
      font-weight: 650;
    }

    .field-hint {
      margin: 0;
      font-size: 0.84rem;
      line-height: 1.4;
    }

    input,
    select {
      inline-size: 100%;
      min-inline-size: 0;
      min-block-size: 2.75rem;
      padding: 0.55rem 0.7rem;
      border: 1px solid var(--line-strong);
      border-radius: 4px;
      background: #fffefb;
      color: var(--ink);
      font-size: 1rem;
    }

    input[readonly] {
      background: #f4eee2;
      color: #42372b;
    }

    input:user-invalid {
      border-color: var(--accent);
    }

    .mono-input {
      font-family: var(--mono);
      font-size: 0.82rem;
    }

    .btn {
      min-block-size: 2.75rem;
      padding: 0.55rem 0.95rem;
      border: 1px solid var(--line-strong);
      border-radius: 4px;
      background: var(--surface);
      color: var(--ink);
      font-weight: 650;
      line-height: 1.2;
    }

    .btn:hover:not(:disabled) {
      background: #f0e8da;
      border-color: var(--ink);
    }

    .btn:active:not(:disabled) {
      transform: translateY(1px);
    }

    .btn:disabled {
      opacity: 0.55;
    }

    .btn-primary {
      border-color: var(--accent);
      background: var(--accent);
      color: #fffaf2;
    }

    .btn-primary:hover:not(:disabled) {
      border-color: var(--accent-dark);
      background: var(--accent-dark);
    }

    .btn-danger {
      border-color: #b97b65;
      background: #fffaf5;
      color: #7b2710;
    }

    .btn-danger:hover:not(:disabled) {
      border-color: var(--accent);
      background: var(--accent-soft);
    }

    .btn-small {
      min-block-size: 2.5rem;
      padding: 0.45rem 0.75rem;
      font-size: 0.88rem;
    }

    .btn-wide {
      inline-size: 100%;
    }

    .workspace {
      display: grid;
      grid-template-columns: minmax(17rem, 0.85fr) minmax(0, 1.65fr);
      gap: clamp(1.5rem, 3.5vw, 2.75rem);
      align-items: start;
    }

    .rail {
      display: grid;
      gap: 1.35rem;
      min-inline-size: 0;
    }

    .rail .panel {
      padding: 0;
      border: 0;
      border-block-start: 1px solid var(--line-strong);
      border-radius: 0;
      background: transparent;
    }

    .rail .panel:first-child {
      padding-block-start: 0;
      border-block-start: 0;
    }

    .rail .panel:not(:first-child) {
      padding-block-start: 1.2rem;
    }

    .notebook-column {
      min-inline-size: 0;
    }

    .panel {
      padding: clamp(1.2rem, 2.2vw, 1.8rem);
    }

    .session-name {
      margin: 0 0 1rem;
      font-size: 1rem;
    }

    .session-name strong {
      font-weight: 700;
      overflow-wrap: anywhere;
    }

    .token-row {
      display: flex;
      flex-wrap: wrap;
      align-items: stretch;
      gap: 0.5rem;
    }

    .token-row input {
      flex: 1 1 13rem;
    }

    .token-row .btn {
      flex: 0 0 auto;
    }

    .notebook-list {
      display: grid;
      gap: 0.5rem;
      margin: 0.75rem 0 0;
      padding: 0;
      list-style: none;
    }

    .notebook-button {
      inline-size: 100%;
      min-block-size: 2.75rem;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      padding: 0.5rem 0.65rem;
      border: 1px solid var(--line);
      border-radius: 4px;
      background: var(--surface);
      color: var(--ink);
      text-align: start;
    }

    .notebook-button:hover {
      border-color: var(--ink);
      background: #f0e8da;
    }

    .notebook-button[aria-pressed="true"] {
      border-color: var(--accent);
      background: #fff8f0;
      box-shadow: inset 0 0 0 1px var(--accent);
    }

    .notebook-id {
      min-inline-size: 0;
      font-family: var(--mono);
      font-size: 0.84rem;
      overflow-wrap: anywhere;
    }

    .role-tag {
      flex: none;
      padding: 0.1rem 0.35rem;
      border: 1px solid currentColor;
      border-radius: 2px;
      font-size: 0.75rem;
      font-weight: 700;
      text-transform: capitalize;
    }

    .empty-state {
      margin: 0.6rem 0 0;
      font-size: 0.92rem;
    }

    .quiet-panel {
      display: grid;
      gap: 0.35rem;
      min-block-size: 15rem;
      align-content: center;
    }

    .quiet-panel h2 {
      margin-block-end: 0.25rem;
    }

    .notebook-head {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      justify-content: space-between;
      gap: 0.5rem 1rem;
      padding-block-end: 1rem;
      border-block-end: 1px solid var(--line);
    }

    .notebook-head h2 {
      margin-block-end: 0;
    }

    .selected-id {
      margin: 0;
      color: var(--muted);
      font-size: 0.86rem;
      overflow-wrap: anywhere;
    }

    .selected-id code {
      color: var(--ink);
      font-family: var(--mono);
      font-size: 0.82rem;
    }

    #members-note {
      margin: 1rem 0 0.5rem;
      color: var(--muted);
      font-size: 0.92rem;
    }

    .member-list {
      margin: 0;
      padding: 0;
      list-style: none;
    }

    .member-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem 1rem;
      padding-block: 0.95rem;
      border-block-start: 1px solid var(--line);
    }

    .member-identity {
      flex: 1 1 9rem;
      min-inline-size: 0;
    }

    .member-name {
      display: block;
      font-weight: 700;
      overflow-wrap: anywhere;
    }

    .member-meta {
      display: flex;
      flex-wrap: wrap;
      gap: 0.25rem 0.6rem;
      margin-block-start: 0.15rem;
      color: var(--muted);
      font-size: 0.82rem;
    }

    .member-controls {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.5rem;
      min-inline-size: 0;
    }

    .member-controls select {
      inline-size: auto;
      min-inline-size: 6.5rem;
      min-block-size: 2.5rem;
      padding-block: 0.4rem;
    }

    .invite-panel {
      margin-block-start: 1.6rem;
      padding-block-start: 1.4rem;
      border-block-start: 1px solid var(--line);
    }

    .invite-form {
      display: flex;
      flex-wrap: wrap;
      align-items: end;
      gap: 0.75rem;
      margin-block-start: 0.9rem;
    }

    .invite-form .field {
      flex: 1 1 15rem;
    }

    .invite-form .btn {
      flex: 0 1 auto;
    }

    .invite-result {
      margin-block-start: 1.1rem;
      padding: 1rem;
      border: 1px solid var(--line-strong);
      border-radius: 4px;
      background: #f9f4ea;
    }

    .invite-result .field {
      margin-block-start: 0.5rem;
    }

    .invite-note {
      margin: 0;
      font-size: 0.9rem;
    }

    .share-panel h4 {
      margin: 1.35rem 0 0.35rem;
      font-family: var(--serif);
      font-size: 1.1rem;
      font-weight: 600;
    }

    .site-footer {
      inline-size: min(100%, 78rem);
      margin-inline: auto;
      padding: 1.25rem clamp(1.1rem, 4vw, 3rem) 2rem;
      border-block-start: 1px solid var(--line);
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: 0.4rem 1.5rem;
      color: var(--muted);
      font-size: 0.86rem;
    }

    .site-footer p {
      margin: 0;
    }

    @media (max-width: 58rem) {
      .hero {
        grid-template-columns: minmax(0, 1fr);
        gap: 1.5rem;
      }

      .page-title {
        max-inline-size: 14ch;
      }

      .workspace {
        grid-template-columns: minmax(0, 1fr);
      }

      .trust-note {
        max-inline-size: 42rem;
      }
    }

    @media (max-width: 46rem) {
      .auth-grid {
        grid-template-columns: minmax(0, 1fr);
      }

      .member-controls {
        inline-size: 100%;
      }
    }

    @media (pointer: coarse) {
      .btn,
      .btn-small,
      input,
      select,
      .notebook-button {
        min-block-size: 3rem;
      }
    }

    @media (prefers-reduced-motion: reduce) {
      *,
      *::before,
      *::after {
        scroll-behavior: auto !important;
        transition: none !important;
        animation: none !important;
      }
    }
  </style>
</head>
<body>
  <a class="skip-link" href="#main">Skip to account management</a>
  <header class="masthead">
    <div class="masthead-inner">
      <div class="brand" aria-label="Endpaper Sync">
        <span class="brand-mark" aria-hidden="true">E</span>
        <span>Endpaper</span>
        <span class="brand-suffix">Sync</span>
      </div>
      <nav aria-label="On this page">
        <a href="#access-note">Encryption and roles</a>
        <a href="#account-access">Accounts</a>
      </nav>
    </div>
  </header>

  <main id="main" class="page-shell" tabindex="-1">
    <div class="hero">
      <div>
        <h1 class="page-title">Accounts and roles</h1>
        <p class="page-intro">Manage who can reach each encrypted notebook. The server still sees ciphertext only, and the notebook passphrase never appears on this page.</p>
      </div>
      <aside id="access-note" class="trust-note" aria-labelledby="trust-heading">
        <h2 id="trust-heading">Encryption stays separate.</h2>
        <p>End-to-end encryption (E2EE) is unchanged. Passphrases are shared out of band with the people you trust, never through this server or this page.</p>
        <p>Server accounts and roles only gate who can fetch or submit ciphertext. They do not grant access to notebook plaintext or recover a lost passphrase.</p>
      </aside>
    </div>

    <p id="accounts-error" class="notice error" role="alert" data-testid="accounts-error" hidden></p>
    <p id="accounts-status" class="notice" role="status" aria-live="polite" data-testid="accounts-status" hidden></p>

    <div id="account-access">
      <section id="signed-out" class="auth-grid" aria-label="Account access" data-testid="signed-out">
        <article class="auth-card register-card">
          <h2 id="register-heading">Create an account</h2>
          <p class="section-copy">Use a username and a password of at least 8 characters. You will be signed in right away.</p>
          <form id="register-form" class="form-stack" method="post" action="/api/register" aria-labelledby="register-heading" data-testid="register-form">
            <div class="field">
              <label for="register-username">Username</label>
              <input id="register-username" data-testid="register-username" name="username" type="text" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required minlength="2" maxlength="40" pattern="[A-Za-z0-9][A-Za-z0-9._\\-]{1,39}" aria-describedby="register-username-hint">
              <p id="register-username-hint" class="field-hint">2 to 40 letters, digits, dots, underscores, or hyphens. Start with a letter or digit.</p>
            </div>
            <div class="field">
              <label for="register-password">Password</label>
              <input id="register-password" data-testid="register-password" name="password" type="password" autocomplete="new-password" required minlength="8" maxlength="1024" aria-describedby="register-password-hint">
              <p id="register-password-hint" class="field-hint">At least 8 characters. This password signs you in here. It is not the notebook encryption passphrase.</p>
            </div>
            <button id="register-submit" class="btn btn-primary btn-wide" type="submit" data-testid="register-submit">Create account</button>
          </form>
        </article>

        <article class="auth-card signin-card">
          <h2 id="login-heading">Sign in</h2>
          <p class="section-copy">Returning users can sign in to manage notebooks, invitations, and roles.</p>
          <form id="login-form" class="form-stack" method="post" action="/api/login" aria-labelledby="login-heading" data-testid="login-form">
            <div class="field">
              <label for="login-username">Username</label>
              <input id="login-username" data-testid="login-username" name="username" type="text" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required>
            </div>
            <div class="field">
              <label for="login-password">Password</label>
              <input id="login-password" data-testid="login-password" name="password" type="password" autocomplete="current-password" required>
            </div>
            <button id="login-submit" class="btn btn-wide" type="submit" data-testid="login-submit">Sign in</button>
          </form>
        </article>
      </section>

      <section id="signed-in" class="workspace" aria-label="Account workspace" data-testid="accounts-workspace" hidden>
        <aside class="rail" aria-label="Account and notebook shortcuts">
          <section class="panel" aria-labelledby="session-heading">
            <h2 id="session-heading">Your session</h2>
            <p class="session-name">Signed in as <strong id="signed-in-username" data-testid="signed-in-username"></strong></p>
            <div class="field">
              <label for="session-token">Session token</label>
              <div class="token-row">
                <input id="session-token" class="mono-input" data-testid="session-token" type="text" readonly autocomplete="off" spellcheck="false" aria-describedby="session-token-hint">
                <button id="session-token-copy" class="btn btn-small" type="button" data-testid="session-token-copy">Copy token</button>
              </div>
              <p id="session-token-hint" class="field-hint">Paste this into Endpaper's Sync drawer as the bearer token. Signing out clears it from this browser and revokes this session.</p>
            </div>
            <div class="form-stack">
              <button id="logout" class="btn btn-wide" type="button" data-testid="logout">Sign out</button>
            </div>
          </section>

          <section class="panel" aria-labelledby="notebooks-heading">
            <h2 id="notebooks-heading">My notebooks</h2>
            <ul id="notebook-list" class="notebook-list" data-testid="notebooks-list" aria-label="Your notebooks"></ul>
            <p id="notebooks-empty" class="empty-state" data-testid="notebooks-empty">No notebooks yet. Claim a new id or accept an invitation.</p>
          </section>

          <section class="panel" aria-labelledby="claim-heading">
            <h2 id="claim-heading">Claim a notebook</h2>
            <p class="section-copy">A claim works only for a new notebook id with no members and no stored snapshots.</p>
            <form id="claim-form" class="form-stack" method="post" action="/api/notebooks" aria-labelledby="claim-heading" data-testid="claim-form">
              <div class="field">
                <label for="claim-notebook-id">Notebook id</label>
                <input id="claim-notebook-id" class="mono-input" data-testid="claim-notebook-id" name="notebookId" type="text" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" required maxlength="64" pattern="[A-Za-z0-9][A-Za-z0-9_\\-]{0,63}" aria-describedby="claim-hint">
                <p id="claim-hint" class="field-hint">Use the same id you will enter in the desktop Sync drawer. Claiming makes you its owner.</p>
              </div>
              <button id="claim-submit" class="btn btn-primary btn-wide" type="submit" data-testid="claim-submit">Claim notebook</button>
            </form>
          </section>

          <section class="panel" aria-labelledby="accept-heading">
            <h2 id="accept-heading">Accept an invitation</h2>
            <form id="accept-form" class="form-stack" method="post" action="/api/invitations" aria-labelledby="accept-heading" data-testid="accept-form">
              <div class="field">
                <label for="invite-accept-code">Invitation code</label>
                <input id="invite-accept-code" class="mono-input" data-testid="invite-accept-code" name="code" type="text" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" required aria-describedby="accept-hint">
                <p id="accept-hint" class="field-hint">Paste a single-use code from a notebook owner. Codes expire after 7 days.</p>
              </div>
              <button id="invite-accept-submit" class="btn btn-primary btn-wide" type="submit" data-testid="invite-accept-submit">Accept invitation</button>
            </form>
          </section>
        </aside>

        <div class="notebook-column">
          <section id="notebook-empty" class="panel quiet-panel" data-testid="notebook-empty" aria-labelledby="notebook-empty-heading">
            <h2 id="notebook-empty-heading">No notebook selected</h2>
            <p class="section-copy">Claim a new notebook or accept an invitation. The members and roles for that notebook will appear here.</p>
          </section>

          <section id="notebook-panel" class="panel" aria-labelledby="members-title" data-testid="notebook-panel" hidden>
            <div class="notebook-head">
              <h2 id="members-title" data-testid="members-title">Members</h2>
              <p class="selected-id">Selected notebook: <code id="selected-notebook-id" data-testid="selected-notebook-id"></code></p>
            </div>
            <p id="members-note"></p>
            <p id="members-loading" class="empty-state" data-testid="members-loading" hidden>Loading members...</p>
            <p id="members-empty" class="empty-state" data-testid="members-empty" hidden>No members yet.</p>
            <ul id="member-list" class="member-list" data-testid="member-list" aria-label="Notebook members"></ul>

            <section id="invite-panel" class="invite-panel" aria-labelledby="invite-heading" data-testid="invite-panel" hidden>
              <h3 id="invite-heading">Invite someone</h3>
              <p class="section-copy">Choose the role they will get when they accept the code. Share the code out of band.</p>
              <form id="invite-form" class="invite-form" method="post" action="/api/notebooks" aria-labelledby="invite-heading" data-testid="invite-form">
                <div class="field">
                  <label for="invite-role">Role for the invited person</label>
                  <select id="invite-role" data-testid="invite-role" name="role" autocomplete="off" aria-describedby="invite-role-hint">
                    <option value="viewer">Viewer: can read ciphertext only</option>
                    <option value="editor">Editor: can read and update</option>
                    <option value="owner">Owner: can also invite and manage roles</option>
                  </select>
                  <p id="invite-role-hint" class="field-hint">Viewers cannot upload snapshots. Editors can. Owners can also manage members.</p>
                </div>
                <button id="invite-submit" class="btn btn-primary" type="submit" data-testid="invite-create">Create invitation code</button>
              </form>
              <div id="invite-result" class="invite-result" data-testid="invite-result" hidden>
                <p class="invite-note">Share this code with the person you invited. <span id="invite-expires" data-testid="invite-expires"></span></p>
                <div class="field">
                  <label for="invite-code">Invitation code</label>
                  <div class="token-row">
                    <input id="invite-code" class="mono-input" data-testid="invite-code" type="text" readonly autocomplete="off" spellcheck="false">
                    <button id="invite-copy" class="btn btn-small" type="button" data-testid="invite-copy">Copy invitation code</button>
                  </div>
                </div>
              </div>
            </section>

            <section id="share-links-panel" class="invite-panel share-panel" aria-labelledby="share-links-heading" data-testid="share-links-panel" hidden>
              <h3 id="share-links-heading">Share links</h3>
              <p class="section-copy">Create a bearer link for this notebook. Viewer links are read-only. Editor links can read and upload encrypted snapshots. The notebook passphrase is still shared out of band.</p>
              <form id="share-link-form" class="invite-form" method="post" action="/api/notebooks" aria-labelledby="share-links-heading" data-testid="share-link-form">
                <div class="field">
                  <label for="share-link-role">Access for this link</label>
                  <select id="share-link-role" data-testid="share-link-role" name="role" autocomplete="off">
                    <option value="viewer">Viewer: read-only</option>
                    <option value="editor">Editor: can edit</option>
                  </select>
                  <p class="field-hint">Viewer links can read ciphertext and metadata. Editor links can also upload encrypted snapshots.</p>
                </div>
                <div class="field">
                  <label for="share-link-expires">Link expiry</label>
                  <select id="share-link-expires" data-testid="share-link-expires" name="expiresInDays" autocomplete="off">
                    <option value="7" selected>7 days</option>
                    <option value="1">1 day</option>
                    <option value="never">Never expires</option>
                  </select>
                  <p class="field-hint">Expired and revoked links stop working. The default is 7 days.</p>
                </div>
                <button id="share-link-create" class="btn btn-primary" type="submit" data-testid="share-link-create">Create share link</button>
              </form>
              <div id="share-link-result" class="invite-result" data-testid="share-link-result" hidden>
                <p id="share-link-created-status" class="invite-note" data-testid="share-link-created-status"></p>
                <div class="field">
                  <label for="share-link-url">Share link</label>
                  <div class="token-row">
                    <input id="share-link-url" class="mono-input" data-testid="share-link-url" type="text" readonly autocomplete="off" spellcheck="false">
                    <button id="share-link-copy" class="btn btn-small" type="button" data-testid="share-link-copy">Copy link</button>
                  </div>
                  <p class="field-hint">Copy this link now. The token is shown only once and cannot be recovered from the list.</p>
                </div>
              </div>
              <h4>Existing links</h4>
              <p id="share-link-loading" class="empty-state" data-testid="share-link-loading" hidden>Loading share links...</p>
              <p id="share-link-empty" class="empty-state" data-testid="share-link-empty">No share links yet.</p>
              <ul id="share-link-list" class="member-list" data-testid="share-link-list" aria-label="Share links"></ul>
            </section>
          </section>
        </div>
      </section>
    </div>
  </main>

  <footer class="site-footer">
    <p>Endpaper Sync accounts</p>
    <p>Server roles gate ciphertext access. Notebook passphrases are shared out of band.</p>
  </footer>

  <noscript>
    <p class="notice error">This page needs JavaScript to register, sign in, and manage notebooks.</p>
  </noscript>

  <script>
    (function () {
      'use strict';

      var TOKEN_KEY = 'endpaper.syncAccountToken';
      var state = {
        token: '',
        user: null,
        memberships: [],
        selectedId: null,
        members: [],
        loadingMembers: false,
        invite: null,
        membersRequest: 0,
        shareLinks: [],
        shareLinksLoading: false,
        shareLinkResult: null,
        shareLinksRequest: 0
      };

      function byId(id) {
        return document.getElementById(id);
      }

      var ui = {
        signedOut: byId('signed-out'),
        signedIn: byId('signed-in'),
        error: byId('accounts-error'),
        status: byId('accounts-status'),
        registerForm: byId('register-form'),
        registerUsername: byId('register-username'),
        registerPassword: byId('register-password'),
        registerSubmit: byId('register-submit'),
        loginForm: byId('login-form'),
        loginUsername: byId('login-username'),
        loginPassword: byId('login-password'),
        loginSubmit: byId('login-submit'),
        signedInUsername: byId('signed-in-username'),
        sessionToken: byId('session-token'),
        copyToken: byId('session-token-copy'),
        logout: byId('logout'),
        notebookList: byId('notebook-list'),
        notebooksEmpty: byId('notebooks-empty'),
        claimForm: byId('claim-form'),
        claimNotebookId: byId('claim-notebook-id'),
        claimSubmit: byId('claim-submit'),
        acceptForm: byId('accept-form'),
        acceptCode: byId('invite-accept-code'),
        acceptSubmit: byId('invite-accept-submit'),
        notebookEmpty: byId('notebook-empty'),
        notebookPanel: byId('notebook-panel'),
        selectedNotebookId: byId('selected-notebook-id'),
        membersNote: byId('members-note'),
        membersLoading: byId('members-loading'),
        membersEmpty: byId('members-empty'),
        memberList: byId('member-list'),
        invitePanel: byId('invite-panel'),
        inviteForm: byId('invite-form'),
        inviteRole: byId('invite-role'),
        inviteSubmit: byId('invite-submit'),
        inviteResult: byId('invite-result'),
        inviteCode: byId('invite-code'),
        inviteCopy: byId('invite-copy'),
        inviteExpires: byId('invite-expires'),
        shareLinksPanel: byId('share-links-panel'),
        shareLinkForm: byId('share-link-form'),
        shareLinkRole: byId('share-link-role'),
        shareLinkExpires: byId('share-link-expires'),
        shareLinkCreate: byId('share-link-create'),
        shareLinkResult: byId('share-link-result'),
        shareLinkCreatedStatus: byId('share-link-created-status'),
        shareLinkUrl: byId('share-link-url'),
        shareLinkCopy: byId('share-link-copy'),
        shareLinkLoading: byId('share-link-loading'),
        shareLinkEmpty: byId('share-link-empty'),
        shareLinkList: byId('share-link-list')
      };

      function readStoredToken() {
        try {
          return window.localStorage.getItem(TOKEN_KEY) || '';
        } catch (error) {
          return '';
        }
      }

      function storeToken(value) {
        try {
          if (value) window.localStorage.setItem(TOKEN_KEY, value);
          else window.localStorage.removeItem(TOKEN_KEY);
        } catch (error) {
          // The session still works in memory when storage is unavailable.
        }
      }

      function setError(message) {
        ui.error.textContent = message || '';
        ui.error.hidden = !message;
      }

      function setStatus(message) {
        ui.status.textContent = message || '';
        ui.status.hidden = !message;
      }

      function makeNode(tag, className, text) {
        var node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
      }

      function roleName(role) {
        return role ? role.charAt(0).toUpperCase() + role.slice(1) : '';
      }

      function formatDate(value) {
        var date = new Date(value);
        if (!value || Number.isNaN(date.getTime())) return value || 'Unknown';
        return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
      }

      function ApiFailure(status, message) {
        var error = new Error(message);
        error.status = status;
        return error;
      }

      async function api(path, options) {
        options = options || {};
        var headers = { accept: 'application/json' };
        if (options.body !== undefined) headers['content-type'] = 'application/json';
        var token = options.auth === false ? '' : state.token;
        if (token) headers.authorization = 'Bearer ' + token;
        var response;
        try {
          response = await fetch(path, {
            method: options.method || 'GET',
            headers: headers,
            body: options.body === undefined ? undefined : JSON.stringify(options.body)
          });
        } catch (error) {
          throw new Error('Could not reach the sync server. Check that it is running and try again.');
        }
        var text = await response.text();
        var data = null;
        if (text) {
          try {
            data = JSON.parse(text);
          } catch (error) {
            data = null;
          }
        }
        if (!response.ok) {
          var message = data && typeof data.message === 'string'
            ? data.message
            : data && typeof data.error === 'string'
              ? data.error
              : 'Request failed (HTTP ' + response.status + ').';
          throw ApiFailure(response.status, message);
        }
        return data;
      }

      function resetShareLinks() {
        state.shareLinks = [];
        state.shareLinksLoading = false;
        state.shareLinkResult = null;
        state.shareLinksRequest += 1;
      }

      function clearSession() {
        state.token = '';
        state.user = null;
        state.memberships = [];
        state.selectedId = null;
        state.members = [];
        state.loadingMembers = false;
        state.invite = null;
        state.membersRequest += 1;
        resetShareLinks();
        storeToken(null);
      }

      function handleRequestError(error) {
        if (error && error.status === 401 && state.user) {
          clearSession();
          renderSignedOut();
          setError('Your session has expired or is no longer valid. Sign in again.');
          return;
        }
        setError(error && error.message ? error.message : 'The request could not be completed.');
      }

      async function run(button, action) {
        if (button.disabled) return;
        button.disabled = true;
        setError('');
        setStatus('');
        try {
          await action();
        } catch (error) {
          handleRequestError(error);
        } finally {
          if (button.isConnected) button.disabled = false;
        }
      }

      function renderSignedOut() {
        ui.signedOut.hidden = false;
        ui.signedIn.hidden = true;
        ui.registerPassword.value = '';
        ui.loginPassword.value = '';
        ui.registerUsername.value = '';
        ui.loginUsername.value = '';
        ui.notebookList.replaceChildren();
        ui.memberList.replaceChildren();
        ui.inviteResult.hidden = true;
        ui.inviteCode.value = '';
        ui.notebookPanel.hidden = true;
        ui.notebookEmpty.hidden = false;
        ui.sessionToken.value = '';
        ui.signedInUsername.textContent = '';
        ui.shareLinksPanel.hidden = true;
        ui.shareLinkUrl.value = '';
        ui.shareLinkCreatedStatus.textContent = '';
        ui.shareLinkList.replaceChildren();
        ui.shareLinkRole.value = 'viewer';
        ui.shareLinkExpires.value = '7';
      }

      function selectedMembership() {
        if (!state.selectedId) return null;
        for (var index = 0; index < state.memberships.length; index += 1) {
          if (state.memberships[index].notebookId === state.selectedId) return state.memberships[index];
        }
        return null;
      }

      function renderNotebooks() {
        ui.notebookList.replaceChildren();
        state.memberships.forEach(function (membership) {
          var item = document.createElement('li');
          var button = document.createElement('button');
          button.type = 'button';
          button.className = 'notebook-button';
          button.setAttribute('data-testid', 'notebook-open-' + membership.notebookId);
          button.setAttribute('aria-pressed', membership.notebookId === state.selectedId ? 'true' : 'false');
          var id = makeNode('span', 'notebook-id', membership.notebookId);
          var role = makeNode('span', 'role-tag', roleName(membership.role));
          role.setAttribute('data-testid', 'notebook-role-' + membership.notebookId);
          button.append(id, role);
          button.addEventListener('click', function () {
            if (state.selectedId === membership.notebookId) return;
            state.selectedId = membership.notebookId;
            state.members = [];
            state.invite = null;
            state.loadingMembers = true;
            resetShareLinks();
            renderNotebooks();
            renderNotebookSelection();
            renderInvite();
            setError('');
            setStatus('');
            loadMembers();
            loadShareLinks();
          });
          item.append(button);
          ui.notebookList.append(item);
        });
        ui.notebooksEmpty.hidden = state.memberships.length > 0;
      }

      function renderInvite() {
        var selected = selectedMembership();
        var isOwner = Boolean(selected && selected.role === 'owner');
        ui.invitePanel.hidden = !isOwner;
        if (!isOwner || !state.invite) {
          ui.inviteResult.hidden = true;
          ui.inviteCode.value = '';
          return;
        }
        ui.inviteResult.hidden = false;
        ui.inviteCode.value = state.invite.code;
        ui.inviteExpires.textContent = 'Expires ' + formatDate(state.invite.expiresAt) + '. Single use.';
      }

      function shareRoleLabel(role) {
        if (role === 'viewer') return 'Viewer: read-only';
        if (role === 'editor') return 'Editor: can edit';
        return roleName(role);
      }

      function shareExpiryText(link) {
        return link.expiresAt ? 'Expires ' + formatDate(link.expiresAt) : 'Never expires';
      }

      function renderShareLinks() {
        var selected = selectedMembership();
        var isOwner = Boolean(selected && selected.role === 'owner');
        ui.shareLinksPanel.hidden = !isOwner;
        if (!isOwner) {
          resetShareLinks();
          ui.shareLinkList.replaceChildren();
          ui.shareLinkResult.hidden = true;
          ui.shareLinkUrl.value = '';
          ui.shareLinkCreatedStatus.textContent = '';
          ui.shareLinkLoading.hidden = true;
          ui.shareLinkEmpty.hidden = true;
          return;
        }
        if (state.shareLinkResult) {
          ui.shareLinkResult.hidden = false;
          ui.shareLinkUrl.value = state.shareLinkResult.url;
          var expiryNote = state.shareLinkResult.expiresAt
            ? ' Expires ' + formatDate(state.shareLinkResult.expiresAt) + '.'
            : ' Never expires.';
          ui.shareLinkCreatedStatus.textContent =
            'Share link created for role ' + state.shareLinkResult.role + '.' + expiryNote +
            ' Copy it now: the token is shown only once.';
        } else {
          ui.shareLinkResult.hidden = true;
          ui.shareLinkUrl.value = '';
          ui.shareLinkCreatedStatus.textContent = '';
        }
        ui.shareLinkLoading.hidden = !state.shareLinksLoading;
        ui.shareLinkEmpty.hidden = state.shareLinksLoading || state.shareLinks.length > 0;
        ui.shareLinkList.replaceChildren();
        if (state.shareLinksLoading) return;
        state.shareLinks.forEach(function (link) {
          var item = document.createElement('li');
          item.className = 'member-row';
          item.setAttribute('data-testid', 'share-link-row-' + link.id);
          item.setAttribute('data-role', link.role);
          item.setAttribute('data-status', link.status);
          var identity = makeNode('div', 'member-identity');
          identity.append(makeNode('span', 'member-name', shareRoleLabel(link.role)));
          var meta = makeNode('span', 'member-meta');
          meta.append(
            makeNode('span', '', 'Status: ' + link.status),
            makeNode('span', '', shareExpiryText(link)),
            makeNode('span', '', 'Created ' + formatDate(link.createdAt))
          );
          if (link.revokedAt) meta.append(makeNode('span', '', 'Revoked ' + formatDate(link.revokedAt)));
          identity.append(meta);
          item.append(identity);
          if (link.status === 'active') {
            var controls = makeNode('div', 'member-controls');
            var revoke = makeNode('button', 'btn btn-small btn-danger', 'Revoke');
            revoke.type = 'button';
            revoke.setAttribute('data-testid', 'share-link-revoke-' + link.id);
            revoke.setAttribute('aria-label', 'Revoke ' + link.role + ' share link');
            revoke.addEventListener('click', function () {
              revokeShareLink(link, revoke);
            });
            controls.append(revoke);
            item.append(controls);
          }
          ui.shareLinkList.append(item);
        });
      }

      function renderMembers() {
        ui.memberList.replaceChildren();
        ui.membersLoading.hidden = !state.loadingMembers;
        ui.membersEmpty.hidden = state.loadingMembers || state.members.length > 0;
        var selected = selectedMembership();
        var isOwner = Boolean(selected && selected.role === 'owner');
        ui.membersNote.textContent = isOwner
          ? 'Owners can change roles, invite people, and remove members. A notebook must always keep at least one owner.'
          : 'Only notebook owners can invite people, change roles, or remove members.';
        if (state.loadingMembers) return;

        state.members.forEach(function (member) {
          var item = document.createElement('li');
          item.className = 'member-row';
          item.setAttribute('data-testid', 'member-row-' + member.userId);
          item.setAttribute('data-user-id', member.userId);

          var identity = makeNode('div', 'member-identity');
          var name = makeNode('span', 'member-name', member.username);
          name.setAttribute('data-testid', 'member-name-' + member.userId);
          var meta = makeNode('span', 'member-meta');
          if (state.user && member.userId === state.user.id) meta.append(makeNode('span', '', 'You'));
          meta.append(makeNode('span', '', 'Joined ' + formatDate(member.createdAt)));
          identity.append(name, meta);
          item.append(identity);

          var controls = makeNode('div', 'member-controls');
          var label = makeNode('label', 'visually-hidden', 'Role for ' + member.username);
          var selectId = 'member-role-' + member.userId;
          label.htmlFor = selectId;
          var select = document.createElement('select');
          select.id = selectId;
          select.name = 'role';
          select.setAttribute('data-testid', selectId);
          select.disabled = !isOwner;
          ['viewer', 'editor', 'owner'].forEach(function (role) {
            var option = document.createElement('option');
            option.value = role;
            option.textContent = roleName(role);
            select.append(option);
          });
          select.value = member.role;
          select.setAttribute('aria-label', 'Role for ' + member.username);
          controls.append(label, select);

          if (isOwner) {
            var save = makeNode('button', 'btn btn-small', 'Save role');
            save.type = 'button';
            save.setAttribute('data-testid', 'member-save-' + member.userId);
            save.setAttribute('aria-label', 'Save role for ' + member.username);
            save.addEventListener('click', function () {
              changeMemberRole(member, select, save);
            });
            var remove = makeNode('button', 'btn btn-small btn-danger', 'Remove');
            remove.type = 'button';
            remove.setAttribute('data-testid', 'member-remove-' + member.userId);
            remove.setAttribute('aria-label', 'Remove ' + member.username);
            remove.addEventListener('click', function () {
              removeMember(member, remove);
            });
            controls.append(save, remove);
          }
          item.append(controls);
          ui.memberList.append(item);
        });
      }

      function renderNotebookSelection() {
        var selected = selectedMembership();
        ui.notebookEmpty.hidden = Boolean(selected);
        ui.notebookPanel.hidden = !selected;
        if (!selected) {
          ui.memberList.replaceChildren();
          ui.membersLoading.hidden = true;
          ui.membersEmpty.hidden = true;
          ui.invitePanel.hidden = true;
          ui.inviteResult.hidden = true;
          ui.inviteCode.value = '';
          resetShareLinks();
          renderShareLinks();
          return;
        }
        ui.selectedNotebookId.textContent = selected.notebookId;
        renderMembers();
        renderShareLinks();
      }

      function renderSignedIn() {
        ui.signedOut.hidden = true;
        ui.signedIn.hidden = false;
        ui.signedInUsername.textContent = state.user ? state.user.username : '';
        ui.sessionToken.value = state.token;
        renderNotebooks();
        renderNotebookSelection();
        renderInvite();
      }

      async function loadMembers() {
        var notebookId = state.selectedId;
        if (!notebookId) return;
        var request = ++state.membersRequest;
        state.loadingMembers = true;
        renderMembers();
        try {
          var data = await api('/api/notebooks/' + encodeURIComponent(notebookId) + '/members');
          if (request !== state.membersRequest || state.selectedId !== notebookId) return;
          state.members = Array.isArray(data.members) ? data.members : [];
          state.loadingMembers = false;
          renderMembers();
        } catch (error) {
          if (request !== state.membersRequest) return;
          state.loadingMembers = false;
          state.members = [];
          renderMembers();
          handleRequestError(error);
        }
      }

      async function loadShareLinks() {
        var notebookId = state.selectedId;
        var selected = selectedMembership();
        if (!notebookId || !selected || selected.role !== 'owner') {
          state.shareLinks = [];
          state.shareLinksLoading = false;
          renderShareLinks();
          return false;
        }
        var request = ++state.shareLinksRequest;
        state.shareLinksLoading = true;
        renderShareLinks();
        try {
          var data = await api('/api/notebooks/' + encodeURIComponent(notebookId) + '/share-links');
          if (request !== state.shareLinksRequest || state.selectedId !== notebookId) return false;
          state.shareLinks = Array.isArray(data.links) ? data.links : [];
          state.shareLinksLoading = false;
          renderShareLinks();
          return true;
        } catch (error) {
          if (request !== state.shareLinksRequest) return false;
          state.shareLinksLoading = false;
          state.shareLinks = [];
          renderShareLinks();
          handleRequestError(error);
          return false;
        }
      }

      async function refreshMe() {
        var data = await api('/api/me');
        state.user = data.user;
        state.memberships = Array.isArray(data.memberships) ? data.memberships : [];
        var stillSelected = Boolean(state.selectedId) && state.memberships.some(function (membership) {
          return membership.notebookId === state.selectedId;
        });
        if (!stillSelected) {
          var next = state.memberships.length > 0 ? state.memberships[0].notebookId : null;
          if (next !== state.selectedId) {
            state.members = [];
            state.invite = null;
            state.membersRequest += 1;
            resetShareLinks();
          }
          state.selectedId = next;
        }
        renderSignedIn();
        if (state.selectedId) await Promise.all([loadMembers(), loadShareLinks()]);
      }

      async function copyField(input, successMessage) {
        input.focus();
        input.select();
        var copied = false;
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(input.value);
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
        setError('');
        if (copied) setStatus(successMessage);
        else setError('Copy failed. The value is selected so you can copy it manually.');
      }

      async function changeMemberRole(member, select, button) {
        await run(button, async function () {
          var notebookId = state.selectedId;
          if (!notebookId) return;
          var role = select.value;
          await api('/api/notebooks/' + encodeURIComponent(notebookId) + '/members/' + encodeURIComponent(member.userId), {
            method: 'PATCH',
            body: { role: role }
          });
          await refreshMe();
          setStatus('Saved ' + member.username + ' as ' + role + '.');
        });
      }

      async function removeMember(member, button) {
        await run(button, async function () {
          var notebookId = state.selectedId;
          if (!notebookId) return;
          await api('/api/notebooks/' + encodeURIComponent(notebookId) + '/members/' + encodeURIComponent(member.userId), {
            method: 'DELETE'
          });
          await refreshMe();
          setStatus('Removed ' + member.username + ' from ' + notebookId + '.');
        });
      }

      async function createShareLink() {
        await run(ui.shareLinkCreate, async function () {
          var notebookId = state.selectedId;
          if (!notebookId) return;
          var expiresInDays = ui.shareLinkExpires.value === 'never' ? null : Number(ui.shareLinkExpires.value);
          var created = await api('/api/notebooks/' + encodeURIComponent(notebookId) + '/share-links', {
            method: 'POST',
            body: { role: ui.shareLinkRole.value, expiresInDays: expiresInDays }
          });
          if (state.selectedId !== notebookId) return;
          state.shareLinkResult = {
            id: created.id,
            role: created.role,
            expiresAt: created.expiresAt,
            url: new URL(created.url, window.location.origin).href
          };
          renderShareLinks();
          var refreshed = await loadShareLinks();
          if (refreshed && state.selectedId === notebookId) {
            setStatus('Share link created for role ' + created.role + '. Copy it now; the token is shown only once.');
          }
        });
      }

      async function revokeShareLink(link, button) {
        await run(button, async function () {
          var notebookId = state.selectedId;
          if (!notebookId) return;
          await api('/api/notebooks/' + encodeURIComponent(notebookId) + '/share-links/' + encodeURIComponent(link.id), {
            method: 'DELETE'
          });
          if (state.selectedId !== notebookId) return;
          if (state.shareLinkResult && state.shareLinkResult.id === link.id) state.shareLinkResult = null;
          var refreshed = await loadShareLinks();
          if (refreshed && state.selectedId === notebookId) {
            setStatus('Revoked the ' + link.role + ' share link.');
          }
        });
      }

      ui.registerForm.addEventListener('submit', function (event) {
        event.preventDefault();
        run(ui.registerSubmit, async function () {
          var result = await api('/api/register', {
            method: 'POST',
            auth: false,
            body: { username: ui.registerUsername.value.trim(), password: ui.registerPassword.value }
          });
          state.token = result.token;
          storeToken(result.token);
          state.user = result.user;
          state.memberships = [];
          state.selectedId = null;
          state.members = [];
          state.invite = null;
          resetShareLinks();
          ui.registerPassword.value = '';
          ui.loginPassword.value = '';
          await refreshMe();
          setStatus('Account created. You are signed in as ' + result.user.username + '.');
        });
      });

      ui.loginForm.addEventListener('submit', function (event) {
        event.preventDefault();
        run(ui.loginSubmit, async function () {
          var result = await api('/api/login', {
            method: 'POST',
            auth: false,
            body: { username: ui.loginUsername.value.trim(), password: ui.loginPassword.value }
          });
          state.token = result.token;
          storeToken(result.token);
          state.user = result.user;
          state.memberships = [];
          state.selectedId = null;
          state.members = [];
          state.invite = null;
          resetShareLinks();
          ui.registerPassword.value = '';
          ui.loginPassword.value = '';
          await refreshMe();
          setStatus('Signed in as ' + result.user.username + '.');
        });
      });

      ui.logout.addEventListener('click', function () {
        run(ui.logout, async function () {
          try {
            await api('/api/logout', { method: 'POST' });
          } catch (error) {
            if (!error || error.status !== 401) throw error;
          }
          clearSession();
          renderSignedOut();
          setStatus('Signed out. The session token was removed from this browser and revoked on the server.');
        });
      });

      ui.claimForm.addEventListener('submit', function (event) {
        event.preventDefault();
        run(ui.claimSubmit, async function () {
          var notebookId = ui.claimNotebookId.value.trim();
          var membership = await api('/api/notebooks/' + encodeURIComponent(notebookId) + '/claim', { method: 'POST' });
          state.selectedId = membership.notebookId;
          state.members = [];
          state.invite = null;
          resetShareLinks();
          ui.claimNotebookId.value = '';
          await refreshMe();
          setStatus('Notebook ' + membership.notebookId + ' is now owned by you.');
        });
      });

      ui.acceptForm.addEventListener('submit', function (event) {
        event.preventDefault();
        run(ui.acceptSubmit, async function () {
          var code = ui.acceptCode.value.trim();
          var membership = await api('/api/invitations/' + encodeURIComponent(code) + '/accept', { method: 'POST' });
          state.selectedId = membership.notebookId;
          state.members = [];
          state.invite = null;
          resetShareLinks();
          ui.acceptCode.value = '';
          await refreshMe();
          setStatus('Invitation accepted. Your role in ' + membership.notebookId + ' is ' + membership.role + '.');
        });
      });

      ui.inviteForm.addEventListener('submit', function (event) {
        event.preventDefault();
        run(ui.inviteSubmit, async function () {
          var notebookId = state.selectedId;
          if (!notebookId) return;
          var invitation = await api('/api/notebooks/' + encodeURIComponent(notebookId) + '/invitations', {
            method: 'POST',
            body: { role: ui.inviteRole.value }
          });
          if (state.selectedId !== notebookId) return;
          state.invite = invitation;
          renderInvite();
          setStatus('Invitation created for role ' + invitation.role + '. Copy the code and share it with the person you invited.');
        });
      });

      ui.copyToken.addEventListener('click', function () {
        copyField(ui.sessionToken, 'Session token copied.');
      });
      ui.inviteCopy.addEventListener('click', function () {
        copyField(ui.inviteCode, 'Invitation code copied.');
      });
      ui.shareLinkCopy.addEventListener('click', function () {
        copyField(ui.shareLinkUrl, 'Share link copied.');
      });
      ui.shareLinkForm.addEventListener('submit', function (event) {
        event.preventDefault();
        createShareLink();
      });

      async function boot() {
        state.token = readStoredToken();
        if (!state.token) {
          renderSignedOut();
          return;
        }
        setStatus('Restoring your session...');
        try {
          await refreshMe();
          setStatus('');
        } catch (error) {
          if (error && error.status === 401) {
            clearSession();
            renderSignedOut();
            setError('Your session has expired or is no longer valid. Sign in again.');
          } else {
            renderSignedOut();
            setError(error && error.message ? error.message : 'Could not load your account.');
          }
        }
      }

      boot();
    })();
  </script>
</body>
</html>
`;
