// src/main/admin-http.test.js
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert');
const {
  createJar,
  createSessionPool,
  scrapeLoginForm,
  scrapeFormValues,
  scrapePublicTicketFormSnapshot,
  scrapeCustomPaymentTypeRows,
  scrapeButlerCheckoutHtml,
  adminLogin,
  assertAllowed,
  requestLoginAsBidderToken,
  httpCreateEvent,
  httpArchiveEvent,
  httpDeleteEvent,
  httpApplyEventSetup,
  httpApplyAuctionSettings,
  httpApplyTicketPages,
  httpApplyPostItemConfig,
  httpApplyPostCreateActivity,
  stripePublishableKeyCache,
  recaptchaGatedHosts,
} = require('./admin-http.cjs');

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
  assert.equal(out.adminUrl, 'https://cbotriage.bid/admin/welcome.php?slug=qa-x&destroy=1');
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
  let releaseBarrier;
  const firstBatchBarrier = new Promise((resolve) => { releaseBarrier = resolve; });
  const fetchImpl = loginScript(async (url) => {
    if (url.endsWith('/admin/event.php')) return res({ status: 302, location: '/admin/welcome.php' });
    if (url.endsWith('/butler/event-utilities.php')) return res({ status: 200, body: '<meta name="csrf-token" content="CT">' });
    if (url.endsWith('/ajax/admin/manage-items.php')) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (maxInFlight === 3) releaseBarrier();
      await firstBatchBarrier;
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

test('scrapePublicTicketFormSnapshot parses server-rendered ticket, question, and donation markup', () => {
  const html = `
    <div id="stripe-payment-form" class="stripe-elements-form" data-event-id="5677" data-organization-id="2716"></div>
    <article class="ticket-container">
      <input type="text" class="counter" data-name="Blah" data-current="0" data-quantity="1" data-type="individual" data-id="9755" data-price="100.00" data-selections="[]" />
      <select class="custom-question" data-id="88"><option value="">Pick</option><option value="Chicken">Chicken</option></select>
    </article>
    <article class="ticket-container">
      <input type="text" class="counter" data-name="Gold" data-current="0" data-quantity="8" data-type="sponsor" data-id="5224" data-price="500.00" />
    </article>
    <article class="ticket-container">
      <input type="text" class="donation-amount" data-name="Cash Donation" data-type="donation" data-id="561797" />
    </article>
  `;
  const snap = scrapePublicTicketFormSnapshot(html, 'https://cbodev2.com/app/public/bidapp/freshiefresh/tickets/tix');
  assert.equal(snap.organizationId, '2716');
  assert.equal(snap.eventId, '5677');
  assert.equal(snap.targets.individual.length, 1);
  assert.equal(snap.targets.individual[0].dataset.id, '9755');
  assert.equal(snap.targets.individual[0].dataset.price, '100.00');
  assert.deepEqual(snap.targets.individual[0].questions, [{ questionId: '88', answer: 'Chicken' }]);
  assert.equal(snap.targets.sponsor.length, 1);
  assert.equal(snap.hasDonationSection, true);
  assert.equal(snap.donations[0].dataset.id, '561797');
});

test('scrapeCustomPaymentTypeRows and scrapeButlerCheckoutHtml parse server-rendered admin rows', () => {
  const asHtml = `<div class="custom-payment-type-row" data-id="42"><input name="custom-payment-type" value="Venmo"></div>`;
  const map = scrapeCustomPaymentTypeRows(asHtml);
  assert.deepEqual(map.get('venmo'), { id: '42', name: 'Venmo' });

  const coHtml = `
    <input name="first-name" value="Alice"><input name="last-name" value="Smith">
    <input name="fmv-amount" value="50"><input name="bid-amount" value="100"><input name="donation-amount" value="25">
    <input type="checkbox" class="item-row" checked data-item-id="11" data-bid-id="99" data-sub-total="100" data-tax-amount="5" data-type-id="10">
    <input type="checkbox" id="credit-card-fees" class="item-row" checked data-sub-total="3.5">
  `;
  const scraped = scrapeButlerCheckoutHtml(coHtml);
  assert.equal(scraped.firstName, 'Alice');
  assert.equal(scraped.rows.length, 1);
  assert.equal(scraped.rows[0].itemId, '11');
  assert.equal(scraped.rows[0].subTotal, 100);
});

test('httpApplyPostCreateActivity runs non-donation tickets (cached Stripe key), bids, donations, and butler checkouts over HTTP', async () => {
  stripePublishableKeyCache.clear();
  let stripeKeyFetches = 0;
  let bidPosts = 0;
  let donationPosts = 0;
  let butlerCheckouts = 0;
  let ticketStorePosts = 0;
  const bidderTokens = new Set();

  const fetchImpl = loginScript(async (url, opts = {}) => {
    if (url.endsWith('/admin/event.php')) return res({ status: 302, location: '/admin/welcome.php' });
    if (url.endsWith('/app/public/bidapp/qaev/tickets/tix')) {
      if ((opts.method || 'GET') === 'GET') {
        return res({
          status: 200,
          body: `<div id="stripe-payment-form" data-organization-id="2518" data-event-id="4591"></div>
                 <article class="ticket-container"><input class="counter" data-name="GA" data-type="individual" data-id="901" data-price="100.00" data-quantity="1" /></article>`,
        });
      }
      ticketStorePosts += 1;
      return res({ status: 200, body: JSON.stringify({ success: true }) });
    }
    if (url.endsWith('/app/public/bidapp/qaev/tickets/tix/validate')) return res({ status: 200, body: JSON.stringify({ valid: true }) });
    if (url.endsWith('/app/public/api/stripe/v3/organizations/2518/key')) {
      stripeKeyFetches += 1;
      return res({ status: 200, body: JSON.stringify({ publicKey: 'pk_test_123' }) });
    }
    if (url.endsWith('/app/public/api/stripe/v3/organizations/2518/events/4591/create-payment')) {
      return res({ status: 200, body: JSON.stringify({ paymentIntentId: 'pi_1', clientSecretId: 'pi_1_secret' }) });
    }
    if (url === 'https://api.stripe.com/v1/payment_methods') return res({ status: 200, body: JSON.stringify({ id: 'pm_1' }) });
    if (url === 'https://api.stripe.com/v1/payment_intents/pi_1/confirm') return res({ status: 200, body: JSON.stringify({ status: 'requires_capture' }) });
    if (url.endsWith('/ajax/admin/manage-bidders.php')) {
      const m = String(opts.body).match(/bidderId=(\d+)/);
      bidderTokens.add(m[1]);
      return res({ status: 200, body: JSON.stringify({ success: true, token: `tok_${m[1]}` }) });
    }
    if (url.endsWith('/app/public/bidapp/qaev/login-as-bidder')) {
      return res({ status: 200, setCookie: ['XSRF-TOKEN=bidder-csrf; Path=/'], body: 'ok' });
    }
    if (url.includes('/app/public/bidapp/qaev/auction/bids/')) {
      assert.equal(opts.headers['X-XSRF-TOKEN'], 'bidder-csrf');
      assert.equal(opts.headers['X-CSRF-TOKEN'], undefined, 'encrypted XSRF cookie must never be sent as raw X-CSRF-TOKEN');
      bidPosts += 1;
      return res({ status: 200, body: JSON.stringify({ success: true }) });
    }
    if (url.includes('/app/public/bidapp/qaev/donate/')) {
      donationPosts += 1;
      return res({ status: 200, body: JSON.stringify({ success: true }) });
    }
    if (url.includes('/admin/auction_settings.php')) {
      return res({ status: 200, body: `<div class="custom-payment-type-row" data-id="77"><input name="custom-payment-type" value="Venmo"></div>` });
    }
    if (url.endsWith('/ajax/butler/event-utilities.php')) {
      return res({ status: 200, body: JSON.stringify({ bidder: { winning: { before_closing: [{ id: 1 }] }, checkout_queue_exists: false } }) });
    }
    if (url.endsWith('/butler/event-utilities.php')) return res({ status: 200, body: '<meta name="csrf-token" content="BUTLER_CSRF">' });
    if (url.endsWith('/ajax/butler/checkout.php')) {
      butlerCheckouts += 1;
      return res({ status: 200, body: JSON.stringify({ success: true }) });
    }
    if (url.endsWith('/butler/checkout.php')) {
      return res({ status: 200, body: `<input name="first-name" value="Pat"><input name="last-name" value="Lee"><input type="checkbox" class="item-row" checked data-item-id="501" data-bid-id="1" data-sub-total="50" data-tax-amount="0" data-type-id="10">` });
    }
    return res({ status: 404 });
  });

  const out = await httpApplyPostCreateActivity({
    baseUrl: 'https://cbotriage.bid', organizationId: '2518', adminEmail: 'a', adminPassword: 'p',
    eventId: '4591', eventSlug: 'qaev',
    ticketPages: {
      enabled: true,
      pages: [{ formName: 'tix', settings: { check: true, creditCard: true }, individualTickets: [{ name: 'GA', price: 100, ticketsPerPurchase: 1 }] }],
    },
    postCreateActivity: {
      enabled: true,
      ticketPurchases: { enabled: true, pageIndex: 0, targetMode: 'specific', targetType: 'individual-ticket', targetIndex: 0, quantity: 1, paymentMix: { check: 1, credit_card: 2 } },
      auctionActivity: { enabled: true, bidCount: 3, maxBidCount: 1, includeSilent: true, includeLive: true },
      donationActivity: { enabled: true, donationCount: 2, amountMin: 25, amountMax: 50, anonymousRate: 0 },
      butlerCheckouts: { enabled: true, perType: { Venmo: 1 } },
    },
    bidders: [{ id: 101, first_name: 'A', last_name: 'One' }, { id: 102, first_name: 'B', last_name: 'Two' }],
    items: [
      { id: 501, item_name: 'Silent 1', item_type_id: 10, starting_bid: 25, bid_increment: 5 },
      { id: 502, item_name: 'Live 1', item_type_id: 20, starting_bid: 50, bid_increment: 10 },
      { id: 503, item_name: 'Donate 1', item_type_id: 30 },
    ],
  }, { fetchImpl, allowlist: new Set(['cbotriage.bid']) });

  assert.equal(out.ok, true);
  assert.equal(out.postCreateActivity.warnings.length, 0);
  assert.equal(ticketStorePosts, 3);
  assert.equal(stripeKeyFetches, 1, 'Stripe publishable key should be cached across multiple CC purchases');
  assert.equal(bidPosts, 4);
  assert.equal(donationPosts, 2);
  assert.equal(butlerCheckouts, 1);
  assert.equal(out.postCreateActivity.applied.length, 10);
});

test('httpApplyPostCreateActivity includes donation entry and total in Direct Stripe validate, create-payment, and store payloads', async () => {
  stripePublishableKeyCache.clear();
  const captured = { validate: null, createPayment: null, store: null };

  const fetchImpl = loginScript(async (url, opts = {}) => {
    if (url.endsWith('/admin/event.php')) return res({ status: 302, location: '/admin/welcome.php' });
    if (url.endsWith('/app/public/bidapp/qaev/tickets/tix')) {
      if ((opts.method || 'GET') === 'GET') {
        return res({
          status: 200,
          body: `<div id="stripe-payment-form" data-organization-id="2518" data-event-id="4591"></div>
                 <article class="ticket-container"><input class="counter" data-name="GA" data-type="individual" data-id="901" data-price="100.00" data-quantity="1" /></article>
                 <article class="ticket-container"><input class="donation-amount" data-name="Cash Donation" data-type="donation" data-id="561797" /></article>`,
        });
      }
      captured.store = JSON.parse(opts.body);
      return res({ status: 200, body: JSON.stringify({ success: true }) });
    }
    if (url.endsWith('/app/public/bidapp/qaev/tickets/tix/validate')) {
      captured.validate = JSON.parse(opts.body);
      return res({ status: 200, body: JSON.stringify({ valid: true }) });
    }
    if (url.endsWith('/app/public/api/stripe/v3/organizations/2518/key')) {
      return res({ status: 200, body: JSON.stringify({ publicKey: 'pk_test_123' }) });
    }
    if (url.endsWith('/app/public/api/stripe/v3/organizations/2518/events/4591/create-payment')) {
      captured.createPayment = JSON.parse(opts.body);
      return res({ status: 200, body: JSON.stringify({ paymentIntentId: 'pi_don', clientSecretId: 'pi_don_sec' }) });
    }
    if (url === 'https://api.stripe.com/v1/payment_methods') return res({ status: 200, body: JSON.stringify({ id: 'pm_don' }) });
    if (url === 'https://api.stripe.com/v1/payment_intents/pi_don/confirm') return res({ status: 200, body: JSON.stringify({ status: 'requires_capture' }) });
    return res({ status: 404 });
  });

  const out = await httpApplyPostCreateActivity({
    baseUrl: 'https://cbotriage.bid', organizationId: '2518', adminEmail: 'a', adminPassword: 'p',
    eventId: '4591', eventSlug: 'qaev',
    ticketPages: {
      enabled: true,
      pages: [{ formName: 'tix', settings: { creditCard: true }, individualTickets: [{ name: 'GA', price: 100, ticketsPerPurchase: 1 }] }],
    },
    postCreateActivity: {
      enabled: true,
      ticketPurchases: {
        enabled: true, pageIndex: 0, targetMode: 'specific', targetType: 'individual-ticket', targetIndex: 0,
        quantity: 1, donationPurchaseCount: 1, donationAmount: 50, paymentMix: { credit_card: 1 },
      },
    },
    bidders: [],
    items: [],
  }, { fetchImpl, allowlist: new Set(['cbotriage.bid']) });

  assert.equal(out.postCreateActivity.warnings.length, 0);
  assert.equal(out.postCreateActivity.applied.length, 1);
  assert.equal(out.postCreateActivity.applied[0].donation, 50);
  assert.equal(captured.validate.total, 150);
  assert.equal(captured.validate.purchases.length, 2);
  assert.deepEqual(captured.validate.purchases[1], {
    name: 'Cash Donation', type: 'donation', id: '561797', current: '50', questions: [],
  });
  assert.equal(captured.createPayment.amount, 150);
  assert.equal(captured.store.total, 150);
  assert.equal(captured.store.paymentIntentId, 'pi_don');
  assert.equal(captured.store.purchases.length, 2);
});

test('requestLoginAsBidderToken uses Laravel Manage Bidders route and caches mode across bidders', async () => {
  const calls = [];
  const fetchImpl = loginScript(async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', csrf: opts.headers?.['X-CSRF-TOKEN'] || '' });
    if (url.endsWith('/app/public/admin/qaev/manage-bidders')) {
      return res({ status: 200, body: '<meta name="csrf-token" content="LARAVEL_TOK_1">' });
    }
    const m = url.match(/\/app\/public\/admin\/qaev\/manage-bidders\/bidders\/(\d+)\/login-as-bidder$/);
    if (m) {
      assert.equal(opts.headers['X-CSRF-TOKEN'], 'LARAVEL_TOK_1');
      return res({
        status: 200,
        body: JSON.stringify({ url: 'https://cbodev2.com/app/public/bidapp/qaev/login-as-bidder', token: `lar_${m[1]}` }),
      });
    }
    return res({ status: 404 });
  });

  const session = await adminLogin({
    fetchImpl, baseUrl: 'https://cbodev2.com', adminEmail: 'a', adminPassword: 'p',
    organizationId: '2716', allowlist: new Set(['cbodev2.com']),
  });
  const first = await requestLoginAsBidderToken(session, 'https://cbodev2.com', 'qaev', 101);
  const second = await requestLoginAsBidderToken(session, 'https://cbodev2.com', 'qaev', 102);

  assert.equal(first.token, 'lar_101');
  assert.equal(second.token, 'lar_102');
  assert.equal(session.loginAsBidderMode, 'laravel');
  assert.equal(calls.filter((c) => c.url.endsWith('/ajax/admin/manage-bidders.php')).length, 0);
  assert.equal(calls.filter((c) => c.url.endsWith('/app/public/admin/qaev/manage-bidders')).length, 1);
});

test('requestLoginAsBidderToken falls back to legacy manage-bidders.php on 404 and caches legacy mode', async () => {
  const calls = [];
  const fetchImpl = loginScript(async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET' });
    if (url.endsWith('/ajax/admin/manage-bidders.php')) {
      const m = String(opts.body).match(/bidderId=(\d+)/);
      return res({ status: 200, body: JSON.stringify({ success: true, token: `leg_${m[1]}` }) });
    }
    return res({ status: 404 });
  });

  const session = await adminLogin({
    fetchImpl, baseUrl: 'https://cbotriage.bid', adminEmail: 'a', adminPassword: 'p',
    organizationId: '2518', allowlist: new Set(['cbotriage.bid']),
  });
  const first = await requestLoginAsBidderToken(session, 'https://cbotriage.bid', 'qaev', 201);
  const second = await requestLoginAsBidderToken(session, 'https://cbotriage.bid', 'qaev', 202);

  assert.equal(first.token, 'leg_201');
  assert.equal(second.token, 'leg_202');
  assert.equal(session.loginAsBidderMode, 'legacy');
  assert.equal(calls.filter((c) => c.url.includes('/app/public/admin/qaev/manage-bidders')).length, 1);
  assert.equal(calls.filter((c) => c.url.endsWith('/ajax/admin/manage-bidders.php')).length, 2);
});

