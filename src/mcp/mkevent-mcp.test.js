const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const {
  createMcpHandlers,
  pickSafeBidder,
} = require('./mkevent-mcp.cjs');

function makeLoadedProfiles() {
  return {
    configPath: '/tmp/mcp-profiles.json',
    configExists: true,
    defaultProfileId: 'dev2::2716',
    profiles: {
      'dev2::2716': {
        id: 'dev2::2716',
        env: 'dev2',
        baseUrl: 'https://cbodev2.com',
        apiBaseUrl: 'https://cbodev2.com/api/v4',
        organizationId: '2716',
        orgToken: 'dev2-secret-token',
        label: 'QA Dev2',
        adminEmail: 'qa@example.com',
        adminPassword: 'secret-password',
        source: 'file',
      },
    },
  };
}

test('pickSafeBidder prefers a bidder with no email and no phone', () => {
  const safe = pickSafeBidder([
    { bidder_number: 100, first_name: 'Has', last_name: 'Both', emails: [{ email: 'a@sink.sendgrid.net' }], phones: [{ phone: '5551112222' }] },
    { bidder_number: 101, first_name: 'No', last_name: 'Contact', emails: [], phones: [] },
  ]);
  assert.equal(safe.bidderNumber, 101);
  assert.equal(safe.hasEmail, false);
  assert.equal(safe.hasPhone, false);
});

test('mkevent_list_events filters, sorts, and adds admin/public URLs', async () => {
  const handlers = createMcpHandlers({
    loadProfiles: makeLoadedProfiles,
    proxyManager: { getProxyUrl: async () => 'http://127.0.0.1:12345/proxy', close: async () => {} },
    listEvents: async () => ({
      activeCount: 2,
      archivedCount: 1,
      events: [
        { id: '501', slug: 'springgala', name: 'Spring Gala', startDate: '2026-12-10', endDate: '2026-12-10', isArchived: false },
        { id: '500', slug: 'winterball', name: 'Winter Ball', startDate: '2026-12-01', endDate: '2026-12-01', isArchived: false },
      ],
    }),
  });

  const out = await handlers.handleToolCall('mkevent_list_events', { env: 'dev2', search: 'spring' });
  assert.equal(out.ok, true);
  assert.equal(out.activeCount, 2);
  assert.equal(out.returnedCount, 1);
  assert.equal(out.events[0].slug, 'springgala');
  assert.match(out.events[0].adminUrl, /cbodev2\.com.*springgala/);
  assert.equal(out.events[0].publicUrl, 'https://springgala.cbodev2.com');
});

test('mkevent_snapshot returns Zero-PII EventBlueprint and summary', async () => {
  let receivedPayload = null;
  const handlers = createMcpHandlers({
    loadProfiles: makeLoadedProfiles,
    proxyManager: { getProxyUrl: async () => 'http://127.0.0.1:12345/proxy', close: async () => {} },
    snapshotEvent: async (payload) => {
      receivedPayload = payload;
      return {
        ok: true,
        blueprint: {
          blueprintType: 'mkEvent.EventBlueprint',
          schemaVersion: 1,
          coverage: { captured: ['eventShape', 'bidders'], notCaptured: ['integrations'] },
          bidders: { summary: { totalCount: 10 }, cohorts: [{ count: 10, hasEmail: true, hasPhone: true }] },
          items: { summary: { totalCount: 5 }, shapes: [] },
          ticketPages: [{ index: 0 }],
        },
      };
    },
  });

  const out = await handlers.handleToolCall('mkevent_snapshot', { env: 'dev2', eventId: '501' });
  assert.equal(out.ok, true);
  assert.equal(receivedPayload.eventId, '501');
  assert.equal(receivedPayload.adminEmail, 'qa@example.com');
  assert.equal(out.summary.bidderCount, 10);
  assert.equal(out.summary.itemCount, 5);
  assert.equal(out.summary.ticketPageCount, 1);
});

