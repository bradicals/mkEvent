#!/usr/bin/env node
// src/mcp/mkevent-mcp.cjs
// Zero-Electron, zero-new-dependency stdio MCP server exposing mkEvent's
// non-prod ClickBid engine (list, Zero-PII snapshot, create/clone with Triage
// Manifest, and patch) to Claude Code, Antigravity, Codex, and Phase 4 ACP.
//
// Usage:
//   node src/mcp/mkevent-mcp.cjs              run stdio JSON-RPC 2.0 MCP server
//   node src/mcp/mkevent-mcp.cjs --self-test  verify stdio JSON-RPC round-trips
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');

const pkg = require('../../package.json');
const MODEL = require('../../event-model.js');
const HYDRATOR = require('../../blueprint-hydrator.js');
const ENGINE = require('../../creation-engine.js');
const { startProxyServer, closeServer, redactSensitive, TRUSTED_CLICKBID_HOSTS } = require('../main/proxy-server.cjs');
const adminHttp = require('../main/admin-http.cjs');
const snapshotEngine = require('../main/snapshot-engine.cjs');
const {
  defaultSessionDir,
  loadMcpProfiles,
  resolveProfile,
  summarizeStatus,
} = require('./mcp-config.cjs');
const { startSetupWizard } = require('./setup-server.cjs');

