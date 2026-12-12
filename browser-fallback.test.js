const assert = require('node:assert/strict');
const test = require('node:test');
const fallback = require('./browser-fallback.cjs');

test('resolvePlaywrightCandidate loads the local playwright package', () => {
  const mod = fallback.resolvePlaywrightCandidate('playwright');
  assert.ok(mod);
  assert.equal(typeof mod.chromium.launch, 'function');
});

test('requirePlaywright resolves mkEvent-local Playwright by default', () => {
  const original = process.env.MKEVENT_PLAYWRIGHT_MODULE;
  delete process.env.MKEVENT_PLAYWRIGHT_MODULE;

  try {
    const mod = fallback.requirePlaywright();
    assert.ok(mod);
    assert.equal(typeof mod.chromium.launch, 'function');
  } finally {
    if (original === undefined) delete process.env.MKEVENT_PLAYWRIGHT_MODULE;
    else process.env.MKEVENT_PLAYWRIGHT_MODULE = original;
  }
});

test('requirePlaywright accepts an explicit module override', () => {
  const original = process.env.MKEVENT_PLAYWRIGHT_MODULE;
  process.env.MKEVENT_PLAYWRIGHT_MODULE = 'playwright';

  try {
    const mod = fallback.requirePlaywright();
    assert.ok(mod);
    assert.equal(typeof mod.chromium.launch, 'function');
  } finally {
    if (original === undefined) delete process.env.MKEVENT_PLAYWRIGHT_MODULE;
    else process.env.MKEVENT_PLAYWRIGHT_MODULE = original;
  }
});

test('buildTicketPagePlans preserves first default form and resolves duplicate names', () => {
  const plans = fallback.buildTicketPagePlans({
    enabled: true,
    pages: [
      { formName: 'tix' },
      { formName: 'tix' },
      { formName: 'custom-form' },
      { formName: '' },
    ],
  });

  assert.equal(plans.length, 4);
  assert.equal(plans[0].targetFormName, 'tix');
  assert.equal(plans[0].initialFormName, null);
  assert.equal(plans[1].targetFormName, 'tix_2');
  assert.equal(plans[2].targetFormName, 'custom-form');
  assert.equal(plans[3].targetFormName, 'tix_4');
});

test('resolveSelectionSelectable targets the requested ticket or sponsor and falls back to All', () => {
  const createdTargets = {
    individual: [{ id: '11', name: 'General Admission' }],
    sponsor: [{ id: '22', name: 'Gold Sponsor' }],
  };

  const all = fallback.resolveSelectionSelectable({ showOnType: 'ticket-form', showOnIndex: 0 }, createdTargets, '99');
  assert.deepEqual(all, { id: '99', type: 'ticket-form', label: 'All', warning: null });

  const individual = fallback.resolveSelectionSelectable({ showOnType: 'individual-ticket', showOnIndex: 0 }, createdTargets, '99');
  assert.deepEqual(individual, { id: '11', type: 'individual-ticket', label: 'General Admission (Individual)', warning: null });

  const sponsor = fallback.resolveSelectionSelectable({ showOnType: 'sponsor-ticket', showOnIndex: 0 }, createdTargets, '99');
  assert.deepEqual(sponsor, { id: '22', type: 'sponsor-ticket', label: 'Gold Sponsor (Sponsor)', warning: null });

  const fallbackAll = fallback.resolveSelectionSelectable({ showOnType: 'individual-ticket', showOnIndex: 9 }, createdTargets, '99');
  assert.equal(fallbackAll.id, '99');
  assert.equal(fallbackAll.type, 'ticket-form');
  assert.equal(fallbackAll.label, 'All');
  assert.match(fallbackAll.warning, /falling back to all/i);
});

test('resolvePostCreatePurchaseTarget selects the configured ticket page and purchase target', () => {
  const resolved = fallback.resolvePostCreatePurchaseTarget({
    enabled: true,
    ticketPurchases: {
      pageIndex: 0,
      targetType: 'sponsor-ticket',
      targetIndex: 0,
    },
  }, {
    enabled: true,
    pages: [{
      formName: 'vip',
      individualTickets: [{ name: 'General Admission', ticketsPerPurchase: 2 }],
      sponsors: [{ title: 'Gold Sponsor', ticketsPerPurchase: 8 }],
    }],
  });

  assert.equal(resolved.formName, 'vip');
  assert.equal(resolved.targetType, 'sponsor-ticket');
  assert.equal(resolved.targetLabel, 'Gold Sponsor');
  assert.equal(resolved.guestsPerUnit, 8);
  assert.equal(resolved.warning, null);
});

test('resolvePostCreatePurchaseTarget returns a warning when the requested target does not exist', () => {
  const resolved = fallback.resolvePostCreatePurchaseTarget({
    enabled: true,
    ticketPurchases: {
      pageIndex: 0,
      targetType: 'sponsor-ticket',
      targetIndex: 0,
    },
  }, {
    enabled: true,
    pages: [{
      formName: 'tix',
      individualTickets: [{ name: 'General Admission', ticketsPerPurchase: 2 }],
      sponsors: [],
    }],
  });

  assert.equal(resolved.formName, 'tix');
  assert.equal(resolved.targetConfig, null);
  assert.match(resolved.warning, /no sponsor levels/i);
});

test('resolvePostCreatePurchaseTarget returns mixed candidates when target mode is mixed', () => {
  const resolved = fallback.resolvePostCreatePurchaseTarget({
    enabled: true,
    ticketPurchases: {
      pageIndex: 0,
      targetMode: 'mixed',
    },
  }, {
    enabled: true,
    pages: [{
      formName: 'vip',
      individualTickets: [{ name: 'General Admission', ticketsPerPurchase: 2 }],
      sponsors: [{ title: 'Gold Sponsor', ticketsPerPurchase: 8 }],
    }],
  });

  assert.equal(resolved.targetMode, 'mixed');
  assert.equal(resolved.candidates.length, 2);
  assert.equal(resolved.candidates[0].targetType, 'individual-ticket');
  assert.equal(resolved.candidates[1].targetType, 'sponsor-ticket');
});

test('resolvePostCreatePurchaseTargetForOrdinal rotates mixed targets by purchase index', () => {
  const resolved = fallback.resolvePostCreatePurchaseTarget({
    enabled: true,
    ticketPurchases: {
      pageIndex: 0,
      targetMode: 'mixed',
    },
  }, {
    enabled: true,
    pages: [{
      formName: 'vip',
      individualTickets: [{ name: 'General Admission', ticketsPerPurchase: 2 }],
      sponsors: [{ title: 'Gold Sponsor', ticketsPerPurchase: 8 }],
    }],
  });

  const first = fallback.resolvePostCreatePurchaseTargetForOrdinal(resolved, 0);
  const second = fallback.resolvePostCreatePurchaseTargetForOrdinal(resolved, 1);
  const third = fallback.resolvePostCreatePurchaseTargetForOrdinal(resolved, 2);

  assert.equal(first.targetType, 'individual-ticket');
  assert.equal(second.targetType, 'sponsor-ticket');
  assert.equal(third.targetType, 'individual-ticket');
});