test('requestLoginAsBidderToken refreshes stale Laravel CSRF token once on HTTP 419', async () => {
  let postAttempts = 0;
  const fetchImpl = loginScript(async (url, opts = {}) => {
    if (url.endsWith('/app/public/admin/qaev/manage-bidders')) {
      return res({ status: 200, body: '<meta name="csrf-token" content="FRESH_CSRF">' });
    }
    if (url.endsWith('/app/public/admin/qaev/manage-bidders/bidders/301/login-as-bidder')) {
      postAttempts += 1;
      if (opts.headers['X-CSRF-TOKEN'] === 'STALE_CSRF') {
        return res({ status: 419, body: JSON.stringify({ message: 'CSRF token mismatch.' }) });
      }
      assert.equal(opts.headers['X-CSRF-TOKEN'], 'FRESH_CSRF');
      return res({ status: 200, body: JSON.stringify({ url: 'https://cbodev2.com/app/public/bidapp/qaev/login-as-bidder', token: 'tok_301' }) });
    }
    return res({ status: 404 });
  });

  const session = await adminLogin({
    fetchImpl, baseUrl: 'https://cbodev2.com', adminEmail: 'a', adminPassword: 'p',
    organizationId: '2716', allowlist: new Set(['cbodev2.com']),
  });
  session.laravelCsrf = 'STALE_CSRF';
  const out = await requestLoginAsBidderToken(session, 'https://cbodev2.com', 'qaev', 301);

  assert.equal(out.token, 'tok_301');
  assert.equal(postAttempts, 2);
  assert.equal(session.laravelCsrf, 'FRESH_CSRF');
});