const TOOLS = [
  {
    name: 'mkevent_status',
    description: 'Inspect configured non-prod mkEvent profiles (masked — never returns tokens or passwords) and verify Production is hard-blocked.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'mkevent_open_setup',
    description: 'Open a secure one-time localhost setup page in the user\'s browser to configure non-prod ClickBid org tokens and admin login locally without ever typing secrets into chat. Stays open up to 5 minutes and shuts down automatically once saved.',
    inputSchema: {
      type: 'object',
      properties: {
        waitForSave: { type: 'boolean', description: 'Wait inline for the user to save before returning (default false to avoid MCP client timeouts; leave false and call mkevent_status after the user says done).' },
        timeoutSeconds: { type: 'number', description: 'How long the temporary localhost setup page stays open (default 300, max 600).' },
      },
    },
  },
  {
    name: 'mkevent_list_events',
    description: 'List events in a configured non-prod ClickBid organization. Defaults to active (non-archived) events sorted newest-first.',
    inputSchema: {
      type: 'object',
      properties: {
        env: { type: 'string', description: 'Non-prod environment: stage, triage, dev, dev2, dev3, dev4, or ca. Production is blocked.' },
        organizationId: { type: 'string', description: 'Optional org ID if multiple orgs are configured for this environment.' },
        includeArchived: { type: 'boolean', description: 'Include archived events (default false).' },
        search: { type: 'string', description: 'Optional case-insensitive filter matching event name, slug, or ID.' },
        limit: { type: 'number', description: 'Max events to return (default 50, max 200).' },
      },
    },
  },
  {
    name: 'mkevent_snapshot',
    description: 'Capture a strictly read-only, Zero-PII EventBlueprint (v1) from ANY existing non-prod ClickBid event (even from a different organization when super-admin credentials are configured). Strips all customer PII, item copy, donor info, and card/Stripe secrets.',
    inputSchema: {
      type: 'object',
      properties: {
        env: { type: 'string', description: 'Non-prod environment: stage, triage, dev, dev2, dev3, dev4, or ca.' },
        organizationId: { type: 'string', description: 'Optional org ID.' },
        eventId: { type: 'string', description: 'Target ClickBid event ID to snapshot.' },
        eventSlug: { type: 'string', description: 'Optional event keyword/slug (resolved automatically if omitted).' },
        includeAdminSettings: { type: 'boolean', description: 'Also GET-scrape auction_settings.php & table seating using configured admin creds (default true).' },
      },
      required: ['eventId'],
    },
  },
  {
    name: 'mkevent_create',
    description: 'Create and seed a disposable non-prod ClickBid event from a Zero-PII EventBlueprint, an mkEvent recipe, or shorthand counts/settings. Returns a compact Triage Manifest (URLs, safeBidder, sample bidders/items, ticket URLs) ready for Playwright repro.',
    inputSchema: {
      type: 'object',
      properties: {
        env: { type: 'string', description: 'Target non-prod environment (stage, triage, dev, dev2, dev3, dev4, ca). Production is blocked.' },
        organizationId: { type: 'string', description: 'Optional target org ID.' },
        blueprintId: { type: 'string', description: 'PREFERRED for cloning: short blueprintId handle returned by mkevent_snapshot (avoids passing raw blueprint JSON).' },
        blueprint: { type: 'object', description: 'Optional raw Zero-PII EventBlueprint (v1) from mkevent_snapshot (prefer blueprintId when available).' },
        recipe: { type: 'object', description: 'Optional mkEvent recipe object to import as base config.' },
        name: { type: 'string', description: 'Event name (random realistic name generated if omitted).' },
        slug: { type: 'string', description: 'Event keyword/slug (derived from name if omitted).' },
        seed: { type: 'number', description: 'Optional deterministic seed for blueprint hydration.' },
        biddersCount: { type: 'number', description: 'Optional bulk bidder count override (when not cloning blueprint cohorts).' },
        itemsCount: { type: 'number', description: 'Optional shorthand silent item count override.' },
        ticketPreset: {
          type: 'string',
          enum: ['off', 'basic', 'full'],
          description: 'Fast shorthand for ticket pages: "basic" (1 page: General Admission + Gold Sponsor) or "full" (adds Underwriting, Chicken/Vegetarian meal selections, ticket & guest custom questions, CC/Invoice/Cash/Check). Ignored if ticketPages is also provided.',
        },
        auctionSettings: {
          type: 'object',
          description: 'Optional auction settings overrides: { maxBidding, allowBidderRegistration, enableTextToRegister, requireAddress, requireCreditCard, startingBidderNumber, adminFeePercent, allowAdminFeeOptOut, adminFeeDescription, enableCrypto, enableLink, mobileCheckout, chargeQuantityImmediately, autoAssignBidderNumber, requireBidderNumberAtCheckin, salesTaxPercent, taxCalculationId ("1"=FMV|"2"=Full|"3"=BC PST), showFmvPreview, showFmvBrowse, showFmvReceipt, customPaymentTypes: string[] }.',
        },
        ticketPages: {
          type: 'object',
          description: 'Optional ticketPages config: { enabled: true, preset: "basic"|"full"|"custom", pageCount?: 1, pages?: [{ formName: "tix", displayName: "Tickets", settings: { creditCard, sendInvoice, cash, check, allowGuestUpdates, showQrCode }, individualTickets: [{ name, price, fairMarketValue, ticketsPerPurchase, availability, visible, customQuestions? }], sponsors: [{ title, price, fairMarketValue, ticketsPerPurchase, availability, visible, customQuestions? }], underwriting: [{ title, price, fairMarketValue, availability, visible }], selections: [{ name, description, quantity, visible, showOnType: "ticket-form"|"individual-ticket"|"sponsor-ticket", showOnIndex }] }] }. Omit pages when using preset "basic" or "full".',
        },
        postCreateActivity: { type: 'object', description: 'Optional postCreateActivity override: { enabled, ticketPurchases?, auctionActivity?, donationActivity?, butlerCheckouts? }.' },
        includeActivity: { type: 'boolean', description: 'When hydrating a blueprint, also seed capped post-create activity (bids, donations, ticket purchases). Defaults to true; set false to skip activity.' },
      },
    },
  },
  {
    name: 'mkevent_job_status',
    description: 'Check or wait for a long-running mkevent_create or mkevent_patch job that returned status="running". Blocks up to waitSeconds (default 38, max 45) or returns immediately when done. Always poll this instead of calling mkevent_create a second time.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'Job ID returned by mkevent_create or mkevent_patch. Omit to list active/recent jobs.' },
        waitSeconds: { type: 'number', description: 'Seconds to wait for completion before returning current progress (default 38, max 45).' },
      },
    },
  },
  {
    name: 'mkevent_patch',
    description: 'Patch an existing non-prod ClickBid event with opted-in sections only (basics, auctionSettings, bidders, items, ticketPages, postCreateActivity). Ideal for A/B root-cause isolation during triage.',
    inputSchema: {
      type: 'object',
      properties: {
        env: { type: 'string', description: 'Non-prod environment (stage, triage, dev, dev2, dev3, dev4, ca).' },
        organizationId: { type: 'string', description: 'Optional org ID.' },
        eventId: { type: 'string', description: 'Existing event ID to patch.' },
        eventSlug: { type: 'string', description: 'Existing event keyword/slug.' },
        sections: {
          type: 'object',
          description: 'Boolean map of sections to apply: { basics, auctionSettings, bidders, items, ticketPages, postCreateActivity }.',
        },
        basics: { type: 'object', description: 'Event basics overrides (when sections.basics is true): { name?, slug?, startDate?, endDate?, onCallDate?, timezone? }.' },
        auctionSettings: { type: 'object', description: 'Auction settings overrides (when sections.auctionSettings is true): { maxBidding?, requireCreditCard?, requireAddress?, salesTaxPercent?, taxCalculationId?, adminFeePercent?, allowAdminFeeOptOut?, showFmvPreview?, showFmvBrowse?, showFmvReceipt?, customPaymentTypes?, ... }.' },
        bidders: { type: 'object', description: 'Additive bidders config (when sections.bidders is true): { activeTab: "bulk"|"exact", bulk?: { count, startNum?, useFaker?, acceptTexts?, addPhones? }, exact?: { records: [...] } }.' },
        items: { type: 'object', description: 'Additive items config (when sections.items is true): { activeTab: "bulk"|"exact", bulk?: { silentCount?, liveCount?, donationCount?, quantityCount?, startNum?, useFaker? }, exact?: { records: [...] } }.' },
        ticketPages: { type: 'object', description: 'Additive ticketPages config (when sections.ticketPages is true): { enabled: true, preset: "basic"|"full"|"custom", pageCount?: 1, pages?: [...] }. Omit pages to use preset "basic" or "full".' },
        postCreateActivity: { type: 'object', description: 'Additive postCreateActivity config (when sections.postCreateActivity is true).' },
      },
      required: ['eventId', 'eventSlug'],
    },
  },
  {
    name: 'mkevent_archive_event',
    description: 'Archive an existing non-prod ClickBid event (reversible in ClickBid Org Admin). Requires configured admin credentials; Production is hard-blocked.',
    inputSchema: {
      type: 'object',
      properties: {
        env: { type: 'string', description: 'Non-prod environment (stage, triage, dev, dev2, dev3, dev4, canada).' },
        organizationId: { type: 'string', description: 'Optional org ID.' },
        eventId: { type: 'string', description: 'Event ID to archive.' },
        eventSlug: { type: 'string', description: 'Optional event keyword/slug for confirmation.' },
      },
      required: ['eventId'],
    },
  },
  {
    name: 'mkevent_delete_event',
    description: 'Permanently delete a non-prod ClickBid event (ClickBid refuses deletion if the event has bids). ALWAYS ask the user for explicit confirmation before calling with confirmDelete: true. Production is hard-blocked.',
    inputSchema: {
      type: 'object',
      properties: {
        env: { type: 'string', description: 'Non-prod environment (stage, triage, dev, dev2, dev3, dev4, canada).' },
        organizationId: { type: 'string', description: 'Optional org ID.' },
        eventId: { type: 'string', description: 'Event ID to permanently delete.' },
        eventSlug: { type: 'string', description: 'Optional event keyword/slug.' },
        confirmDelete: { type: 'boolean', description: 'Must be explicitly set to true after confirming with the user.' },
      },
      required: ['eventId', 'confirmDelete'],
    },
  },
];

const ITEM_TYPE_LABEL_BY_ID = Object.freeze({
  10: 'silent',
  20: 'live',
  30: 'donation',
  40: 'quantity',
  50: 'blind',
  60: 'credit',
  70: 'info',
});