test('resolvePostCreatePurchaseTargetForOrdinal skips $0 tickets for credit card purchases', () => {
  const resolved = fallback.resolvePostCreatePurchaseTarget({
    enabled: true,
    ticketPurchases: { pageIndex: 0, targetMode: 'mixed' },
  }, {
    enabled: true,
    pages: [{
      formName: 'tix',
      individualTickets: [{ name: 'General', price: 100, ticketsPerPurchase: 1 }, { name: 'VIP Free', price: 0, ticketsPerPurchase: 1 }],
      sponsors: [],
    }],
  });

  assert.equal(fallback.resolvePostCreatePurchaseTargetForOrdinal(resolved, 1).targetConfig.price, 0, 'non-card purchases still rotate onto $0 tickets');
  for (const ordinal of [0, 1, 2, 3]) {
    assert.equal(fallback.resolvePostCreatePurchaseTargetForOrdinal(resolved, ordinal, { requirePaid: true }).targetConfig.price, 100);
  }
});

test('buildTicketPurchaseExecutionPlan expands the configured payment mix in deterministic order', () => {
  assert.deepEqual(
    fallback.buildTicketPurchaseExecutionPlan({
      paymentMix: {
        check: 2,
        cash: 1,
        invoice: 1,
        credit_card: 2,
      },
    }),
    ['check', 'check', 'cash', 'invoice', 'credit_card', 'credit_card'],
  );
});

test('createTemporaryCheckoutPage creates an isolated browser context', async () => {
  const calls = [];
  const fakeCheckoutContext = {
    newPage: async () => {
      calls.push('newPage');
      return { id: 'checkout-page' };
    },
    close: async () => {
      calls.push('closeContext');
    },
  };
  const fakeBrowser = {
    newContext: async (options) => {
      calls.push(['newContext', options]);
      return fakeCheckoutContext;
    },
  };
  const fakeReferencePage = {
    context: () => ({
      browser: () => fakeBrowser,
      newPage: async () => {
        throw new Error('should not use existing context newPage');
      },
    }),
  };

  const checkout = await fallback.createTemporaryCheckoutPage(fakeReferencePage);

  assert.deepEqual(checkout.page, { id: 'checkout-page' });
  assert.deepEqual(calls[0], ['newContext', { ignoreHTTPSErrors: true }]);
  assert.equal(calls[1], 'newPage');
  await checkout.close();
  assert.equal(calls[2], 'closeContext');
});

test('gotoResolvedPublicTicketPage navigates directly without admin discovery', async () => {
  const calls = [];
  const fakePage = {
    goto: async (url, options) => {
      calls.push(['goto', url, options]);
    },
    url: () => 'https://event.cbo.bid',
    getByRole: () => ({
      isVisible: async () => false,
    }),
  };

  await fallback.gotoResolvedPublicTicketPage(fakePage, 'https://event.cbo.bid');

  assert.deepEqual(calls, [['goto', 'https://event.cbo.bid', { waitUntil: 'domcontentloaded' }]]);
});

test('findOrganizationEventBySlug recovers event id from org event cards', async () => {
  const calls = [];
  const fakePage = {
    goto: async (url, options) => {
      calls.push(['goto', url, options]);
    },
    waitForLoadState: async (state, options) => {
      calls.push(['waitForLoadState', state, options]);
    },
    evaluate: async (_fn, slug) => {
      calls.push(['evaluate', slug]);
      return { id: '4575', slug, name: 'Recovered Event' };
    },
  };

  const found = await fallback.findOrganizationEventBySlug(
    fakePage,
    'https://cbotriage.bid',
    '2518',
    'CrystalBanquetPackaging',
  );

  assert.deepEqual(found, {
    id: '4575',
    slug: 'crystalbanquetpackaging',
    name: 'Recovered Event',
  });
  assert.equal(calls[0][0], 'goto');
  assert.equal(calls[0][1], 'https://cbotriage.bid/app/public/organizations/2518/events?status=all&sort_by=keyword');
});

test('readOrganizationEventsSummary returns visible org event count and keywords', async () => {
  const fakePage = {
    goto: async () => undefined,
    waitForLoadState: async () => undefined,
    evaluate: async () => ({
      headingText: 'All Events - 10',
      visibleCount: 10,
      cardCount: 10,
      keywords: ['biscuits', 'bodabeedabop'],
    }),
  };

  const summary = await fallback.readOrganizationEventsSummary(fakePage, 'https://cbotriage.bid', '2518');

  assert.equal(summary.headingText, 'All Events - 10');
  assert.equal(summary.visibleCount, 10);
  assert.deepEqual(summary.keywords, ['biscuits', 'bodabeedabop']);
});

test('resolveTicketPurchasePaymentSupport reflects selected ticket page settings', () => {
  assert.deepEqual(
    fallback.resolveTicketPurchasePaymentSupport({
      settings: {
        creditCard: true,
        sendInvoice: false,
        cash: false,
        check: true,
      },
    }),
    {
      check: true,
      cash: false,
      invoice: false,
      credit_card: true,
    },
  );
});

test('buildCheckoutPerson produces distinct full names and SendGrid-validatable emails', () => {
  const seen = new Set();
  for (let index = 0; index < 30; index += 1) {
    const person = fallback.buildCheckoutPerson(index);
    const fullName = `${person.firstName} ${person.lastName}`;
    assert.equal(seen.has(fullName), false);
    assert.match(person.phone, /^555\d{7}$/);
    assert.match(person.email, /^[a-z0-9]+(?:\.[a-z0-9]+)*@sink\.sendgrid\.net$/);
    seen.add(fullName);
  }
});

test('buildTicketPurchaseSeedData derives purchaser and guest counts from the selected target', () => {
  const seeded = fallback.buildTicketPurchaseSeedData(
    { ticketPurchases: { quantity: 2 } },
    { targetIndex: 1, targetType: 'individual-ticket', targetConfig: { ticketsPerPurchase: 3 } },
    4,
  );

  assert.equal(seeded.purchaseType, 'individual');
  assert.equal(seeded.unitCount, 2);
  assert.equal(seeded.expectedGuests, 6);
  assert.equal(seeded.guestSeeds.length, 6);
  assert.equal(typeof seeded.purchaser.firstName, 'string');
  assert.deepEqual(seeded.guestSeeds[0], seeded.purchaser);
  assert.notEqual(
    `${seeded.guestSeeds[1].firstName} ${seeded.guestSeeds[1].lastName}`,
    `${seeded.purchaser.firstName} ${seeded.purchaser.lastName}`,
  );
});

test('buildTicketPurchaseRequestData preserves scraped dataset and computed guests', () => {
  const requestData = fallback.buildTicketPurchaseRequestData(
    {
      purchaseType: 'individual',
      dataset: { id: '55', type: 'individual', price: '125.00', name: 'General Admission' },
      questions: [{ questionId: '9', answer: 'Chicken' }],
    },
    {
      firstName: 'Alex',
      lastName: 'Rivera',
      email: 'alex@example.com',
      phone: '5551234567',
      address: '123 Main St',
      city: 'Miami',
      state: 'Florida',
      postalCode: '33101',
    },
    [{
      firstName: 'Guest',
      lastName: 'One',
      email: 'guest1@example.com',
      phone: '5550000001',
    }],
    2,
    2,
  );

  assert.equal(requestData.paymentMethod, 2);
  assert.equal(requestData.total, 250);
  assert.equal(requestData.purchases[0].current, '2');
  assert.deepEqual(requestData.purchases[0].questions, [{ questionId: '9', answer: 'Chicken' }]);
  assert.equal(requestData.guests.length, 1);
  assert.equal(requestData.guests[0].ticketId, '55');
});

