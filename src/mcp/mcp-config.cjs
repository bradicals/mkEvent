// src/mcp/mcp-config.cjs
// Non-prod-only credential & profile loader for headless mkevent-mcp.
// Never allows Production (cbo.io / prod) and never exposes raw tokens or
// passwords in status responses.
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const MODEL = require('../../event-model.js');

const BLOCKED_ENV_IDS = new Set(['prod', 'production', 'live']);
const BLOCKED_HOSTS = new Set(['cbo.io', 'www.cbo.io', 'clickbidonline.com']);

function defaultConfigPath(env = process.env) {
  if (env.MKEVENT_MCP_CONFIG && String(env.MKEVENT_MCP_CONFIG).trim()) {
    return path.resolve(String(env.MKEVENT_MCP_CONFIG).trim());
  }
  return path.join(os.homedir(), '.config', 'mkevent', 'mcp-profiles.json');
}

function defaultSessionDir(env = process.env) {
  if (env.MKEVENT_SESSION_DIR && String(env.MKEVENT_SESSION_DIR).trim()) {
    return path.resolve(String(env.MKEVENT_SESSION_DIR).trim());
  }
  return path.join(os.homedir(), '.config', 'mkevent', 'sessions');
}

function normalizeEnvId(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  if (!clean) return '';
  if (BLOCKED_ENV_IDS.has(clean)) {
    throw new Error('Production environment is blocked in mkevent-mcp. Only non-prod ClickBid environments are allowed.');
  }
  const aliases = {
    staging: 'stage',
    'cbo.bid': 'stage',
    'cbotriage.bid': 'triage',
    'cbodev.bid': 'dev',
    'cbodev2.com': 'dev2',
    'cbodev3.com': 'dev3',
    'cbodev4.com': 'dev4',
    'cboca.io': 'ca',
  };
  const mapped = aliases[clean] || clean;
  if (!MODEL.ENVIRONMENTS[mapped]) {
    const allowed = Object.keys(MODEL.ENVIRONMENTS).join(', ');
    throw new Error(`Unknown environment "${raw}". Allowed non-prod environments: ${allowed}.`);
  }
  const baseUrl = MODEL.ENVIRONMENTS[mapped].baseUrl;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (BLOCKED_HOSTS.has(host)) {
      throw new Error(`Blocked production host "${host}" in mkevent-mcp.`);
    }
  } catch (err) {
    if (err.message.includes('Blocked production')) throw err;
    throw new Error(`Invalid environment URL for "${mapped}".`);
  }
  return mapped;
}

function readConfigFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw new Error(`Failed to parse mkevent MCP config at ${filePath}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid mkevent MCP config at ${filePath}: expected JSON object.`);
  }
  return parsed;
}

