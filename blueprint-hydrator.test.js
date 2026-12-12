const test = require('node:test');
const assert = require('node:assert/strict');
const model = require('./event-model.js');
const hydrator = require('./blueprint-hydrator.js');

test('isEventBlueprint distinguishes blueprints from normal recipes', () => {
  assert.equal(hydrator.isEventBlueprint({ blueprintType: 'mkEvent.EventBlueprint', schemaVersion: 1 }), true);
  assert.equal(hydrator.isEventBlueprint({ version: 1, event: {} }), false);
  assert.equal(hydrator.isEventBlueprint(null), false);
});

test('hydrateBlueprintToConfig produces a valid, synthetic mkEvent config and buildable recipe', () => {
  const blueprint = {
    blueprintType: 'mkEvent.EventBlueprint',
    schemaVersion: 1,
    capturedAt: '2026-12-09T20:00:00Z',
    source: { environment: 'stage', readOnly: true },
    coverage: {
      captured: ['eventShape', 'auctionSettings', 'bidders', 'items', 'ticketPages', 'activityShape'],
      notCaptured: ['integrations'],
    },
    eventShape: {
      timezone: 'America/Chicago',
      startOffsetDays: 0,
      durationDays: 3,
      onCallOffsetDays: 3,
      hasContactPhone: true,
    },
    auctionSettings: {
      hasMerchantAccount: true,
      maxBidding: true,
      allowBidderRegistration: true,
      enableTextToRegister: false,
      requireAddress: true,
      requireCreditCard: true,
      startingBidderNumber: '200',
      adminFeePercent: '3.5',
      allowAdminFeeOptOut: true,
      hasAdminFeeDescription: true,
      enableCrypto: true,
      enableLink: true,
      mobileCheckout: true,
      chargeQuantityImmediately: true,
      autoAssignBidderNumber: true,
      requireBidderNumberAtCheckin: false,
      salesTaxPercent: '6.25',
      taxCalculationId: '2',
      showFmvPreview: true,
      showFmvBrowse: false,
      showFmvReceipt: true,
      customPaymentTypeCount: 2,
      customPaymentTypes: ['Venmo', 'Zelle'],
    },
    bidders: {
      summary: { totalCount: 3, numberedCount: 3, startNumber: 200 },
      cohorts: [
        { count: 2, hasEmail: true, hasPhone: true, phoneRegion: 'US', hasAddress: true, hasCardOnFile: true, isCheckedIn: true, acceptTexts: true },
        { count: 1, hasEmail: false, hasPhone: true, phoneRegion: 'CA', hasAddress: false, hasCardOnFile: false, isCheckedIn: false, acceptTexts: false },
      ],
    },
    items: {
      summary: { totalCount: 3, startNumber: 10, categoryCount: 1 },
      shapes: [
        { type: 'silent', statusId: 1, count: 2, startingBidMin: 100, startingBidMax: 200, bidIncrementMin: 25, bidIncrementMax: 25, fmvMin: 400, fmvMax: 500, reserveMax: 0, hasReserveCount: 0, qtyMax: 0, quantityTiers: [] },
        { type: 'quantity', statusId: 1, count: 1, startingBidMin: 0, startingBidMax: 0, bidIncrementMin: 0, bidIncrementMax: 0, fmvMin: 0, fmvMax: 0, reserveMax: 0, hasReserveCount: 0, qtyMax: 40, quantityTiers: [{ quantity: 1, price: 25 }, { quantity: 5, price: 100 }] },
      ],
    },
    ticketPages: [
      {
        index: 0,
        active: true,
        settings: { creditCard: true, sendInvoice: true, cash: false, check: true, allowGuestUpdates: true, showQrCode: true },
        individualTickets: [
          {
            price: 125,
            fairMarketValue: 40,
            ticketsPerPurchase: 1,
            availability: 50,
            visible: true,
            questionShapes: [{ type: 'dropdown', showOn: 'guest', required: true, isActive: true, optionCount: 3 }],
          },
        ],
        sponsors: [{ price: 1500, fairMarketValue: 200, ticketsPerPurchase: 8, availability: 5, visible: true, questionShapes: [] }],
        underwriting: [],
        selections: [{ showOnType: 'ticket-form', hasDescription: true }],
      },
    ],
    activityShape: {
      ticketPurchases: { total: 4, paymentMix: { credit_card: 2, check: 2, cash: 0, invoice: 0, other: 0 }, withDonationCount: 1 },
      auctionActivity: { totalBids: 5, silentBidCount: 5, liveBidCount: 0, maxBidCount: 2 },
      donationActivity: { totalDonations: 2, anonymousCount: 1, amountMin: 25, amountMax: 100 },
    },
  };

  const hydrated = hydrator.hydrateBlueprintToConfig(model.DEFAULT_CONFIG, {
    ...blueprint,
    eventShape: { ...blueprint.eventShape, hasContactPhone: false },
  }, {
    seed: 42,
    todayDateOnly: '2026-12-10',
    name: 'Spring Repro Gala',
    slug: 'springreprogala',
    model,
  });

  const cfg = hydrated.config;
  assert.equal(cfg.basics.name, 'Spring Repro Gala');
  assert.equal(cfg.basics.slug, 'springreprogala');
  assert.equal(cfg.basics.startDate, '2026-12-10');
  assert.equal(cfg.basics.endDate, '2026-12-13');
  assert.equal(cfg.basics.timezone, 'America/Chicago');
  assert.ok(cfg.basics.contactEmail.endsWith('@sink.sendgrid.net'));
  assert.ok(cfg.basics.contactPhone.length >= 10, 'must always populate synthetic contactPhone so Event Basics is ready');

  // Exact heterogeneous bidder cohorts preserved
  assert.equal(cfg.bidders.activeTab, 'exact');
  assert.equal(cfg.bidders.exact.records.length, 3);
  assert.ok(cfg.bidders.exact.records[0].email.endsWith('@sink.sendgrid.net'));
  assert.equal(cfg.bidders.exact.records[2].email, '', 'phone-only cohort keeps blank email');
  assert.ok(cfg.bidders.exact.records[2].phone.startsWith('416555'), 'CA cohort gets Canadian phone');

  // Auction settings including new tax/FMV/checkout fields
  assert.equal(cfg.auctionSettings.salesTaxPercent, '6.25');
  assert.equal(cfg.auctionSettings.taxCalculationId, '2');
  assert.equal(cfg.auctionSettings.showFmvPreview, true);
  assert.equal(cfg.auctionSettings.showFmvBrowse, false);
  assert.deepEqual(cfg.auctionSettings.customPaymentTypes, ['Venmo', 'Zelle']);

  // Items + quantity tiers
  assert.equal(cfg.items.activeTab, 'exact');
  assert.equal(cfg.items.exact.records.length, 3);
  const qtyItem = cfg.items.exact.records.find((i) => i.type === 'quantity');
  assert.equal(qtyItem.qty, 40);
  assert.equal(qtyItem.quantity_tiers.length, 2);

  // Ticket pages + synthetic questions
  assert.equal(cfg.ticketPages.enabled, true);
  assert.equal(cfg.ticketPages.pages[0].individualTickets[0].price, 125);
  assert.equal(cfg.ticketPages.pages[0].individualTickets[0].customQuestions[0].answers.length, 3);

  // Builds cleanly into a full EventModel recipe
  const recipe = model.buildRecipe(cfg);
  assert.equal(recipe.bidders.count, 3);
  assert.equal(recipe.items.count, 3);
  assert.equal(recipe.ticketPages.enabled, true);
  assert.equal(recipe.postCreateActivity.enabled, true);
  assert.equal(recipe.postCreateActivity.ticketPurchases.paymentMix.credit_card, 2);
});