test('filterPostCreateAuctionItems respects the configured item type toggles', () => {
  const items = [
    { id: '1', item_type_id: 10, item_name: 'Silent Item' },
    { id: '2', item_type_id: 20, item_name: 'Live Item' },
    { id: '3', item_type_id: 30, item_name: 'Donation Item' },
  ];

  assert.deepEqual(
    fallback.filterPostCreateAuctionItems(items, { includeSilent: true, includeLive: false }).map((item) => item.id),
    ['1'],
  );
  assert.deepEqual(
    fallback.filterPostCreateAuctionItems(items, { includeSilent: false, includeLive: true }).map((item) => item.id),
    ['2'],
  );
  assert.deepEqual(
    fallback.filterPostCreateAuctionItems(items, { includeSilent: true, includeLive: true }).map((item) => item.id),
    ['1', '2'],
  );
});

test('filterPostCreateDonationItems returns only donation items', () => {
  const items = [
    { id: '1', item_type_id: 10, item_name: 'Silent Item' },
    { id: '2', item_type_id: 30, item_name: 'Fund-a-need' },
    { id: '3', item_type_id: 40, item_name: 'Drink Tickets' },
  ];

  assert.deepEqual(
    fallback.filterPostCreateDonationItems(items).map((item) => item.id),
    ['2'],
  );
});

test('buildAuctionActivityPools intentionally narrows large bidder/item pools', () => {
  const bidders = Array.from({ length: 56 }, (_, index) => ({ id: String(index + 1) }));
  const items = Array.from({ length: 34 }, (_, index) => ({ id: String(index + 1) }));

  const pools = fallback.buildAuctionActivityPools(bidders, items, 12);

  assert.equal(pools.activeBidders.length, 6);
  assert.equal(pools.hotItems.length, 4);
});

test('chooseBidderForAuctionItem prefers a bidder who has not already bid that item', () => {
  const bidders = [{ id: '1' }, { id: '2' }, { id: '3' }];
  const history = new Map([['99', new Set(['1', '2'])]]);
  const lastBidderByItem = new Map([['99', '2']]);

  const bidder = fallback.chooseBidderForAuctionItem(bidders, '99', history, lastBidderByItem);
  assert.equal(bidder.id, '3');
});

test('buildTicketPageItemAttachmentPlans resolves quantity and donation item indexes', () => {
  const plans = fallback.buildTicketPageItemAttachmentPlans({
    enabled: true,
    pages: [
      { formName: 'tix', quantityItemBulkIndexes: [0], quantityItemExactIndexes: [0, 2], donationItemBulkIndexes: [1], donationItemExactIndexes: [0] },
      { formName: 'vip', quantityItemExactIndexes: [1], donationItemExactIndexes: [1] },
    ],
  }, [
    { bulkIndex: 0, id: '100', item_name: 'Bulk Drink Tickets' },
    { exactIndex: 0, id: '101', item_name: 'Drink Tickets' },
    { exactIndex: 1, id: '102', item_name: 'Raffle Bundle' },
  ], [
    { bulkIndex: 1, id: '200', item_name: 'Bulk Mission Fund' },
    { exactIndex: 0, id: '201', item_name: 'Exact Mission Fund' },
  ]);

  assert.equal(plans.length, 2);
  assert.equal(plans[0].formName, 'tix');
  assert.deepEqual(plans[0].resolvedItems.map((item) => item.id), ['100', '101', '200', '201']);
  assert.deepEqual(plans[0].missingQuantityBulkIndexes, []);
  assert.deepEqual(plans[0].missingQuantityExactIndexes, [2]);
  assert.deepEqual(plans[0].missingDonationBulkIndexes, []);
  assert.deepEqual(plans[0].missingDonationExactIndexes, []);
  assert.equal(plans[1].formName, 'vip');
  assert.deepEqual(plans[1].resolvedItems.map((item) => item.id), ['102']);
  assert.deepEqual(plans[1].missingQuantityBulkIndexes, []);
  assert.deepEqual(plans[1].missingQuantityExactIndexes, []);
  assert.deepEqual(plans[1].missingDonationBulkIndexes, []);
  assert.deepEqual(plans[1].missingDonationExactIndexes, [1]);
});

// ── navigateTicketPurchaseSection: navigate by stable data-target ──────────
// Regression: the donation step's visible label is event-customizable (e.g.
// "Make a donation"), so matching the literal label "donation" failed and
// donations were never seeded. We must navigate by the stable data-target attr.
function makeNavFakePage(presentTargets) {
  const clicks = [];
  const locatorFor = (selector) => {
    const match = selector.match(/data-target="([^"]+)"/);
    const target = match ? match[1] : null;
    const present = Boolean(target) && presentTargets.includes(target);
    const self = {
      count: async () => (present ? 1 : 0),
      first() { return self; },
      nth() { return self; },
      click: async () => { clicks.push(selector); },
    };
    return self;
  };
  return {
    clicks,
    locator: (selector) => locatorFor(selector),
    // No accessible-name match available (simulates a renamed label).
    getByRole: () => ({ count: async () => 0, first() { return this; }, click: async () => {} }),
  };
}

test('navigateTicketPurchaseSection navigates by data-target even when the label is renamed', async () => {
  const page = makeNavFakePage(['donation']);
  const ok = await fallback.navigateTicketPurchaseSection(page, 'donation');
  assert.equal(ok, true);
  assert.ok(
    page.clicks.some((selector) => selector.includes('data-target="donation"')),
    'should click an element selected by its data-target attribute',
  );
});

test('navigateTicketPurchaseSection returns false when target is absent and no label matches', async () => {
  const page = makeNavFakePage([]);
  const ok = await fallback.navigateTicketPurchaseSection(page, 'donation');
  assert.equal(ok, false);
});

// ── shouldUseBrowserCheckout: donation purchases must use the browser path ──
test('shouldUseBrowserCheckout routes only credit-card purchases through the browser checkout', () => {
  // Donations ride exclusively on credit-card purchases, so routing is purely by
  // payment method: credit_card -> browser/Stripe, everything else -> fast API.
  assert.equal(fallback.shouldUseBrowserCheckout('credit_card'), true);
  assert.equal(fallback.shouldUseBrowserCheckout('check'), false);
  assert.equal(fallback.shouldUseBrowserCheckout('cash'), false);
  assert.equal(fallback.shouldUseBrowserCheckout('invoice'), false);
});

// ── withRetry: bounded retry for flaky checkout steps ───────────────────────
test('withRetry returns on first success without retrying', async () => {
  let calls = 0;
  const result = await fallback.withRetry(async () => { calls += 1; return 'ok'; }, { attempts: 3 });
  assert.equal(result, 'ok');
  assert.equal(calls, 1);
});

