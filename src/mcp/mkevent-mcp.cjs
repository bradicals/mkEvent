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
const { startProxyServer, closeServer } = require('../main/proxy-server.cjs');
const adminHttp = require('../main/admin-http.cjs');
const snapshotEngine = require('../main/snapshot-engine.cjs');
const {
  defaultSessionDir,
  loadMcpProfiles,
  resolveProfile,
  summarizeStatus,
} = require('./mcp-config.cjs');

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
    description: 'Capture a strictly read-only, Zero-PII EventBlueprint (v1) from an existing non-prod ClickBid event. Strips all customer PII, item copy, donor info, and card/Stripe secrets.',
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
        blueprint: { type: 'object', description: 'Optional Zero-PII EventBlueprint (v1) from mkevent_snapshot to hydrate and clone.' },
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
        includeActivity: { type: 'boolean', description: 'When hydrating a blueprint, also seed capped post-create activity (default false for fast headless repros without interactive reCAPTCHA).' },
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

function runNodeBrowserFallback(payload) {
  const scriptPath = path.join(__dirname, '..', '..', 'browser-fallback.cjs');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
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
        runHttpAdmin,
        runBrowserFallback: runNodeBrowserFallback,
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
  const listEventsFn = deps.listEvents || ((proxyUrl, params) => MODEL.listOrganizationEvents(proxyUrl, params));
  const snapshotEventFn = deps.snapshotEvent || ((payload, opts) => snapshotEngine.snapshotEvent(payload, opts));
  const createEventFn = deps.createEvent || ((config, recipe, callbacks) => ENGINE.createEvent(config, recipe, callbacks));
  const patchEventFn = deps.patchEvent || ((config, targetEvent, recipe, sections, callbacks) => (
    ENGINE.patchEvent(config, targetEvent, recipe, sections, callbacks)
  ));
  const sessionDir = deps.sessionDir || defaultSessionDir();

  async function handleToolCall(name, args = {}) {
    if (name === 'mkevent_status') {
      const loaded = loadProfilesFn();
      return {
        version: pkg.version,
        ...summarizeStatus(loaded),
      };
    }

    if (name === 'mkevent_list_events') {
      const loaded = loadProfilesFn();
      const profile = resolveProfile(loaded, { env: args.env, organizationId: args.organizationId });
      if (!profile.orgToken) {
        throw new Error(`Profile ${profile.id} is missing orgToken.`);
      }
      const proxyUrl = await proxyMgr.getProxyUrl();
      const res = await listEventsFn(proxyUrl, {
        apiBaseUrl: profile.apiBaseUrl,
        organizationId: profile.organizationId,
        orgToken: profile.orgToken,
        includeArchived: Boolean(args.includeArchived),
      });
      let events = Array.isArray(res?.events) ? res.events : [];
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
        activeCount: Number(res?.activeCount) || 0,
        archivedCount: Number(res?.archivedCount) || 0,
        returnedCount: sliced.length,
        events: sliced,
      };
    }

    if (name === 'mkevent_snapshot') {
      const loaded = loadProfilesFn();
      const profile = resolveProfile(loaded, { env: args.env, organizationId: args.organizationId });
      if (!profile.orgToken) {
        throw new Error(`Profile ${profile.id} is missing orgToken.`);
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
        ...(includeAdmin && profile.adminEmail && profile.adminPassword
          ? { adminEmail: profile.adminEmail, adminPassword: profile.adminPassword }
          : {}),
      }, { sessionDir });
      const bp = snap.blueprint;
      return {
        ok: true,
        blueprint: bp,
        summary: {
          bidderCount: bp?.bidders?.summary?.totalCount || 0,
          cohortCount: bp?.bidders?.cohorts?.length || 0,
          itemCount: bp?.items?.summary?.totalCount || 0,
          ticketPageCount: bp?.ticketPages?.length || 0,
          captured: bp?.coverage?.captured || [],
          notCaptured: bp?.coverage?.notCaptured || [],
        },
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

      if (args.blueprint && HYDRATOR.isEventBlueprint(args.blueprint)) {
        const hydrated = HYDRATOR.hydrateBlueprintToConfig(config, args.blueprint, {
          seed: args.seed,
          name: args.name,
          slug: args.slug,
          model: MODEL,
        });
        config = hydrated.config;
        // For fast headless repros, keep postCreateActivity off unless explicitly requested
        if (args.includeActivity !== true && !args.postCreateActivity) {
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
      const finalName = String(args.name || (args.blueprint || args.recipe ? config.basics.name : randomName)).trim() || randomName;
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
      const warnings = [];
      const result = await createEventFn(config, recipe, {
        onLog: (evt) => {
          if (evt?.kind === 'warn' || evt?.kind === 'error') {
            warnings.push(`[${evt.tag}] ${evt.msg}`);
          }
        },
        onProgress: () => {},
      });

      return buildTriageManifest({
        profile,
        recipe,
        result,
        warnings,
        durationMs: Date.now() - started,
      });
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
      const warnings = [];
      const result = await patchEventFn(
        config,
        { id: eventId, slug: eventSlug, name: config.basics.name || eventSlug },
        recipe,
        inferredSections,
        {
          onLog: (evt) => {
            if (evt?.kind === 'warn' || evt?.kind === 'error') {
              warnings.push(`[${evt.tag}] ${evt.msg}`);
            }
          },
          onProgress: () => {},
        },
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
        adminUrl: result?.adminUrl || MODEL.buildAdminEventUrl(profile.baseUrl, eventSlug),
        publicUrl: result?.publicUrl || MODEL.buildPublicEventUrl(profile.baseUrl, eventSlug),
        warnings,
        durationMs: Date.now() - started,
      };
    }

    throw new Error(`Unknown tool: ${name}`);
  }

  return {
    handleToolCall,
    close: () => proxyMgr.close(),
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
      ['mkevent_status', 'mkevent_list_events', 'mkevent_snapshot', 'mkevent_create', 'mkevent_patch'],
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
