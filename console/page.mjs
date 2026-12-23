function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function previewBanner(preview) {
  return preview ? '<p class="preview-banner" role="status">Local preview · Sample data</p>' : ''
}

function metaChannelCard(platform, title, description, icon) {
  return `<article class="card channel-card meta-channel-card" data-meta-platform="${platform}" aria-labelledby="${platform}-title">
    <div class="card-heading">
      <div class="channel-name">
        <span class="channel-icon channel-icon-${platform}" aria-hidden="true">${icon}</span>
        <div><h3 id="${platform}-title">${title}</h3><p>${description}</p></div>
      </div>
      <span class="status-badge status-neutral" data-meta-status>Loading</span>
    </div>
    <dl class="channel-facts">
      <div><dt>Account</dt><dd data-meta-account-name>—</dd></div>
      <div><dt>Account ID</dt><dd class="mono" data-meta-account-id>—</dd></div>
      <div><dt>Automatic replies</dt><dd data-meta-reply-state>—</dd></div>
    </dl>
    <p class="supporting-text meta-status-note" data-meta-status-note>Checking connection status…</p>
    <div class="channel-action-row meta-actions">
      <button class="button button-secondary button-small" data-meta-config-toggle type="button">Configure app</button>
      <button class="button button-primary button-small" data-meta-connect type="button" disabled>Authorize ${title}</button>
      <button class="button button-secondary button-small" data-meta-replies type="button" hidden>Enable</button>
      <button class="button button-danger button-small" data-meta-disconnect type="button" hidden>Disconnect</button>
    </div>
    <div class="inline-confirm" data-meta-disconnect-confirm hidden>
      <span>Disconnect this account?</span>
      <button class="button button-danger button-small" data-meta-disconnect-yes type="button">Confirm disconnect</button>
      <button class="button button-secondary button-small" data-meta-disconnect-no type="button">Cancel</button>
    </div>
    <form class="meta-config-form" data-meta-config-form hidden>
      <div class="form-grid form-grid-single">
        <label><span>App ID</span><input name="appId" inputmode="numeric" maxlength="200" autocomplete="off" spellcheck="false"></label>
        <label>
          <span>App Secret</span>
          <input name="appSecret" type="password" maxlength="4096" autocomplete="new-password" placeholder="Leave blank to keep the current secret">
          <small data-meta-secret-state>Not configured</small>
        </label>
        <label>
          <span>Verification token</span>
          <input name="verifyToken" type="password" maxlength="4096" autocomplete="new-password" placeholder="Leave blank to keep the current token">
          <small data-meta-token-state>Not configured</small>
        </label>
        <label>
          <span>OAuth callback URL</span>
          <span class="copy-field"><input name="callbackUrl" readonly><button class="button button-secondary button-small" data-copy-field="callbackUrl" type="button">Copy</button></span>
        </label>
        <label>
          <span>Webhook URL</span>
          <span class="copy-field"><input name="webhookUrl" readonly><button class="button button-secondary button-small" data-copy-field="webhookUrl" type="button">Copy</button></span>
        </label>
      </div>
      <div class="form-actions">
        <button class="button button-secondary" data-meta-config-cancel type="button">Cancel</button>
        <button class="button button-primary" type="submit">Save settings</button>
      </div>
    </form>
    <form class="asset-form" data-meta-asset-form hidden>
      <label><span>Select an authorized Facebook Page</span><select name="accountId" required></select></label>
      <button class="button button-primary button-small" type="submit">Connect Page</button>
    </form>
  </article>`
}

const instagramIcon = '<svg viewBox="0 0 24 24" focusable="false"><rect x="4" y="4" width="16" height="16" rx="5"/><circle cx="12" cy="12" r="3.5"/><circle class="icon-fill" cx="17.2" cy="6.8" r="1"/></svg>'
const facebookIcon = '<svg viewBox="0 0 24 24" focusable="false"><path class="icon-fill" d="M13.8 21v-8h2.7l.4-3h-3.1V8.1c0-.9.3-1.5 1.6-1.5H17V3.9c-.3 0-1.2-.1-2.3-.1-2.3 0-3.9 1.4-3.9 4V10H8.2v3h2.6v8h3Z"/></svg>'