test('withRetry retries a failing call up to the attempt limit then succeeds', async () => {
  let calls = 0;
  const retries = [];
  const result = await fallback.withRetry(
    async () => { calls += 1; if (calls < 3) throw new Error(`boom ${calls}`); return 'recovered'; },
    { attempts: 3, onRetry: (err, attempt) => retries.push(attempt) },
  );
  assert.equal(result, 'recovered');
  assert.equal(calls, 3); // 1 initial + 2 retries
  assert.deepEqual(retries, [1, 2]);
});

test('withRetry throws the last error after exhausting attempts', async () => {
  let calls = 0;
  await assert.rejects(
    () => fallback.withRetry(async () => { calls += 1; throw new Error(`fail ${calls}`); }, { attempts: 3 }),
    /fail 3/,
  );
  assert.equal(calls, 3);
});

test('withRetry respects shouldRetry to avoid retrying non-transient failures', async () => {
  let calls = 0;
  await assert.rejects(
    () => fallback.withRetry(
      async () => { calls += 1; throw new Error('permanent'); },
      { attempts: 3, shouldRetry: () => false },
    ),
    /permanent/,
  );
  assert.equal(calls, 1); // never retried
});

// ── assignDonationFlags: only the first N credit-card purchases donate ──────
test('assignDonationFlags marks the first N credit-card purchases as donating', () => {
  const plan = ['check', 'credit_card', 'cash', 'credit_card', 'credit_card', 'invoice'];
  // donationPurchaseCount = 2 -> first 2 credit_card entries donate, others never
  const flags = fallback.assignDonationFlags(plan, 2);
  assert.deepEqual(flags, [false, true, false, true, false, false]);
});

test('assignDonationFlags never marks non-credit-card purchases', () => {
  const plan = ['check', 'cash', 'invoice'];
  const flags = fallback.assignDonationFlags(plan, 3);
  assert.deepEqual(flags, [false, false, false]);
});

test('assignDonationFlags with 0 donates nothing; with large N caps at credit-card count', () => {
  const plan = ['credit_card', 'credit_card'];
  assert.deepEqual(fallback.assignDonationFlags(plan, 0), [false, false]);
  assert.deepEqual(fallback.assignDonationFlags(plan, 99), [true, true]);
});

// ── ticketPurchaseConcurrencyForPlan: browser plans use browser concurrency ──
test('ticketPurchaseConcurrencyForPlan uses browser concurrency for credit-card/donation plans', () => {
  const api = fallback.API_TICKET_PURCHASE_CONCURRENCY;
  const browser = fallback.CREDIT_CARD_TICKET_PURCHASE_CONCURRENCY;
  assert.equal(typeof browser, 'number');
  // a plan containing any credit-card purchase runs the browser/Stripe checkout
  assert.equal(fallback.ticketPurchaseConcurrencyForPlan(['credit_card', 'check']), browser);
  // a plan with no credit-card purchases uses the fast API concurrency
  assert.equal(fallback.ticketPurchaseConcurrencyForPlan(['check', 'cash', 'invoice']), api);
});

test('buildButlerCheckoutPlan expands per-type counts and warns on unknown types', () => {
  const typeIds = new Map([
    ['venmo', { id: '281', name: 'Venmo' }],
    ['zelle', { id: '282', name: 'Zelle' }],
  ]);
  const { plan, warnings } = fallback.buildButlerCheckoutPlan({ Venmo: 2, Zelle: 1, Missing: 3 }, typeIds);

  assert.deepEqual(plan, [
    { typeName: 'Venmo', typeId: '281' },
    { typeName: 'Venmo', typeId: '281' },
    { typeName: 'Zelle', typeId: '282' },
  ]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /Missing/);
});

test('buildButlerCheckoutPlan rejects non-finite counts and caps expansion at maxTotal', () => {
  const typeIds = new Map([
    ['venmo', { id: '281', name: 'Venmo' }],
    ['zelle', { id: '282', name: 'Zelle' }],
  ]);

  const infinite = fallback.buildButlerCheckoutPlan({ Venmo: Infinity, Zelle: 'Infinity' }, typeIds, 10);
  assert.deepEqual(infinite.plan, []);
  assert.equal(infinite.warnings.length, 2);
  assert.match(infinite.warnings[0].message, /not a usable count/);

  const oversized = fallback.buildButlerCheckoutPlan({ Venmo: 1e9, Zelle: 2 }, typeIds, 5);
  assert.equal(oversized.plan.length, 5);
  assert.ok(oversized.warnings.some((w) => /capped/.test(w.message)));
});

test('buildButlerCheckoutPostData computes totals from rows and JSON-stringifies them', () => {
  const scraped = {
    rows: [
      { itemId: '644788', bidId: '1990465', taxable: '1', taxRate: '7', taxAmount: 1.75, typeId: 40, fmv: '0', quantityCount: '3', quantityPurchased: '1', subTotal: 25 },
      { itemId: '644789', bidId: '1990466,1990467', taxable: '0', taxRate: '0', taxAmount: 0, typeId: 30, fmv: '0', quantityCount: 0, quantityPurchased: '', subTotal: 40 },
    ],
    firstName: 'QA', lastName: 'Automation',
    address: '', address2: '', city: '', state: '', zip: '',
    fmvAmount: 0, bidAmount: 25, donationAmount: 40,
  };

  const postData = fallback.buildButlerCheckoutPostData({
    csrfToken: 'tok123', bidderId: 3398207, scraped, customPaymentTypeId: '281',
  });

  assert.equal(postData.action, 'checkout');
  assert.equal(postData.csrf, 'tok123');
  assert.equal(postData.bidderId, '3398207');
  assert.equal(postData.payTypeId, '99');
  assert.equal(postData.checkOutMethodId, '4');
  assert.equal(postData.checkNumber, '');
  assert.equal(postData.taxAmount, '1.75');
  assert.equal(postData.totalAmount, '66.75'); // 25 + 1.75 + 40
  assert.equal(postData.customPaymentTypeId, '281');
  assert.equal(typeof postData.rows, 'string');
  assert.equal(JSON.parse(postData.rows).length, 2);

  const noType = fallback.buildButlerCheckoutPostData({ csrfToken: 't', bidderId: 1, scraped });
  assert.equal('customPaymentTypeId' in noType, false);
});

test('shouldBlockNonEssentialResource blocks media and analytics while keeping ClickBid, Stripe, and reCAPTCHA untouched', () => {
  assert.equal(fallback.shouldBlockNonEssentialResource('https://cbodev2.com/images/banner.jpg', 'image'), true);
  assert.equal(fallback.shouldBlockNonEssentialResource('https://fonts.gstatic.com/s/font.woff2', 'font'), false);
  assert.equal(fallback.shouldBlockNonEssentialResource('https://d2rlsrxdrfrrn2.cloudfront.net/font.woff2', 'font'), true);
  assert.equal(fallback.shouldBlockNonEssentialResource('https://www.googletagmanager.com/gtag/js?id=G-123', 'script'), true);
  assert.equal(fallback.shouldBlockNonEssentialResource('https://js.stripe.com/v3/', 'script'), false);
  assert.equal(fallback.shouldBlockNonEssentialResource('https://www.google.com/recaptcha/api.js', 'script'), false);
  assert.equal(fallback.shouldBlockNonEssentialResource('https://cbodev2.com/app/public/bidapp/ev/tickets/tix', 'document'), false);
});