test('httpApplyPostCreateActivity runs non-card ticket purchases even when #stripe-payment-form is absent', async () => {
  let storePosts = 0;
  const fetchImpl = loginScript(async (url, opts = {}) => {
    if (url.endsWith('/admin/event.php')) return res({ status: 302, location: '/admin/welcome.php' });
    if (url.endsWith('/app/public/bidapp/qaev/tickets/tix')) {
      if ((opts.method || 'GET') === 'GET') {
        return res({
          status: 200,
          body: '<article class="ticket-container"><input class="counter" data-name="GA" data-type="individual" data-id="901" data-price="100.00" data-quantity="1" /></article>',
        });
      }
      storePosts += 1;
      return res({ status: 200, body: JSON.stringify({ success: true }) });
    }
    if (url.endsWith('/app/public/bidapp/qaev/tickets/tix/validate')) return res({ status: 200, body: JSON.stringify({ valid: true }) });
    return res({ status: 404 });
  });

  const out = await httpApplyPostCreateActivity({
    baseUrl: 'https://cbodev2.com', organizationId: '2716', adminEmail: 'a', adminPassword: 'p',
    eventId: '5704', eventSlug: 'qaev',
    ticketPages: {
      enabled: true,
      pages: [{ formName: 'tix', settings: { check: true, cash: true }, individualTickets: [{ name: 'GA', price: 100, ticketsPerPurchase: 1 }] }],
    },
    postCreateActivity: {
      enabled: true,
      ticketPurchases: { enabled: true, pageIndex: 0, targetMode: 'specific', targetType: 'individual-ticket', targetIndex: 0, quantity: 1, paymentMix: { check: 1, cash: 1 } },
    },
    bidders: [],
    items: [],
  }, { fetchImpl, allowlist: new Set(['cbodev2.com']) });

  assert.equal(out.postCreateActivity.warnings.length, 0);
  assert.equal(storePosts, 2);
  assert.equal(out.postCreateActivity.applied.length, 2);
});

test('httpApplyPostCreateActivity defers reCAPTCHA-blocked credit-card tickets while completing non-card tickets, bids, and donations over HTTP', async () => {
  stripePublishableKeyCache.clear();
  let createPaymentCalls = 0;
  let storePosts = 0;
  let bidPosts = 0;
  let donationPosts = 0;

  const fetchImpl = loginScript(async (url, opts = {}) => {
    if (url.endsWith('/admin/event.php')) return res({ status: 302, location: '/admin/welcome.php' });
    if (url.endsWith('/app/public/bidapp/qaev/tickets/tix')) {
      if ((opts.method || 'GET') === 'GET') {
        return res({
          status: 200,
          body: `<div id="stripe-payment-form" data-organization-id="2716" data-event-id="5706"></div>
                 <article class="ticket-container"><input class="counter" data-name="GA" data-type="individual" data-id="901" data-price="100.00" data-quantity="1" /></article>
                 <section class="donation"><input class="donation-amount" data-name="Cash Donation" data-type="donation" data-id="561797" /></section>`,
        });
      }
      storePosts += 1;
      return res({ status: 200, body: JSON.stringify({ success: true }) });
    }
    if (url.endsWith('/app/public/bidapp/qaev/tickets/tix/validate')) return res({ status: 200, body: JSON.stringify({ valid: true }) });
    if (url.endsWith('/app/public/api/stripe/v3/organizations/2716/key')) return res({ status: 200, body: JSON.stringify({ publicKey: 'pk_test_123' }) });
    if (url.endsWith('/app/public/api/stripe/v3/organizations/2716/events/5706/create-payment')) {
      createPaymentCalls += 1;
      return res({ status: 400, body: JSON.stringify({ v2SiteKey: '6LdX-test', message: 'Check the "I\'m not a robot" box and submit the form again.' }) });
    }
    if (url.endsWith('/app/public/admin/qaev/manage-bidders')) return res({ status: 200, body: '<meta name="csrf-token" content="LAR_CSRF">' });
    if (url.includes('/manage-bidders/bidders/') && url.endsWith('/login-as-bidder')) {
      return res({ status: 200, body: JSON.stringify({ url: 'https://cbodev2.com/app/public/bidapp/qaev/login-as-bidder', token: 'tok_1' }) });
    }
    if (url.endsWith('/app/public/bidapp/qaev/login-as-bidder')) {
      return res({ status: 200, body: '<meta name="csrf-token" content="BIDDER_META">' });
    }
    if (url.includes('/app/public/bidapp/qaev/auction/bids/')) {
      bidPosts += 1;
      return res({ status: 200, body: JSON.stringify({ success: true }) });
    }
    if (url.includes('/app/public/bidapp/qaev/donate/')) {
      donationPosts += 1;
      return res({ status: 200, body: JSON.stringify({ success: true }) });
    }
    return res({ status: 404 });
  });

  const out = await httpApplyPostCreateActivity({
    baseUrl: 'https://cbodev2.com', organizationId: '2716', adminEmail: 'a', adminPassword: 'p',
    eventId: '5706', eventSlug: 'qaev',
    ticketPages: {
      enabled: true,
      pages: [{ formName: 'tix', settings: { check: true, creditCard: true }, individualTickets: [{ name: 'GA', price: 100, ticketsPerPurchase: 1 }] }],
    },
    postCreateActivity: {
      enabled: true,
      ticketPurchases: {
        enabled: true, pageIndex: 0, targetMode: 'specific', targetType: 'individual-ticket', targetIndex: 0,
        quantity: 1, donationPurchaseCount: 1, donationAmount: 50, paymentMix: { check: 1, credit_card: 2 },
      },
      auctionActivity: { enabled: true, bidCount: 2, maxBidCount: 0, includeSilent: true, includeLive: false },
      donationActivity: { enabled: true, donationCount: 1, amountMin: 25, amountMax: 50, anonymousRate: 0 },
    },
    bidders: [{ id: 101, first_name: 'A', last_name: 'One' }, { id: 102, first_name: 'B', last_name: 'Two' }],
    items: [
      { id: 501, item_name: 'Silent 1', item_type_id: 10, starting_bid: 25, bid_increment: 5 },
      { id: 503, item_name: 'Donate 1', item_type_id: 30 },
    ],
  }, { fetchImpl, allowlist: new Set(['cbodev2.com']), purchaseConcurrency: 1 });

  assert.equal(out.postCreateActivity.warnings.length, 0);
  assert.equal(storePosts, 1, 'check purchase should still complete over HTTP');
  assert.equal(bidPosts, 2, 'bids should complete over HTTP');
  assert.equal(donationPosts, 1, 'donations should complete over HTTP');
  assert.equal(createPaymentCalls, 1, 'reCAPTCHA block should stop retries and defer remaining CC purchases immediately');
  assert.equal(out.postCreateActivity.browserRetryTicketPurchases.count, 2);
  assert.equal(out.postCreateActivity.browserRetryTicketPurchases.donationCount, 1);
  assert.equal(out.postCreateActivity.browserRetryTicketPurchases.requiresInteractiveRecaptcha, true);
  assert.equal(out.postCreateActivity.browserRetryTicketPurchases.publicUrl, 'https://cbodev2.com/app/public/bidapp/qaev/tickets/tix');
  assert.equal(out.postCreateActivity.browserRetryTicketPurchases.ordinals.length, 2);
});

