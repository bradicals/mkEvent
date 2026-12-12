const test = require('node:test');
const assert = require('node:assert/strict');
const {
  BLUEPRINT_TYPE,
  BLUEPRINT_SCHEMA_VERSION,
  assertReadOnlyGet,
  assertBlueprintZeroPii,
  snapshotEvent,
} = require('./snapshot-engine.cjs');

function res({ status = 200, body = '', location = null, cookies = [] } = {}) {
  const map = new Map();
  if (location) map.set('location', location);
  return {
    status,
    headers: {
      get: (k) => map.get(String(k).toLowerCase()) || null,
      getSetCookie: () => cookies,
    },
    text: async () => body,
  };
}

test('assertReadOnlyGet rejects non-GET methods and side-effecting livestream_settings.php', () => {
  assert.doesNotThrow(() => assertReadOnlyGet('https://cbodev2.com/api/v4/events/1', 'GET'));
  assert.throws(() => assertReadOnlyGet('https://cbodev2.com/api/v4/events/1', 'POST'), /strictly read-only/i);
  assert.throws(() => assertReadOnlyGet('https://cbodev2.com/api/v4/events/1', 'DELETE'), /strictly read-only/i);
  assert.throws(() => assertReadOnlyGet('https://cbodev2.com/admin/livestream_settings.php', 'GET'), /side-effecting GET/i);
});

test('assertBlueprintZeroPii blocks emails, phone/card digits, URLs, long text, and unallowlisted keys without echoing raw PII', () => {
  const valid = {
    blueprintType: BLUEPRINT_TYPE,
    schemaVersion: BLUEPRINT_SCHEMA_VERSION,
    capturedAt: '2026-12-09T20:00:00Z',
    source: { environment: 'dev2', readOnly: true },
    coverage: { captured: ['eventShape'], notCaptured: [] },
    eventShape: { timezone: 'America/New_York' },
  };
  assert.equal(assertBlueprintZeroPii(valid), true);

  assert.throws(
    () => assertBlueprintZeroPii({ ...valid, rawCustomerNotes: 'secret' }),
    /unallowlisted top-level key/i,
  );
  assert.throws(
    () => assertBlueprintZeroPii({ ...valid, eventShape: { timezone: 'secret.donor@realbank.com' } }),
    (err) => /email-like/i.test(err.message) && !err.message.includes('realbank.com'),
  );
  assert.throws(
    () => assertBlueprintZeroPii({ ...valid, eventShape: { timezone: '4111-2222-3333-4444' } }),
    (err) => /digit sequence/i.test(err.message) && !err.message.includes('4111'),
  );
  assert.throws(
    () => assertBlueprintZeroPii({ ...valid, eventShape: { timezone: 'https://s3.amazonaws.com/bucket/private.jpg' } }),
    (err) => /URL detected/i.test(err.message) && !err.message.includes('amazonaws'),
  );
});