function instagramPrivateCard() {
  return `<article class="card channel-card" data-instagram-private-card aria-labelledby="instagram-private-title">
    <div class="card-heading">
      <div class="channel-name">
        <span class="channel-icon channel-icon-instagram-private" aria-hidden="true">${instagramIcon}</span>
        <div><h3 id="instagram-private-title">Instagram · instagrapi</h3><p>Unofficial connection for personal accounts and groups</p></div>
      </div>
      <span class="status-badge status-neutral" data-instagram-private-status>Loading</span>
    </div>
    <dl class="channel-facts">
      <div><dt>Private account ID</dt><dd class="mono" data-instagram-private-account>—</dd></div>
      <div><dt>Automatic replies</dt><dd data-instagram-private-replies>—</dd></div>
      <div><dt>Group replies</dt><dd data-instagram-private-groups>—</dd></div>
    </dl>
    <p class="supporting-text" data-instagram-private-note>Checking the separate session…</p>
    <div class="channel-action-row private-channel-actions">
      <button class="button button-secondary button-small" data-instagram-private-config-toggle type="button">Set account ID</button>
      <button class="button button-secondary button-small" data-instagram-private-reconnect type="button" disabled>Reconnect saved session</button>
      <button class="button button-secondary button-small" data-instagram-private-replies-toggle type="button" disabled>Enable automatic replies</button>
      <button class="button button-secondary button-small" data-instagram-private-groups-toggle type="button" aria-describedby="instagram-private-groups-help" disabled>Enable groups</button>
    </div>
    <p class="supporting-text" id="instagram-private-groups-help">When enabled, new messages in eligible groups are processed. Replies limited to @mentions are currently unavailable.</p>
    <form class="private-config-form" data-instagram-private-config-form hidden>
      <label>
        <span>Expected private account ID</span>
        <input name="expectedAccountId" inputmode="numeric" pattern="[0-9]+" maxlength="64" autocomplete="off" spellcheck="false" required>
        <small>The account owner must run the login helper in the server terminal and sign in to get this numeric ID.</small>
      </label>
      <div class="form-actions">
        <button class="button button-secondary" data-instagram-private-config-cancel type="button">Cancel</button>
        <button class="button button-primary" type="submit">Save account ID</button>
      </div>
    </form>
  </article>`
}

function instagramPrivatePermissions() {
  return `<section class="card permissions-card" aria-labelledby="instagram-private-permissions-title" data-instagram-private-permissions>
    <div class="card-heading permissions-heading">
      <div><p class="eyebrow">Instagram · instagrapi</p><h2 id="instagram-private-permissions-title">Private connection permissions</h2><p class="supporting-text">Private connection IDs are managed separately from official Instagram IGSIDs.</p></div>
      <span class="status-badge status-neutral" data-instagram-private-permissions-status>Loading</span>
    </div>
    <div class="table-scroll" tabindex="0" aria-label="Instagram Private connection permissions, scroll horizontally">
      <table><thead><tr><th scope="col">User</th><th scope="col">Private user ID</th><th scope="col">Level</th><th scope="col">Owner link</th><th scope="col" class="actions-column">Edit</th></tr></thead><tbody data-instagram-private-users></tbody></table>
    </div>
    <p class="empty-state" data-instagram-private-users-empty hidden>No users have been detected yet.</p>

    <form class="inline-editor" data-instagram-private-user-form hidden>
      <div class="editor-heading"><div><p class="eyebrow">Private connection permissions</p><h3>Edit user</h3></div><button class="icon-button" data-instagram-private-user-close type="button" aria-label="Close form">×</button></div>
      <div class="form-grid">
        <label><span>Private user ID</span><input name="senderId" readonly></label>
        <label><span>Display name</span><input name="displayName" required maxlength="100" autocomplete="off"></label>
        <label><span>Access level</span><select name="level" required><option value="L2">L2</option><option value="L3">L3</option><option value="L4">L4</option><option value="L5">L5 (default)</option></select><small data-instagram-private-owner-note hidden>Users linked to an owner have a fixed access level of L1.</small></label>
        <label data-instagram-private-owner-field hidden><span>Link a WhatsApp owner</span><select name="ownerId"></select><small>Only existing verified WhatsApp owners can be selected.</small></label>
      </div>
      <div class="form-actions">
        <button class="button button-danger" data-instagram-private-user-delete type="button">Delete</button>
        <button class="button button-secondary" data-instagram-private-user-cancel type="button">Cancel</button>
        <button class="button button-secondary" data-instagram-private-owner-bind type="button" hidden>Link as L1</button>
        <button class="button button-danger" data-instagram-private-owner-unbind type="button" hidden>Unlink L1</button>
        <button class="button button-primary" data-instagram-private-user-save type="submit">Save user</button>
      </div>
    </form>

    <details class="private-groups-panel">
      <summary><span><strong>Private group levels</strong><span class="summary-hint">Only groups seen in this session are listed</span></span></summary>
      <div class="groups-content"><div data-instagram-private-groups-list></div><p class="empty-state" data-instagram-private-groups-empty hidden>No groups have been detected yet.</p></div>
    </details>
  </section>`
}