test('httpApplyPostCreateActivity runs tickets, bids, and donations concurrently and prioritizes bidders in butler checkouts', async () => {
  const checkedButlerBidders = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const delay = (ms) => new Promise((r) => setTimeout(r, ms));

  const fetchImpl = loginScript(async (url, opts = {}) => {
    if (url.endsWith('/admin/event.php')) return res({ status: 302, location: '/admin/welcome.php' });
    if (url.endsWith('/app/public/bidapp/qaev/tickets/tix')) {
      if ((opts.method || 'GET') === 'GET') {
        return res({ status: 200, body: '<article class="ticket-container"><input class="counter" data-name="GA" data-type="individual" data-id="901" data-price="100.00" data-quantity="1" /></article>' });
      }
      inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
      await delay(40);
      inFlight -= 1;
      return res({ status: 200, body: JSON.stringify({ success: true }) });
    }
    if (url.endsWith('/app/public/bidapp/qaev/tickets/tix/validate')) return res({ status: 200, body: JSON.stringify({ valid: true }) });
    if (url.endsWith('/app/public/admin/qaev/manage-bidders')) return res({ status: 200, body: '<meta name="csrf-token" content="LAR_CSRF">' });
    if (url.includes('/manage-bidders/bidders/') && url.endsWith('/login-as-bidder')) {
      return res({ status: 200, body: JSON.stringify({ url: 'https://cbodev2.com/app/public/bidapp/qaev/login-as-bidder', token: 'tok' }) });
    }
    if (url.endsWith('/app/public/bidapp/qaev/login-as-bidder')) return res({ status: 200, body: '<meta name="csrf-token" content="BIDDER_META">' });
    if (url.includes('/app/public/bidapp/qaev/auction/bids/') || url.includes('/app/public/bidapp/qaev/donate/')) {
      inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
      await delay(40);
      inFlight -= 1;
      return res({ status: 200, body: JSON.stringify({ success: true }) });
    }
    if (url.includes('/admin/auction_settings.php')) return res({ status: 200, body: '<div class="custom-payment-type-row" data-id="77"><input name="custom-payment-type" value="Venmo"></div>' });
    if (url.endsWith('/ajax/butler/event-utilities.php')) {
      const m = String(opts.body).match(/bidder_id=(\d+)/);
      checkedButlerBidders.push(Number(m[1]));
      return res({ status: 200, body: JSON.stringify({ bidder: { winning: { before_closing: [{ id: 1 }] }, checkout_queue_exists: false } }) });
    }
    if (url.endsWith('/butler/event-utilities.php')) return res({ status: 200, body: '<meta name="csrf-token" content="BUTLER_CSRF">' });
    if (url.endsWith('/ajax/butler/checkout.php')) return res({ status: 200, body: JSON.stringify({ success: true }) });
    if (url.endsWith('/butler/checkout.php')) return res({ status: 200, body: '<input name="first-name" value="A"><input name="last-name" value="B"><input type="checkbox" class="item-row" checked data-item-id="501" data-bid-id="1" data-sub-total="50" data-tax-amount="0" data-type-id="10">' });
    return res({ status: 404 });
  });

  const out = await httpApplyPostCreateActivity({
    baseUrl: 'https://cbodev2.com', organizationId: '2716', adminEmail: 'a', adminPassword: 'p',
    eventId: '5706', eventSlug: 'qaev',
    ticketPages: { enabled: true, pages: [{ formName: 'tix', settings: { check: true }, individualTickets: [{ name: 'GA', price: 100, ticketsPerPurchase: 1 }] }] },
    postCreateActivity: {
      enabled: true,
      ticketPurchases: { enabled: true, pageIndex: 0, targetMode: 'specific', targetType: 'individual-ticket', targetIndex: 0, quantity: 1, paymentMix: { check: 1 } },
      auctionActivity: { enabled: true, bidCount: 1, maxBidCount: 0, includeSilent: true, includeLive: false },
      donationActivity: { enabled: true, donationCount: 1, amountMin: 25, amountMax: 25, anonymousRate: 0 },
      butlerCheckouts: { enabled: true, perType: { Venmo: 1 } },
    },
    bidders: [{ id: 101, first_name: 'A', last_name: 'One' }, { id: 102, first_name: 'B', last_name: 'Two' }],
    items: [
      { id: 501, item_name: 'Silent 1', item_type_id: 10, starting_bid: 25, bid_increment: 5 },
      { id: 503, item_name: 'Donate 1', item_type_id: 30 },
    ],
  }, { fetchImpl, allowlist: new Set(['cbodev2.com']) });

  assert.equal(out.postCreateActivity.warnings.length, 0);
  assert.ok(maxInFlight >= 2, `expected concurrent cross-section requests, got maxInFlight=${maxInFlight}`);
  assert.equal(checkedButlerBidders.length, 1);
  const winningBid = out.postCreateActivity.applied.find((a) => a.section === 'auctionActivity');
  const expectedBidderId = winningBid?.bidder === 'A One' ? 101 : 102;
  assert.equal(checkedButlerBidders[0], expectedBidderId, 'butler checkout must probe the bidder who actually placed a bid first');
});

test('scrapeFormValues detects bare selected and disabled attributes right before closing >', () => {
  const html = `
    <form id="auction-settings-form">
      <select name="pay_method_id" id="onchange-pay_method_id">
        <option value="">Choose a method</option>
        <option
          value="40"
          data-name="BidKit Payments"
          selected>
          BidKit Payments
        </option>
      </select>
      <select name="locked_field" disabled>
        <option value="1" selected>Yes</option>
      </select>
    </form>
  `;
  const scraped = scrapeFormValues(html, 'auction-settings-form');
  assert.equal(scraped.values.pay_method_id, '40');
  assert.equal(scraped.disabled.has('locked_field'), true);
  assert.equal('locked_field' in scraped.values, false);
});

test('httpApplyAuctionSettings preserves org-pay_method_id when select omits processor option', async () => {
  let savedForm = null;
  const fetchImpl = async (url, opts = {}) => {
    if (url.endsWith('/admin/login.php') && (opts.method || 'GET') === 'GET') {
      return res({ status: 200, body: '<form action="/admin/login.php"><input name="username"><input type="password" name="password"></form>' });
    }
    if (url.endsWith('/admin/login.php') && opts.method === 'POST') {
      return res({ status: 302, location: 'https://cbodev2.com/admin/welcome.php', setCookie: ['PHPSESSID=s1; Path=/'] });
    }
    if (url.endsWith('/admin/welcome.php')) return res({ status: 200, body: 'ok' });
    if (url.endsWith('/admin/event.php')) return res({ status: 200, body: 'ok' });
    if (url.includes('/admin/auction_settings.php')) {
      return res({
        status: 200,
        body: `
          <form id="auction-settings-form">
            <select name="pay_method_id" id="onchange-pay_method_id">
              <option value="">Choose a method</option>
            </select>
            <input type="hidden" id="org-pay_method_id" value="40">
            <select name="max_bidding"><option value="0" selected>No</option><option value="1">Yes</option></select>
          </form>
        `,
      });
    }
    if (url.endsWith('/ajax/v3/post_user_config.php')) {
      savedForm = Object.fromEntries(new URLSearchParams(opts.body));
      return res({ status: 200, body: JSON.stringify({ resultCode: '001' }) });
    }
    return res({ status: 404 });
  };

  const session = await adminLogin({
    fetchImpl, baseUrl: 'https://cbodev2.com', organizationId: '2716',
    adminEmail: 'a', adminPassword: 'p', allowlist: new Set(['cbodev2.com']),
  });
  await httpApplyAuctionSettings(
    { session, activeEventId: '5709' },
    '5709',
    'qaev',
    { enabled: true, useExistingMerchantAccount: false, maxBidding: true },
  );

  assert.equal(savedForm?.pay_method_id, '40');
  assert.equal(savedForm?.max_bidding, '1');
});

test('scrapePublicTicketFormSnapshot finds .donation-amount outside <article class="ticket-container">', () => {
  const html = `
    <form id="stripe-payment-form" data-organization-id="10" data-event-id="20">
      <article class="ticket-container">
        <input class="counter" data-type="individual" data-id="1" data-price="50" />
      </article>
      <section class="donation">
        <input class="donation-amount" data-id="99" data-name="Donate Now" />
      </section>
    </form>
  `;
  const snap = scrapePublicTicketFormSnapshot(html, 'https://cbodev2.com/app/public/bidapp/ev/tickets/tix');
  assert.equal(snap.targets.individual.length, 1);
  assert.equal(snap.hasDonationSection, true);
  assert.equal(snap.donations.length, 1);
  assert.equal(snap.donations[0].dataset.id, '99');
});