function pickSafeBidder(records) {
  const list = Array.isArray(records) ? records : [];
  if (!list.length) return null;
  const summarize = (b) => {
    const email = b?.emails?.[0]?.email || b?.email || '';
    const phone = b?.phones?.[0]?.phone || b?.phone || '';
    return {
      bidderNumber: Number(b?.bidder_number) || null,
      firstName: String(b?.first_name || ''),
      lastName: String(b?.last_name || ''),
      hasEmail: Boolean(email),
      hasPhone: Boolean(phone),
      usesSinkEmail: email.endsWith('@sink.sendgrid.net'),
      acceptTexts: Boolean(b?.accept_texts),
    };
  };
  const noContact = list.find((b) => !(b?.emails?.length || b?.email) && !(b?.phones?.length || b?.phone));
  if (noContact) return summarize(noContact);
  const noPhone = list.find((b) => !(b?.phones?.length || b?.phone));
  if (noPhone) return summarize(noPhone);
  return summarize(list[0]);
}

function buildTriageManifest({ profile, recipe, result, warnings = [], durationMs = 0 }) {
  const slug = String(result?.eventSlug || recipe?.event?.slug || '').trim();
  const baseUrl = String(profile?.baseUrl || recipe?.environment?.baseUrl || '').replace(/\/$/, '');
  const ticketPages = recipe?.ticketPages?.enabled && Array.isArray(recipe?.ticketPages?.pages)
    ? recipe.ticketPages.pages
    : [];
  const ticketUrls = ticketPages.map((p) => (
    `${baseUrl}/app/public/bidapp/${encodeURIComponent(slug)}/tickets/${encodeURIComponent(p.formName || 'tix')}`
  ));

  const bidderRecords = recipe?.bidders?.records || [];
  const itemRecords = recipe?.items?.records || [];
  const sampleItems = { silent: [], live: [], donation: [], quantity: [] };
  for (const item of itemRecords) {
    const type = ITEM_TYPE_LABEL_BY_ID[Number(item?.item_type_id)] || 'silent';
    if (sampleItems[type] && sampleItems[type].length < 3) {
      sampleItems[type].push({
        itemNumber: Number(item.item_number) || null,
        name: String(item.item_name || ''),
        startingBid: Number(item.starting_bid) || 0,
        fmv: Number(item.fair_market_value) || 0,
      });
    }
  }

  return {
    ok: true,
    mode: 'create',
    environment: profile.env,
    baseUrl,
    organizationId: profile.organizationId,
    event: {
      id: String(result?.eventId || ''),
      slug,
      name: String(recipe?.event?.name || ''),
      startDate: recipe?.event?.startDate || '',
      endDate: recipe?.event?.endDate || '',
      timezone: recipe?.event?.timezone || '',
      adminUrl: result?.adminUrl || MODEL.buildAdminEventUrl(baseUrl, slug),
      publicUrl: result?.publicUrl || MODEL.buildPublicEventUrl(baseUrl, slug),
      ticketUrls,
    },
    seeded: {
      biddersCount: bidderRecords.length,
      itemsCount: itemRecords.length,
      safeBidder: pickSafeBidder(bidderRecords),
      sampleBidders: bidderRecords.slice(0, 5).map((b) => ({
        bidderNumber: Number(b?.bidder_number) || null,
        firstName: String(b?.first_name || ''),
        lastName: String(b?.last_name || ''),
        hasEmail: Boolean(b?.emails?.[0]?.email || b?.email),
        hasPhone: Boolean(b?.phones?.[0]?.phone || b?.phone),
      })),
      sampleItems,
    },
    appliedSettings: {
      maxBidding: recipe?.auctionSettings?.maxBidding,
      allowBidderRegistration: recipe?.auctionSettings?.allowBidderRegistration,
      requireCreditCard: recipe?.auctionSettings?.requireCreditCard,
      requireAddress: recipe?.auctionSettings?.requireAddress,
      salesTaxPercent: recipe?.auctionSettings?.salesTaxPercent || '',
      taxCalculationId: recipe?.auctionSettings?.taxCalculationId || '',
      adminFeePercent: recipe?.auctionSettings?.adminFeePercent || '',
      customPaymentTypes: recipe?.auctionSettings?.customPaymentTypes || [],
      ticketPageCount: ticketPages.length,
    },
    postCreateActivity: (() => {
      const applied = Array.isArray(result?.postCreateActivity?.applied) ? result.postCreateActivity.applied : [];
      const skipped = Array.isArray(result?.postCreateActivity?.skipped) ? result.postCreateActivity.skipped : [];
      const countBySection = (sec) => applied.filter((a) => a?.section === sec).length;
      return {
        enabled: Boolean(recipe?.postCreateActivity?.enabled),
        plannedTicketPurchases: recipe?.postCreateActivity?.ticketPurchases?.enabled ? (recipe.postCreateActivity.ticketPurchases.purchaseCount || 0) : 0,
        plannedBids: recipe?.postCreateActivity?.auctionActivity?.enabled
          ? ((recipe.postCreateActivity.auctionActivity.bidCount || 0) + (recipe.postCreateActivity.auctionActivity.maxBidCount || 0))
          : 0,
        plannedDonations: recipe?.postCreateActivity?.donationActivity?.enabled ? (recipe.postCreateActivity.donationActivity.donationCount || 0) : 0,
        plannedButlerCheckouts: recipe?.postCreateActivity?.butlerCheckouts?.enabled
          ? Object.values(recipe.postCreateActivity.butlerCheckouts.perType || {}).reduce((s, n) => s + (Number(n) || 0), 0)
          : 0,
        applied: {
          total: applied.length,
          ticketPurchases: countBySection('ticketPurchase'),
          bids: countBySection('auctionActivity'),
          donations: countBySection('donationActivity'),
          butlerCheckouts: countBySection('butlerCheckouts'),
        },
        ...(skipped.length ? { skipped } : {}),
      };
    })(),
    warnings,
    durationMs,
  };
}

