// src/main/admin-http.test.js
const test = require('node:test');
const assert = require('node:assert');
const { createJar, scrapeLoginForm, scrapeOrgForm, adminLogin, assertAllowed } = require('./admin-http.cjs');

// Minimal fake Response
function res({ status = 200, location, setCookie = [], body = '' } = {}) {
  const headers = new Map();
  if (location) headers.set('location', location);
  return {
    status,
    headers: {
      get: (k) => headers.get(k.toLowerCase()) ?? null,
      getSetCookie: () => setCookie,
    },
    text: async () => body,
  };
}

test('createJar absorbs and serializes cookies', () => {
  const jar = createJar();
  jar.absorb(res({ setCookie: ['PHPSESSID=abc; Path=/', 'AWSALB=z; Secure'] }));
  assert.match(jar.header(), /PHPSESSID=abc/);
  assert.match(jar.header(), /AWSALB=z/);
});

test('scrapeLoginForm finds csrf hidden field and action', () => {
  const html = `<form action="index.php" method="post">
    <input type="hidden" name="csrf" value="TOK">
    <input type="text" name="username"><input type="password" name="password"></form>`;
  const f = scrapeLoginForm(html);
  assert.equal(f.action, 'index.php');
  assert.equal(f.inputs.csrf, 'TOK');
  assert.equal(f.userField, 'username');
  assert.equal(f.passField, 'password');
});

test('adminLogin walks login -> index -> organization and succeeds', async () => {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET' });
    if (url.endsWith('/admin/login.php')) {
      return res({ status: 200, setCookie: ['PHPSESSID=s1; Path=/'],
        body: '<form action="index.php"><input type="hidden" name="csrf" value="TOK"><input name="username"><input type="password" name="password"></form>' });
    }
    if (url.endsWith('/admin/index.php')) return res({ status: 302, location: '/admin/select-organization.php' });
    if (url.endsWith('/admin/select-organization.php')) {
      return res({ status: 200, body: '<form action="/admin/organization.php"><input type="hidden" name="organization-id" value=""></form>' });
    }
    if (url.endsWith('/admin/organization.php')) return res({ status: 302, location: '/app/public/organizations/2518/events' });
    if (url.endsWith('/app/public/organizations/2518/events')) return res({ status: 200, body: '<html>events</html>' });
    return res({ status: 404 });
  };
  const session = await adminLogin({
    fetchImpl, baseUrl: 'https://cbotriage.bid', adminEmail: 'a@b.c', adminPassword: 'pw',
    organizationId: '2518', allowlist: new Set(['cbotriage.bid']),
  });
  assert.ok(session.request);
  assert.ok(calls.some((c) => c.url.endsWith('/admin/index.php') && c.method === 'POST'));
  assert.ok(calls.some((c) => c.url.endsWith('/admin/organization.php') && c.method === 'POST'));
});

test('adminLogin throws when login bounces back to login page', async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith('/admin/login.php')) return res({ body: '<form action="index.php"><input name="username"><input type="password" name="password"></form>' });
    if (url.endsWith('/admin/index.php')) return res({ status: 302, location: '/admin/login.php?error=1' });
    return res({ status: 200, body: '<input type="password" name="password">' });
  };
  await assert.rejects(
    adminLogin({ fetchImpl, baseUrl: 'https://cbotriage.bid', adminEmail: 'a', adminPassword: 'x', organizationId: '1', allowlist: new Set(['cbotriage.bid']) }),
    /Admin login failed/,
  );
});

const { httpCreateEvent } = require('./admin-http.cjs');

function loginScript(extra) {
  return async (url, opts = {}) => {
    if (url.endsWith('/admin/login.php')) return res({ setCookie: ['PHPSESSID=s; Path=/'],
      body: '<form action="index.php"><input type="hidden" name="csrf" value="T"><input name="username"><input type="password" name="password"></form>' });
    if (url.endsWith('/admin/index.php')) return res({ status: 302, location: '/admin/welcome.php' });
    if (url.endsWith('/admin/welcome.php')) return res({ status: 200, body: 'welcome' });
    return extra(url, opts);
  };
}