test('scrapeCustomPaymentTypeRows handles nested wrapper divs inside rows', () => {
  const html = `
    <div class="row custom-payment-type-row" data-id="71">
      <div class="col-md-6"><div class="input-group"><input name="custom-payment-type" value="Venmo" /></div></div>
    </div>
    <div class="row custom-payment-type-row" data-id="72">
      <div class="col-md-6"><input name="custom-payment-type" value="Zelle" /></div>
    </div>
  `;
  const map = scrapeCustomPaymentTypeRows(html);
  assert.deepEqual(map.get('venmo'), { id: '71', name: 'Venmo' });
  assert.deepEqual(map.get('zelle'), { id: '72', name: 'Zelle' });
});

test('httpApplyTicketPages records warning on failed ticket creation and preserves form name on failed rename', async () => {
  const fetchImpl = loginScript(async (url) => {
    if (url.endsWith('/admin/data/post_manage_tickets.php')) {
      return res({ status: 302, location: '/admin/ticket_form.php?form_name=tix' });
    }
    if (url.includes('/admin/ticket_form.php?form_name=tix')) {
      return res({
        status: 200,
        body: '<form id="ticket-form"><input name="form_name" value="tix"><input name="form_title" value="Old"></form><input id="ticket-form-id" value="55">',
      });
    }
    if (url.endsWith('/ajax/post_ticket_form.php')) {
      return res({ status: 500, body: JSON.stringify({ resultCode: '002', reason: 'Rename rejected' }) });
    }
    if (url.endsWith('/ajax/v3/post_ticket_form.php')) {
      return res({ status: 200, body: JSON.stringify({ resultCode: '001' }) });
    }
    if (url.endsWith('/ajax/post_individual_ticket.php')) {
      return res({ status: 500, body: JSON.stringify({ resultCode: '002', reason: 'DB error' }) });
    }
    return res({ status: 404 });
  });

  const session = await adminLogin({
    fetchImpl, baseUrl: 'https://cbodev2.com', organizationId: '1',
    adminEmail: 'a', adminPassword: 'p', allowlist: new Set(['cbodev2.com']),
  });
  const out = await httpApplyTicketPages(
    { session, activeEventId: '99' },
    '99',
    'qaev',
    {
      enabled: true,
      pages: [{
        formName: 'gala',
        displayName: 'Gala',
        settings: { creditCard: true },
        individualTickets: [{ name: 'Broken Ticket', price: 100 }],
      }],
    },
  );
  assert.equal(out.primaryFormName, 'tix', 'failed rename must keep original form name');
  assert.ok(out.warnings.some((w) => w.message.includes('Rename rejected')));
  assert.ok(out.warnings.some((w) => w.section === 'ticketPageRecord' && w.name === 'Broken Ticket' && w.message.includes('DB error')));
  assert.equal(out.applied.some((a) => a.section === 'ticketPageRecord' && a.name === 'Broken Ticket'), false);
});

test('resumed 2FA session retains organizationId and laravelCsrf for customPaymentTypes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mkevent-resume-csrf-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'admin-session-cboca.io.json'), JSON.stringify({
      cookies: [{ name: 'PHPSESSID', value: 'resumed-sid', domain: 'cboca.io', expires: -1 }],
    }));

    let seenCsrfHeader = '';
    const fetchImpl = async (url, opts = {}) => {
      if (url.endsWith('/admin/welcome.php')) {
        return res({ status: 200, body: '<html><meta name="csrf-token" content="meta-tok-123"></html>' });
      }
      if (url.endsWith('/ajax/admin/organization/events.php')) {
        return res({ status: 200, body: JSON.stringify({ success: true, id: '444' }) });
      }
      if (url.includes('/admin/welcome.php?event_id=444')) {
        return res({ status: 200, body: '<html>switched</html>' });
      }
      if (url.includes('/admin/auction_settings.php')) {
        return res({ status: 200, body: '<form id="auction-settings-form"></form>' });
      }
      if (url.endsWith('/app/public/admin/ca-ev/custom-payment-types')) {
        seenCsrfHeader = opts.headers?.['X-CSRF-TOKEN'] || '';
        return res({ status: 200, body: JSON.stringify({ success: true, custom_payment_type: { id: 88 } }) });
      }
      return res({ status: 404 });
    };

    const sessionPool = createSessionPool({ sessionDir: tmpDir });
    await httpCreateEvent({
      baseUrl: 'https://cboca.io', organizationId: '99', adminEmail: 'a', adminPassword: 'p',
      event: { slug: 'ca-ev', name: 'CA', startDate: '2030-01-01', endDate: '2030-01-02' },
      auctionSettings: { enabled: true, useExistingMerchantAccount: false, customPaymentTypes: ['Interac'] },
    }, { fetchImpl, allowlist: new Set(['cboca.io']), sessionPool });

    assert.equal(seenCsrfHeader, 'meta-tok-123');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('assertAllowed allows subdomains only when allowSubdomains is true', () => {
  const allowlist = new Set(['cbotriage.bid']);
  assert.throws(() => assertAllowed('https://qaev.cbotriage.bid/tix', allowlist), /not an allowed/);
  assert.doesNotThrow(() => assertAllowed('https://qaev.cbotriage.bid/tix', allowlist, { allowSubdomains: true }));
  assert.throws(() => assertAllowed('https://evilcbotriage.bid/tix', allowlist, { allowSubdomains: true }), /not an allowed/);
});

test('httpApplyEventSetup applies auction settings over HTTP using saved 2FA session cookies', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mkevent-setup-2fa-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'admin-session-cboca.io.json'), JSON.stringify({
      cookies: [{ name: 'PHPSESSID', value: 'fresh-2fa-sid', domain: 'cboca.io', expires: -1 }],
    }));

    let loginPosted = false;
    let savedMaxBidding = '';
    const fetchImpl = async (url, opts = {}) => {
      if (url.endsWith('/admin/index.php')) loginPosted = true;
      if (url.endsWith('/admin/welcome.php')) return res({ status: 200, body: '<html>welcome</html>' });
      if (url.endsWith('/admin/event.php')) return res({ status: 302, location: '/admin/welcome.php' });
      if (url.includes('/admin/auction_settings.php')) {
        return res({
          status: 200,
          body: '<form id="auction-settings-form"><select name="max_bidding"><option value="0" selected>No</option><option value="1">Yes</option></select></form>',
        });
      }
      if (url.endsWith('/ajax/v3/post_user_config.php')) {
        savedMaxBidding = new URLSearchParams(opts.body).get('max_bidding') || '';
        return res({ status: 200, body: JSON.stringify({ resultCode: '001' }) });
      }
      return res({ status: 404 });
    };

    const sessionPool = createSessionPool({ sessionDir: tmpDir });
    const out = await httpApplyEventSetup({
      baseUrl: 'https://cboca.io', organizationId: '99', adminEmail: 'a', adminPassword: 'p',
      eventId: '777', eventSlug: 'ca-setup',
      auctionSettings: { enabled: true, useExistingMerchantAccount: false, maxBidding: true },
      ticketPages: { enabled: false },
    }, { fetchImpl, allowlist: new Set(['cboca.io']), sessionPool });

    assert.equal(loginPosted, false);
    assert.equal(savedMaxBidding, '1');
    assert.equal(out.auctionSettings.applied.length, 1);
    assert.equal(out.ticketPages, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('adminLogin tags error with requires2FA when ClickBid prompts for a 2FA token', async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith('/admin/login.php')) {
      return res({
        status: 200,
        setCookie: ['PHPSESSID=s2fa; Path=/'],
        body: '<form action="index.php"><input type="hidden" name="csrf" value="TOK"><input name="username"><input type="password" name="password"></form>',
      });
    }
    if (url.endsWith('/admin/index.php')) {
      return res({ status: 200, body: '<div>Please enter token sent to your phone</div>' });
    }
    return res({ status: 404 });
  };
  await assert.rejects(
    () => adminLogin({
      fetchImpl, baseUrl: 'https://cbodev.bid', organizationId: '2745',
      adminEmail: 'a', adminPassword: 'p', allowlist: new Set(['cbodev.bid']),
    }),
    (err) => err && err.requires2FA === true && /2FA/i.test(err.message),
  );
});