test('snapshotEvent projects full event into Zero-PII EventBlueprint and strips EVERY sentinel PII string', async () => {
  const SENTINELS = [
    'Secret Charity Gala 2026',
    'secretgala2026',
    'Real Donor Foundation LLC',
    'Margaret',
    'Thatcher-Real',
    'margaret.real@donorcorp.org',
    '3125559876',
    '4165558899',
    '742 Evergreen Terrace',
    'Springfield',
    'cus_REALSTRIPE999',
    '4242',
    'Private Beachfront Villa at 123 Ocean Ave owned by John Doe',
    'https://cdn.example.org/private-donor-photo.jpg',
    'VIP_TABLE_ROTHSCHILD',
    '98-7654321',
    'G-REALANALYTICS9',
    'support@donorcorp.org',
    'Contact Jane at 312-555-0199 for receipts',
    'vip-email@badtype.com',
    'Do you sit with Senator Smith?',
    'Gold VIP Sponsor Real Name',
  ];

  const requestedUrls = [];
  const fetchImpl = async (url, opts = {}) => {
    requestedUrls.push(url);
    const method = (opts.method || 'GET').toUpperCase();
    // Admin login handshake
    if (url.endsWith('/admin/login.php') || url.endsWith('/admin/index.php')) {
      if (method === 'GET') {
        return res({ status: 200, body: '<form action="/admin/index.php"><input name="username"><input type="password" name="password"></form>' });
      }
      return res({ status: 302, location: '/admin/welcome.php', cookies: ['PHPSESSID=snap-sid; path=/'] });
    }
    if (url.includes('/admin/welcome.php')) {
      return res({ status: 200, body: '<html>welcome</html>' });
    }
    if (url.includes('/admin/auction_settings.php')) {
      return res({
        status: 200,
        body: `
          <html>
            <form id="auction-settings-form">
              <select name="pay_method_id"><option value="40" selected>Stripe</option></select>
              <select name="max_bidding"><option value="1" selected>Yes</option></select>
              <select name="show_register"><option value="1" selected>Yes</option></select>
              <select name="enable_ttr"><option value="0" selected>No</option></select>
              <select name="require_address"><option value="1" selected>Yes</option></select>
              <select name="require_cc"><option value="1" selected>Yes</option></select>
              <input name="start_bidder_number" value="200">
              <input name="cc_fees" value="3.5">
              <select name="cc_fee_optout"><option value="1" selected>Yes</option></select>
              <input name="cc_fee_description" value="Contact Jane at 312-555-0199 for receipts">
              <select name="enable-crypto"><option value="1" selected>Yes</option></select>
              <select name="enable-link"><option value="1" selected>Yes</option></select>
              <select name="mobile_checkout"><option value="1" selected>Yes</option></select>
              <select name="quantity_charge_immediately"><option value="1" selected>Yes</option></select>
              <select name="auto_assign_bidder_number"><option value="1" selected>Yes</option></select>
              <select name="require_bidder_number_at_checkin"><option value="0" selected>No</option></select>
              <input name="state_sales_tax" value="6.25">
              <select name="tax_calculation_id"><option value="2" selected>Full</option></select>
              <input name="tax_id" value="98-7654321">
              <select name="show_fmv_preview"><option value="1" selected>Yes</option></select>
              <select name="show_fmv_browse"><option value="0" selected>No</option></select>
              <select name="show_fmv_receipt"><option value="1" selected>Yes</option></select>
            </form>
            <div class="row custom-payment-type-row" data-id="1"><input name="custom-payment-type" value="Venmo"></div>
            <div class="row custom-payment-type-row" data-id="2"><input name="custom-payment-type" value="vip-email@badtype.com"></div>
          </html>
        `,
      });
    }
    if (url.includes('/table-seating/fetch-tables')) {
      return res({
        status: 200,
        body: JSON.stringify({
          event_tables: [
            { table_number: 1, table_name: 'VIP_TABLE_ROTHSCHILD', table_shape: 'round', capacity: 8 },
            { table_number: 2, table_name: 'Table 2', table_shape: 'rect', capacity: 10 },
          ],
        }),
      });
    }
    if (url.includes('/table-seating/get-default-capacity')) {
      return res({ status: 200, body: JSON.stringify({ default_capacity: 8, table_seating_activated: true }) });
    }
    if (url.endsWith('/api/v4/events/501')) {
      return res({
        status: 200,
        body: JSON.stringify({
          data: {
            id: 501,
            slug: 'secretgala2026',
            organization_name: 'Real Donor Foundation LLC',
            first_name: 'Margaret',
            last_name: 'Thatcher-Real',
            email: 'margaret.real@donorcorp.org',
            phone: '3125559876',
            status: 1,
            is_archived: false,
            event_config: {
              event_name: 'Secret Charity Gala 2026',
              auction_start: '2026-12-10',
              event_closing: '2026-12-12',
              on_call: '2026-12-12',
              timezone: 'America/Chicago',
            },
          },
        }),
      });
    }
    if (url.includes('/api/v4/events/501/bidders')) {
      return res({
        status: 200,
        body: JSON.stringify({
          data: [
            // House bidder 474747 must be excluded
            { id: 1, bidder_number: 474747, first_name: 'Floor', last_name: 'Bidder' },
            {
              id: 2, bidder_number: 201, first_name: 'Margaret', last_name: 'Thatcher-Real',
              emails: [{ email: 'margaret.real@donorcorp.org', primary: true }],
              phones: [{ phone: '3125559876', primary: true }],
              address: '742 Evergreen Terrace', city: 'Springfield', country: 'US',
              stripe_customer_id: 'cus_REALSTRIPE999', cc_last_4: '4242',
              bidder_status_id: 1, accept_texts: 1, table_name: 'VIP_TABLE_ROTHSCHILD',
            },
            {
              id: 3, bidder_number: 202, first_name: 'Canadian', last_name: 'Guest',
              emails: [],
              phones: [{ phone: '4165558899', primary: true }],
              country: 'CA',
              bidder_status_id: 0, accept_texts: 0,
            },
          ],
          meta: { last_page: 1 },
        }),
      });
    }
    if (url.includes('/api/v4/events/501/items')) {
      return res({
        status: 200,
        body: JSON.stringify({
          data: [
            {
              id: 10, item_number: 1, item_name: 'Private Beachfront Villa at 123 Ocean Ave owned by John Doe',
              description: '<p>Private Beachfront Villa at 123 Ocean Ave owned by John Doe</p>',
              item_type_id: 10, status_id: 1, starting_bid: 500, minimum_bid: 50, fmv: 2000, reserve_amount: 1000,
              taxable: 1, item_tax_rate: 6.25,
              images: [{ url: 'https://cdn.example.org/private-donor-photo.jpg' }],
              donors: [{ donor_name: 'Margaret Thatcher-Real', email: 'margaret.real@donorcorp.org' }],
            },
            {
              id: 11, item_number: 2, item_name: 'Raffle Pack',
              item_type_id: 40, status_id: 1, starting_bid: 0, minimum_bid: 0, fmv: 0, qty: 50, limited: 1,
              item_quantities: [{ quantity: 1, price: 25 }, { quantity: 5, price: 100 }],
            },
          ],
          meta: { last_page: 1 },
        }),
      });
    }
    if (url.includes('/api/v4/events/501/bidapp-settings')) {
      return res({
        status: 200,
        body: JSON.stringify({
          data: {
            open_early: 1, show_login: 1, show_tickets_link: 1, show_auction_link: 1,
            hero: 'full', brand_color: '#1b4f72', support_email: 'support@donorcorp.org',
            google_analytics_id: 'G-REALANALYTICS9',
            ticket_forms: [{ id: 1 }],
            images: [{ url: 'https://cdn.example.org/private-donor-photo.jpg' }],
          },
        }),
      });
    }
    if (url.includes('/api/v4/events/501/ticket-forms/1/registrations')) {
      return res({ status: 200, body: JSON.stringify({ data: [{ id: 1, pay_type_id: 1, donation_amount: 50, rsvp: 0, refunded: 0 }], meta: { last_page: 1 } }) });
    }
    if (url.includes('/api/v4/events/501/ticket-forms')) {
      return res({
        status: 200,
        body: JSON.stringify({
          data: [
            {
              id: 1, form_name: 'tix', form_title: 'Secret Charity Gala 2026',
              active: 1, guest_limit: 200, guest_to_bidder: 1,
              credit_card: 1, check_book: 1, cash: 0, send_invoice: 1, no_link: 0, show_qr_code: 1, show_fmv_receipt: 1,
              meal_choices: [{ choice: 'Secret Meal', description: 'Private note', selectable_type: 'ticket-form' }],
            },
          ],
          meta: { last_page: 1 },
        }),
      });
    }
    if (url.includes('/app/public/bidapp/secretgala2026/tickets/tix')) {
      return res({
        status: 200,
        body: `
          <article class="ticket-container">
            <input class="counter" data-type="individual" data-id="1" data-name="Gold VIP Sponsor Real Name" data-price="150" data-fmv="50" data-quantity="1" data-availability="80" />
            <div class="question" data-id="5" data-type="pick_list" data-required="1" data-show-on="guest">
              <label>Do you sit with Senator Smith?</label>
              <select><option value="1">Yes</option><option value="2">No</option></select>
            </div>
          </article>
        `,
      });
    }
    if (url.includes('/api/v4/events/501/bids')) {
      return res({ status: 200, body: JSON.stringify({ data: [{ id: 1, bid_type: 2, item: { item_type_id: 10 } }], meta: { last_page: 1 } }) });
    }
    if (url.includes('/api/v4/events/501/checkouts')) {
      return res({ status: 200, body: JSON.stringify({ data: [{ id: 1, pay_type_id: 99 }], meta: { last_page: 1 } }) });
    }
    if (url.includes('/api/v4/events/501/donations')) {
      return res({ status: 200, body: JSON.stringify({ data: [{ id: 1, amount: 100, is_anonymous: 1 }], meta: { last_page: 1 } }) });
    }
    if (url.includes('/api/v4/events/501/registrations')) {
      return res({ status: 200, body: JSON.stringify({ data: [{ id: 1, pay_type_id: 1, donation_amount: 50, rsvp: 0, refunded: 0 }], meta: { last_page: 1 } }) });
    }
    return res({ status: 404 });
  };

  const out = await snapshotEvent({
    env: 'dev2',
    baseUrl: 'https://cbodev2.com',
    organizationId: '2716',
    orgToken: 'tok',
    adminEmail: 'a',
    adminPassword: 'p',
    eventId: '501',
  }, { fetchImpl, allowlist: new Set(['cbodev2.com']) });

  assert.equal(out.ok, true);
  const bp = out.blueprint;
  const serialized = JSON.stringify(bp);

  for (const sentinel of SENTINELS) {
    assert.equal(
      serialized.includes(sentinel),
      false,
      `Zero-PII leak! Sentinel "${sentinel}" appeared in serialized EventBlueprint`,
    );
  }

  assert.equal(bp.eventShape.timezone, 'America/Chicago');
  assert.equal(bp.eventShape.durationDays, 2);
  assert.equal(bp.bidders.summary.totalCount, 2, 'house bidder 474747 must be excluded');
  assert.equal(bp.bidders.cohorts.length, 2);
  assert.ok(bp.bidders.cohorts.some((c) => c.hasCardOnFile && c.hasAddress && c.isCheckedIn && c.phoneRegion === 'US'));
  assert.ok(bp.bidders.cohorts.some((c) => !c.hasEmail && c.hasPhone && c.phoneRegion === 'CA'));
  assert.equal(bp.items.summary.totalCount, 2);
  assert.equal(bp.items.shapes.find((s) => s.type === 'quantity').quantityTiers.length, 2);
  assert.equal(bp.auctionSettings.salesTaxPercent, '6.25');
  assert.equal(bp.auctionSettings.taxCalculationId, '2');
  assert.equal(bp.auctionSettings.showFmvPreview, true);
  assert.equal(bp.auctionSettings.showFmvBrowse, false);
  assert.equal(bp.auctionSettings.hasAdminFeeDescription, true);
  assert.deepEqual(bp.auctionSettings.customPaymentTypes, ['Venmo'], 'email-like custom payment type must be dropped');
  assert.equal(bp.tableSeating.tableCount, 2);
  assert.equal(bp.tableSeating.defaultCapacity, 8);
  assert.equal(bp.ticketPages.length, 1);
  assert.equal(bp.ticketPages[0].individualTickets[0].price, 150);
  assert.equal(bp.activityShape.ticketPurchases.paymentMix.credit_card, 1);
  assert.equal(bp.activityShape.auctionActivity.maxBidCount, 1);

  // ClickBid API v4 uses `?with=` (NOT `?include=`) to eager-load relations like phones & emails
  assert.ok(requestedUrls.some((u) => u.includes('/bidders?with=phones,emails,tags')), 'bidders must request ?with=phones,emails,tags');
  assert.ok(requestedUrls.some((u) => u.includes('/items?with=itemQuantities,category,tags,images,donors')), 'items must request ?with=...');
  assert.ok(requestedUrls.some((u) => u.includes('/ticket-forms?with=meal_choices')), 'ticket-forms must request ?with=meal_choices');
  assert.ok(requestedUrls.some((u) => u.includes('/bids?with=item')), 'bids must request ?with=item');
  assert.equal(requestedUrls.some((u) => u.includes('include=')), false, 'must never use unsupported ?include= param on ClickBid API v4');
});

