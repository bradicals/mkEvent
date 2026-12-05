// src/main/admin-http.cjs
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { buildTicketPageItemAttachmentPlans } = require('../../browser-fallback.cjs');

// ponytail: per-request ceiling so a stalled admin fetch can't hang event creation
// indefinitely; raise if a real admin call legitimately runs longer.
const ADMIN_REQUEST_TIMEOUT_MS = 30000;
const SESSION_TTL_MS = 15 * 60 * 1000;
const QUANTITY_TIER_CONCURRENCY = 4;

function createJar() {
  const jar = new Map();
  return {
    absorb(resp) {
      const list = typeof resp.headers.getSetCookie === 'function'
        ? resp.headers.getSetCookie()
        : [resp.headers.get('set-cookie')].filter(Boolean);
      for (const sc of list) {
        const [pair] = String(sc).split(';');
        const i = pair.indexOf('=');
        if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
      }
    },
    set(name, value) {
      if (name) jar.set(String(name).trim(), String(value ?? '').trim());
    },
    size() { return jar.size; },
    header() { return [...jar].map(([k, v]) => `${k}=${v}`).join('; '); },
  };
}

async function mapWithConcurrency(items, concurrency, worker) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const limit = Math.max(1, Math.min(list.length, Number(concurrency) || 1));
  const results = new Array(list.length);
  let nextIndex = 0;
  const runWorker = async () => {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= list.length) return;
      results[idx] = await worker(list[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

function assertAllowed(urlStr, allowlist) {
  // Fail closed: admin requests carry credentials, so refuse unless a real allowlist is present.
  if (!allowlist || typeof allowlist.has !== 'function' || allowlist.size === 0) {
    throw new Error('Refusing admin HTTP request: no ClickBid host allowlist configured.');
  }
  let url = null;
  try { url = new URL(urlStr); } catch (_) { url = null; }
  if (!url || url.protocol !== 'https:') throw new Error(`Refusing non-HTTPS admin target '${urlStr}'.`);
  const host = url.hostname || '';
  if (!host || !allowlist.has(host)) throw new Error(`Host '${host || '(unknown)'}' is not an allowed ClickBid target.`);
}

function scrapeLoginForm(html) {
  const forms = html.match(/<form[\s\S]*?<\/form>/gi) || [];
  const form = forms.find((f) => /type=["']password["']/i.test(f)) || forms[0] || '';
  const inputs = {};
  let userField = 'username', passField = 'password';
  for (const tag of form.match(/<input[^>]*>/gi) || []) {
    const name = (tag.match(/name=["']([^"']+)["']/i) || [])[1];
    if (!name) continue;
    const type = (tag.match(/type=["']([^"']+)["']/i) || [])[1] || 'text';
    const value = (tag.match(/value=["']([^"']*)["']/i) || [])[1] || '';
    if (/password/i.test(type)) { passField = name; continue; }
    if (/^(text|email)$/i.test(type) && /user|email|login/i.test(name)) { userField = name; continue; }
    if (/hidden/i.test(type)) inputs[name] = value;
  }
  return { action: (form.match(/action=["']([^"']*)["']/i) || [])[1] || '/admin/index.php', inputs, userField, passField };
}

function scrapeOrgForm(html) {
  const forms = html.match(/<form[\s\S]*?<\/form>/gi) || [];
  const form = forms.find((f) => /organization-id|Go To Organization|search-organization/i.test(f)) || '';
  const hidden = {};
  for (const tag of form.match(/<input[^>]*>/gi) || []) {
    const name = (tag.match(/name=["']([^"']+)["']/i) || [])[1];
    const type = (tag.match(/type=["']([^"']+)["']/i) || [])[1] || 'text';
    if (name && /hidden/i.test(type)) hidden[name] = (tag.match(/value=["']([^"']*)["']/i) || [])[1] || '';
  }
  const selectM = form.match(/<select[^>]*name=["']([^"']+)["'][\s\S]*?<\/select>/i);
  return {
    action: (form.match(/action=["']([^"']*)["']/i) || [])[1] || '/admin/organization.php',
    hidden,
    selectName: selectM ? selectM[1] : null,
    options: selectM ? [...selectM[0].matchAll(/value=["']([^"']*)["']/gi)].map((m) => m[1]).filter(Boolean) : [],
    hasSearch: /id=["']search-organization["']/i.test(form),
  };
}

function buildSessionRequester({ fetchImpl = fetch, baseUrl, allowlist, jar = createJar() }) {
  const base = String(baseUrl).replace(/\/$/, '');

  const raw = async (url, { method = 'GET', form, headers = {} } = {}) => {
    assertAllowed(url, allowlist);
    const resp = await fetchImpl(url, {
      method,
      headers: {
        ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        ...headers,
        Cookie: jar.header(),
      },
      body: form ? (form instanceof URLSearchParams ? form.toString() : new URLSearchParams(form).toString()) : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(ADMIN_REQUEST_TIMEOUT_MS),
    });
    jar.absorb(resp);
    return resp;
  };

  // request() = raw + follow redirects (carrying cookies, allowlist-checked)
  const request = async (method, url, opts = {}) => {
    let resp = await raw(url, { method, ...opts });
    let cur = url, status = resp.status;
    for (let hop = 0; hop < 6; hop++) {
      const loc = resp.headers.get('location');
      if (!loc || status < 300 || status >= 400) break;
      cur = new URL(loc, cur).href;
      resp = await raw(cur, { method: 'GET' });
      status = resp.status;
    }
    return { url: cur, status, headers: resp.headers, body: await resp.text().catch(() => '') };
  };

  return { jar, raw, request, base };
}

function isLoginOrOrgBounce(resp) {
  return /\/admin\/login\.php/i.test(resp?.url || '')
    || /select-organization/i.test(resp?.url || '')
    || /type=["']password["']/i.test(resp?.body || '');
}

function loadSavedPlaywrightCookies(sessionDir, baseUrl) {
  if (!sessionDir || !baseUrl) return null;
  let host;
  try { host = new URL(baseUrl).hostname; } catch (_) { return null; }
  const filePath = path.join(sessionDir, `admin-session-${host}.json`);
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const cookies = Array.isArray(parsed?.cookies) ? parsed.cookies : [];
    const nowSec = Date.now() / 1000;
    const jar = createJar();
    for (const c of cookies) {
      if (!c?.name) continue;
      if (typeof c.expires === 'number' && c.expires > 0 && c.expires < nowSec) continue;
      const domain = String(c.domain || '').replace(/^\./, '');
      if (domain && host !== domain && !host.endsWith(`.${domain}`)) continue;
      jar.set(c.name, c.value);
    }
    return jar.size() > 0 ? jar : null;
  } catch (_) {
    return null;
  }
}

async function tryResumeSavedSession({ fetchImpl = fetch, baseUrl, organizationId, allowlist, sessionDir }) {
  const jar = loadSavedPlaywrightCookies(sessionDir, baseUrl);
  if (!jar) return null;
  const session = buildSessionRequester({ fetchImpl, baseUrl, allowlist, jar });
  try {
    const probe = await session.request('GET', `${session.base}/admin/welcome.php`);
    if (/\/admin\/login\.php/i.test(probe.url) || /type=["']password["']/i.test(probe.body)) {
      return null;
    }
    if (/select-organization/i.test(probe.url)) {
      const of = scrapeOrgForm(probe.body);
      const orgAction = new URL(of.action, probe.url).href;
      const field = of.selectName || 'organization-id';
      const afterOrg = await session.request('POST', orgAction, { form: { ...of.hidden, [field]: String(organizationId) } });
      if (/select-organization/i.test(afterOrg.url) || /\/admin\/login\.php/i.test(afterOrg.url)) return null;
    }
    return { jar: session.jar, request: session.request, base: session.base };
  } catch (_) {
    return null;
  }
}

async function adminLogin({ fetchImpl = fetch, baseUrl, adminEmail, adminPassword, organizationId, allowlist }) {
  const { jar, raw, request, base } = buildSessionRequester({ fetchImpl, baseUrl, allowlist });

  // 1. GET login page (csrf + session cookie)
  const loginUrl = `${base}/admin/login.php`;
  const getResp = await raw(loginUrl);
  const form = scrapeLoginForm(await getResp.text());

  // 2. POST credentials, follow to landing
  const action = new URL(form.action, loginUrl).href;
  const afterLogin = await request('POST', action, {
    form: { ...form.inputs, [form.userField]: adminEmail, [form.passField]: adminPassword },
  });
  if (/\/admin\/login\.php/i.test(afterLogin.url) || /type=["']password["']/i.test(afterLogin.body)) {
    throw new Error(`Admin login failed: landed on ${afterLogin.url}`);
  }

  // 3. Org selection if required
  if (/select-organization/i.test(afterLogin.url)) {
    const of = scrapeOrgForm(afterLogin.body);
    const orgAction = new URL(of.action, afterLogin.url).href;
    const field = of.selectName || 'organization-id';
    const afterOrg = await request('POST', orgAction, { form: { ...of.hidden, [field]: String(organizationId) } });
    if (/select-organization/i.test(afterOrg.url)) {
      throw new Error(`Organization selection failed for org ${organizationId} (still on select-organization)`);
    }
  }

  return { jar, request, base };
}

function createSessionPool({ ttlMs = SESSION_TTL_MS, sessionDir = null } = {}) {
  const cache = new Map();
  const keyFor = ({ baseUrl, organizationId, adminEmail }) => [
    String(baseUrl || '').replace(/\/$/, '').toLowerCase(),
    String(organizationId || ''),
    String(adminEmail || '').toLowerCase(),
  ].join('|');

  async function acquire(opts) {
    const key = keyFor(opts);
    const existing = cache.get(key);
    if (existing && (Date.now() - existing.createdAt) < ttlMs) {
      return existing;
    }
    const dir = opts.sessionDir !== undefined ? opts.sessionDir : sessionDir;
    const resumed = await tryResumeSavedSession({
      fetchImpl: opts.fetchImpl,
      baseUrl: opts.baseUrl,
      organizationId: opts.organizationId,
      allowlist: opts.allowlist,
      sessionDir: dir,
    });
    const session = resumed || await adminLogin(opts);
    const entry = { session, createdAt: Date.now(), activeEventId: null };
    cache.set(key, entry);
    return entry;
  }

  function invalidate(opts) {
    cache.delete(keyFor(opts));
  }

  function clear() {
    cache.clear();
  }

  return { acquire, invalidate, clear };
}

const defaultSessionPool = createSessionPool();

async function withAdminSession(opts, fn) {
  const pool = opts.sessionPool !== undefined
    ? opts.sessionPool
    : (opts.fetchImpl === undefined || opts.fetchImpl === fetch ? defaultSessionPool : null);

  if (!pool) {
    const session = await adminLogin(opts);
    return fn({ session, createdAt: Date.now(), activeEventId: null });
  }

  const entry = await pool.acquire(opts);
  try {
    return await fn(entry);
  } catch (err) {
    if (!err || !err.sessionExpired) throw err;
    pool.invalidate(opts);
    const fresh = await pool.acquire({ ...opts, sessionDir: null });
    return fn(fresh);
  }
}

async function ensureActiveEvent(entry, eventId) {
  const targetId = String(eventId);
  if (entry.activeEventId === targetId) return;
  const switched = await entry.session.request('POST', `${entry.session.base}/admin/event.php`, {
    form: { 'event-id': targetId },
  });
  if (isLoginOrOrgBounce(switched)) {
    const err = new Error(`Failed to switch to event ${targetId} (landed on ${switched.url}); aborting HTTP post-item config.`);
    err.sessionExpired = true;
    throw err;
  }
  entry.activeEventId = targetId;
}

function toDateOnly(value) {
  if (!value) return '';
  const s = String(value);
  return s.length >= 10 ? s.slice(0, 10) : s;
}
function digitsOnly(value) { return String(value || '').replace(/\D/g, ''); }

function parseEventResult(body) {
  let json = body;
  if (typeof body === 'string') { try { json = JSON.parse(body); } catch (_) { json = { success: false, message: body }; } }
  const id = json.id ?? json.data?.id ?? (typeof json.html === 'string' ? (json.html.match(/data-id=["'](\d+)["']/) || [])[1] : null);
  return { json, id: id ? String(id) : null };
}

async function httpCreateEvent(payload, { fetchImpl = fetch, allowlist, sessionPool, sessionDir } = {}) {
  const base = String(payload.baseUrl).replace(/\/$/, '');
  return withAdminSession({
    fetchImpl, baseUrl: base, adminEmail: payload.adminEmail, adminPassword: payload.adminPassword,
    organizationId: payload.organizationId, allowlist, sessionPool, sessionDir,
  }, async (entry) => {
    const session = entry.session;
    const e = payload.event;
    const form = {
      action: 'create-event', reuseKeyword: '', keyword: e.slug, eventName: e.name,
      eventStartDate: toDateOnly(e.startDate), eventClosingDate: toDateOnly(e.endDate),
      eventOnCallDate: toDateOnly(e.onCallDate || e.endDate || e.startDate),
      timeZone: e.timezone || 'America/Chicago', openAuctionEarly: 'true',
      firstName: e.contactFirstName || '', lastName: e.contactLastName || '', email: e.contactEmail || '', phone: digitsOnly(e.contactPhone),
      copyFromEvent: '0',
    };
    const resp = await session.request('POST', `${base}/ajax/admin/organization/events.php`, {
      form, headers: { 'X-Requested-With': 'XMLHttpRequest' },
    });
    if (isLoginOrOrgBounce(resp)) {
      const err = new Error('Admin session expired during event creation.');
      err.sessionExpired = true;
      throw err;
    }
    const { json, id } = parseEventResult(resp.body);
    if (resp.status >= 400 || json.success === false) {
      const msg = json.message || `HTTP ${resp.status}`;
      if (/keyword/i.test(msg) && /already/i.test(msg)) throw new Error(`Event keyword "${e.slug}" is already in use on ClickBid. ${msg}`);
      throw new Error(`HTTP event creation failed: ${msg}`);
    }
    if (!id) {
      // The POST was accepted but we couldn't read the new id — the event may exist.
      // Mark it so the caller surfaces the error instead of blindly creating a duplicate.
      const err = new Error(`HTTP event creation reported success but no event ID was found — the event may have been created. Check organization ${payload.organizationId} before retrying. Body: ${String(resp.body).slice(0, 300)}`);
      err.eventLikelyCreated = true;
      throw err;
    }
    const eventSlug = json.slug ?? json.data?.slug ?? e.slug;
    return { ok: true, eventId: id, eventSlug, eventName: e.name, adminUrl: `${base}/events/${eventSlug}` };
  });
}

function scrapeCsrfMeta(html) {
  return (html.match(/<meta[^>]*name=["']csrf-token["'][^>]*content=["']([^"']*)["']/i)
    || html.match(/<meta[^>]*content=["']([^"']*)["'][^>]*name=["']csrf-token["']/i) || [])[1] || '';
}

function scrapeTicketFormId(html) {
  return (html.match(/id=["']ticket-form-id["'][^>]*value=["']([^"']*)["']/i)
    || html.match(/value=["']([^"']*)["'][^>]*id=["']ticket-form-id["']/i) || [])[1] || '';
}

async function httpApplyPostItemConfig(payload, { fetchImpl = fetch, allowlist, sessionPool, sessionDir, tierConcurrency = QUANTITY_TIER_CONCURRENCY } = {}) {
  const base = String(payload.baseUrl).replace(/\/$/, '');
  return withAdminSession({
    fetchImpl, baseUrl: base, adminEmail: payload.adminEmail, adminPassword: payload.adminPassword,
    organizationId: payload.organizationId, allowlist, sessionPool, sessionDir,
  }, async (entry) => {
    const session = entry.session;
    await ensureActiveEvent(entry, payload.eventId);

    const butler = await session.request('GET', `${base}/butler/event-utilities.php`);
    if (isLoginOrOrgBounce(butler)) {
      const err = new Error('Admin session expired before reading CSRF token.');
      err.sessionExpired = true;
      throw err;
    }
    const csrf = scrapeCsrfMeta(butler.body);
    if (!csrf) throw new Error('Could not read CSRF token for HTTP post-item config; aborting so browser fallback can handle it.');

    const applied = [], skipped = [], warnings = [];
    const postForm = (url, form) => session.request('POST', url, {
      form, headers: { 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-TOKEN': csrf },
    });

    const quantityItems = Array.isArray(payload.quantityItems) ? payload.quantityItems : [];
    const tierTasks = [];
    for (const item of quantityItems) {
      for (const tier of (Array.isArray(item.quantity_tiers) ? item.quantity_tiers : [])) {
        const quantity = Number(tier?.quantity);
        const price = Number(tier?.price);
        if (!Number.isFinite(quantity) || quantity <= 0) { skipped.push({ section: 'quantityItemTier', itemId: String(item.id), reason: 'invalid or missing quantity' }); continue; }
        if (!Number.isFinite(price) || price < 0) { skipped.push({ section: 'quantityItemTier', itemId: String(item.id), reason: 'invalid price' }); continue; }
        tierTasks.push({ item, quantity, price });
      }
    }

    const tierResults = await mapWithConcurrency(tierTasks, tierConcurrency, async ({ item, quantity, price }) => {
      const r = await postForm(`${base}/ajax/admin/manage-items.php`, {
        action: 'set_item_quantity', id: 'new', quantity: String(quantity), price: String(price), item_id: String(item.id),
      });
      let ok = false;
      if (r.status < 400) { try { ok = JSON.parse(r.body)?.success !== false; } catch (_) { ok = false; } }
      if (!ok) {
        return { warning: { section: 'quantityItemTier', itemId: String(item.id), message: `tier save failed (HTTP ${r.status})` } };
      }
      return { applied: { section: 'quantityItemTier', itemId: String(item.id), itemName: item.item_name || 'Quantity item', quantity, price } };
    });
    for (const tr of tierResults) {
      if (tr?.applied) applied.push(tr.applied);
      if (tr?.warning) warnings.push(tr.warning);
    }

    const donationItems = Array.isArray(payload.donationItems) ? payload.donationItems : [];
    const plans = buildTicketPageItemAttachmentPlans(payload.ticketPages, quantityItems, donationItems);
    for (const plan of plans) {
      if (plan.resolvedItems.length === 0) continue;
      const form = await session.request('GET', `${base}/admin/ticket_form.php?form_name=${encodeURIComponent(plan.formName)}`);
      const formId = scrapeTicketFormId(form.body);
      const body = new URLSearchParams();
      body.append('action', 'sync-items');
      body.append('formId', String(formId));
      for (const it of plan.resolvedItems) body.append('itemIds[]', String(it.id));
      const r = await postForm(`${base}/ajax/admin/ticket-form.php`, body);
      let ok = false;
      if (r.status < 400) { try { ok = JSON.parse(r.body)?.success !== false; } catch (_) { ok = false; } }
      if (!ok) warnings.push({ section: 'ticketPageItems', formName: plan.formName, message: `sync-items failed (HTTP ${r.status})` });
      else applied.push({ section: 'ticketPageItems', formName: plan.formName, itemCount: plan.resolvedItems.length });
    }

    return { ok: true, eventId: String(payload.eventId), postItemConfig: { applied, skipped, warnings } };
  });
}

module.exports = {
  createJar,
  createSessionPool,
  defaultSessionPool,
  mapWithConcurrency,
  assertAllowed,
  scrapeLoginForm,
  scrapeOrgForm,
  adminLogin,
  httpCreateEvent,
  httpApplyPostItemConfig,
  scrapeCsrfMeta,
  scrapeTicketFormId,
  toDateOnly,
  digitsOnly,
  parseEventResult,
  QUANTITY_TIER_CONCURRENCY,
};
