const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  normalizeEnvId,
  loadMcpProfiles,
  resolveProfile,
  summarizeStatus,
  buildMcpProfilesFromLocalSettings,
  writeMcpProfilesFile,
} = require('./mcp-config.cjs');

test('normalizeEnvId maps aliases and hard-blocks Production', () => {
  assert.equal(normalizeEnvId('dev2'), 'dev2');
  assert.equal(normalizeEnvId('Staging'), 'stage');
  assert.equal(normalizeEnvId('cbodev2.com'), 'dev2');
  assert.equal(normalizeEnvId('triage'), 'triage');
  assert.throws(() => normalizeEnvId('prod'), /Production environment is blocked/i);
  assert.throws(() => normalizeEnvId('production'), /Production environment is blocked/i);
  assert.throws(() => normalizeEnvId('cbo.io'), /Unknown environment/i);
});

test('loadMcpProfiles skips prod profiles, merges env vars, and masks secrets in summarizeStatus', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mkevent-mcp-cfg-'));
  const cfgPath = path.join(dir, 'mcp-profiles.json');
  try {
    fs.writeFileSync(cfgPath, JSON.stringify({
      adminEmail: 'qa-admin@example.com',
      adminPassword: 'super-secret-password',
      defaultProfileId: 'dev2::2716',
      profiles: {
        prodLeak: { env: 'prod', organizationId: '999', orgToken: 'prod-secret-token' },
        dev2: { env: 'dev2', organizationId: '2716', orgToken: 'dev2-secret-token', label: 'QA Sandbox' },
        stage: { env: 'stage', organizationId: '2159', orgToken: 'stage-secret-token', label: 'Stage Org' },
      },
    }), 'utf8');

    const loaded = loadMcpProfiles({
      configPath: cfgPath,
      env: { MKEVENT_ENV: 'triage', MKEVENT_ORG_ID: '2518', MKEVENT_ORG_TOKEN: 'triage-secret-token' },
    });

    assert.equal(Object.keys(loaded.profiles).length, 3, 'prod profile must be ignored');
    assert.equal(loaded.profiles['prod::999'], undefined);

    const pDev2 = resolveProfile(loaded, { env: 'dev2' });
    assert.equal(pDev2.organizationId, '2716');
    assert.equal(pDev2.orgToken, 'dev2-secret-token');
    assert.equal(pDev2.adminEmail, 'qa-admin@example.com');

    const pTriage = resolveProfile(loaded, { env: 'triage' });
    assert.equal(pTriage.organizationId, '2518');
    assert.equal(pTriage.adminPassword, 'super-secret-password');

    const summary = summarizeStatus(loaded);
    const serialized = JSON.stringify(summary);
    assert.equal(summary.productionBlocked, true);
    assert.equal(serialized.includes('dev2-secret-token'), false);
    assert.equal(serialized.includes('stage-secret-token'), false);
    assert.equal(serialized.includes('triage-secret-token'), false);
    assert.equal(serialized.includes('super-secret-password'), false);
    assert.equal(summary.profiles.find((p) => p.id === 'dev2::2716').hasOrgToken, true);
    assert.equal(summary.profiles.find((p) => p.id === 'dev2::2716').hasAdminCreds, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildMcpProfilesFromLocalSettings exports only non-prod profiles and round-trips cleanly to disk', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mkevent-mcp-export-'));
  const target = path.join(dir, 'mcp-profiles.json');
  try {
    const exported = buildMcpProfilesFromLocalSettings({
      version: 2,
      globals: { adminEmail: 'bradley', adminPassword: 'hidden-password' },
      profiles: {
        'prod::1': { env: 'prod', organizationId: '1', orgToken: 'prod-secret', label: 'Prod' },
        'dev2::2716': { env: 'dev2', organizationId: '2716', orgToken: 'dev2-secret', label: 'Dev2 Main' },
        'stage::2159': { env: 'stage', organizationId: '2159', orgToken: 'stage-secret', label: 'Stage' },
      },
      selectedProfileByEnv: { dev2: 'dev2::2716', stage: 'stage::2159' },
    });

    assert.equal(exported.defaultProfileId, 'dev2::2716');
    assert.equal(Object.keys(exported.profiles).length, 2);
    assert.equal(exported.profiles['prod::1'], undefined);

    const maskedSummary = writeMcpProfilesFile(target, exported);
    const maskedStr = JSON.stringify(maskedSummary);
    assert.equal(maskedSummary.configExists, true);
    assert.equal(maskedSummary.profiles.length, 2);
    assert.equal(maskedStr.includes('hidden-password'), false);
    assert.equal(maskedStr.includes('dev2-secret'), false);
    assert.equal(maskedStr.includes('prod-secret'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