test('snapshotEvent follows HTTP 308 redirects on allowlisted hosts and blocks redirects to disallowed hosts', async () => {
  const fetchImpl = async (url) => {
    if (url === 'https://cbodev2.com/api/v4/events/501') {
      return res({ status: 308, location: '/app/public/api/v4/events/501' });
    }
    if (url === 'https://cbodev2.com/app/public/api/v4/events/501') {
      return res({
        status: 200,
        body: JSON.stringify({ data: { id: 501, slug: 'redir', event_config: { timezone: 'America/New_York', auction_start: '2026-12-10', event_closing: '2026-12-10' } } }),
      });
    }
    return res({ status: 404 });
  };

  const out = await snapshotEvent({
    env: 'dev2', baseUrl: 'https://cbodev2.com', organizationId: '2716', orgToken: 'tok', eventId: '501',
  }, { fetchImpl, allowlist: new Set(['cbodev2.com']) });
  assert.equal(out.ok, true);
  assert.equal(out.blueprint.eventShape.timezone, 'America/New_York');

  const evilFetch = async () => res({ status: 308, location: 'https://evil.example/steal' });
  await assert.rejects(
    () => snapshotEvent({
      env: 'dev2', baseUrl: 'https://cbodev2.com', organizationId: '2716', orgToken: 'tok', eventId: '501',
    }, { fetchImpl: evilFetch, allowlist: new Set(['cbodev2.com']) }),
    /not an allowed/i,
  );
});