test('hydrateBlueprintToConfig attaches the cloned donation item to ticket pages that had a donation section', () => {
  const blueprint = {
    blueprintType: 'mkEvent.EventBlueprint',
    schemaVersion: 1,
    eventShape: { timezone: 'America/Chicago', startOffsetDays: 0, durationDays: 1 },
    bidders: { summary: { totalCount: 1 }, cohorts: [{ count: 1, hasEmail: true, hasPhone: true, phoneRegion: 'US' }] },
    items: {
      summary: { totalCount: 3, startNumber: 1 },
      shapes: [
        { type: 'silent', statusId: 1, count: 2, startingBidMin: 10, startingBidMax: 10, bidIncrementMin: 5, fmvMin: 0, fmvMax: 0 },
        { type: 'donation', statusId: 1, count: 1, startingBidMin: 0, startingBidMax: 0, bidIncrementMin: 0, fmvMin: 0, fmvMax: 0 },
      ],
    },
    ticketPages: [
      { index: 0, settings: { creditCard: true }, individualTickets: [{ price: 50 }], hasDonationSection: true },
      { index: 1, settings: { creditCard: true }, individualTickets: [{ price: 50 }], hasDonationSection: false },
    ],
  };

  const { config } = hydrator.hydrateBlueprintToConfig(model.DEFAULT_CONFIG, blueprint, { seed: 1, todayDateOnly: '2026-12-10', model });
  const donationIndex = config.items.activeTab === 'exact'
    ? config.items.exact.records.findIndex((r) => r.type === 'donation')
    : config.items.bulk.silentCount + config.items.bulk.liveCount;
  const field = config.items.activeTab === 'exact' ? 'donationItemExactIndexes' : 'donationItemBulkIndexes';
  assert.deepEqual(config.ticketPages.pages[0][field], [donationIndex]);
  assert.deepEqual(config.ticketPages.pages[1][field], []);

  // Survives event-model's type-based pruning
  const pruned = model.pruneTicketPagesForItems(config.ticketPages, config.items);
  assert.deepEqual(pruned.ticketPages.pages[0][field], [donationIndex]);
  assert.equal(pruned.drops.length, 0);
});