test('createReusableCheckoutWorkerPool reuses browser contexts and clears cookies between checkouts', async () => {
  let contextsCreated = 0;
  let cookiesCleared = 0;
  let closed = 0;
  const fakeBrowser = {
    newContext: async () => {
      contextsCreated += 1;
      return {
        route: async () => {},
        newPage: async () => ({ id: contextsCreated }),
        clearCookies: async () => { cookiesCleared += 1; },
        close: async () => { closed += 1; },
      };
    },
  };
  const refPage = { context: () => ({ browser: () => fakeBrowser }) };
  const pool = await fallback.createReusableCheckoutWorkerPool(refPage, 1);

  const s1 = await pool.acquire();
  pool.release(s1);
  const s2 = await pool.acquire();
  pool.release(s2);
  await pool.close();

  assert.equal(contextsCreated, 1);
  assert.equal(s1.page, s2.page);
  assert.equal(cookiesCleared, 2);
  assert.equal(closed, 1);
});

test('navigateTicketPurchaseSection supports split ticket-guests and sponsor-guests targets', async () => {
  const clicked = [];
  const makePage = (targets) => ({
    locator(sel) {
      return {
        first() {
          const matched = targets.some((t) => sel === `input[name="ticket-nav"][data-target="${t}"]`);
          return {
            count: async () => (matched ? 1 : 0),
            click: async () => { clicked.push(sel); },
          };
        },
      };
    },
    getByRole() {
      return {
        count: async () => 0,
        first() { return { count: async () => 0, click: async () => {} }; },
      };
    },
  });

  const page = makePage(['ticket-guests', 'sponsor-guests']);
  assert.equal(await fallback.navigateTicketPurchaseSection(page, 'ticket-guests'), true);
  assert.equal(await fallback.navigateTicketPurchaseSection(page, 'sponsor-guests'), true);
  assert.deepEqual(clicked, [
    'input[name="ticket-nav"][data-target="ticket-guests"]',
    'input[name="ticket-nav"][data-target="sponsor-guests"]',
  ]);
});