test('snapshotEvent falls back to super-admin api_ua token when event belongs to a different organization', async () => {
  const seenAuth = [];
  const fetchImpl = async (url, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase();
    const auth = opts.headers?.Authorization || '';
    if (auth) seenAuth.push({ url, auth });

    if (url.endsWith('/admin/login.php') || url.endsWith('/admin/index.php')) {
      if (method === 'GET') {
        return res({ status: 200, body: '<form action="/admin/index.php"><input name="username"><input type="password" name="password"></form>' });
      }
      return res({ status: 302, location: '/admin/select-organization.php', cookies: ['PHPSESSID=cross-org-sid; path=/'] });
    }
    if (url.endsWith('/admin/select-organization.php')) {
      return res({
        status: 200,
        body: '<input type="hidden" id="token" value="super-admin-ua-token-999"><form action="/admin/organization.php" method="post"><input name="organization-id"></form>',
      });
    }
    if (url.endsWith('/admin/organization.php')) {
      return res({ status: 200, body: '<html>org selected</html>' });
    }
    if (url.includes('/admin/welcome.php')) {
      return res({ status: 200, body: '<html>welcome</html>' });
    }
    if (url.includes('/admin/auction_settings.php')) {
      return res({ status: 200, body: '<form id="auction-settings-form"><select name="max_bidding"><option value="1" selected>Yes</option></select></form>' });
    }
    if (url.includes('/api/v4/events/4970')) {
      // Org token for 2716 gets 401 on event 4970 (belongs to another org)
      if (auth === 'Bearer org-2716-tok') {
        return res({ status: 401, body: JSON.stringify({ message: 'Insufficient access' }) });
      }
      if (auth === 'Bearer super-admin-ua-token-999') {
        if (url.endsWith('/api/v4/events/4970')) {
          return res({ status: 200, body: JSON.stringify({ data: { id: 4970, slug: 'otherorgevent', event_config: { timezone: 'America/New_York' } } }) });
        }
        if (url.includes('/bidders')) {
          return res({ status: 200, body: JSON.stringify({ data: [{ id: 1, bidder_number: 100, emails: [{ email: 'real@otherorg.org' }], phones: [{ phone: '5551234567' }] }], meta: { last_page: 1 } }) });
        }
        return res({ status: 200, body: JSON.stringify({ data: [], meta: { last_page: 1 } }) });
      }
    }
    return res({ status: 404 });
  };

  const out = await snapshotEvent({
    env: 'dev2',
    baseUrl: 'https://cbodev2.com',
    organizationId: '2716',
    orgToken: 'org-2716-tok',
    adminEmail: 'bradley',
    adminPassword: 'pw',
    eventId: '4970',
  }, { fetchImpl, allowlist: new Set(['cbodev2.com']) });

  assert.equal(out.ok, true);
  assert.equal(out.blueprint.bidders.summary.totalCount, 1);
  assert.equal(out.blueprint.bidders.cohorts[0].hasEmail, true);
  assert.equal(out.blueprint.auctionSettings.maxBidding, true);
  assert.equal(JSON.stringify(out.blueprint).includes('super-admin-ua-token-999'), false, 'admin token must never leak into blueprint');
  assert.equal(JSON.stringify(out.blueprint).includes('real@otherorg.org'), false, 'other-org PII must still be stripped');
  assert.ok(seenAuth.some((x) => x.auth === 'Bearer super-admin-ua-token-999' && x.url.includes('/bidders')));
});
