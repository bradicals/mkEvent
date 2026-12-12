// src/mcp/setup-server.cjs
// Ephemeral one-time localhost setup wizard for the mkEvent Claude Plugin.
// Opens in the user's browser so ClickBid non-prod org tokens and admin
// credentials go directly Browser -> 127.0.0.1 -> ~/.config/mkevent/mcp-profiles.json
// and NEVER pass through Claude chat history or Anthropic's API.
'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const MODEL = require('../../event-model.js');
const {
  defaultConfigPath,
  normalizeEnvId,
  loadMcpProfiles,
  writeMcpProfilesFile,
  summarizeStatus,
} = require('./mcp-config.cjs');

const KEEP_SENTINEL = '__KEEP_EXISTING_SECRET__';

function openUrlInBrowser(url, { platform = process.platform, spawnImpl = spawn } = {}) {
  try {
    if (platform === 'win32') {
      const child = spawnImpl('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref?.();
      return true;
    }
    const cmd = platform === 'darwin' ? 'open' : 'xdg-open';
    const child = spawnImpl(cmd, [url], { detached: true, stdio: 'ignore' });
    child.unref?.();
    return true;
  } catch (_) {
    return false;
  }
}

function escapeHtmlJson(obj) {
  return JSON.stringify(obj).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

function renderSetupHtml({ nonce, initialState, environments }) {
  const bootstrapJson = escapeHtmlJson({ nonce, initialState, environments, keepSentinel: KEEP_SENTINEL });
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>mkEvent Plugin Setup</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f8fb; --card: #ffffff; --border: #dbe3ee; --text: #152538;
      --muted: #5a6d82; --input: #ffffff; --accent: #6aa820; --accent-fg: #ffffff;
      --ok-bg: #edf7e1; --ok-fg: #2f6b12; --err-bg: #fdecec; --err-fg: #9c1f1f;
      --chip: #eef3f9;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0c2137; --card: #122c47; --border: #234365; --text: #eef4fa;
        --muted: #9bb1c8; --input: #0b1c2e; --accent: #84cc16; --accent-fg: #0b1c2e;
        --ok-bg: #173322; --ok-fg: #86efac; --err-bg: #3b1820; --err-fg: #fca5a5;
        --chip: #183656;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif;
      background: var(--bg); color: var(--text); padding: 28px 16px 48px;
    }
    .wrap { max-width: 760px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
    .card {
      background: var(--card); border: 1px solid var(--border); border-radius: 14px;
      padding: 18px 20px; display: flex; flex-direction: column; gap: 12px;
    }
    h1 { margin: 0; font-size: 20px; }
    h2 { margin: 0; font-size: 15px; }
    p, small { margin: 0; color: var(--muted); line-height: 1.45; font-size: 13px; }
    .shield {
      background: var(--ok-bg); color: var(--ok-fg); border-radius: 10px; padding: 10px 12px;
      font-size: 12.5px; line-height: 1.45;
    }
    .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
    .field { display: flex; flex-direction: column; gap: 4px; }
    .field.full { grid-column: 1 / -1; }
    label { font-size: 12px; font-weight: 600; color: var(--muted); }
    input, select {
      height: 36px; padding: 0 10px; border-radius: 8px; border: 1px solid var(--border);
      background: var(--input); color: var(--text); font-size: 13px;
    }
    .profile-row {
      border: 1px solid var(--border); border-radius: 10px; padding: 12px;
      display: flex; flex-direction: column; gap: 10px; background: var(--chip);
    }
    .row-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .row-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    button {
      height: 34px; padding: 0 12px; border-radius: 8px; border: 1px solid var(--border);
      background: var(--card); color: var(--text); font-size: 13px; font-weight: 600; cursor: pointer;
    }
    button.primary { background: var(--accent); color: var(--accent-fg); border-color: transparent; height: 38px; padding: 0 18px; }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    .status { font-size: 12.5px; padding: 8px 10px; border-radius: 8px; display: none; }
    .status.ok { display: block; background: var(--ok-bg); color: var(--ok-fg); }
    .status.err { display: block; background: var(--err-bg); color: var(--err-fg); }
    .foot { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
    details summary { cursor: pointer; font-size: 12.5px; font-weight: 600; color: var(--muted); }
    details ol { margin: 8px 0 0 18px; padding: 0; font-size: 12.5px; color: var(--muted); line-height: 1.5; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <h1>mkEvent Claude Plugin Setup</h1>
      <p>Configure your non-prod ClickBid organizations once. Your credentials save locally to <code>~/.config/mkevent/mcp-profiles.json</code> and <strong>never enter Claude chat history</strong>.</p>
      <div class="shield">
        <strong>Non-prod only:</strong> Production (<code>cbo.io</code>) is hard-blocked. Leave an existing token or password blank to keep the currently saved value.
      </div>
      <details>
        <summary>Where do I find my Org API Token?</summary>
        <ol>
          <li>Open your non-prod ClickBid organization (e.g. Dev2 or Staging).</li>
          <li>Go to <strong>Admin → Organization Settings</strong> and ensure <strong>Max # of Active Events</strong> has headroom.</li>
          <li>Go to <strong>API Settings → Create Token → For: Organization</strong> and copy the token below.</li>
        </ol>
      </details>
    </div>

    <div class="card">
      <div class="row-head">
        <h2>1. Non-Prod Organization Profiles</h2>
        <button type="button" id="addProfileBtn">+ Add organization</button>
      </div>
      <div id="profilesList" style="display:flex;flex-direction:column;gap:10px;"></div>
    </div>

    <div class="card">
      <h2>2. ClickBid Non-Prod Admin Login (Optional — enables Create, Settings Patch &amp; Ticket Pages)</h2>
      <div class="grid">
        <div class="field">
          <label for="adminEmail">Admin Username / Email</label>
          <input id="adminEmail" type="text" autocomplete="username" placeholder="e.g. bradley" />
        </div>
        <div class="field">
          <label for="adminPassword">Admin Password</label>
          <input id="adminPassword" type="password" autocomplete="current-password" placeholder="Enter password" />
        </div>
      </div>
    </div>

    <div class="card">
      <div id="globalStatus" class="status"></div>
      <div class="foot">
        <small id="savedNote">Closes automatically once saved so Claude can continue.</small>
        <button type="button" class="primary" id="saveBtn">Save &amp; Connect</button>
      </div>
    </div>
  </div>

  <script>
    const BOOT = ${bootstrapJson};
    const listEl = document.getElementById('profilesList');
    const adminEmailEl = document.getElementById('adminEmail');
    const adminPasswordEl = document.getElementById('adminPassword');
    const statusEl = document.getElementById('globalStatus');
    const saveBtn = document.getElementById('saveBtn');

    let rows = (BOOT.initialState.profiles && BOOT.initialState.profiles.length)
      ? BOOT.initialState.profiles.map((p) => ({
          env: p.env || 'dev2',
          organizationId: p.organizationId || '',
          label: p.label || '',
          orgToken: '',
          hasSavedToken: Boolean(p.hasOrgToken),
          isDefault: p.id === BOOT.initialState.defaultProfileId,
          testMsg: '',
          testOk: null,
        }))
      : [{ env: 'dev2', organizationId: '', label: 'Dev2 QA', orgToken: '', hasSavedToken: false, isDefault: true, testMsg: '', testOk: null }];

    adminEmailEl.value = BOOT.initialState.adminEmail || '';
    if (BOOT.initialState.hasAdminPassword) {
      adminPasswordEl.placeholder = 'Saved — leave blank to keep current password';
    }

    function setGlobal(kind, msg) {
      statusEl.className = 'status ' + kind;
      statusEl.textContent = msg;
    }

    function render() {
      listEl.innerHTML = '';
      rows.forEach((row, idx) => {
        const div = document.createElement('div');
        div.className = 'profile-row';
        const envOpts = BOOT.environments.map((e) =>
          '<option value="' + e.id + '"' + (e.id === row.env ? ' selected' : '') + '>' + e.label + ' (' + e.id + ')</option>'
        ).join('');
        div.innerHTML =
          '<div class="row-head">' +
            '<label style="display:flex;align-items:center;gap:6px;cursor:pointer;color:var(--text);">' +
              '<input type="radio" name="defaultProfile" ' + (row.isDefault ? 'checked' : '') + ' style="height:auto;" /> Default profile' +
            '</label>' +
            '<div class="row-actions">' +
              '<button type="button" data-act="test">Test Connection</button>' +
              (rows.length > 1 ? '<button type="button" data-act="remove">Remove</button>' : '') +
            '</div>' +
          '</div>' +
          '<div class="grid">' +
            '<div class="field"><label>Environment</label><select data-f="env">' + envOpts + '</select></div>' +
            '<div class="field"><label>Organization ID</label><input data-f="organizationId" type="text" placeholder="e.g. 2716" value="' + (row.organizationId || '').replace(/"/g, '&quot;') + '" /></div>' +
            '<div class="field"><label>Friendly Label</label><input data-f="label" type="text" placeholder="e.g. Dev2 QA" value="' + (row.label || '').replace(/"/g, '&quot;') + '" /></div>' +
            '<div class="field"><label>Org API Token</label><input data-f="orgToken" type="password" placeholder="' + (row.hasSavedToken ? 'Saved — leave blank to keep token' : 'Paste API v4 Org Token') + '" value="' + (row.orgToken || '').replace(/"/g, '&quot;') + '" /></div>' +
          '</div>' +
          (row.testMsg ? '<div class="status ' + (row.testOk ? 'ok' : 'err') + '" style="display:block;">' + row.testMsg + '</div>' : '');

        div.querySelector('input[type="radio"]').addEventListener('change', () => {
          rows.forEach((r, i) => { r.isDefault = i === idx; });
          render();
        });
        div.querySelectorAll('[data-f]').forEach((el) => {
          el.addEventListener('input', () => { row[el.dataset.f] = el.value; });
          el.addEventListener('change', () => { row[el.dataset.f] = el.value; });
        });
        div.querySelector('[data-act="test"]').addEventListener('click', async () => {
          row.testMsg = 'Testing connection…';
          row.testOk = true;
          render();
          try {
            const resp = await fetch('/api/test', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Setup-Nonce': BOOT.nonce },
              body: JSON.stringify({
                env: row.env,
                organizationId: row.organizationId.trim(),
                orgToken: row.orgToken.trim() || (row.hasSavedToken ? BOOT.keepSentinel : ''),
              }),
            });
            const data = await resp.json();
            row.testOk = Boolean(data.ok);
            row.testMsg = data.message || (data.ok ? 'Connected!' : 'Connection failed.');
          } catch (err) {
            row.testOk = false;
            row.testMsg = err.message || 'Request failed.';
          }
          render();
        });
        const rm = div.querySelector('[data-act="remove"]');
        if (rm) {
          rm.addEventListener('click', () => {
            rows.splice(idx, 1);
            if (!rows.some((r) => r.isDefault) && rows[0]) rows[0].isDefault = true;
            render();
          });
        }
        listEl.appendChild(div);
      });
    }

    document.getElementById('addProfileBtn').addEventListener('click', () => {
      rows.push({ env: 'stage', organizationId: '', label: '', orgToken: '', hasSavedToken: false, isDefault: rows.length === 0, testMsg: '', testOk: null });
      render();
    });

    saveBtn.addEventListener('click', async () => {
      saveBtn.disabled = true;
      setGlobal('ok', 'Saving…');
      try {
        const cleanProfiles = rows
          .filter((r) => r.organizationId.trim())
          .map((r) => ({
            env: r.env,
            organizationId: r.organizationId.trim(),
            label: r.label.trim() || (r.env + '::' + r.organizationId.trim()),
            orgToken: r.orgToken.trim() || (r.hasSavedToken ? BOOT.keepSentinel : ''),
            isDefault: r.isDefault,
          }));
        if (!cleanProfiles.length) {
          setGlobal('err', 'Add at least one non-prod Organization ID.');
          saveBtn.disabled = false;
          return;
        }
        const resp = await fetch('/api/save', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Setup-Nonce': BOOT.nonce },
          body: JSON.stringify({
            adminEmail: adminEmailEl.value.trim(),
            adminPassword: adminPasswordEl.value || (BOOT.initialState.hasAdminPassword ? BOOT.keepSentinel : ''),
            profiles: cleanProfiles,
          }),
        });
        const data = await resp.json();
        if (!resp.ok || !data.ok) {
          setGlobal('err', data.error || 'Could not save profiles.');
          saveBtn.disabled = false;
          return;
        }
        setGlobal('ok', 'Saved! You can close this tab and return to Claude.');
        document.getElementById('savedNote').textContent = 'Setup complete — server closed cleanly.';
      } catch (err) {
        setGlobal('err', err.message || 'Save failed.');
        saveBtn.disabled = false;
      }
    });

    render();
  </script>
</body>
</html>`;
}

function readJsonBody(req, limitBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (_) {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

async function testOrgConnection({ env, organizationId, orgToken, fetchImpl = fetch }) {
  const safeEnv = normalizeEnvId(env);
  const orgId = String(organizationId || '').trim();
  const token = String(orgToken || '').trim();
  if (!orgId || !token) {
    return { ok: false, message: 'Organization ID and Org API Token are required.' };
  }
  const apiBase = MODEL.apiBaseUrlFrom(MODEL.ENVIRONMENTS[safeEnv].baseUrl);
  const url = `${apiBase}/organizations/${encodeURIComponent(orgId)}/events?per_page=1`;
  const resp = await fetchImpl(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    redirect: 'follow',
    signal: AbortSignal.timeout(15000),
  });
  if (resp.status >= 200 && resp.status < 300) {
    const json = await resp.json().catch(() => ({}));
    const first = Array.isArray(json?.data) ? json.data[0] : null;
    const orgName = String(first?.organization_name || '').trim();
    return { ok: true, message: orgName ? `Connected to ${orgName} (Org ${orgId})!` : `Connected to ${safeEnv} Org ${orgId}!` };
  }
  return { ok: false, message: `ClickBid returned HTTP ${resp.status}. Check Org ID and token.` };
}

function startSetupWizard({
  configPath = defaultConfigPath(),
  timeoutMs = 5 * 60 * 1000,
  openBrowser = true,
  openUrl = openUrlInBrowser,
  fetchImpl = fetch,
} = {}) {
  const nonce = crypto.randomBytes(24).toString('hex');
  const existing = loadMcpProfiles({ configPath, env: {} });
  const existingAdminEmail = Object.values(existing.profiles).find((p) => p.adminEmail)?.adminEmail || '';
  const existingAdminPassword = Object.values(existing.profiles).find((p) => p.adminPassword)?.adminPassword || '';

  const initialState = {
    defaultProfileId: existing.defaultProfileId || '',
    adminEmail: existingAdminEmail,
    hasAdminPassword: Boolean(existingAdminPassword),
    profiles: Object.values(existing.profiles).map((p) => ({
      id: p.id,
      env: p.env,
      organizationId: p.organizationId,
      label: p.label,
      hasOrgToken: Boolean(p.orgToken),
    })),
  };

  const environments = Object.entries(MODEL.ENVIRONMENTS).map(([id, def]) => ({
    id,
    label: def.label,
    baseUrl: def.baseUrl,
  }));

  let resolveDone;
  let rejectDone;
  const donePromise = new Promise((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  let closed = false;
  let timer = null;
  let server = null;

  const closeServerQuietly = () => {
    if (closed) return;
    closed = true;
    if (timer) { clearTimeout(timer); timer = null; }
    if (server) {
      try { server.close(); } catch (_) {}
      try { server.closeAllConnections?.(); } catch (_) {}
    }
  };

  server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const sendJson = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };

    if (req.method === 'GET' && parsedUrl.pathname === '/setup') {
      if (parsedUrl.searchParams.get('nonce') !== nonce) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Invalid or expired setup link.');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(renderSetupHtml({ nonce, initialState, environments }));
      return;
    }

    if (req.method === 'POST' && parsedUrl.pathname === '/api/test') {
      if (req.headers['x-setup-nonce'] !== nonce) return sendJson(403, { ok: false, message: 'Invalid nonce' });
      try {
        const body = await readJsonBody(req);
        const safeEnv = normalizeEnvId(body.env);
        const orgId = String(body.organizationId || '').trim();
        const saved = existing.profiles[`${safeEnv}::${orgId}`];
        const token = body.orgToken === KEEP_SENTINEL ? (saved?.orgToken || '') : String(body.orgToken || '').trim();
        const result = await testOrgConnection({ env: safeEnv, organizationId: orgId, orgToken: token, fetchImpl });
        return sendJson(200, result);
      } catch (err) {
        return sendJson(400, { ok: false, message: err?.message || 'Test failed' });
      }
    }

    if (req.method === 'POST' && parsedUrl.pathname === '/api/save') {
      if (req.headers['x-setup-nonce'] !== nonce) return sendJson(403, { ok: false, error: 'Invalid nonce' });
      try {
        const body = await readJsonBody(req);
        const rawProfiles = Array.isArray(body.profiles) ? body.profiles : [];
        const profiles = {};
        let defaultProfileId = '';

        for (const entry of rawProfiles) {
          const safeEnv = normalizeEnvId(entry?.env);
          const orgId = String(entry?.organizationId || '').trim();
          if (!orgId) continue;
          const id = `${safeEnv}::${orgId}`;
          const prev = existing.profiles[id];
          const rawTok = String(entry?.orgToken || '').trim();
          const orgToken = rawTok === KEEP_SENTINEL ? (prev?.orgToken || '') : rawTok;
          profiles[id] = {
            env: safeEnv,
            organizationId: orgId,
            orgToken,
            label: String(entry?.label || prev?.label || id).trim(),
          };
          if (entry?.isDefault) defaultProfileId = id;
        }

        if (!Object.keys(profiles).length) {
          return sendJson(400, { ok: false, error: 'At least one non-prod organization profile is required.' });
        }
        if (!defaultProfileId || !profiles[defaultProfileId]) {
          defaultProfileId = Object.keys(profiles)[0];
        }

        const adminEmail = String(body.adminEmail || '').trim();
        const rawPass = String(body.adminPassword || '');
        const adminPassword = rawPass === KEEP_SENTINEL ? existingAdminPassword : rawPass;

        const maskedSummary = writeMcpProfilesFile(configPath, {
          defaultProfileId,
          adminEmail,
          adminPassword,
          profiles,
        });

        sendJson(200, { ok: true, summary: maskedSummary });
        setTimeout(() => {
          closeServerQuietly();
          resolveDone({ ok: true, saved: true, summary: maskedSummary });
        }, 50);
        return;
      } catch (err) {
        return sendJson(400, { ok: false, error: err?.message || 'Save failed' });
      }
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const url = `http://127.0.0.1:${port}/setup?nonce=${nonce}`;

      timer = setTimeout(() => {
        closeServerQuietly();
        resolveDone({
          ok: false,
          saved: false,
          timedOut: true,
          summary: summarizeStatus(loadMcpProfiles({ configPath, env: {} })),
        });
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      const browserOpened = openBrowser ? openUrl(url) : false;
      resolve({
        url,
        nonce,
        port,
        browserOpened,
        done: donePromise,
        close: () => {
          closeServerQuietly();
          rejectDone?.(new Error('Setup wizard cancelled'));
        },
      });
    });
  });
}

module.exports = {
  KEEP_SENTINEL,
  openUrlInBrowser,
  testOrgConnection,
  startSetupWizard,
};
