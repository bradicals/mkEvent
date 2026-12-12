const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startSetupWizard, KEEP_SENTINEL } = require('./setup-server.cjs');
const { loadMcpProfiles } = require('./mcp-config.cjs');

test('startSetupWizard serves CSRF-gated HTML, tests connections, saves profiles preserving existing secrets, and shuts down cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mkevent-setup-'));
  const cfgPath = path.join(tmpDir, 'mcp-profiles.json');
  try {
    // Seed an existing saved profile so KEEP_SENTINEL preservation is tested
    fs.writeFileSync(cfgPath, JSON.stringify({
      defaultProfileId: 'dev2::2716',
      adminEmail: 'bradley',
      adminPassword: 'existing-secret-password',
      profiles: {
        'dev2::2716': { env: 'dev2', organizationId: '2716', orgToken: 'existing-dev2-token', label: 'Dev2 Main' },
      },
    }), 'utf8');

    const wiz = await startSetupWizard({
      configPath: cfgPath,
      openBrowser: false,
      timeoutMs: 10000,
      fetchImpl: async (url) => ({
        status: url.includes('/2716/') ? 200 : 401,
        json: async () => ({ data: [{ organization_name: 'Automated Studios' }] }),
      }),
    });

    // Wrong nonce rejected
    const badGet = await fetch(`http://127.0.0.1:${wiz.port}/setup?nonce=wrong`);
    assert.equal(badGet.status, 403);

    // Valid nonce serves setup HTML without leaking secrets
    const okGet = await fetch(wiz.url);
    assert.equal(okGet.status, 200);
    const html = await okGet.text();
    assert.match(html, /mkEvent Claude Plugin Setup/);
    assert.equal(html.includes('existing-dev2-token'), false, 'HTML must NEVER embed saved org token');
    assert.equal(html.includes('existing-secret-password'), false, 'HTML must NEVER embed saved admin password');

    // Test connection with KEEP_SENTINEL reuses saved token server-side
    const testRes = await fetch(`http://127.0.0.1:${wiz.port}/api/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Setup-Nonce': wiz.nonce },
      body: JSON.stringify({ env: 'dev2', organizationId: '2716', orgToken: KEEP_SENTINEL }),
    });
    const testJson = await testRes.json();
    assert.equal(testJson.ok, true);
    assert.match(testJson.message, /Automated Studios/);

    // Prod save rejected
    const prodRes = await fetch(`http://127.0.0.1:${wiz.port}/api/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Setup-Nonce': wiz.nonce },
      body: JSON.stringify({ profiles: [{ env: 'prod', organizationId: '1', orgToken: 'x' }] }),
    });
    assert.equal(prodRes.status, 400);

    // Save preserving existing dev2 token + adding stage org
    const saveRes = await fetch(`http://127.0.0.1:${wiz.port}/api/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Setup-Nonce': wiz.nonce },
      body: JSON.stringify({
        adminEmail: 'bradley',
        adminPassword: KEEP_SENTINEL,
        profiles: [
          { env: 'dev2', organizationId: '2716', orgToken: KEEP_SENTINEL, label: 'Dev2 Main', isDefault: true },
          { env: 'stage', organizationId: '2159', orgToken: 'new-stage-token', label: 'Stage QA', isDefault: false },
        ],
      }),
    });
    assert.equal(saveRes.status, 200);

    const outcome = await wiz.done;
    assert.equal(outcome.ok, true);
    assert.equal(outcome.saved, true);
    const outStr = JSON.stringify(outcome);
    assert.equal(outStr.includes('existing-dev2-token'), false, 'MCP return value must mask tokens');
    assert.equal(outStr.includes('new-stage-token'), false);
    assert.equal(outStr.includes('existing-secret-password'), false);

    // Disk actually preserved existing secrets + wrote new stage token
    const reloaded = loadMcpProfiles({ configPath: cfgPath, env: {} });
    assert.equal(reloaded.profiles['dev2::2716'].orgToken, 'existing-dev2-token');
    assert.equal(reloaded.profiles['stage::2159'].orgToken, 'new-stage-token');
    assert.equal(reloaded.profiles['stage::2159'].adminPassword, 'existing-secret-password');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