test('hydrateBlueprintToConfig synthesizes unique phones and emails across large heterogeneous cohorts', () => {
  const blueprint = {
    blueprintType: 'mkEvent.EventBlueprint',
    schemaVersion: 1,
    capturedAt: '2026-12-10T20:00:00Z',
    source: { environment: 'dev2', readOnly: true },
    coverage: { captured: ['eventShape', 'bidders'], notCaptured: [] },
    eventShape: { timezone: 'America/New_York', startOffsetDays: 0, durationDays: 0, onCallOffsetDays: 0 },
    bidders: {
      summary: { totalCount: 120, numberedCount: 120, startNumber: 100 },
      cohorts: [
        { count: 60, hasEmail: true, hasPhone: true, phoneRegion: 'US', acceptTexts: true },
        { count: 40, hasEmail: true, hasPhone: true, phoneRegion: 'CA', acceptTexts: true },
        { count: 20, hasEmail: true, hasPhone: false, phoneRegion: null, acceptTexts: false },
      ],
    },
    items: { summary: { totalCount: 0, startNumber: 1, categoryCount: 0 }, shapes: [] },
    ticketPages: [],
  };

  const hydrated = hydrator.hydrateBlueprintToConfig(model.DEFAULT_CONFIG, blueprint, {
    seed: 123,
    name: 'Cohort Check',
    slug: 'cohortcheck',
    model,
  });

  const records = hydrated.config.bidders.exact.records;
  assert.equal(records.length, 120);
  const emails = records.map((r) => r.email).filter(Boolean);
  const phones = records.map((r) => r.phone.replace(/\D/g, '')).filter(Boolean);
  assert.equal(emails.length, 120);
  assert.equal(new Set(emails).size, 120, 'all synthetic emails must be unique');
  assert.equal(phones.length, 100, 'only cohorts with hasPhone=true get phones');
  assert.equal(new Set(phones).size, 100, 'all synthetic phones must be unique (ClickBid enforces distinct)');
});

test('hydrateBlueprintToConfig promotes invisible/closed items to Active when seeding activity', () => {
  const blueprint = {
    blueprintType: 'mkEvent.EventBlueprint',
    schemaVersion: 1,
    capturedAt: '2026-12-10T20:00:00Z',
    source: { environment: 'dev2', readOnly: true },
    coverage: { captured: ['eventShape', 'items', 'auctionSettings', 'activityShape'], notCaptured: [] },
    eventShape: { timezone: 'America/Detroit', startOffsetDays: -30, durationDays: 0, onCallOffsetDays: 0 },
    auctionSettings: { customPaymentTypes: ['FUNNY MONEY'] },
    bidders: { summary: { totalCount: 5, numberedCount: 5, startNumber: 100 }, cohorts: [{ count: 5, hasEmail: true, hasPhone: true, phoneRegion: 'US', acceptTexts: true }] },
    items: {
      summary: { totalCount: 3, startNumber: 100, categoryCount: 2 },
      shapes: [
        { type: 'silent', statusId: 6, count: 1, startingBidMin: 100, startingBidMax: 100, bidIncrementMin: 20, bidIncrementMax: 20, fmvMin: 300, fmvMax: 300 },
        { type: 'quantity', statusId: 6, count: 1, startingBidMin: 25, startingBidMax: 25, bidIncrementMin: 1, bidIncrementMax: 1, fmvMin: 25, fmvMax: 25, qtyMax: 10 },
        { type: 'donation', statusId: 6, count: 1, startingBidMin: 1, startingBidMax: 1, bidIncrementMin: 1, bidIncrementMax: 1, fmvMin: 0, fmvMax: 0 },
      ],
    },
    ticketPages: [],
    activityShape: {
      ticketPurchases: { total: 0, paymentMix: { credit_card: 0, check: 0, cash: 0, invoice: 0, other: 0 }, withDonationCount: 0 },
      auctionActivity: { totalBids: 4, silentBidCount: 0, liveBidCount: 0, maxBidCount: 0 },
      donationActivity: { totalDonations: 2, anonymousCount: 0, amountMin: 25, amountMax: 100 },
      butlerCheckouts: { totalCheckouts: 2, customCheckoutCount: 1, byPayTypeId: { '99': 1 } },
    },
  };

  const hydrated = hydrator.hydrateBlueprintToConfig(model.DEFAULT_CONFIG, blueprint, {
    seed: 99,
    name: 'Closed Clone Test',
    slug: 'closedclonetest',
    model,
  });

  const silent = hydrated.config.items.exact.records.find((r) => r.type === 'silent');
  const donation = hydrated.config.items.exact.records.find((r) => r.type === 'donation');
  const qty = hydrated.config.items.exact.records.find((r) => r.type === 'quantity');
  assert.equal(silent.status_id, 1, 'silent item promoted to Active so post-create bids succeed');
  assert.equal(donation.status_id, 1, 'donation item promoted to Active so post-create donations succeed');
  assert.equal(qty.status_id, 6, 'non-targeted quantity item preserves its original status');
  assert.equal(hydrated.config.postCreateActivity.butlerCheckouts.enabled, false);
});