test('httpCreateEvent parses event id from response html data-id', async () => {
  const fetchImpl = loginScript(async (url) => {
    if (url.endsWith('/ajax/admin/organization/events.php')) {
      return res({ status: 200, body: JSON.stringify({ success: true, html: '<div class="event-card" data-id="4591" data-org_id="2518">' }) });
    }
    return res({ status: 404 });
  });
  const out = await httpCreateEvent({
    baseUrl: 'https://cbotriage.bid', organizationId: '2518', adminEmail: 'a', adminPassword: 'p',
    event: { slug: 'qa-x', name: 'QA X', startDate: '2030-01-01', endDate: '2030-01-02', timezone: 'America/Chicago', contactEmail: 'a@b.c', contactPhone: '5551234567' },
  }, { fetchImpl, allowlist: new Set(['cbotriage.bid']) });
  assert.equal(out.eventId, '4591');
  assert.equal(out.eventSlug, 'qa-x');
  assert.equal(out.adminUrl, 'https://cbotriage.bid/events/qa-x');
});

test('httpCreateEvent throws on keyword-in-use', async () => {
  const fetchImpl = loginScript(async (url) => {
    if (url.endsWith('/ajax/admin/organization/events.php')) return res({ status: 200, body: JSON.stringify({ success: false, message: 'keyword already in use' }) });
    return res({ status: 404 });
  });
  await assert.rejects(
    httpCreateEvent({ baseUrl: 'https://cbotriage.bid', organizationId: '2518', adminEmail: 'a', adminPassword: 'p', event: { slug: 'dup' } }, { fetchImpl, allowlist: new Set(['cbotriage.bid']) }),
    /already in use/,
  );
});

test('assertAllowed blocks disallowed host and fails closed on empty/missing allowlist or non-HTTPS', () => {
  assert.throws(() => assertAllowed('https://evil.example/x', new Set(['cbotriage.bid'])), /not allowed|allowed/i);
  assert.throws(() => assertAllowed('https://anything.example/x', new Set()), /allowlist/i);
  assert.throws(() => assertAllowed('https://anything.example/x', undefined), /allowlist/i);
  assert.throws(() => assertAllowed('http://cbotriage.bid/x', new Set(['cbotriage.bid'])), /HTTPS/i);
});

const { httpApplyPostItemConfig } = require('./admin-http.cjs');

test('httpApplyPostItemConfig sets event, reads csrf, posts a quantity tier', async () => {
  const posted = [];
  const fetchImpl = loginScript(async (url, opts = {}) => {
    if (url.endsWith('/admin/event.php')) return res({ status: 302, location: '/admin/welcome.php' });
    if (url.endsWith('/butler/event-utilities.php')) return res({ status: 200, body: '<meta name="csrf-token" content="CT">' });
    if (url.endsWith('/ajax/admin/manage-items.php')) { posted.push({ body: opts.body, headers: opts.headers || {} }); return res({ status: 200, body: JSON.stringify({ success: true }) }); }
    return res({ status: 404 });
  });
  const out = await httpApplyPostItemConfig({
    baseUrl: 'https://cbotriage.bid', organizationId: '2518', adminEmail: 'a', adminPassword: 'p',
    eventId: '4591', quantityItems: [{ id: '12', item_name: 'Q', quantity_tiers: [{ quantity: 2, price: 50 }] }],
    donationItems: [], ticketPages: { pages: [] },
  }, { fetchImpl, allowlist: new Set(['cbotriage.bid']) });
  assert.equal(out.ok, true);
  assert.equal(out.postItemConfig.applied.length, 1);
  assert.match(posted[0].body, /item_id=12/);
  assert.match(posted[0].body, /quantity=2/);
  assert.equal(posted[0].headers['X-CSRF-TOKEN'], 'CT');
});