function loadMcpProfiles({ configPath = null, env = process.env } = {}) {
  const filePath = configPath || defaultConfigPath(env);
  const fileData = readConfigFile(filePath);
  const profiles = {};

  const rawProfiles = fileData?.profiles && typeof fileData.profiles === 'object' ? fileData.profiles : {};
  for (const [key, entry] of Object.entries(rawProfiles)) {
    if (!entry || typeof entry !== 'object') continue;
    let envId;
    try {
      envId = normalizeEnvId(entry.env);
    } catch (_) {
      // Silently skip any prod/invalid profile so it can never be selected
      continue;
    }
    const organizationId = String(entry.organizationId || '').trim();
    const orgToken = String(entry.orgToken || '').trim();
    if (!envId || !organizationId) continue;
    const id = `${envId}::${organizationId}`;
    profiles[id] = {
      id,
      env: envId,
      baseUrl: MODEL.ENVIRONMENTS[envId].baseUrl,
      apiBaseUrl: MODEL.apiBaseUrlFrom(MODEL.ENVIRONMENTS[envId].baseUrl),
      organizationId,
      orgToken,
      label: String(entry.label || key || '').trim(),
      adminEmail: String(entry.adminEmail || fileData?.adminEmail || '').trim(),
      adminPassword: String(entry.adminPassword || fileData?.adminPassword || ''),
      source: 'file',
    };
  }

  // Env-var profile overlay (supports CI, single-env CLI overrides, or Phase 4 in-memory handoff)
  const envIdRaw = String(env.MKEVENT_ENV || '').trim();
  const envOrgId = String(env.MKEVENT_ORG_ID || '').trim();
  const envOrgToken = String(env.MKEVENT_ORG_TOKEN || '').trim();
  const envAdminEmail = String(env.MKEVENT_ADMIN_EMAIL || '').trim();
  const envAdminPassword = String(env.MKEVENT_ADMIN_PASSWORD || '');

  if (envIdRaw && envOrgId) {
    const envId = normalizeEnvId(envIdRaw);
    const id = `${envId}::${envOrgId}`;
    const existing = profiles[id] || {};
    profiles[id] = {
      id,
      env: envId,
      baseUrl: MODEL.ENVIRONMENTS[envId].baseUrl,
      apiBaseUrl: MODEL.apiBaseUrlFrom(MODEL.ENVIRONMENTS[envId].baseUrl),
      organizationId: envOrgId,
      orgToken: envOrgToken || existing.orgToken || '',
      label: String(env.MKEVENT_ORG_LABEL || existing.label || `Org ${envOrgId}`).trim(),
      adminEmail: envAdminEmail || existing.adminEmail || String(fileData?.adminEmail || '').trim(),
      adminPassword: envAdminPassword || existing.adminPassword || String(fileData?.adminPassword || ''),
      source: 'env',
    };
  }

  // Apply global env admin creds as fallback across all loaded profiles
  for (const profile of Object.values(profiles)) {
    if (!profile.adminEmail && envAdminEmail) profile.adminEmail = envAdminEmail;
    if (!profile.adminPassword && envAdminPassword) profile.adminPassword = envAdminPassword;
  }

  const defaultProfileId = String(
    env.MKEVENT_DEFAULT_PROFILE
    || (envIdRaw && envOrgId ? `${normalizeEnvId(envIdRaw)}::${envOrgId}` : '')
    || fileData?.defaultProfileId
    || Object.keys(profiles)[0]
    || '',
  ).trim();

  return {
    configPath: filePath,
    configExists: Boolean(fileData),
    defaultProfileId: profiles[defaultProfileId] ? defaultProfileId : (Object.keys(profiles)[0] || ''),
    profiles,
  };
}

function resolveProfile(loaded, { env: requestedEnv, organizationId } = {}) {
  const envId = requestedEnv ? normalizeEnvId(requestedEnv) : '';
  const orgId = String(organizationId || '').trim();

  if (envId && orgId) {
    const exact = loaded.profiles[`${envId}::${orgId}`];
    if (exact) return exact;
    throw new Error(
      `No configured mkevent profile for ${envId} org ${orgId}. Add it to ${loaded.configPath} or set MKEVENT_ENV/MKEVENT_ORG_ID/MKEVENT_ORG_TOKEN.`,
    );
  }

  if (envId) {
    const matches = Object.values(loaded.profiles).filter((p) => p.env === envId);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      const def = matches.find((p) => p.id === loaded.defaultProfileId);
      if (def) return def;
      const orgList = matches.map((m) => `${m.organizationId}${m.label ? ` (${m.label})` : ''}`).join(', ');
      throw new Error(`Multiple org profiles configured for ${envId}: ${orgList}. Pass organizationId explicitly.`);
    }
    throw new Error(
      `No configured mkevent profile for environment "${envId}". Add one to ${loaded.configPath} or set MKEVENT_ENV/MKEVENT_ORG_ID/MKEVENT_ORG_TOKEN.`,
    );
  }

  if (orgId) {
    const matches = Object.values(loaded.profiles).filter((p) => p.organizationId === orgId);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      const envList = matches.map((m) => m.env).join(', ');
      throw new Error(`Org ${orgId} exists in multiple environments (${envList}). Pass env explicitly.`);
    }
    throw new Error(`No configured mkevent profile found for org ${orgId}.`);
  }

  if (loaded.defaultProfileId && loaded.profiles[loaded.defaultProfileId]) {
    return loaded.profiles[loaded.defaultProfileId];
  }

  throw new Error(
    `No mkevent non-prod profiles configured. Create ${loaded.configPath} or set MKEVENT_ENV, MKEVENT_ORG_ID, and MKEVENT_ORG_TOKEN.`,
  );
}