test('mkevent_create hydrates a Zero-PII EventBlueprint and returns a compact Triage Manifest', async () => {
  let capturedRecipe = null;
  const handlers = createMcpHandlers({
    loadProfiles: makeLoadedProfiles,
    proxyManager: { getProxyUrl: async () => 'http://127.0.0.1:12345/proxy', close: async () => {} },
    createEvent: async (_config, recipe, callbacks) => {
      capturedRecipe = recipe;
      callbacks.onLog({ kind: 'warn', tag: 'settings', msg: 'Minor warning' });
      return {
        eventId: '5999',
        eventSlug: recipe.event.slug,
        adminUrl: `https://cbodev2.com/app/public/admin/${recipe.event.slug}/manage-bidders`,
        publicUrl: `https://${recipe.event.slug}.cbodev2.com`,
      };
    },
  });

  const blueprint = {
    blueprintType: 'mkEvent.EventBlueprint',
    schemaVersion: 1,
    capturedAt: '2026-12-10T10:00:00Z',
    source: { environment: 'dev2', readOnly: true },
    coverage: { captured: ['eventShape', 'bidders', 'items', 'ticketPages'], notCaptured: [] },
    eventShape: { timezone: 'America/Chicago', startOffsetDays: 0, durationDays: 1, onCallOffsetDays: 1 },
    auctionSettings: { maxBidding: true, requireCreditCard: true, salesTaxPercent: '7.5', taxCalculationId: '2', customPaymentTypes: ['Venmo'] },
    bidders: {
      summary: { totalCount: 4, numberedCount: 4, startNumber: 100 },
      cohorts: [
        { count: 3, hasEmail: true, hasPhone: true, phoneRegion: 'US', acceptTexts: true },
        { count: 1, hasEmail: false, hasPhone: false, phoneRegion: null, acceptTexts: false },
      ],
    },
    items: {
      summary: { totalCount: 3, startNumber: 1, categoryCount: 0 },
      shapes: [
        { type: 'silent', statusId: 1, count: 2, startingBidMin: 50, startingBidMax: 100, bidIncrementMin: 10, fmvMin: 200, fmvMax: 300, reserveMax: 0, hasReserveCount: 0, qtyMax: 0, quantityTiers: [] },
        { type: 'donation', statusId: 1, count: 1, startingBidMin: 0, startingBidMax: 0, bidIncrementMin: 0, fmvMin: 0, fmvMax: 0, reserveMax: 0, hasReserveCount: 0, qtyMax: 0, quantityTiers: [] },
      ],
    },
    ticketPages: [
      {
        index: 0,
        active: true,
        settings: { creditCard: true, sendInvoice: true, cash: true, check: true, allowGuestUpdates: true, showQrCode: true },
        individualTickets: [{ price: 100, fairMarketValue: 25, ticketsPerPurchase: 1, availability: 50, visible: true, questionShapes: [] }],
        sponsors: [],
        underwriting: [],
        selections: [],
      },
    ],
    activityShape: {
      ticketPurchases: { total: 5, paymentMix: { credit_card: 5, check: 0, cash: 0, invoice: 0, other: 0 }, withDonationCount: 0 },
    },
  };

  const manifest = await handlers.handleToolCall('mkevent_create', {
    env: 'dev2',
    blueprint,
    name: 'Triage Tax Repro',
    slug: 'triagetaxrepro',
    seed: 7,
  });

  assert.equal(manifest.ok, true);
  assert.equal(manifest.event.id, '5999');
  assert.equal(manifest.event.slug, 'triagetaxrepro');
  assert.equal(manifest.event.ticketUrls.length, 1);
  assert.equal(manifest.seeded.biddersCount, 4);
  assert.equal(manifest.seeded.itemsCount, 3);
  assert.equal(manifest.seeded.safeBidder.hasEmail, false, 'should pick no-contact bidder as safeBidder');
  assert.equal(manifest.seeded.safeBidder.hasPhone, false);
  assert.equal(manifest.appliedSettings.salesTaxPercent, '7.5');
  assert.equal(manifest.appliedSettings.taxCalculationId, '2');
  assert.equal(capturedRecipe.postCreateActivity.enabled, false, 'headless create skips activity by default unless includeActivity=true');
  assert.deepEqual(manifest.warnings, ['[settings] Minor warning']);
});

test('mkevent_create expands ticketPreset="full" and preset-only ticketPages without needing explicit pages[]', async () => {
  const recipes = [];
  const handlers = createMcpHandlers({
    loadProfiles: makeLoadedProfiles,
    proxyManager: { getProxyUrl: async () => 'http://127.0.0.1:12345/proxy', close: async () => {} },
    createEvent: async (_config, recipe) => {
      recipes.push(recipe);
      return { eventId: '6001', eventSlug: recipe.event.slug };
    },
  });

  const m1 = await handlers.handleToolCall('mkevent_create', {
    env: 'dev2',
    name: 'Full Preset Shorthand',
    ticketPreset: 'full',
  });
  assert.equal(m1.ok, true);
  assert.equal(m1.event.ticketUrls.length, 1);
  assert.equal(recipes[0].ticketPages.enabled, true);
  assert.equal(recipes[0].ticketPages.pages[0].underwriting.length, 1, 'full preset includes underwriting');
  assert.equal(recipes[0].ticketPages.pages[0].selections.length, 2, 'full preset includes meal selections');

  await handlers.handleToolCall('mkevent_create', {
    env: 'dev2',
    name: 'Full Preset Object',
    ticketPages: { enabled: true, preset: 'full' },
  });
  assert.equal(recipes[1].ticketPages.pages[0].underwriting.length, 1, 'preset-only ticketPages expands full preset');
  assert.equal(recipes[1].ticketPages.pages[0].selections.length, 2);
});

test('mkevent_patch infers sections and forwards targeted patch to CreationEngine', async () => {
  let capturedSections = null;
  let capturedTarget = null;
  const handlers = createMcpHandlers({
    loadProfiles: makeLoadedProfiles,
    proxyManager: { getProxyUrl: async () => 'http://127.0.0.1:12345/proxy', close: async () => {} },
    patchEvent: async (_config, targetEvent, _recipe, sections) => {
      capturedTarget = targetEvent;
      capturedSections = sections;
      return {
        mode: 'patch',
        eventId: targetEvent.id,
        eventSlug: targetEvent.slug,
        sectionsApplied: ['auctionSettings'],
        biddersAdded: 0,
        itemsAdded: 0,
      };
    },
  });

  const out = await handlers.handleToolCall('mkevent_patch', {
    env: 'dev2',
    eventId: '5999',
    eventSlug: 'triagetaxrepro',
    auctionSettings: { salesTaxPercent: '0', requireCreditCard: false },
  });

  assert.equal(out.ok, true);
  assert.equal(capturedTarget.id, '5999');
  assert.equal(capturedSections.auctionSettings, true);
  assert.equal(capturedSections.bidders, false);
  assert.deepEqual(out.sectionsApplied, ['auctionSettings']);
});

test('mkevent-mcp stdio --self-test passes end-to-end over real JSON-RPC', () => {
  const script = path.join(__dirname, 'mkevent-mcp.cjs');
  const stderr = execFileSync(process.execPath, [script, '--self-test'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.ok(stderr !== undefined);
});