function buildConfigForProfile(baseConfig, profile, proxyUrl) {
  return {
    ...baseConfig,
    api: {
      ...baseConfig.api,
      ...MODEL.environmentPatch(profile.env),
      proxyUrl,
      organizationId: profile.organizationId,
      orgToken: profile.orgToken,
      adminEmail: profile.adminEmail || '',
      adminPassword: profile.adminPassword || '',
      browser: 'chromium',
    },
  };
}

function runNodeBrowserFallback(payload, { sessionDir } = {}) {
  const scriptPath = path.join(__dirname, '..', '..', 'browser-fallback.cjs');
  if (!fs.existsSync(scriptPath)) {
    return Promise.reject(new Error('browser-fallback.cjs is missing from the mkEvent installation.'));
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        ...(sessionDir ? { MKEVENT_SESSION_DIR: sessionDir } : {}),
      },
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) {}
      reject(new Error('Headless browser fallback timed out.'));
    }, 300000);
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      let parsed = null;
      try { parsed = JSON.parse(stdout.trim() || '{}'); } catch (_) { parsed = null; }
      if (code === 0 && parsed && parsed.ok !== false) {
        resolve(parsed);
      } else {
        const msg = parsed?.error || stderr.trim().split('\n').pop() || `browser-fallback exited with code ${code}`;
        const err = new Error(msg);
        if (parsed?.requires2FA) err.requires2FA = true;
        reject(err);
      }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

function createEphemeralProxyManager({ sessionDir = defaultSessionDir() } = {}) {
  let server = null;
  let proxyUrl = '';
  const logPath = path.join(path.dirname(sessionDir), 'mkevent-mcp.log');
  const logger = (event, data = {}) => {
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      const line = JSON.stringify({ ts: new Date().toISOString(), event, ...redactSensitive(data) });
      fs.appendFileSync(logPath, `${line}\n`, 'utf8');
    } catch (_) { /* best-effort logging */ }
  };

  const runHttpAdmin = async (action, payload, allowlist) => {
    if (action === 'create-event-http') return adminHttp.httpCreateEvent(payload, { allowlist, sessionDir });
    if (action === 'archive-event-http') return adminHttp.httpArchiveEvent(payload, { allowlist, sessionDir });
    if (action === 'delete-event-http') return adminHttp.httpDeleteEvent(payload, { allowlist, sessionDir });
    if (action === 'apply-event-setup-http') return adminHttp.httpApplyEventSetup(payload, { allowlist, sessionDir });
    if (action === 'snapshot-event-http') return snapshotEngine.snapshotEvent(payload, { allowlist, sessionDir });
    if (action === 'post-item-config-http') return adminHttp.httpApplyPostItemConfig(payload, { allowlist, sessionDir });
    if (action === 'post-create-activity-http') return adminHttp.httpApplyPostCreateActivity(payload, { allowlist, sessionDir });
    throw new Error(`Unknown HTTP admin action: ${action}`);
  };

  return {
    async getProxyUrl() {
      if (server && proxyUrl) return proxyUrl;
      server = await startProxyServer({
        host: '127.0.0.1',
        port: 0,
        logPath,
        logger,
        runHttpAdmin,
        runBrowserFallback: (payload) => runNodeBrowserFallback(payload, { sessionDir }),
      });
      const addr = server.address();
      proxyUrl = `http://127.0.0.1:${addr.port}/proxy`;
      return proxyUrl;
    },
    async close() {
      if (!server) return;
      const s = server;
      server = null;
      proxyUrl = '';
      await closeServer(s);
    },
  };
}