test('httpApplyPostItemConfig records a failed tier write as a warning, not applied', async () => {
  const fetchImpl = loginScript(async (url) => {
    if (url.endsWith('/admin/event.php')) return res({ status: 302, location: '/admin/welcome.php' });
    if (url.endsWith('/butler/event-utilities.php')) return res({ status: 200, body: '<meta name="csrf-token" content="CT">' });
    if (url.endsWith('/ajax/admin/manage-items.php')) return res({ status: 200, body: JSON.stringify({ success: false, message: 'nope' }) });
    return res({ status: 404 });
  });
  const out = await httpApplyPostItemConfig({
    baseUrl: 'https://cbotriage.bid', organizationId: '2518', adminEmail: 'a', adminPassword: 'p',
    eventId: '4591', quantityItems: [{ id: '12', item_name: 'Q', quantity_tiers: [{ quantity: 2, price: 50 }] }],
    donationItems: [], ticketPages: { pages: [] },
  }, { fetchImpl, allowlist: new Set(['cbotriage.bid']) });
  assert.equal(out.postItemConfig.applied.length, 0);
  assert.equal(out.postItemConfig.warnings.length, 1);
});

test('httpApplyPostItemConfig aborts when no CSRF token is found (so browser fallback can run)', async () => {
  const fetchImpl = loginScript(async (url) => {
    if (url.endsWith('/admin/event.php')) return res({ status: 302, location: '/admin/welcome.php' });
    if (url.endsWith('/butler/event-utilities.php')) return res({ status: 200, body: '<html>no meta here</html>' });
    return res({ status: 404 });
  });
  await assert.rejects(
    httpApplyPostItemConfig({
      baseUrl: 'https://cbotriage.bid', organizationId: '2518', adminEmail: 'a', adminPassword: 'p',
      eventId: '4591', quantityItems: [], donationItems: [], ticketPages: { pages: [] },
    }, { fetchImpl, allowlist: new Set(['cbotriage.bid']) }),
    /CSRF token/i,
  );
});

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSessionPool } = require('./admin-http.cjs');

test('createSessionPool reuses session across create and post-item calls and skips redundant event switch', async () => {
  let loginHits = 0;
  let switchHits = 0;
  const fetchImpl = async (url, opts = {}) => {
    if (url.endsWith('/admin/login.php')) {
      loginHits += 1;
      return res({ setCookie: ['PHPSESSID=pooled; Path=/'], body: '<form action="index.php"><input type="hidden" name="csrf" value="T"><input name="username"><input type="password" name="password"></form>' });
    }
    if (url.endsWith('/admin/index.php')) return res({ status: 302, location: '/admin/welcome.php' });
    if (url.endsWith('/admin/welcome.php')) return res({ status: 200, body: 'welcome' });
    if (url.endsWith('/ajax/admin/organization/events.php')) return res({ status: 200, body: JSON.stringify({ success: true, id: '4591' }) });
    if (url.endsWith('/admin/event.php')) { switchHits += 1; return res({ status: 302, location: '/admin/welcome.php' }); }
    if (url.endsWith('/butler/event-utilities.php')) return res({ status: 200, body: '<meta name="csrf-token" content="CT">' });
    if (url.endsWith('/ajax/admin/manage-items.php')) return res({ status: 200, body: JSON.stringify({ success: true }) });
    return res({ status: 404 });
  };
  const sessionPool = createSessionPool();
  const allowlist = new Set(['cbotriage.bid']);

  await httpCreateEvent({
    baseUrl: 'https://cbotriage.bid', organizationId: '2518', adminEmail: 'a', adminPassword: 'p',
    event: { slug: 'qa-pool', name: 'QA Pool', startDate: '2030-01-01', endDate: '2030-01-02' },
  }, { fetchImpl, allowlist, sessionPool });

  const tierPayload = {
    baseUrl: 'https://cbotriage.bid', organizationId: '2518', adminEmail: 'a', adminPassword: 'p',
    eventId: '4591', quantityItems: [{ id: '12', item_name: 'Q', quantity_tiers: [{ quantity: 1, price: 25 }] }],
    donationItems: [], ticketPages: { pages: [] },
  };
  await httpApplyPostItemConfig(tierPayload, { fetchImpl, allowlist, sessionPool });
  await httpApplyPostItemConfig(tierPayload, { fetchImpl, allowlist, sessionPool });

  assert.equal(loginHits, 1);
  assert.equal(switchHits, 1);
});