test('buildRecaptchaGridRequest builds one Noul per tile over a single grid image', () => {
  const req = fallback.buildRecaptchaGridRequest('buses', 9, 'QUJD');
  assert.equal(req.model, 'jev-preview');
  const ref = req.state.grid;
  assert.deepEqual(req.assets[ref], { type: 'image', format: 'jpg', data_base64: 'QUJD' });
  assert.deepEqual(Object.keys(req.questions), ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9']);
  assert.equal(req.questions.c5.type, 'noul');
  assert.match(req.questions.c5.instructions, /3x3 grid of 9 separate photos/);
  assert.match(req.questions.c5.instructions, /photo 5 \(row 2, column 2\) show buses, even partially\?/);
});

test('buildRecaptchaGridRequest describes 16 tiles as one photo cut into a 4x4 grid', () => {
  const req = fallback.buildRecaptchaGridRequest('a motorcycle', 16, 'QUJD');
  assert.equal(Object.keys(req.questions).length, 16);
  assert.match(req.questions.c16.instructions, /one photo cut into a 4x4 grid of 16 tiles/);
  assert.match(req.questions.c16.instructions, /tile 16 \(row 4, column 4\)/);
});

test('buildRecaptchaGridRequest refuses unknown layouts and neutralises backticks in the target', () => {
  assert.equal(fallback.buildRecaptchaGridRequest('cars', 12, 'QUJD'), null);
  assert.equal(fallback.buildRecaptchaGridRequest('cars', 0, 'QUJD'), null);
  assert.equal(fallback.buildRecaptchaGridRequest('', 9, 'QUJD'), null);
  const req = fallback.buildRecaptchaGridRequest('a `grid` "car"', 9, 'QUJD');
  assert.ok(!req.questions.c1.instructions.includes('`grid` "car"'));
  assert.equal((req.questions.c1.instructions.match(/`/g) || []).length, 2); // only the one `grid` reference
  JSON.parse(JSON.stringify(req));
});

test('pickRecaptchaTiles returns tiles at or above the threshold and ignores malformed answers', () => {
  const answers = { c1: { noul: 0.99 }, c2: { noul: 0.5 }, c3: { noul: 0.49 }, c4: {}, c5: null, c7: { noul: 'high' }, c9: { noul: 0.9 } };
  assert.deepEqual(fallback.pickRecaptchaTiles(answers, 9), [1, 2, 9]);
  assert.deepEqual(fallback.pickRecaptchaTiles(answers, 9, 0.95), [1]);
  assert.deepEqual(fallback.pickRecaptchaTiles(undefined, 9), []);
});

test('askJevForRecaptchaTiles posts the grid to Jev and returns the picked tiles', async () => {
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url, init };
    return { ok: true, status: 200, json: async () => ({ answers: { c2: { noul: 0.99 }, c4: { noul: 0.1 } } }) };
  };
  const tiles = await fallback.askJevForRecaptchaTiles('buses', 9, Buffer.from('ABC'), { apiKey: 'k', fetchImpl });
  assert.deepEqual(tiles, [2]);
  assert.equal(seen.url, 'https://api.typesafe.ai/v1/systemone');
  assert.equal(seen.init.method, 'POST');
  assert.equal(seen.init.headers.Authorization, 'Bearer k');
  assert.equal(seen.init.headers['TypeSafe-Danger-Zone-Images'], 'true');
  assert.equal(JSON.parse(seen.init.body).assets['recaptcha-grid-image'].data_base64, 'QUJD');
  assert.ok(seen.init.signal instanceof AbortSignal);
});

test('askJevForRecaptchaTiles reports HTTP failures, aborts a hung request, and skips unknown layouts', async () => {
  const bad = async () => ({ ok: false, status: 400, text: async () => 'x'.repeat(900) });
  await assert.rejects(
    fallback.askJevForRecaptchaTiles('buses', 9, Buffer.from('A'), { apiKey: 'k', fetchImpl: bad }),
    (err) => /HTTP 400/.test(err.message) && err.message.length < 400,
  );
  const hung = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason));
  });
  await assert.rejects(fallback.askJevForRecaptchaTiles('buses', 9, Buffer.from('A'), { apiKey: 'k', fetchImpl: hung, timeoutMs: 20 }));
  let called = false;
  const never = async () => { called = true; };
  assert.equal(await fallback.askJevForRecaptchaTiles('buses', 12, Buffer.from('A'), { apiKey: 'k', fetchImpl: never }), null);
  assert.equal(called, false);
});

test('solveRecaptcha never throws and reports false when there is no key or no reCAPTCHA', async () => {
  const exploding = { waitForSelector: async () => { throw new Error('boom'); }, waitForURL: () => new Promise(() => {}) };
  assert.equal(await fallback.solveRecaptcha(exploding, { apiKey: '' }), false);
  assert.equal(await fallback.solveRecaptcha(exploding, { apiKey: 'k' }), false);
});

test('solveRecaptcha does not throw when the page goes away after the box is ticked', async () => {
  let counts = 0;
  const anchorFrame = {
    locator: () => ({
      click: async () => {},
      count: async () => { counts += 1; if (counts > 1) throw new Error('frame detached'); return 0; },
    }),
  };
  const page = {
    waitForSelector: async (selector) => {
      if (selector.includes('anchor')) return { contentFrame: async () => anchorFrame };
      throw new Error('timeout');
    },
    waitForURL: () => new Promise(() => {}),
    waitForTimeout: async () => {},
    evaluate: async () => false,
  };
  assert.equal(await fallback.solveRecaptcha(page, { apiKey: 'k' }), false);
});

test('solveRecaptcha keeps the API key out of its stderr log', async () => {
  const page = {
    waitForSelector: async () => ({ contentFrame: async () => { throw new Error('invalid header value "Bearer SECRET-KEY-123"'); } }),
    waitForURL: () => new Promise(() => {}),
  };
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { written.push(String(chunk)); return true; };
  try {
    assert.equal(await fallback.solveRecaptcha(page, { apiKey: 'SECRET-KEY-123' }), false);
  } finally {
    process.stderr.write = original;
  }
  assert.ok(written.join('').includes('reCAPTCHA solver stopped'));
  assert.ok(!written.join('').includes('SECRET-KEY-123'));
});

test('launchCheckoutBrowser uses installed Chrome with the automation flag off on captcha runs', async () => {
  const calls = [];
  const browserType = { name: () => 'chromium', launch: async (options) => { calls.push(options); return 'browser'; } };

  assert.equal(await fallback.launchCheckoutBrowser(browserType, { headed: true, captchaRun: true }), 'browser');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].channel, 'chrome');
  assert.equal(calls[0].headless, false);
  assert.ok(calls[0].args.includes('--disable-blink-features=AutomationControlled'));
  assert.ok(calls[0].args.includes('--ignore-certificate-errors'));
  assert.deepEqual(calls[0].ignoreDefaultArgs, ['--enable-automation']);
});

test('launchCheckoutBrowser keeps the bundled browser when it is not a captcha run or not Chromium', async () => {
  const bundled = { headless: true, args: ['--ignore-certificate-errors'] };
  for (const [name, captchaRun] of [['chromium', false], ['firefox', true]]) {
    const calls = [];
    const browserType = { name: () => name, launch: async (options) => { calls.push(options); return 'browser'; } };
    await fallback.launchCheckoutBrowser(browserType, { headed: false, captchaRun });
    assert.deepEqual(calls, [bundled]);
  }
});

test('launchCheckoutBrowser falls back to the bundled browser when installed Chrome will not start', async () => {
  const calls = [];
  const browserType = {
    name: () => 'chromium',
    launch: async (options) => {
      calls.push(options);
      if (options.channel) throw new Error("Chromium distribution 'chrome' is not found\nmore detail");
      return 'bundled-browser';
    },
  };
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { written.push(String(chunk)); return true; };
  try {
    assert.equal(await fallback.launchCheckoutBrowser(browserType, { headed: true, captchaRun: true }), 'bundled-browser');
  } finally {
    process.stderr.write = original;
  }
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { headless: false, args: ['--ignore-certificate-errors'] });
  assert.ok(written.join('').includes("Chromium distribution 'chrome' is not found"));
  assert.ok(written.join('').includes('bundled Chromium'));
});

// A checkout page whose confirmation modal opens only once Submit has been clicked `opensOnClick` times.
function fakeCheckoutPage(opensOnClick) {
  let submitClicks = 0;
  return {
    submitClicks: () => submitClicks,
    locator: (selector) => {
      if (selector === 'button.submit-payment') return { scrollIntoViewIfNeeded: async () => {}, click: async () => { submitClicks += 1; } };
      if (selector === '#confirmation-modal') return { waitFor: async () => { if (submitClicks < opensOnClick) throw new Error('Timeout'); } };
      return { click: async () => {} };
    },
    evaluate: async () => '',
    waitForURL: async () => {},
    getByRole: () => ({ waitFor: async () => {} }),
  };
}

test('completeTicketCheckout clicks Submit once when the confirmation modal opens', async () => {
  const page = fakeCheckoutPage(1);
  await fallback.completeTicketCheckout(page);
  assert.equal(page.submitClicks(), 1);
});

test('completeTicketCheckout clicks Submit again when the first click does not open the modal', async () => {
  const page = fakeCheckoutPage(2);
  await fallback.completeTicketCheckout(page);
  assert.equal(page.submitClicks(), 2);
});

test('completeTicketCheckout still fails when the modal never opens, after one extra click', async () => {
  const page = fakeCheckoutPage(99);
  await assert.rejects(fallback.completeTicketCheckout(page), /modal did not open after submit/);
  assert.equal(page.submitClicks(), 2);
});

test('completeTicketCheckout clicks Submit and then Checkout again after the reCAPTCHA is solved', async () => {
  let submitClicks = 0;
  let checkoutClicks = 0;
  const tickedAnchor = { locator: () => ({ click: async () => {}, count: async () => 1 }) };
  const page = {
    locator: (selector) => {
      if (selector === 'button.submit-payment') return { scrollIntoViewIfNeeded: async () => {}, click: async () => { submitClicks += 1; } };
      if (selector === '#confirmation-modal') return { waitFor: async () => {} };
      if (selector === '.confirm-checkout') return { click: async () => { checkoutClicks += 1; } };
      throw new Error(`unexpected selector ${selector}`);
    },
    evaluate: async () => '',
    waitForSelector: async () => ({ contentFrame: async () => tickedAnchor }),
    waitForTimeout: async () => {},
    // The solver's own 10 s look for the confirmation page never fires; the final wait only
    // succeeds once the payment has been sent a second time, with the solved captcha.
    waitForURL: (pattern, { timeout }) => {
      if (timeout === 10000) return new Promise(() => {});
      return checkoutClicks >= 2 ? Promise.resolve() : Promise.reject(new Error('Timeout 120000ms exceeded.'));
    },
    getByRole: () => ({ waitFor: async () => {} }),
  };
  const originalKey = process.env.TYPESAFE_API_KEY;
  process.env.TYPESAFE_API_KEY = 'test-key';
  try {
    await fallback.completeTicketCheckout(page, { interactiveRecaptcha: true });
  } finally {
    if (originalKey === undefined) delete process.env.TYPESAFE_API_KEY; else process.env.TYPESAFE_API_KEY = originalKey;
  }
  assert.equal(submitClicks, 2);
  assert.equal(checkoutClicks, 2);
});

// A reCAPTCHA whose grid swaps each clicked photo for a new one on the first `swapLooks` looks,
// after which nothing is left to pick. Verify is accepted only when `acceptVerify` is set.
const tempDirsToClean = [];
process.on('exit', () => {
  for (const dir of tempDirsToClean) {
    try { require('node:fs').rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
});

function fakeSwappingRecaptcha({ swapLooks, acceptVerify }) {
  const state = { looks: 0, verifies: 0, solved: false };
  const anchorFrame = {
    locator: (selector) => ({ click: async () => {}, count: async () => (selector.includes('aria-checked') && state.solved ? 1 : 0) }),
  };
  const challenge = {
    locator: (selector) => {
      if (selector === '.rc-imageselect-tile img') return { first: () => ({ waitFor: async () => {} }) };
      if (selector === '.rc-imageselect-tile') return { count: async () => 9, nth: () => ({ evaluate: async () => false, click: async () => {} }) };
      if (selector === '.rc-imageselect-target') return { screenshot: async () => Buffer.from('grid') };
      if (selector === '#recaptcha-verify-button') return { click: async () => { state.verifies += 1; state.solved = acceptVerify; } };
      if (selector.includes('rc-imageselect-desc')) return { first: () => ({ innerText: async () => 'buses' }) };
      return { count: async () => 0 };
    },
    waitForFunction: async () => {},
  };
  const page = {
    waitForSelector: async (selector) => ({ contentFrame: async () => (selector.includes('bframe') ? challenge : anchorFrame) }),
    waitForURL: () => new Promise(() => {}),
    waitForTimeout: async () => {},
  };
  const fetchImpl = async () => {
    state.looks += 1;
    return { ok: true, json: async () => ({ answers: { c1: { noul: state.looks <= swapLooks ? 0.9 : 0.1 } } }) };
  };
  const gridDir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'mkevent-grid-'));
  tempDirsToClean.push(gridDir);
  return { state, page, options: { apiKey: 'k', fetchImpl, gridDir } };
}

test('solveRecaptcha does not spend its Verify budget on photo swaps', async () => {
  const { state, page, options } = fakeSwappingRecaptcha({ swapLooks: 6, acceptVerify: true });
  assert.equal(await fallback.solveRecaptcha(page, options), true);
  assert.equal(state.looks, 7);
  assert.equal(state.verifies, 1);
});

test('solveRecaptcha gives up after 5 rejected Verify presses', async () => {
  const { state, page, options } = fakeSwappingRecaptcha({ swapLooks: 0, acceptVerify: false });
  assert.equal(await fallback.solveRecaptcha(page, options), false);
  assert.equal(state.verifies, 5);
});

test('solveRecaptcha stops looking at a grid that never stops swapping photos', async () => {
  const { state, page, options } = fakeSwappingRecaptcha({ swapLooks: Infinity, acceptVerify: true });
  assert.equal(await fallback.solveRecaptcha(page, { ...options, maxRounds: 4 }), false);
  assert.equal(state.looks, 4);
  assert.equal(state.verifies, 0);
});

test('solveRecaptcha keeps the grid image it was shown on every round', async () => {
  const { page, options } = fakeSwappingRecaptcha({ swapLooks: 2, acceptVerify: true });
  await fallback.solveRecaptcha(page, options);
  const saved = require('node:fs').readdirSync(options.gridDir).sort();
  assert.equal(saved.length, 3);
  assert.match(saved[0], /^recaptcha-.*-round01-buses-picked-1\.jpg$/);
  assert.match(saved[2], /-round03-buses-picked-none\.jpg$/);
});

// Makes the fake grid return the given screenshots in order, repeating the last one for ever.
function withGridFrames(fake, frames) {
  let shots = 0;
  const challengeLocator = fake.page.waitForSelector;
  fake.page.waitForSelector = async (selector) => {
    const element = await challengeLocator(selector);
    return {
      contentFrame: async () => {
        const frame = await element.contentFrame();
        const locator = frame.locator;
        frame.locator = (inner) => (inner === '.rc-imageselect-target'
          ? { screenshot: async () => { shots += 1; return Buffer.from(frames(shots)); } }
          : locator(inner));
        return frame;
      },
    };
  };
  return () => shots;
}

test('solveRecaptcha waits for the grid to stop changing before asking about it', async () => {
  const fake = fakeSwappingRecaptcha({ swapLooks: 0, acceptVerify: true });
  withGridFrames(fake, (n) => (n < 3 ? `fading-${n}` : 'settled'));
  const sent = [];
  const fetchImpl = fake.options.fetchImpl;
  fake.options.fetchImpl = async (url, init) => { sent.push(JSON.parse(init.body)); return fetchImpl(url, init); };

  assert.equal(await fallback.solveRecaptcha(fake.page, fake.options), true);
  const image = Object.values(sent[0].assets)[0].data_base64;
  assert.equal(Buffer.from(image, 'base64').toString(), 'settled');
});

test('solveRecaptcha stops waiting on a grid that never stops changing', async () => {
  const fake = fakeSwappingRecaptcha({ swapLooks: 0, acceptVerify: true });
  const shots = withGridFrames(fake, (n) => `frame-${n}`);
  assert.equal(await fallback.solveRecaptcha(fake.page, fake.options), true);
  assert.ok(shots() > 2 && shots() <= 25, `took ${shots()} screenshots`);
});

// Makes the fake's image challenge appear only once the "I'm not a robot" box has been clicked `needed` times.
function withDeafCheckbox(fake, needed) {
  let boxClicks = 0;
  const waitForSelector = fake.page.waitForSelector;
  fake.page.waitForSelector = async (selector) => {
    if (selector.includes('bframe')) {
      if (boxClicks < needed) throw new Error('Timeout');
      return waitForSelector(selector);
    }
    const element = await waitForSelector(selector);
    return {
      contentFrame: async () => {
        const frame = await element.contentFrame();
        const locator = frame.locator;
        return {
          locator: (inner) => (inner === '#recaptcha-anchor' ? { ...locator(inner), click: async () => { boxClicks += 1; } } : locator(inner)),
        };
      },
    };
  };
  return () => boxClicks;
}

test('solveRecaptcha clicks the box again when the first click brings up no challenge', async () => {
  const fake = fakeSwappingRecaptcha({ swapLooks: 0, acceptVerify: true });
  const boxClicks = withDeafCheckbox(fake, 2);
  assert.equal(await fallback.solveRecaptcha(fake.page, fake.options), true);
  assert.equal(boxClicks(), 2);
});

test('solveRecaptcha gives up on a box that ignores two clicks', async () => {
  const fake = fakeSwappingRecaptcha({ swapLooks: 0, acceptVerify: true });
  const boxClicks = withDeafCheckbox(fake, 99);
  assert.equal(await fallback.solveRecaptcha(fake.page, fake.options), false);
  assert.equal(boxClicks(), 2);
});

// A fake Stripe card frame whose ZIP field is not showing when first checked.
function fakeStripeCardPage({ zipAppears }) {
  const filled = {};
  const field = (placeholder) => ({
    fill: async (value) => { filled[placeholder] = value; },
    isVisible: async () => false,
    waitFor: async () => { if (placeholder === '12345' && !zipAppears) throw new Error('Timeout'); },
  });
  return {
    filled,
    frameLocator: () => ({ first: () => ({ getByPlaceholder: field }) }),
    locator: () => ({ waitFor: async () => {} }),
  };
}

test('fillStripeCard fills the ZIP when its field shows up a moment late', async () => {
  const page = fakeStripeCardPage({ zipAppears: true });
  await fallback.fillStripeCard(page);
  assert.equal(page.filled['12345'], '33101');
});

test('fillStripeCard goes on without a ZIP when the card form has no ZIP field', async () => {
  const page = fakeStripeCardPage({ zipAppears: false });
  await fallback.fillStripeCard(page);
  assert.equal(page.filled['1234 1234 1234 1234'], '4242424242424242');
  assert.equal('12345' in page.filled, false);
});

// A fake checkout page whose Submit click fails, as Playwright's does when the button never becomes clickable.
function fakeStuckSubmitPage({ disabled }) {
  const input = (placeholder, value, invalid = false) => ({
    tagName: 'INPUT', type: 'text', placeholder, value, offsetParent: {}, getAttribute: (name) => (name === 'aria-invalid' && invalid ? 'true' : null),
  });
  const cardFields = [
    input('1234 1234 1234 1234', '4242 4242 4242 4242'),
    input('MM / YY', '12 / 30'),
    input('CVC', '123'),
    { tagName: 'SELECT', type: 'select-one', name: 'country', value: 'US', offsetParent: {}, getAttribute: () => null },
    input('12345', '', true),
    input('', ''),
  ];
  const screenshots = [];
  return {
    screenshots,
    locator: (selector) => {
      if (selector === 'button.submit-payment') {
        return { scrollIntoViewIfNeeded: async () => {}, click: async () => { throw new Error('locator.click: Timeout 30000ms exceeded.'); }, isDisabled: async () => disabled };
      }
      return { waitFor: async () => {} };
    },
    frameLocator: () => ({ first: () => ({ locator: () => ({ evaluateAll: async (fn) => fn(cardFields) }) }) }),
    screenshot: async ({ path }) => { screenshots.push(path); },
  };
}

test('completeTicketCheckout reports the card form and saves a screenshot when Submit stays disabled', async () => {
  const logDir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'mkevent-submit-'));
  tempDirsToClean.push(logDir);
  const page = fakeStuckSubmitPage({ disabled: true });
  let message = '';
  await fallback.completeTicketCheckout(page, { logDir }).catch((err) => { message = err.message; });

  assert.match(message, /Submit stayed disabled/);
  assert.match(message, /12345: empty, marked invalid/);
  assert.match(message, /country: "US"/);
  assert.match(message, /1234 1234 1234 1234: 19 characters/);
  assert.doesNotMatch(message, /4242/, 'card digits stay out of the log');
  assert.doesNotMatch(message, /; : empty/, 'unlabelled helper inputs are left out');
  assert.equal(page.screenshots.length, 1);
  assert.ok(page.screenshots[0].startsWith(logDir) && message.includes(page.screenshots[0]));
});

test('completeTicketCheckout passes on the original error when Submit fails for another reason', async () => {
  const page = fakeStuckSubmitPage({ disabled: false });
  await assert.rejects(fallback.completeTicketCheckout(page), /Timeout 30000ms exceeded/);
  assert.equal(page.screenshots.length, 0);
});

test('createReusableCheckoutWorkerPool accepts a Browser directly and closes partial contexts on error', async () => {
  let closed = 0;
  let created = 0;
  const fakeBrowser = {
    newContext: async () => {
      created += 1;
      if (created === 2) throw new Error('boom on second slot');
      return {
        newPage: async () => ({ url: () => 'about:blank' }),
        clearCookies: async () => {},
        close: async () => { closed += 1; },
      };
    },
  };
  await assert.rejects(() => fallback.createReusableCheckoutWorkerPool(fakeBrowser, 2, { blockNonEssential: false }), /boom on second slot/);
  assert.equal(closed, 1, 'partial contexts must be closed if slot creation fails');
});

test('setCheckoutWindowState hides off-screen and restores onscreen via CDP and focuses on normal', async () => {
  const calls = [];
  let detached = 0;
  let broughtToFront = 0;
  const fakePage = {
    bringToFront: async () => { broughtToFront += 1; },
    context: () => ({
      newCDPSession: async () => ({
        send: async (method, params) => {
          calls.push([method, params]);
          if (method === 'Browser.getWindowForTarget') return { windowId: 42 };
          return {};
        },
        detach: async () => { detached += 1; },
      }),
    }),
  };

  assert.equal(await fallback.setCheckoutWindowState(fakePage, 'hidden'), true);
  assert.equal(broughtToFront, 0);
  assert.equal(await fallback.setCheckoutWindowState(fakePage, 'normal'), true);
  assert.equal(broughtToFront, 1);
  assert.equal(detached, 2);
  assert.deepEqual(calls, [
    ['Browser.getWindowForTarget', undefined],
    ['Browser.setWindowBounds', { windowId: 42, bounds: { left: -32000, top: -32000, width: 1280, height: 900, windowState: 'normal' } }],
    ['Browser.getWindowForTarget', undefined],
    ['Browser.setWindowBounds', { windowId: 42, bounds: { left: 120, top: 80, width: 1280, height: 900, windowState: 'normal' } }],
  ]);
});

test('completeTicketCheckout keeps window hidden when no reCAPTCHA appears and reveals it when one does', async () => {
  const originalKey = process.env.TYPESAFE_API_KEY;
  delete process.env.TYPESAFE_API_KEY;
  try {
    const makePage = ({ captchaAppears }) => {
      const boundsLog = [];
      let confirmWaitCount = 0;
      return {
        boundsLog,
        bringToFront: async () => {},
        context: () => ({
          newCDPSession: async () => ({
            send: async (method, params) => {
              if (method === 'Browser.getWindowForTarget') return { windowId: 7 };
              if (method === 'Browser.setWindowBounds') boundsLog.push(params.bounds.left);
              return {};
            },
            detach: async () => {},
          }),
        }),
        locator: (selector) => {
          if (selector === 'button.submit-payment') return { scrollIntoViewIfNeeded: async () => {}, click: async () => {} };
          if (selector === '#confirmation-modal') return { waitFor: async () => {} };
          return { click: async () => {} };
        },
        evaluate: async () => '',
        waitForSelector: () => (captchaAppears ? Promise.resolve({}) : new Promise(() => {})),
        waitForURL: () => {
          confirmWaitCount += 1;
          if (captchaAppears && confirmWaitCount === 1) return new Promise(() => {});
          return Promise.resolve();
        },
        getByRole: () => ({ waitFor: async () => {} }),
      };
    };

    const cleanPage = makePage({ captchaAppears: false });
    await fallback.completeTicketCheckout(cleanPage, { interactiveRecaptcha: true, hideUntilCaptcha: true });
    assert.deepEqual(cleanPage.boundsLog, [], 'window must stay off-screen when no reCAPTCHA appears');

    const captchaPage = makePage({ captchaAppears: true });
    await fallback.completeTicketCheckout(captchaPage, { interactiveRecaptcha: true, hideUntilCaptcha: true });
    assert.deepEqual(captchaPage.boundsLog, [120, -32000], 'window should snap onscreen on reCAPTCHA and hide off-screen once confirmed');
  } finally {
    if (originalKey !== undefined) process.env.TYPESAFE_API_KEY = originalKey;
  }
});