function createMcpHandlers(deps = {}) {
  const loadProfilesFn = deps.loadProfiles || (() => loadMcpProfiles());
  const proxyMgr = deps.proxyManager || createEphemeralProxyManager();
  const listEventsFn = deps.listEvents || ((apiConfig, opts) => MODEL.listOrganizationEvents(apiConfig, opts));
  const snapshotEventFn = deps.snapshotEvent || ((payload, opts) => snapshotEngine.snapshotEvent(payload, opts));
  const createEventFn = deps.createEvent || ((config, recipe, callbacks) => ENGINE.createEvent(config, recipe, callbacks));
  const patchEventFn = deps.patchEvent || ((config, targetEvent, recipe, sections, callbacks) => (
    ENGINE.patchEvent(config, targetEvent, recipe, sections, callbacks)
  ));
  const archiveEventFn = deps.archiveEvent || ((payload, opts) => adminHttp.httpArchiveEvent(payload, opts));
  const deleteEventFn = deps.deleteEvent || ((payload, opts) => adminHttp.httpDeleteEvent(payload, opts));
  const startSetupWizardFn = deps.startSetupWizard || startSetupWizard;
  const sessionDir = deps.sessionDir || defaultSessionDir();
  const defaultWaitMs = Number.isFinite(Number(deps.defaultWaitMs)) ? Number(deps.defaultWaitMs) : 38000;
  let activeSetupWizard = null;
  const jobs = new Map();
  const blueprints = new Map();

  function formatRunningJob(job) {
    const baseUrl = String(job.baseUrl || '').replace(/\/$/, '');
    return {
      ok: true,
      status: 'running',
      jobId: job.id,
      type: job.type,
      environment: job.env,
      organizationId: job.organizationId,
      elapsedMs: Date.now() - job.startedAt,
      event: {
        id: job.eventId || '',
        slug: job.eventSlug || '',
        name: job.eventName || '',
        ...(job.eventSlug && baseUrl ? {
          adminUrl: MODEL.buildAdminEventUrl(baseUrl, job.eventSlug),
          publicUrl: MODEL.buildPublicEventUrl(baseUrl, job.eventSlug),
        } : {}),
      },
      progress: job.lastProgress || job.lastLog || 'Running…',
      warningsCount: job.warnings.length,
      recentWarnings: job.warnings.slice(-5),
      nextStep: `Still running in background. Call mkevent_job_status({ jobId: "${job.id}" }) to wait for completion. Do NOT call mkevent_${job.type} again.`,
    };
  }

  async function waitForJobOrProgress(job, waitMs) {
    if (job.status === 'done') return job.result;
    if (job.status === 'error') throw job.error;
    const ms = Math.max(0, Math.min(45000, Number(waitMs) || 0));
    if (ms === 0) return formatRunningJob(job);
    let timer = null;
    try {
      await Promise.race([
        job.promise,
        new Promise((resolve) => {
          timer = setTimeout(resolve, ms);
          if (typeof timer.unref === 'function') timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (job.status === 'done') return job.result;
    if (job.status === 'error') throw job.error;
    return formatRunningJob(job);
  }

  function startBackgroundJob(meta, runner) {
    const id = `job-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const job = {
      id,
      type: meta.type,
      status: 'running',
      startedAt: Date.now(),
      env: meta.env,
      baseUrl: meta.baseUrl,
      organizationId: meta.organizationId,
      eventId: meta.eventId || '',
      eventSlug: meta.eventSlug || '',
      eventName: meta.eventName || '',
      lastProgress: 'Starting…',
      lastLog: '',
      warnings: [],
      result: null,
      error: null,
      promise: null,
    };
    const callbacks = {
      onLog: (evt) => {
        const msg = String(evt?.msg || '');
        if (msg) {
          job.lastLog = `[${evt.tag || 'info'}] ${msg}`;
          const idMatch = msg.match(/event\.id=(\d+)/i);
          if (idMatch) job.eventId = idMatch[1];
        }
        if (evt?.kind === 'warn' || evt?.kind === 'error') {
          job.warnings.push(`[${evt.tag}] ${msg}`);
        }
      },
      onProgress: (evt) => {
        if (evt?.label) {
          const pct = Number.isFinite(Number(evt.pct)) ? ` (${Math.round(Number(evt.pct))}%)` : '';
          job.lastProgress = `${evt.label}${pct}`;
        }
      },
    };
    job.promise = Promise.resolve()
      .then(() => runner(callbacks, job))
      .then((res) => {
        job.status = 'done';
        job.result = res;
      })
      .catch((err) => {
        job.status = 'error';
        job.error = err;
      });
    jobs.set(id, job);
    // Keep map bounded to latest 25 jobs
    if (jobs.size > 25) {
      const oldestKey = jobs.keys().next().value;
      if (oldestKey && jobs.get(oldestKey)?.status !== 'running') jobs.delete(oldestKey);
    }
    return job;
  }

  async function handleToolCall(name, args = {}) {
    if (name === 'mkevent_status') {
      const loaded = loadProfilesFn();
      return {
        version: pkg.version,
        ...summarizeStatus(loaded),
      };
    }

    if (name === 'mkevent_open_setup') {
      if (activeSetupWizard) {
        try { activeSetupWizard.close(); } catch (_) {}
        activeSetupWizard = null;
      }
      const timeoutSeconds = Math.max(30, Math.min(600, Math.round(Number(args.timeoutSeconds) || 300)));
      const wiz = await startSetupWizardFn({
        timeoutMs: timeoutSeconds * 1000,
        openBrowser: true,
      });
      activeSetupWizard = wiz;
      wiz.done.catch(() => {}).finally(() => {
        if (activeSetupWizard === wiz) activeSetupWizard = null;
      });
      if (args.waitForSave === true) {
        const result = await wiz.done;
        return result;
      }
      return {
        ok: true,
        browserOpened: Boolean(wiz.browserOpened),
        setupUrl: wiz.url,
        expiresInSeconds: timeoutSeconds,
        message: wiz.browserOpened
          ? 'Opened the local mkEvent setup page in your browser. Add your non-prod orgs, click Save & Connect, then tell me when you are done.'
          : `Open ${wiz.url} in your browser, save your non-prod orgs, then tell me when you are done.`,
      };
    }

    if (name === 'mkevent_list_events') {
      const loaded = loadProfilesFn();
      const profile = resolveProfile(loaded, { env: args.env, organizationId: args.organizationId });
      if (!profile.orgToken) {
        throw new Error(`Profile ${profile.id} is missing orgToken.`);
      }
      const proxyUrl = await proxyMgr.getProxyUrl();
      const res = await listEventsFn({
        proxyUrl,
        baseUrl: profile.baseUrl,
        apiBaseUrl: profile.apiBaseUrl,
        organizationId: profile.organizationId,
        orgToken: profile.orgToken,
      }, {
        includeArchived: Boolean(args.includeArchived),
      });
      const allEvents = Array.isArray(res?.events) ? res.events : [];
      const activeCount = Number.isFinite(Number(res?.activeCount))
        ? Number(res.activeCount)
        : allEvents.filter((e) => !e.isArchived).length;
      const archivedCount = Number.isFinite(Number(res?.archivedCount))
        ? Number(res.archivedCount)
        : allEvents.filter((e) => e.isArchived).length;
      let events = allEvents;
      const search = String(args.search || '').trim().toLowerCase();
      if (search) {
        events = events.filter((e) => (
          String(e.name || '').toLowerCase().includes(search)
          || String(e.slug || '').toLowerCase().includes(search)
          || String(e.id || '').includes(search)
        ));
      }
      const limit = Math.max(1, Math.min(200, Math.round(Number(args.limit) || 50)));
      const sliced = events.slice(0, limit).map((e) => ({
        id: String(e.id),
        slug: String(e.slug || ''),
        name: String(e.name || ''),
        startDate: e.startDate || '',
        endDate: e.endDate || '',
        isArchived: Boolean(e.isArchived),
        adminUrl: MODEL.buildAdminEventUrl(profile.baseUrl, e.slug),
        publicUrl: MODEL.buildPublicEventUrl(profile.baseUrl, e.slug),
      }));
      return {
        ok: true,
        environment: profile.env,
        organizationId: profile.organizationId,
        activeCount,
        archivedCount,
        returnedCount: sliced.length,
        events: sliced,
      };
    }

    if (name === 'mkevent_snapshot') {
      const loaded = loadProfilesFn();
      const profile = resolveProfile(loaded, { env: args.env, organizationId: args.organizationId });
      if (!profile.orgToken && !(profile.adminEmail && profile.adminPassword)) {
        throw new Error(`Profile ${profile.id} requires either orgToken or admin credentials to snapshot an event.`);
      }
      const eventId = String(args.eventId || '').trim();
      if (!eventId) throw new Error('eventId is required for mkevent_snapshot.');
      const includeAdmin = args.includeAdminSettings !== false;
      const snap = await snapshotEventFn({
        env: profile.env,
        baseUrl: profile.baseUrl,
        apiBaseUrl: profile.apiBaseUrl,
        organizationId: profile.organizationId,
        orgToken: profile.orgToken,
        eventId,
        eventSlug: String(args.eventSlug || '').trim(),
        includeAdminSettings: includeAdmin,
        // Always pass admin creds when configured so cross-org Super Admin
        // `api_ua` read-only fallback works even when includeAdminSettings=false.
        ...(profile.adminEmail && profile.adminPassword
          ? { adminEmail: profile.adminEmail, adminPassword: profile.adminPassword }
          : {}),
      }, { allowlist: TRUSTED_CLICKBID_HOSTS, sessionDir });
      const bp = snap.blueprint;
      const blueprintId = `bp-${profile.env}-${eventId}-${Math.random().toString(36).slice(2, 7)}`;
      blueprints.set(blueprintId, bp);
      if (blueprints.size > 25) {
        const oldestKey = blueprints.keys().next().value;
        if (oldestKey) blueprints.delete(oldestKey);
      }
      return {
        ok: true,
        blueprintId,
        blueprint: bp,
        summary: {
          bidderCount: bp?.bidders?.summary?.totalCount || 0,
          cohortCount: bp?.bidders?.cohorts?.length || 0,
          itemCount: bp?.items?.summary?.totalCount || 0,
          ticketPageCount: bp?.ticketPages?.length || 0,
          captured: bp?.coverage?.captured || [],
          notCaptured: bp?.coverage?.notCaptured || [],
        },
        nextStep: `To clone this event cleanly, call mkevent_create with { env, blueprintId: "${blueprintId}" } instead of passing the raw blueprint JSON.`,
      };
    }

    if (name === 'mkevent_create') {
      const started = Date.now();
      const loaded = loadProfilesFn();
      const profile = resolveProfile(loaded, { env: args.env, organizationId: args.organizationId });
      if (!profile.orgToken) {
        throw new Error(`Profile ${profile.id} is missing orgToken.`);
      }
      const proxyUrl = await proxyMgr.getProxyUrl();
      let config = buildConfigForProfile(MODEL.DEFAULT_CONFIG, profile, proxyUrl);

      let resolvedBlueprint = args.blueprint || null;
      if (!resolvedBlueprint && args.blueprintId) {
        const bpId = String(args.blueprintId).trim();
        resolvedBlueprint = blueprints.get(bpId) || null;
        if (!resolvedBlueprint) {
          throw new Error(`Unknown or expired blueprintId "${bpId}". Call mkevent_snapshot again to capture a fresh blueprintId.`);
        }
      }

      if (resolvedBlueprint && HYDRATOR.isEventBlueprint(resolvedBlueprint)) {
        const hydrated = HYDRATOR.hydrateBlueprintToConfig(config, resolvedBlueprint, {
          seed: args.seed,
          name: args.name,
          slug: args.slug,
          model: MODEL,
        });
        config = hydrated.config;
        // Clone hydrated activity by default; only disable when caller explicitly passes includeActivity: false
        if (args.includeActivity === false && !args.postCreateActivity) {
          config = {
            ...config,
            postCreateActivity: { ...config.postCreateActivity, enabled: false },
          };
        }
      } else if (args.recipe && typeof args.recipe === 'object') {
        config = MODEL.importRecipeConfig(config, args.recipe);
      }

      // Ensure realistic event name + slug when caller didn't pass one
      const randomName = typeof MODEL.generateRandomEventName === 'function'
        ? MODEL.generateRandomEventName()
        : `QA Triage ${Date.now().toString().slice(-4)}`;
      const finalName = String(args.name || (resolvedBlueprint || args.recipe ? config.basics.name : randomName)).trim() || randomName;
      const finalSlug = MODEL.slugifyForClickBid(args.slug || (args.name ? finalName : config.basics.slug || finalName));

      config = {
        ...config,
        basics: {
          ...config.basics,
          name: finalName,
          slug: finalSlug,
        },
      };

      if (args.biddersCount != null && Number.isFinite(Number(args.biddersCount))) {
        config = {
          ...config,
          bidders: {
            ...config.bidders,
            activeTab: 'bulk',
            bulk: { ...config.bidders.bulk, count: Math.max(0, Math.round(Number(args.biddersCount))) },
            exact: { records: [] },
          },
        };
      }
      if (args.itemsCount != null && Number.isFinite(Number(args.itemsCount))) {
        config = {
          ...config,
          items: {
            ...config.items,
            activeTab: 'bulk',
            bulk: {
              ...config.items.bulk,
              silentCount: Math.max(0, Math.round(Number(args.itemsCount))),
              liveCount: 0,
              donationCount: 0,
              quantityCount: 0,
            },
            exact: { records: [] },
          },
        };
      }
      if (args.auctionSettings && typeof args.auctionSettings === 'object') {
        config = {
          ...config,
          auctionSettings: { ...config.auctionSettings, ...args.auctionSettings },
        };
      }
      if (args.ticketPages && typeof args.ticketPages === 'object') {
        const nextTp = { ...config.ticketPages, ...args.ticketPages };
        // If caller picked a preset ('basic'|'full') without passing explicit pages,
        // drop DEFAULT_CONFIG's template pages so normalizeTicketPages expands the preset.
        if (args.ticketPages.preset && !Array.isArray(args.ticketPages.pages)) {
          delete nextTp.pages;
        }
        config = { ...config, ticketPages: nextTp };
      } else if (args.ticketPreset && ['off', 'basic', 'full'].includes(String(args.ticketPreset))) {
        const preset = String(args.ticketPreset);
        config = {
          ...config,
          ticketPages: {
            enabled: preset !== 'off',
            preset,
            useFaker: false,
          },
        };
      }
      if (args.postCreateActivity && typeof args.postCreateActivity === 'object') {
        config = {
          ...config,
          postCreateActivity: { ...config.postCreateActivity, ...args.postCreateActivity },
        };
      }

      const recipe = MODEL.buildRecipe(config);
      const job = startBackgroundJob({
        type: 'create',
        env: profile.env,
        baseUrl: profile.baseUrl,
        organizationId: profile.organizationId,
        eventSlug: recipe.event.slug,
        eventName: recipe.event.name,
      }, async (callbacks, j) => {
        const result = await createEventFn(config, recipe, callbacks);
        if (result?.eventId) j.eventId = String(result.eventId);
        return buildTriageManifest({
          profile,
          recipe,
          result,
          warnings: j.warnings,
          durationMs: Date.now() - started,
        });
      });

      return waitForJobOrProgress(job, defaultWaitMs);
    }

    if (name === 'mkevent_job_status') {
      const jobId = String(args.jobId || '').trim();
      if (!jobId) {
        return {
          ok: true,
          jobs: [...jobs.values()].map((j) => ({
            jobId: j.id,
            type: j.type,
            status: j.status,
            environment: j.env,
            eventId: j.eventId || '',
            eventSlug: j.eventSlug || '',
            elapsedMs: Date.now() - j.startedAt,
            progress: j.lastProgress || j.lastLog || '',
          })),
        };
      }
      const job = jobs.get(jobId);
      if (!job) {
        throw new Error(`Unknown jobId "${jobId}". The MCP server may have restarted; call mkevent_list_events to check whether the event was already created.`);
      }
      const waitMs = args.waitSeconds != null
        ? Math.max(0, Math.min(45, Number(args.waitSeconds))) * 1000
        : defaultWaitMs;
      return waitForJobOrProgress(job, waitMs);
    }

    if (name === 'mkevent_patch') {
      const started = Date.now();
      const loaded = loadProfilesFn();
      const profile = resolveProfile(loaded, { env: args.env, organizationId: args.organizationId });
      if (!profile.orgToken) {
        throw new Error(`Profile ${profile.id} is missing orgToken.`);
      }
      const eventId = String(args.eventId || '').trim();
      const eventSlug = String(args.eventSlug || '').trim();
      if (!eventId || !eventSlug) {
        throw new Error('eventId and eventSlug are required for mkevent_patch.');
      }

      const inferredSections = {
        basics: Boolean(args.sections?.basics ?? args.basics),
        auctionSettings: Boolean(args.sections?.auctionSettings ?? args.auctionSettings),
        bidders: Boolean(args.sections?.bidders ?? args.bidders),
        items: Boolean(args.sections?.items ?? args.items),
        ticketPages: Boolean(args.sections?.ticketPages ?? args.ticketPages),
        postCreateActivity: Boolean(args.sections?.postCreateActivity ?? args.postCreateActivity),
      };

      const proxyUrl = await proxyMgr.getProxyUrl();
      let config = buildConfigForProfile(MODEL.DEFAULT_CONFIG, profile, proxyUrl);
      if (args.basics && typeof args.basics === 'object') {
        config = { ...config, basics: { ...config.basics, ...args.basics } };
      } else {
        config = { ...config, basics: { ...config.basics, slug: eventSlug } };
      }
      if (args.auctionSettings && typeof args.auctionSettings === 'object') {
        config = { ...config, auctionSettings: { ...config.auctionSettings, ...args.auctionSettings } };
      }
      if (args.bidders && typeof args.bidders === 'object') {
        config = { ...config, bidders: { ...config.bidders, ...args.bidders } };
      }
      if (args.items && typeof args.items === 'object') {
        config = { ...config, items: { ...config.items, ...args.items } };
      }
      if (args.ticketPages && typeof args.ticketPages === 'object') {
        const nextTp = { ...config.ticketPages, ...args.ticketPages };
        if (args.ticketPages.preset && !Array.isArray(args.ticketPages.pages)) {
          delete nextTp.pages;
        }
        config = { ...config, ticketPages: nextTp };
      }
      if (args.postCreateActivity && typeof args.postCreateActivity === 'object') {
        config = { ...config, postCreateActivity: { ...config.postCreateActivity, ...args.postCreateActivity } };
      }

      const recipe = MODEL.buildRecipe(config);
      const job = startBackgroundJob({
        type: 'patch',
        env: profile.env,
        baseUrl: profile.baseUrl,
        organizationId: profile.organizationId,
        eventId,
        eventSlug,
        eventName: config.basics.name || eventSlug,
      }, async (callbacks, j) => {
        const result = await patchEventFn(
          config,
          { id: eventId, slug: eventSlug, name: config.basics.name || eventSlug },
          recipe,
          inferredSections,
          callbacks,
        );
        return {
          ok: true,
          mode: 'patch',
          environment: profile.env,
          organizationId: profile.organizationId,
          eventId: String(result?.eventId || eventId),
          eventSlug: String(result?.eventSlug || eventSlug),
          sectionsApplied: result?.sectionsApplied || [],
          biddersAdded: Number(result?.biddersAdded) || 0,
          itemsAdded: Number(result?.itemsAdded) || 0,
          auctionSettings: result?.auctionSettings || null,
          ticketPages: result?.ticketPages || null,
          postCreateActivity: result?.postCreateActivity || null,
          adminUrl: result?.adminUrl || MODEL.buildAdminEventUrl(profile.baseUrl, eventSlug),
          publicUrl: result?.publicUrl || MODEL.buildPublicEventUrl(profile.baseUrl, eventSlug),
          warnings: j.warnings,
          durationMs: Date.now() - started,
        };
      });

      return waitForJobOrProgress(job, defaultWaitMs);
    }

    if (name === 'mkevent_archive_event') {
      const loaded = loadProfilesFn();
      const profile = resolveProfile(loaded, { env: args.env, organizationId: args.organizationId });
      const eventId = String(args.eventId || '').trim();
      if (!eventId) throw new Error('eventId is required for mkevent_archive_event.');
      if (!profile.adminEmail || !profile.adminPassword) {
        throw new Error('Admin login credentials are required to archive an event. Run mkevent_open_setup to save them.');
      }
      const res = await archiveEventFn({
        baseUrl: profile.baseUrl,
        organizationId: profile.organizationId,
        adminEmail: profile.adminEmail,
        adminPassword: profile.adminPassword,
        eventId,
      }, { allowlist: TRUSTED_CLICKBID_HOSTS, sessionDir });
      return {
        ok: true,
        action: 'archive',
        environment: profile.env,
        organizationId: profile.organizationId,
        eventId,
        eventSlug: String(args.eventSlug || ''),
        message: res?.message || `Archived event #${eventId}.`,
      };
    }

    if (name === 'mkevent_delete_event') {
      if (args.confirmDelete !== true) {
        throw new Error('Refused to delete event: confirmDelete must be explicitly set to true after confirming with the user.');
      }
      const loaded = loadProfilesFn();
      const profile = resolveProfile(loaded, { env: args.env, organizationId: args.organizationId });
      const eventId = String(args.eventId || '').trim();
      if (!eventId) throw new Error('eventId is required for mkevent_delete_event.');
      if (!profile.adminEmail || !profile.adminPassword) {
        throw new Error('Admin login credentials are required to delete an event. Run mkevent_open_setup to save them.');
      }
      const res = await deleteEventFn({
        baseUrl: profile.baseUrl,
        organizationId: profile.organizationId,
        adminEmail: profile.adminEmail,
        adminPassword: profile.adminPassword,
        eventId,
      }, { allowlist: TRUSTED_CLICKBID_HOSTS, sessionDir });
      return {
        ok: true,
        action: 'delete',
        environment: profile.env,
        organizationId: profile.organizationId,
        eventId,
        eventSlug: String(args.eventSlug || ''),
        message: res?.message || `Deleted event #${eventId}.`,
      };
    }

    throw new Error(`Unknown tool: ${name}`);
  }

  return {
    handleToolCall,
    close: async () => {
      if (activeSetupWizard) {
        try { activeSetupWizard.close(); } catch (_) {}
        activeSetupWizard = null;
      }
      await proxyMgr.close();
    },
  };
}

function writeJsonRpc(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function runStdioServer(deps = {}) {
  const { handleToolCall, close } = createMcpHandlers(deps);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on('line', async (line) => {
    const trimmed = String(line || '').trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (err) {
      writeJsonRpc({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${err.message}` } });
      return;
    }

    const { id, method, params } = msg;
    if (method === 'notifications/initialized' || id === undefined) {
      return;
    }

    try {
      if (method === 'initialize') {
        writeJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion || '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'mkevent-mcp', version: pkg.version },
          },
        });
        return;
      }

      if (method === 'ping') {
        writeJsonRpc({ jsonrpc: '2.0', id, result: {} });
        return;
      }

      if (method === 'tools/list') {
        writeJsonRpc({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
        return;
      }

      if (method === 'tools/call') {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        try {
          const data = await handleToolCall(toolName, toolArgs);
          writeJsonRpc({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
            },
          });
        } catch (err) {
          writeJsonRpc({
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: err?.message || String(err) }],
            },
          });
        }
        return;
      }

      writeJsonRpc({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    } catch (err) {
      writeJsonRpc({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err?.message || String(err) },
      });
    }
  });

  const shutdown = () => {
    close().catch(() => {}).finally(() => process.exit(0));
  };
  rl.on('close', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function selfTest() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mkevent-mcp-selftest-'));
  const cfgPath = path.join(tmpDir, 'mcp-profiles.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    defaultProfileId: 'dev2::2716',
    profiles: {
      dev2: { env: 'dev2', organizationId: '2716', orgToken: 'selftest-secret-tok', label: 'QA Dev2' },
      prodBlocked: { env: 'prod', organizationId: '1', orgToken: 'prod-secret' },
    },
  }), 'utf8');

  const child = spawn(process.execPath, [__filename], {
    env: { ...process.env, MKEVENT_MCP_CONFIG: cfgPath },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map();
  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    const resolve = pending.get(msg.id);
    if (resolve) {
      pending.delete(msg.id);
      resolve(msg);
    }
  });
  let nextId = 1;
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 5000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  try {
    const init = await rpc('initialize', { protocolVersion: '2024-11-05' });
    assert.equal(init.result.serverInfo.name, 'mkevent-mcp');

    const list = await rpc('tools/list', {});
    assert.deepEqual(
      list.result.tools.map((t) => t.name),
      [
        'mkevent_status',
        'mkevent_open_setup',
        'mkevent_list_events',
        'mkevent_snapshot',
        'mkevent_create',
        'mkevent_job_status',
        'mkevent_patch',
        'mkevent_archive_event',
        'mkevent_delete_event',
      ],
    );

    const status = await rpc('tools/call', { name: 'mkevent_status', arguments: {} });
    const statusText = status.result.content[0].text;
    assert.equal(statusText.includes('selftest-secret-tok'), false, 'status must mask orgToken');
    assert.equal(statusText.includes('prod-secret'), false, 'prod profile must never appear');
    assert.match(statusText, /"productionBlocked": true/);
    assert.match(statusText, /"dev2::2716"/);

    const prodBlocked = await rpc('tools/call', { name: 'mkevent_list_events', arguments: { env: 'prod' } });
    assert.equal(prodBlocked.result.isError, true);
    assert.match(prodBlocked.result.content[0].text, /Production environment is blocked/i);

    child.stdin.end();
    await new Promise((resolve) => child.on('exit', resolve));
    process.stderr.write('mkevent-mcp self-test passed\n');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  if (process.argv.includes('--self-test')) {
    selfTest().catch((err) => {
      process.stderr.write(`mkevent-mcp self-test failed: ${err.message || err}\n`);
      process.exit(1);
    });
  } else {
    runStdioServer();
  }
}

module.exports = {
  TOOLS,
  pickSafeBidder,
  buildTriageManifest,
  createMcpHandlers,
  createEphemeralProxyManager,
};