test('createSessionPool re-authenticates once when cached session bounces to login', async () => {
  let authPosts = 0;
  let bounced = false;
  const fetchImpl = async (url, opts = {}) => {
    if (url.endsWith('/admin/login.php')) {
      return res({ setCookie: [`PHPSESSID=s${authPosts + 1}; Path=/`], body: '<form action="index.php"><input type="hidden" name="csrf" value="T"><input name="username"><input type="password" name="password"></form>' });
    }
    if (url.endsWith('/admin/index.php') && opts.method === 'POST') {
      authPosts += 1;
      return res({ status: 302, location: '/admin/welcome.php' });
    }
    if (url.endsWith('/admin/welcome.php')) return res({ status: 200, body: 'welcome' });
    if (url.endsWith('/ajax/admin/organization/events.php')) return res({ status: 200, body: JSON.stringify({ success: true, id: '4591' }) });
    if (url.endsWith('/admin/event.php')) {
      if (!bounced) { bounced = true; return res({ status: 302, location: '/admin/login.php' }); }
      return res({ status: 302, location: '/admin/welcome.php' });
    }
    if (url.endsWith('/butler/event-utilities.php')) return res({ status: 200, body: '<meta name="csrf-token" content="CT">' });
    return res({ status: 404 });
  };
  const sessionPool = createSessionPool();
  const allowlist = new Set(['cbotriage.bid']);

  await httpCreateEvent({
    baseUrl: 'https://cbotriage.bid', organizationId: '2518', adminEmail: 'a', adminPassword: 'p',
    event: { slug: 'qa-exp', name: 'QA Exp', startDate: '2030-01-01', endDate: '2030-01-02' },
  }, { fetchImpl, allowlist, sessionPool });

  const out = await httpApplyPostItemConfig({
    baseUrl: 'https://cbotriage.bid', organizationId: '2518', adminEmail: 'a', adminPassword: 'p',
    eventId: '4591', quantityItems: [], donationItems: [], ticketPages: { pages: [] },
  }, { fetchImpl, allowlist, sessionPool });

  assert.equal(out.ok, true);
  assert.equal(authPosts, 2);
});

test('createSessionPool resumes valid cookies from Playwright storageState without posting credentials', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mkevent-pool-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'admin-session-cboca.io.json'), JSON.stringify({
      cookies: [
        { name: 'PHPSESSID', value: 'from-2fa', domain: 'cboca.io', expires: -1 },
        { name: 'expired_one', value: 'old', domain: 'cboca.io', expires: 1000 },
        { name: 'other_host', value: 'nope', domain: 'evil.example', expires: -1 },
      ],
    }));

    let loginPosted = false;
    let seenCookie = '';
    const fetchImpl = async (url, opts = {}) => {
      if (url.endsWith('/admin/index.php')) loginPosted = true;
      if (url.endsWith('/admin/welcome.php')) {
        seenCookie = opts.headers?.Cookie || '';
        return res({ status: 200, body: '<html>welcome</html>' });
      }
      if (url.endsWith('/ajax/admin/organization/events.php')) {
        return res({ status: 200, body: JSON.stringify({ success: true, id: '9001' }) });
      }
      return res({ status: 404 });
    };

    const sessionPool = createSessionPool({ sessionDir: tmpDir });
    const out = await httpCreateEvent({
      baseUrl: 'https://cboca.io', organizationId: '99', adminEmail: 'a', adminPassword: 'p',
      event: { slug: 'ca-ok', name: 'CA OK', startDate: '2030-01-01', endDate: '2030-01-02' },
    }, { fetchImpl, allowlist: new Set(['cboca.io']), sessionPool });

    assert.equal(out.eventId, '9001');
    assert.equal(loginPosted, false);
    assert.match(seenCookie, /PHPSESSID=from-2fa/);
    assert.doesNotMatch(seenCookie, /expired_one|other_host/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('httpApplyPostItemConfig posts quantity tiers concurrently up to tierConcurrency and preserves order', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const fetchImpl = loginScript(async (url, opts = {}) => {
    if (url.endsWith('/admin/event.php')) return res({ status: 302, location: '/admin/welcome.php' });
    if (url.endsWith('/butler/event-utilities.php')) return res({ status: 200, body: '<meta name="csrf-token" content="CT">' });
    if (url.endsWith('/ajax/admin/manage-items.php')) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      return res({ status: 200, body: JSON.stringify({ success: true }) });
    }
    return res({ status: 404 });
  });

  const quantityItems = Array.from({ length: 4 }, (_, i) => ({
    id: String(100 + i),
    item_name: `Item ${i}`,
    quantity_tiers: [{ quantity: 1, price: 10 }, { quantity: 5, price: 40 }],
  }));

  const out = await httpApplyPostItemConfig({
    baseUrl: 'https://cbotriage.bid', organizationId: '2518', adminEmail: 'a', adminPassword: 'p',
    eventId: '4591', quantityItems, donationItems: [], ticketPages: { pages: [] },
  }, { fetchImpl, allowlist: new Set(['cbotriage.bid']), tierConcurrency: 3 });

  assert.equal(out.postItemConfig.applied.length, 8);
  assert.equal(maxInFlight, 3);
  assert.deepEqual(
    out.postItemConfig.applied.map((a) => `${a.itemId}:${a.quantity}`),
    ['100:1', '100:5', '101:1', '101:5', '102:1', '102:5', '103:1', '103:5'],
  );
});