test('adminLogin preserves saved trusted-device cookies on re-login so expired PHPSESSID does not re-trigger 2FA', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mkevent-trusted-device-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'admin-session-cbodev.bid.json'), JSON.stringify({
      cookies: [
        { name: 'trusted-device-80', value: 'trusted-tok', domain: 'cbodev.bid', path: '/admin', expires: Math.floor(Date.now() / 1000) + 86400 },
        { name: 'PHPSESSID', value: 'stale-sid', domain: 'cbodev.bid', path: '/', expires: -1 },
      ],
    }));

    let loginPostCookie = '';
    const fetchImpl = async (url, opts = {}) => {
      if (url.endsWith('/admin/welcome.php')) {
        // Stale PHPSESSID bounces to login; fresh-sid succeeds.
        return String(opts.headers?.Cookie || '').includes('fresh-sid')
          ? res({ status: 200, body: '<html>welcome</html>' })
          : res({ status: 302, location: '/admin/login.php' });
      }
      if (url.endsWith('/admin/login.php')) {
        return res({
          status: 200,
          setCookie: ['PHPSESSID=fresh-sid; Path=/'],
          body: '<form action="index.php"><input type="hidden" name="csrf" value="TOK"><input name="username"><input type="password" name="password"></form>',
        });
      }
      if (url.endsWith('/admin/index.php')) {
        loginPostCookie = opts.headers?.Cookie || '';
        return res({ status: 302, location: '/admin/welcome.php' });
      }
      return res({ status: 404 });
    };

    const pool = createSessionPool({ sessionDir: tmpDir });
    const entry = await pool.acquire({
      fetchImpl, baseUrl: 'https://cbodev.bid', organizationId: '2745',
      adminEmail: 'a', adminPassword: 'p', allowlist: new Set(['cbodev.bid']),
    });
    assert.ok(entry.session);
    assert.match(loginPostCookie, /trusted-device-80=trusted-tok/);
    assert.match(loginPostCookie, /PHPSESSID=fresh-sid/);
    assert.doesNotMatch(loginPostCookie, /stale-sid/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('httpApplyPostCreateActivity probes only one CC purchase under high concurrency when reCAPTCHA gates create-payment', async () => {
  recaptchaGatedHosts.clear();
  let createPaymentCalls = 0;
  let validateCalls = 0;
  const fetchImpl = loginScript(async (url, opts = {}) => {
    if (url.endsWith('/admin/event.php')) return res({ status: 302, location: '/admin/welcome.php' });
    if (url.endsWith('/app/public/bidapp/qaev/tickets/tix')) {
      if ((opts.method || 'GET') === 'GET') {
        return res({
          status: 200,
          body: `<form id="stripe-payment-form" data-organization-id="2716" data-event-id="5706"></form>
                 <article class="ticket-container"><input class="counter" data-name="GA" data-type="individual" data-id="901" data-price="100.00" data-quantity="1" /></article>`,
        });
      }
      return res({ status: 200, body: JSON.stringify({ success: true }) });
    }
    if (url.endsWith('/app/public/bidapp/qaev/tickets/tix/validate')) {
      validateCalls += 1;
      return res({ status: 200, body: JSON.stringify({ valid: true }) });
    }
    if (url.endsWith('/app/public/api/stripe/v3/organizations/2716/key')) {
      return res({ status: 200, body: JSON.stringify({ publicKey: 'pk_test_123' }) });
    }
    if (url.endsWith('/app/public/api/stripe/v3/organizations/2716/events/5706/create-payment')) {
      createPaymentCalls += 1;
      return res({ status: 400, body: JSON.stringify({ v2SiteKey: '6LdX-test', message: 'Check the "I\'m not a robot" box.' }) });
    }
    return res({ status: 404 });
  });

  const out = await httpApplyPostCreateActivity({
    baseUrl: 'https://cbodev2.com', organizationId: '2716', adminEmail: 'a', adminPassword: 'p',
    eventId: '5706', eventSlug: 'qaev',
    ticketPages: {
      enabled: true,
      pages: [{ formName: 'tix', settings: { check: true, creditCard: true }, individualTickets: [{ name: 'GA', price: 100, ticketsPerPurchase: 1 }] }],
    },
    postCreateActivity: {
      enabled: true,
      ticketPurchases: {
        enabled: true, pageIndex: 0, targetMode: 'specific', targetType: 'individual-ticket', targetIndex: 0,
        quantity: 1, paymentMix: { check: 2, credit_card: 6 },
      },
      auctionActivity: { enabled: false },
      donationActivity: { enabled: false },
    },
    bidders: [],
    items: [],
  }, { fetchImpl, allowlist: new Set(['cbodev2.com']), purchaseConcurrency: 6 });

  assert.equal(createPaymentCalls, 1, 'only the single CC probe should hit create-payment before deferring');
  assert.equal(validateCalls, 1, 'only the single CC probe should validate (non-CC skips /validate; remaining CCs short-circuit)');
  assert.equal(out.postCreateActivity.browserRetryTicketPurchases.count, 6);
  assert.equal(recaptchaGatedHosts.has('cbodev2.com'), true, 'host should be remembered as reCAPTCHA-gated');
});

test('httpApplyPostCreateActivity skips CC probe entirely on a cached reCAPTCHA host and falls back to /validate if non-CC store rejects', async () => {
  recaptchaGatedHosts.clear();
  recaptchaGatedHosts.add('cbodev2.com');
  let createPaymentCalls = 0;
  let validateCalls = 0;
  let storeCalls = 0;
  let earlyHandoffCount = 0;
  const fetchImpl = loginScript(async (url, opts = {}) => {
    if (url.endsWith('/admin/event.php')) return res({ status: 302, location: '/admin/welcome.php' });
    if (url.endsWith('/app/public/bidapp/qaev/tickets/tix')) {
      if ((opts.method || 'GET') === 'GET') {
        return res({
          status: 200,
          body: '<article class="ticket-container"><input class="counter" data-name="GA" data-type="individual" data-id="901" data-price="100.00" data-quantity="1" /></article>',
        });
      }
      storeCalls += 1;
      if (storeCalls === 1 && validateCalls === 0) {
        return res({ status: 422, body: JSON.stringify({ message: 'Validation required first' }) });
      }
      return res({ status: 200, body: JSON.stringify({ success: true }) });
    }
    if (url.endsWith('/app/public/bidapp/qaev/tickets/tix/validate')) {
      validateCalls += 1;
      return res({ status: 200, body: JSON.stringify({ valid: true }) });
    }
    if (url.includes('/create-payment')) {
      createPaymentCalls += 1;
      return res({ status: 400, body: '{}' });
    }
    return res({ status: 404 });
  });

  const out = await httpApplyPostCreateActivity({
    baseUrl: 'https://cbodev2.com', organizationId: '2716', adminEmail: 'a', adminPassword: 'p',
    eventId: '5706', eventSlug: 'qaev',
    ticketPages: {
      enabled: true,
      pages: [{ formName: 'tix', settings: { check: true, creditCard: true }, individualTickets: [{ name: 'GA', price: 100, ticketsPerPurchase: 1 }] }],
    },
    postCreateActivity: {
      enabled: true,
      ticketPurchases: {
        enabled: true, pageIndex: 0, targetMode: 'specific', targetType: 'individual-ticket', targetIndex: 0,
        quantity: 1, paymentMix: { check: 1, credit_card: 4 },
      },
      auctionActivity: { enabled: false },
      donationActivity: { enabled: false },
    },
    bidders: [],
    items: [],
  }, {
    fetchImpl,
    allowlist: new Set(['cbodev2.com']),
    onDeferredCreditCards: (retry) => { earlyHandoffCount = retry.count; return 'cached-handoff-1'; },
  });

  assert.equal(createPaymentCalls, 0, 'cached reCAPTCHA host must not waste a create-payment probe');
  assert.equal(earlyHandoffCount, 4, 'cached reCAPTCHA host should immediately hand all CC purchases to browser');
  assert.equal(validateCalls, 1, 'non-CC store 422 should automatically fall back to /validate and retry');
  assert.equal(out.postCreateActivity.applied.length, 1);
  assert.equal(out.postCreateActivity.browserRetryTicketPurchases.handoffId, 'cached-handoff-1');
  assert.equal(out.postCreateActivity.timings.ccHandoffSec, 0);
  assert.equal(out.postCreateActivity.timings.nonCardFallbackValidates, 1);
  recaptchaGatedHosts.clear();
});

test('httpApplyPostCreateActivity persists reCAPTCHA-gated hosts to sessionDir across restarts', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mkevent-recaptcha-cache-'));
  try {
    recaptchaGatedHosts.clear();
    const fetchImpl = loginScript(async (url, opts = {}) => {
      if (url.endsWith('/admin/event.php')) return res({ status: 302, location: '/admin/welcome.php' });
      if (url.endsWith('/app/public/bidapp/qaev/tickets/tix')) {
        if ((opts.method || 'GET') === 'GET') {
          return res({
            status: 200,
            body: `<form id="stripe-payment-form" data-organization-id="2716" data-event-id="5706"></form>
                   <article class="ticket-container"><input class="counter" data-name="GA" data-type="individual" data-id="901" data-price="100.00" data-quantity="1" /></article>`,
          });
        }
        return res({ status: 200, body: JSON.stringify({ success: true }) });
      }
      if (url.endsWith('/app/public/bidapp/qaev/tickets/tix/validate')) return res({ status: 200, body: JSON.stringify({ valid: true }) });
      if (url.includes('/create-payment')) {
        return res({ status: 400, body: JSON.stringify({ v2SiteKey: '6LdX-test', message: 'Check the "I\'m not a robot" box.' }) });
      }
      return res({ status: 404 });
    });

    await httpApplyPostCreateActivity({
      baseUrl: 'https://cbodev2.com', organizationId: '2716', adminEmail: 'a', adminPassword: 'p',
      eventId: '5706', eventSlug: 'qaev',
      ticketPages: { enabled: true, pages: [{ formName: 'tix', settings: { creditCard: true }, individualTickets: [{ name: 'GA', price: 100, ticketsPerPurchase: 1 }] }] },
      postCreateActivity: {
        enabled: true,
        ticketPurchases: { enabled: true, pageIndex: 0, targetMode: 'specific', targetType: 'individual-ticket', targetIndex: 0, quantity: 1, paymentMix: { credit_card: 2 } },
        auctionActivity: { enabled: false },
        donationActivity: { enabled: false },
      },
      bidders: [],
      items: [],
    }, { fetchImpl, allowlist: new Set(['cbodev2.com']), sessionDir: tmpDir });

    assert.equal(fs.existsSync(path.join(tmpDir, 'recaptcha-hosts.json')), true);
    // Simulate app restart by clearing the in-memory set; next run loads from disk and skips create-payment!
    recaptchaGatedHosts.clear();
    let probeCalledAfterRestart = false;
    const fetchAfterRestart = loginScript(async (url) => {
      if (url.endsWith('/admin/event.php')) return res({ status: 302, location: '/admin/welcome.php' });
      if (url.includes('/create-payment')) probeCalledAfterRestart = true;
      return res({ status: 404 });
    });
    const out2 = await httpApplyPostCreateActivity({
      baseUrl: 'https://cbodev2.com', organizationId: '2716', adminEmail: 'a', adminPassword: 'p',
      eventId: '5706', eventSlug: 'qaev',
      ticketPages: { enabled: true, pages: [{ formName: 'tix', settings: { creditCard: true }, individualTickets: [{ name: 'GA', price: 100, ticketsPerPurchase: 1 }] }] },
      postCreateActivity: {
        enabled: true,
        ticketPurchases: { enabled: true, pageIndex: 0, targetMode: 'specific', targetType: 'individual-ticket', targetIndex: 0, quantity: 1, paymentMix: { credit_card: 2 } },
        auctionActivity: { enabled: false },
        donationActivity: { enabled: false },
      },
      bidders: [],
      items: [],
    }, { fetchImpl: fetchAfterRestart, allowlist: new Set(['cbodev2.com']), sessionDir: tmpDir });

    assert.equal(probeCalledAfterRestart, false, 'persisted reCAPTCHA host cache must survive restart');
    assert.equal(out2.postCreateActivity.browserRetryTicketPurchases.count, 2);
  } finally {
    recaptchaGatedHosts.clear();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('httpApplyPostCreateActivity invokes onDeferredCreditCards early with handoffId and skips untouched bidders in Butler', async () => {
  const checkedButlerBidders = [];
  let earlyCallbackRetry = null;
  const fetchImpl = loginScript(async (url, opts = {}) => {
    if (url.endsWith('/admin/event.php')) return res({ status: 302, location: '/admin/welcome.php' });
    if (url.endsWith('/app/public/bidapp/qaev/tickets/tix')) {
      if ((opts.method || 'GET') === 'GET') {
        return res({
          status: 200,
          body: `<form id="stripe-payment-form" data-organization-id="2716" data-event-id="5706"></form>
                 <article class="ticket-container"><input class="counter" data-name="GA" data-type="individual" data-id="901" data-price="100.00" data-quantity="1" /></article>`,
        });
      }
      return res({ status: 200, body: JSON.stringify({ success: true }) });
    }
    if (url.endsWith('/app/public/bidapp/qaev/tickets/tix/validate')) return res({ status: 200, body: JSON.stringify({ valid: true }) });
    if (url.endsWith('/app/public/api/stripe/v3/organizations/2716/key')) return res({ status: 200, body: JSON.stringify({ publicKey: 'pk_test_123' }) });
    if (url.endsWith('/app/public/api/stripe/v3/organizations/2716/events/5706/create-payment')) {
      return res({ status: 400, body: JSON.stringify({ v2SiteKey: '6LdX-test', message: 'Check the "I\'m not a robot" box.' }) });
    }
    if (url.endsWith('/app/public/admin/qaev/manage-bidders')) return res({ status: 200, body: '<meta name="csrf-token" content="LAR_CSRF">' });
    if (url.includes('/manage-bidders/bidders/') && url.endsWith('/login-as-bidder')) return res({ status: 200, body: JSON.stringify({ token: 'tok' }) });
    if (url.endsWith('/app/public/bidapp/qaev/login-as-bidder')) return res({ status: 200, body: '<meta name="csrf-token" content="BIDDER_META">' });
    if (url.includes('/app/public/bidapp/qaev/donate/')) return res({ status: 200, body: JSON.stringify({ success: true }) });
    if (url.includes('/admin/auction_settings.php')) return res({ status: 200, body: '<div class="custom-payment-type-row" data-id="77"><input name="custom-payment-type" value="Venmo"></div>' });
    if (url.endsWith('/ajax/butler/event-utilities.php')) {
      const m = String(opts.body).match(/bidder_id=(\d+)/);
      checkedButlerBidders.push(Number(m[1]));
      return res({ status: 200, body: JSON.stringify({ bidder: { winning: { before_closing: [] }, checkout_queue_exists: false } }) });
    }
    if (url.endsWith('/butler/event-utilities.php')) return res({ status: 200, body: '<meta name="csrf-token" content="BUTLER_CSRF">' });
    return res({ status: 404 });
  });

  const bidders = Array.from({ length: 20 }, (_, i) => ({ id: 100 + i, first_name: `B${i}`, last_name: 'Test' }));
  const out = await httpApplyPostCreateActivity({
    baseUrl: 'https://cbodev2.com', organizationId: '2716', adminEmail: 'a', adminPassword: 'p',
    eventId: '5706', eventSlug: 'qaev',
    ticketPages: { enabled: true, pages: [{ formName: 'tix', settings: { creditCard: true }, individualTickets: [{ name: 'GA', price: 100, ticketsPerPurchase: 1 }] }] },
    postCreateActivity: {
      enabled: true,
      ticketPurchases: { enabled: true, pageIndex: 0, targetMode: 'specific', targetType: 'individual-ticket', targetIndex: 0, quantity: 1, paymentMix: { credit_card: 3 } },
      auctionActivity: { enabled: false },
      donationActivity: { enabled: true, donationCount: 2, amountMin: 25, amountMax: 50, anonymousRate: 0 },
      butlerCheckouts: { enabled: true, perType: { Venmo: 5 } },
    },
    bidders,
    items: [{ id: 503, item_name: 'Donate 1', item_type_id: 30 }],
  }, {
    fetchImpl,
    allowlist: new Set(['cbodev2.com']),
    onDeferredCreditCards: (retry) => { earlyCallbackRetry = retry; return 'handoff-test-1'; },
  });

  assert.ok(earlyCallbackRetry, 'onDeferredCreditCards should fire as soon as CC probe hits reCAPTCHA');
  assert.equal(earlyCallbackRetry.count, 3);
  assert.equal(out.postCreateActivity.browserRetryTicketPurchases.handoffId, 'handoff-test-1');
  assert.deepEqual(checkedButlerBidders, [100, 101], 'Butler should only probe the 2 donating bidders, never the 18 untouched bidders');
});

test('httpApplyPostCreateActivity emits onProgress updates and respects AbortSignal cancellation', async () => {
  const progressEvents = [];
  const fetchImpl = loginScript(async (url, opts = {}) => {
    if (url.endsWith('/admin/event.php')) return res({ status: 302, location: '/admin/welcome.php' });
    if (url.endsWith('/app/public/bidapp/qaev/tickets/tix')) {
      if ((opts.method || 'GET') === 'GET') {
        return res({ status: 200, body: '<article class="ticket-container"><input class="counter" data-name="GA" data-type="individual" data-id="901" data-price="100.00" data-quantity="1" /></article>' });
      }
      return res({ status: 200, body: JSON.stringify({ success: true }) });
    }
    if (url.endsWith('/app/public/bidapp/qaev/tickets/tix/validate')) return res({ status: 200, body: JSON.stringify({ valid: true }) });
    return res({ status: 404 });
  });

  await httpApplyPostCreateActivity({
    baseUrl: 'https://cbodev2.com', organizationId: '2716', adminEmail: 'a', adminPassword: 'p',
    eventId: '5706', eventSlug: 'qaev',
    ticketPages: { enabled: true, pages: [{ formName: 'tix', settings: { check: true }, individualTickets: [{ name: 'GA', price: 100, ticketsPerPurchase: 1 }] }] },
    postCreateActivity: {
      enabled: true,
      ticketPurchases: { enabled: true, pageIndex: 0, targetMode: 'specific', targetType: 'individual-ticket', targetIndex: 0, quantity: 1, paymentMix: { check: 3 } },
      auctionActivity: { enabled: false },
      donationActivity: { enabled: false },
      butlerCheckouts: { enabled: false },
    },
    bidders: [],
    items: [],
  }, {
    fetchImpl,
    allowlist: new Set(['cbodev2.com']),
    onProgress: (evt) => progressEvents.push(evt),
  });

  assert.ok(progressEvents.length >= 2, 'should emit incremental progress updates');
  assert.equal(progressEvents[progressEvents.length - 1].ratio, 1);
  assert.ok(progressEvents[progressEvents.length - 1].label.includes('Tickets 3/3'));

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => httpApplyPostCreateActivity({
      baseUrl: 'https://cbodev2.com', organizationId: '2716', adminEmail: 'a', adminPassword: 'p',
      eventId: '5706', eventSlug: 'qaev',
      postCreateActivity: { enabled: true, ticketPurchases: { enabled: false }, auctionActivity: { enabled: false }, donationActivity: { enabled: false } },
      bidders: [],
      items: [],
    }, { fetchImpl, allowlist: new Set(['cbodev2.com']), signal: controller.signal }),
    (err) => Boolean(err && (err.cancelled || err.name === 'AbortError')),
  );
});

test('httpApplyAuctionSettings deduplicates customPaymentTypes and applies tax, FMV, and checkout overrides', async () => {
  const postedConfig = [];
  const postedTaxes = [];
  const postedFeatures = [];
  const postedCustomTypes = [];

  const fetchImpl = loginScript(async (url, opts = {}) => {
    if (url.endsWith('/admin/event.php')) return res({ status: 302, location: '/admin/welcome.php' });
    if (url.includes('/admin/auction_settings.php')) {
      return res({
        status: 200,
        body: `
          <html>
            <meta name="csrf-token" content="tok-1">
            <form id="auction-settings-form">
              <input name="slug" value="qaev">
              <select name="max_bidding"><option value="1" selected>Yes</option><option value="0">No</option></select>
              <select name="mobile_checkout"><option value="0" selected>No</option><option value="1">Yes</option></select>
              <select name="quantity_charge_immediately"><option value="0" selected>No</option><option value="1">Yes</option></select>
              <select name="auto_assign_bidder_number"><option value="0" selected>No</option><option value="1">Yes</option></select>
              <select name="require_bidder_number_at_checkin"><option value="1" selected>Yes</option><option value="0">No</option></select>
              <input name="state_sales_tax" value="0">
              <select name="tax_calculation_id"><option value="1" selected>FMV</option><option value="2">Full</option><option value="3">PST</option></select>
              <select name="show_fmv_preview"><option value="0" selected>No</option><option value="1">Yes</option></select>
              <select name="show_fmv_browse"><option value="0" selected>No</option><option value="1">Yes</option></select>
              <select name="show_fmv_receipt"><option value="1" selected>Yes</option><option value="0">No</option></select>
            </form>
            <div class="row custom-payment-type-row" data-id="71"><input name="custom-payment-type" value="Venmo"></div>
          </html>
        `,
      });
    }
    if (url.endsWith('/ajax/v3/post_user_config.php')) {
      postedConfig.push(Object.fromEntries(new URLSearchParams(opts.body)));
      return res({ status: 200, body: JSON.stringify({ resultCode: '001' }) });
    }
    if (url.endsWith('/ajax/post_user_taxes.php')) {
      postedTaxes.push(Object.fromEntries(new URLSearchParams(opts.body)));
      return res({ status: 200, body: JSON.stringify({ resultCode: '001' }) });
    }
    if (url.endsWith('/ajax/post_user_features.php')) {
      postedFeatures.push(Object.fromEntries(new URLSearchParams(opts.body)));
      return res({ status: 200, body: JSON.stringify({ resultCode: '001' }) });
    }
    if (url.endsWith('/app/public/admin/qaev/custom-payment-types')) {
      const body = JSON.parse(opts.body);
      postedCustomTypes.push(body.name);
      return res({ status: 200, body: JSON.stringify({ success: true, custom_payment_type: { id: 72, name: body.name } }) });
    }
    return res({ status: 404 });
  });

  const session = await adminLogin({
    fetchImpl, baseUrl: 'https://cbodev2.com', organizationId: '1',
    adminEmail: 'a', adminPassword: 'p', allowlist: new Set(['cbodev2.com']),
  });
  const entry = { session, activeEventId: '99' };
  const result = await httpApplyAuctionSettings(entry, '99', 'qaev', {
    enabled: true,
    useExistingMerchantAccount: false,
    maxBidding: true,
    mobileCheckout: true,
    chargeQuantityImmediately: true,
    autoAssignBidderNumber: true,
    requireBidderNumberAtCheckin: false,
    salesTaxPercent: '6.5',
    taxCalculationId: '2',
    showFmvPreview: true,
    showFmvBrowse: null,
    showFmvReceipt: false,
    customPaymentTypes: ['venmo', 'Zelle', 'ZELLE'],
  });

  assert.equal(postedConfig.length, 1);
  assert.equal(postedConfig[0].mobile_checkout, '1');
  assert.equal(postedConfig[0].quantity_charge_immediately, '1');
  assert.equal(postedConfig[0].auto_assign_bidder_number, '1');
  assert.equal(postedConfig[0].require_bidder_number_at_checkin, '0');

  assert.equal(postedTaxes.length, 1);
  assert.equal(postedTaxes[0].slug, 'qaev');
  assert.equal(postedTaxes[0].state_sales_tax, '6.5');
  assert.equal(postedTaxes[0].tax_calculation_id, '2');

  assert.equal(postedFeatures.length, 1);
  assert.equal(postedFeatures[0].slug, 'qaev');
  assert.equal(postedFeatures[0].show_fmv_preview, '1');
  assert.equal(postedFeatures[0].show_fmv_browse, '0', 'null showFmvBrowse should remain unchanged');
  assert.equal(postedFeatures[0].show_fmv_receipt, '0');

  assert.deepEqual(postedCustomTypes, ['Zelle'], 'should skip existing Venmo and dedupe case-insensitive Zelle');
  assert.ok(result.skipped.some((s) => s.setting === 'customPaymentTypes' && s.reason === 'already exists' && s.name === 'Venmo'));
  assert.equal(entry.customPaymentTypesByEvent.get('99').get('venmo').id, '71');
  assert.equal(entry.customPaymentTypesByEvent.get('99').get('zelle').id, '72');
});

test('httpArchiveEvent and httpDeleteEvent call organization/events.php and surface ClickBid errors', async () => {
  const seen = [];
  const fetchImpl = loginScript(async (url, opts = {}) => {
    if (url.endsWith('/ajax/admin/organization/events.php')) {
      const form = Object.fromEntries(new URLSearchParams(opts.body));
      seen.push(form);
      if (form.action === 'archive-event') {
        return res({ status: 200, body: JSON.stringify({ success: true, message: 'Event has been archived', canCreateEvents: true }) });
      }
      if (form.action === 'delete-event' && form.eventId === '77') {
        return res({ status: 200, body: JSON.stringify({ success: false, message: 'Event has bids and cannot be deleted' }) });
      }
      if (form.action === 'delete-event') {
        return res({ status: 200, body: JSON.stringify({ success: true, message: 'Event has been deleted', canCreateEvents: true }) });
      }
    }
    return res({ status: 404 });
  });

  const baseOpts = { fetchImpl, allowlist: new Set(['cbodev2.com']) };
  const archived = await httpArchiveEvent({
    baseUrl: 'https://cbodev2.com', organizationId: '1', adminEmail: 'a', adminPassword: 'p', eventId: '55',
  }, baseOpts);
  assert.equal(archived.ok, true);
  assert.equal(archived.action, 'archive-event');

  const deleted = await httpDeleteEvent({
    baseUrl: 'https://cbodev2.com', organizationId: '1', adminEmail: 'a', adminPassword: 'p', eventId: '56',
  }, baseOpts);
  assert.equal(deleted.ok, true);
  assert.equal(deleted.action, 'delete-event');

  await assert.rejects(
    () => httpDeleteEvent({
      baseUrl: 'https://cbodev2.com', organizationId: '1', adminEmail: 'a', adminPassword: 'p', eventId: '77',
    }, baseOpts),
    /Event has bids and cannot be deleted/,
  );

  assert.deepEqual(seen, [
    { action: 'archive-event', eventId: '55' },
    { action: 'delete-event', eventId: '56' },
    { action: 'delete-event', eventId: '77' },
  ]);
});