function summarizeStatus(loaded) {
  return {
    configPath: loaded.configPath,
    configExists: loaded.configExists,
    defaultProfileId: loaded.defaultProfileId || null,
    allowedEnvironments: Object.keys(MODEL.ENVIRONMENTS),
    productionBlocked: true,
    profiles: Object.values(loaded.profiles).map((p) => ({
      id: p.id,
      env: p.env,
      baseUrl: p.baseUrl,
      organizationId: p.organizationId,
      label: p.label,
      hasOrgToken: Boolean(p.orgToken),
      hasAdminCreds: Boolean(p.adminEmail && p.adminPassword),
      source: p.source,
    })),
  };
}

function buildMcpProfilesFromLocalSettings(savedSettings) {
  const source = savedSettings && typeof savedSettings === 'object' ? savedSettings : {};
  const globals = source.globals && typeof source.globals === 'object' ? source.globals : {};
  const legacyApi = source.api && typeof source.api === 'object' ? source.api : {};

  const adminEmail = String(globals.adminEmail || legacyApi.adminEmail || '').trim();
  const adminPassword = String(globals.adminPassword || legacyApi.adminPassword || '');
  const profiles = {};

  const addEntry = (rawEntry, fallbackKey = '') => {
    if (!rawEntry || typeof rawEntry !== 'object') return;
    let envId;
    try {
      envId = normalizeEnvId(rawEntry.env);
    } catch (_) {
      return; // Skip prod or unrecognized environments
    }
    const organizationId = String(rawEntry.organizationId || '').trim();
    const orgToken = String(rawEntry.orgToken || '').trim();
    if (!envId || !organizationId) return;
    const id = `${envId}::${organizationId}`;
    profiles[id] = {
      env: envId,
      organizationId,
      orgToken,
      label: String(rawEntry.label || fallbackKey || `Org ${organizationId}`).trim(),
    };
  };

  if (source.profiles && typeof source.profiles === 'object') {
    for (const [key, entry] of Object.entries(source.profiles)) {
      addEntry(entry, key);
    }
  } else if (legacyApi.env && legacyApi.organizationId) {
    addEntry(legacyApi, legacyApi.profileLabel || '');
  }

  const selectedByEnv = source.selectedProfileByEnv && typeof source.selectedProfileByEnv === 'object'
    ? source.selectedProfileByEnv
    : {};
  const preferredOrder = ['dev2', 'stage', 'triage', 'dev', 'dev3', 'dev4', 'ca'];
  let defaultProfileId = '';
  for (const envKey of preferredOrder) {
    const candidate = String(selectedByEnv[envKey] || '').trim();
    if (candidate && profiles[candidate]) {
      defaultProfileId = candidate;
      break;
    }
  }
  if (!defaultProfileId) {
    defaultProfileId = Object.keys(profiles)[0] || '';
  }

  return {
    defaultProfileId,
    adminEmail,
    adminPassword,
    profiles,
  };
}

function writeMcpProfilesFile(filePath, data) {
  const targetPath = filePath || defaultConfigPath();
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp`;
  const json = `${JSON.stringify(data, null, 2)}\n`;
  fs.writeFileSync(tmpPath, json, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, targetPath);
  try { fs.chmodSync(targetPath, 0o600); } catch (_) { /* best-effort on Windows */ }
  return summarizeStatus(loadMcpProfiles({ configPath: targetPath, env: {} }));
}

module.exports = {
  defaultConfigPath,
  defaultSessionDir,
  normalizeEnvId,
  loadMcpProfiles,
  resolveProfile,
  summarizeStatus,
  buildMcpProfilesFromLocalSettings,
  writeMcpProfilesFile,
};