const { scrapeFormValues } = require('./admin-http.cjs');

test('scrapeFormValues extracts inputs, selected options, textareas, and skips disabled fields', () => {
  const html = `<form id="auction-settings-form">
    <input type="hidden" name="event_id" value="5702">
    <input type="text" name="cc_fee_description" value="Card &amp; Processing">
    <input type="text" name="locked" value="nope" disabled>
    <select name="max_bidding"><option value="0" selected>No</option><option value="1">Yes</option></select>
    <select name="show_register"><option value="0">No</option><option value="1">Yes</option></select>
    <textarea name="receipt_footer">Thanks &quot;friends&quot;</textarea>
  </form>`;
  const scraped = scrapeFormValues(html, 'auction-settings-form');
  assert.equal(scraped.found, true);
  assert.equal(scraped.values.event_id, '5702');
  assert.equal(scraped.values.cc_fee_description, 'Card & Processing');
  assert.equal(scraped.values.max_bidding, '0');
  assert.equal(scraped.values.show_register, '0');
  assert.equal(scraped.values.receipt_footer, 'Thanks "friends"');
  assert.equal('locked' in scraped.values, false);
  assert.equal(scraped.disabled.has('locked'), true);
});

test('httpCreateEvent applies auction settings over HTTP in one post_user_config call', async () => {
  const calls = [];
  const fetchImpl = loginScript(async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', body: opts.body, headers: opts.headers || {} });
    if (url.endsWith('/ajax/admin/organization/events.php')) {
      return res({ status: 200, body: JSON.stringify({ success: true, id: '7001', slug: 'qa-set' }) });
    }
    if (url.endsWith('/admin/event.php')) return res({ status: 302, location: '/admin/welcome.php' });
    if (url.endsWith('/ajax/v3/stripe_onboarding.php')) {
      if (String(opts.body).includes('check_existing_account')) {
        return res({ status: 200, body: JSON.stringify({ success: true, alreadyExists: true }) });
      }
      return res({ status: 200, body: JSON.stringify({ success: true, message: 'Account updated' }) });
    }
    if (url.includes('/admin/auction_settings.php')) {
      return res({
        status: 200,
        setCookie: ['XSRF-TOKEN=xsrf-tok; Path=/'],
        body: `<meta name="csrf-token" content="CSRF1"><form id="auction-settings-form">
          <input type="hidden" name="event_id" value="7001">
          <select name="max_bidding"><option value="0" selected>No</option><option value="1">Yes</option></select>
          <select name="show_register"><option value="0" selected>No</option><option value="1">Yes</option></select>
          <select name="enable_ttr"><option value="0" selected>No</option><option value="1">Yes</option></select>
          <select name="require_address"><option value="0" selected>No</option><option value="1">Yes</option></select>
          <select name="require_cc"><option value="1" selected>Yes</option><option value="0">No</option></select>
          <select name="cc_fee_optout"><option value="0" selected>No</option><option value="1">Yes</option></select>
          <input name="mobile_checkin_start" value="2030-01-01">
          <input name="start_bidder_number" value="">
          <input name="cc_fees" value="0">
          <input name="cc_fee_description" value="">
          <select name="enable-crypto"><option value="0" selected>No</option><option value="1">Yes</option></select>
          <select name="enable-link"><option value="0" selected>No</option><option value="1">Yes</option></select>
        </form>`,
      });
    }
    if (url.endsWith('/ajax/v3/post_user_config.php')) return res({ status: 200, body: JSON.stringify({ resultCode: '001', reason: 'Success' }) });
    if (url.endsWith('/ajax/admin/landing-page-settings.php')) return res({ status: 200, body: JSON.stringify({ success: true }) });
    if (url.endsWith('/ajax/admin/auction-settings.php')) return res({ status: 200, body: JSON.stringify({ success: true }) });
    if (url.endsWith('/app/public/admin/qa-set/custom-payment-types')) return res({ status: 200, body: JSON.stringify({ success: true, custom_payment_type: { id: 9, name: 'Venmo' } }) });
    return res({ status: 404 });
  });

  const out = await httpCreateEvent({
    baseUrl: 'https://cbotriage.bid', organizationId: '2518', adminEmail: 'a', adminPassword: 'p',
    event: { slug: 'qa-set', name: 'QA Set', startDate: '2030-01-01', endDate: '2030-01-02' },
    auctionSettings: {
      enabled: true,
      useExistingMerchantAccount: true,
      maxBidding: true,
      allowBidderRegistration: true,
      enableTextToRegister: false,
      requireAddress: false,
      requireCreditCard: false,
      allowAdminFeeOptOut: false,
      resetMobileCheckin: true,
      startingBidderNumber: '100',
      adminFeePercent: '3.5',
      adminFeeDescription: 'Processing',
      enableCrypto: true,
      enableLink: false,
      customPaymentTypes: ['Venmo'],
    },
  }, { fetchImpl, allowlist: new Set(['cbotriage.bid']) });

  assert.equal(out.eventId, '7001');
  const configPosts = calls.filter((c) => c.url.endsWith('/ajax/v3/post_user_config.php'));
  assert.equal(configPosts.length, 1);
  assert.match(configPosts[0].body, /max_bidding=1/);
  assert.match(configPosts[0].body, /show_register=1/);
  assert.match(configPosts[0].body, /require_cc=0/);
  assert.match(configPosts[0].body, /start_bidder_number=100/);
  assert.match(configPosts[0].body, /mobile_checkin_start=(?:&|$)/);
  assert.ok(calls.some((c) => c.url.endsWith('/ajax/admin/auction-settings.php') && String(c.body).includes('field=enable_crypto') && String(c.body).includes('value=1')));
  assert.ok(calls.some((c) => c.url.endsWith('/app/public/admin/qa-set/custom-payment-types') && c.headers['X-CSRF-TOKEN'] === 'CSRF1'));
  assert.equal(out.auctionSettings.warnings.length, 0);
  assert.ok(out.auctionSettings.applied.length >= 8);
});

