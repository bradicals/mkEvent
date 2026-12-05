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