export function renderConsolePage({ csrf, preview = false } = {}) {
  const safeCsrf = escapeHtml(csrf)
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="admin-csrf" content="${safeCsrf}">
  <title>Messaging console</title>
  <link rel="stylesheet" href="/admin/assets/console.css">
  <script defer src="/admin/assets/console.js"></script>
  <script defer src="/admin/assets/instagram-private.js"></script>
</head>
<body>
  <a class="skip-link" href="#main-content">Skip to main content</a>
  <div class="app-shell">
    <header class="topbar">
      <div class="brand"><div><p class="eyebrow">WhatsApp · Instagram · Facebook</p><h1>Messaging console</h1><p>Manage connected accounts and shared permissions</p></div></div>
      <div class="topbar-actions">
        <button class="button button-secondary" id="refresh-button" type="button">Actualiser · Refresh</button>
        <button class="button button-primary" id="add-user-button" type="button">+ Add user</button>
      </div>
    </header>

    <main id="main-content">
      ${previewBanner(preview)}
      <div class="notice" id="console-notice" role="status" aria-live="polite" hidden></div>
      <details class="card groups-card" id="conversations" lang="fr" hidden>
        <summary><span><span class="eyebrow">WhatsApp · Dot</span><strong>Groupes et conversations privées</strong></span><span class="summary-hint">Gérer les accès</span></summary>
        <div class="groups-content">
          <p class="supporting-text" id="conversation-status"></p>
          <p class="supporting-text">Seule une mention directe de Dot déclenche une réponse en groupe. Les messages des autres participants servent de contexte. Le privé du propriétaire reste indépendant.</p>
          <p class="supporting-text">Un membre manque ? Demande-lui d’écrire dans le groupe puis actualise la page. Vérifie son identifiant WhatsApp avant de le sélectionner.</p>
          <div id="conversation-list"></div>
        </div>
      </details>
      <section aria-label="Messaging connections">
        <div class="channel-grid">
          <article class="card channel-card" aria-labelledby="whatsapp-title">
            <div class="card-heading">
              <div class="channel-name">
                <span class="channel-icon channel-icon-whatsapp" aria-hidden="true"><svg viewBox="0 0 24 24" focusable="false"><path d="M7.4 19.1 4 20l.9-3.3A8 8 0 1 1 7.4 19.1Z"/><path d="M8.6 7.5c.3-.3.8-.2 1 .2l.7 1.6c.1.3.1.6-.2.8l-.7.6a8.1 8.1 0 0 0 3.9 3.9l.6-.7c.2-.3.6-.3.8-.2l1.6.7c.4.2.5.7.2 1-1 1.2-2.4 1.5-3.8 1A10.6 10.6 0 0 1 7.6 11c-.5-1.3-.2-2.6 1-3.5Z"/></svg></span>
                <div><h3 id="whatsapp-title">WhatsApp</h3><p>Bridge replies</p></div>
              </div>
              <span class="status-badge" id="whatsapp-status">Loading</span>
            </div>
            <dl class="channel-facts">
              <div><dt>Account</dt><dd id="whatsapp-account-name">—</dd></div>
              <div><dt>Account ID</dt><dd class="mono" id="whatsapp-account-id">—</dd></div>
              <div><dt>Group replies</dt><dd id="whatsapp-group-status">—</dd></div>
            </dl>
            <div class="channel-action-row"><div><span class="field-label">Bridge replies</span><strong id="reply-entry-state">—</strong></div><button class="button button-secondary button-small" id="reply-toggle" type="button" disabled>Configure</button></div>
            <p class="supporting-text">Manage native Dot tasks in ChatGPT.</p>
            <details id="qr-details" hidden><summary>Show WhatsApp pairing QR code</summary><div class="qr-wrap"><img id="qr-image" alt="WhatsApp pairing QR code"></div></details>
          </article>
          ${metaChannelCard('instagram', 'Instagram', 'Professional account messages', instagramIcon)}
          ${metaChannelCard('facebook', 'Facebook', 'Page messages', facebookIcon)}
          ${instagramPrivateCard()}
        </div>
      </section>

      <section class="card permissions-card" aria-labelledby="permissions-title">
        <div class="card-heading permissions-heading">
          <div><p class="eyebrow">L1–L5</p><h2 id="permissions-title">Shared permissions</h2><p class="supporting-text" id="policy-summary">Loading</p></div>
          <span class="status-badge" id="policy-status">Loading</span>
        </div>
        <div class="table-scroll" tabindex="0" aria-label="Permissions, scroll horizontally">
          <table><thead><tr><th scope="col">User</th><th scope="col">Platform and account ID</th><th scope="col">Level</th><th scope="col">Owner link</th><th scope="col" class="actions-column">Edit</th></tr></thead><tbody id="users-body"></tbody></table>
        </div>
        <p class="empty-state" id="users-empty" hidden>No non-owner users yet.</p>

        <form class="inline-editor" id="user-form" hidden>
          <div class="editor-heading"><div><p class="eyebrow">Permissions</p><h3 id="user-form-title">Add user</h3></div><button class="icon-button" id="cancel-user-button" type="button" aria-label="Close form">×</button></div>
          <div class="form-grid">
            <label><span>Display name</span><input name="displayName" required maxlength="100" autocomplete="off"></label>
            <label><span>WhatsApp account ID</span><input name="whatsappId" required maxlength="180" autocomplete="off" spellcheck="false" aria-describedby="whatsapp-id-note"><small id="whatsapp-id-note">Enter a phone number using digits or a full WhatsApp ID. You cannot change it after saving.</small></label>
            <label><span>Instagram username (note only)</span><input name="instagramUsername" maxlength="100" autocomplete="off" spellcheck="false" aria-describedby="instagram-note"><small id="instagram-note">Integration pending. This field does not verify identity or grant permissions.</small></label>
            <label><span>Access level</span><select name="level" required><option value="L2">L2</option><option value="L3">L3</option><option value="L4">L4</option><option value="L5" selected>L5 (default)</option></select></label>
          </div>
          <div class="form-actions"><button class="button button-secondary" id="cancel-user-secondary" type="button">Cancel</button><button class="button button-primary" type="submit">Save user</button></div>
        </form>

        <form class="inline-editor" id="meta-user-form" hidden>
          <div class="editor-heading"><div><p class="eyebrow">Meta permissions</p><h3>Edit user</h3></div><button class="icon-button" id="cancel-meta-user-button" type="button" aria-label="Close form">×</button></div>
          <div class="form-grid">
            <label><span>Platform</span><input name="platformLabel" readonly></label>
            <label><span>Account ID</span><input name="accountId" readonly></label>
            <label><span>Sender ID</span><input name="senderId" readonly></label>
            <label><span>Display name</span><input name="displayName" required maxlength="100" autocomplete="off"></label>
            <label><span>Access level</span><select name="level" required><option value="L2">L2</option><option value="L3">L3</option><option value="L4">L4</option><option value="L5">L5 (default)</option></select><small id="meta-owner-level-note" hidden>Linked to an owner. Access is fixed at L1.</small></label>
            <label id="meta-owner-field" hidden><span>Link an owner</span><select name="ownerId"></select><small>Select an owner explicitly. Linking grants L1 access.</small></label>
          </div>
          <div class="form-actions" id="meta-user-actions">
            <button class="button button-danger" id="delete-meta-user-button" type="button">Delete</button>
            <button class="button button-secondary" id="cancel-meta-user-secondary" type="button">Cancel</button>
            <button class="button button-secondary" id="bind-meta-owner-button" type="button" hidden>Link as L1</button>
            <button class="button button-danger" id="unbind-meta-owner-button" type="button" hidden>Unlink L1</button>
            <button class="button button-primary" type="submit">Save user</button>
          </div>
        </form>
      </section>

      ${instagramPrivatePermissions()}

      <details class="card groups-card">
        <summary><span><span class="eyebrow">WhatsApp</span><strong>Group settings</strong></span><span class="summary-hint">View and adjust group levels</span></summary>
        <div class="groups-content"><p class="supporting-text">Group levels apply only to bridge rules. The current settings determine whether a direct mention is required.</p><div id="groups-list"></div><p class="empty-state" id="groups-empty" hidden>No groups available to configure.</p></div>
      </details>
    </main>
    <footer><form method="post" action="/admin/logout"><input id="logout-csrf" type="hidden" name="csrf" value="${safeCsrf}"><button class="button button-quiet" type="submit">Sign out</button></form></footer>
  </div>
</body>
</html>`
}

export function renderMetaCallbackPage({ platform } = {}) {
  const safePlatform = platform === 'facebook' ? 'facebook' : 'instagram'
  const platformName = safePlatform === 'facebook' ? 'Facebook' : 'Instagram'
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${platformName} authorization</title>
  <link rel="stylesheet" href="/admin/assets/console.css">
  <script defer src="/admin/assets/meta-callback.js"></script>
</head>
<body class="login-page">
  <main class="login-shell" data-meta-callback-platform="${safePlatform}">
    <section class="card login-card" aria-labelledby="callback-title">
      <span class="brand-mark brand-mark-large" aria-hidden="true">●</span>
      <p class="eyebrow">${platformName}</p>
      <h1 id="callback-title">Completing authorization</h1>
      <p id="callback-message" role="status" aria-live="polite">Please wait while we verify your account.</p>
      <a class="button button-primary button-block callback-return" id="callback-return" href="/admin" hidden>Return to the messaging console</a>
    </section>
  </main>
</body>
</html>`
}

export function renderConsoleLogin({ csrf = '', preview = false } = {}) {
  const safeCsrf = escapeHtml(csrf)
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Sign in to the messaging console</title>
  <link rel="stylesheet" href="/admin/assets/console.css">
</head>
<body class="login-page">
  <main class="login-shell">
    ${previewBanner(preview)}
    <section class="card login-card" aria-labelledby="login-title">
      <span class="brand-mark brand-mark-large" aria-hidden="true">●</span>
      <p class="eyebrow">Administration</p>
      <h1 id="login-title">Messaging console</h1>
      <p>Sign in with your admin password to manage connected accounts and permissions.</p>
      <form method="post" action="/admin/login">
        <input type="hidden" name="csrf" value="${safeCsrf}">
        <label><span>Mot de passe administrateur · Admin password</span><input name="admin_token" type="password" required autocomplete="current-password"></label>
        <button class="button button-primary button-block" type="submit">Connexion · Sign in</button>
      </form>
    </section>
  </main>
</body>
</html>`
}