test('httpCreateEvent creates ticket pages, settings, records, custom questions, and selections over HTTP', async () => {
  const calls = [];
  let pageSeq = 0;
  const fetchImpl = loginScript(async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', body: opts.body });
    if (url.endsWith('/ajax/admin/organization/events.php')) {
      return res({ status: 200, body: JSON.stringify({ success: true, id: '7002', slug: 'qa-tix' }) });
    }
    if (url.endsWith('/admin/event.php')) return res({ status: 302, location: '/admin/welcome.php' });
    if (url.endsWith('/admin/data/post_manage_tickets.php')) {
      pageSeq += 1;
      const autoName = pageSeq === 1 ? 'tix' : `tix_${pageSeq}`;
      return res({ status: 302, location: `/admin/modify_tickets.php?form_name=${autoName}` });
    }
    if (url.includes('/admin/modify_tickets.php')) return res({ status: 200, body: '<html>modify</html>' });
    if (url.includes('/admin/ticket_form.php')) {
      return res({
        status: 200,
        body: `<form><input id="ticket-form-id" type="hidden" name="id" value="3152"><input name="event_id" value="7002"><input name="form_name" value="tix"><input name="form_title" value="Old"><select name="no_link"><option value="0" selected>0</option></select><select name="credit_card"><option value="1" selected>1</option></select><select name="send_invoice"><option value="0" selected>0</option></select><select name="cash"><option value="0" selected>0</option></select><select name="check_book"><option value="0" selected>0</option></select><select name="show_qr_code"><option value="0" selected>0</option></select></form>`,
      });
    }
    if (url.endsWith('/ajax/post_ticket_form.php')) return res({ status: 200, body: JSON.stringify({ resultCode: '001' }) });
    if (url.endsWith('/ajax/v3/post_ticket_form.php')) return res({ status: 200, body: JSON.stringify({ resultCode: '001' }) });
    if (url.endsWith('/ajax/post_individual_ticket.php')) return res({ status: 200, body: JSON.stringify({ resultCode: '001', ticket: [{ id: 901 }] }) });
    if (url.endsWith('/ajax/post_sponsor_ticket.php')) return res({ status: 200, body: JSON.stringify({ resultCode: '001', ticket: [{ id: 902 }] }) });
    if (url.endsWith('/ajax/post_underwriting_ticket.php')) return res({ status: 200, body: JSON.stringify({ resultCode: '001', ticket: [{ id: 903 }] }) });
    if (url.endsWith('/ajax/admin/custom-questions.php')) return res({ status: 200, body: JSON.stringify({ success: true, id: 44 }) });
    if (url.endsWith('/ajax/admin/modify-tickets.php')) return res({ status: 200, body: JSON.stringify({ success: true, selection: { id: 55 } }) });
    return res({ status: 404 });
  });

  const out = await httpCreateEvent({
    baseUrl: 'https://cbotriage.bid', organizationId: '2518', adminEmail: 'a', adminPassword: 'p',
    event: { slug: 'qa-tix', name: 'QA Tix', startDate: '2030-01-01', endDate: '2030-01-02' },
    ticketPages: {
      enabled: true,
      pages: [{
        formName: 'gala',
        displayName: 'Gala Tickets',
        settings: { allowGuestUpdates: true, creditCard: true, sendInvoice: true, cash: true, check: true, showQrCode: true },
        individualTickets: [{
          name: 'GA', price: 100, fairMarketValue: 0, ticketsPerPurchase: 1, availability: 50, visible: true,
          customQuestions: [{ question: 'Diet', type: 'dropdown', showOn: 'guest', answers: ['Veg', 'Fish'] }],
        }],
        sponsors: [{ title: 'Gold', price: 1000, fairMarketValue: 0, ticketsPerPurchase: 8, availability: 5, visible: true, customQuestions: [] }],
        underwriting: [{ title: 'Bar', price: 500, fairMarketValue: 0, availability: 2, visible: true, customQuestions: [] }],
        selections: [{ name: 'Chicken', showOnType: 'individual-ticket', showOnIndex: 0 }],
      }],
    },
  }, { fetchImpl, allowlist: new Set(['cbotriage.bid']) });

  assert.equal(out.eventId, '7002');
  assert.equal(out.publicUrl, 'https://qa-tix.cbotriage.bid/gala');
  assert.equal(out.ticketPages.warnings.length, 0);
  assert.equal(calls.filter((c) => c.url.endsWith('/ajax/v3/post_ticket_form.php')).length, 1);
  assert.ok(calls.some((c) => c.url.endsWith('/ajax/post_ticket_form.php') && String(c.body).includes('form_name=gala')));
  assert.ok(calls.some((c) => c.url.endsWith('/ajax/post_individual_ticket.php') && String(c.body).includes('name=GA')));
  assert.ok(calls.some((c) => c.url.endsWith('/ajax/post_sponsor_ticket.php') && String(c.body).includes('title=Gold')));
  assert.ok(calls.some((c) => c.url.endsWith('/ajax/post_underwriting_ticket.php') && String(c.body).includes('title=Bar')));
  assert.ok(calls.some((c) => c.url.endsWith('/ajax/admin/custom-questions.php') && String(c.body).includes('answer=Veg')));
  assert.ok(calls.some((c) => c.url.endsWith('/ajax/admin/modify-tickets.php') && String(c.body).includes('selectable_id=901')));
});
