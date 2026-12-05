// src/main/admin-http.cjs
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  buildTicketPageItemAttachmentPlans,
  buildTicketPagePlans,
  resolveSelectionSelectable,
} = require('../../browser-fallback.cjs');

// ponytail: per-request ceiling so a stalled admin fetch can't hang event creation
// indefinitely; raise if a real admin call legitimately runs longer.
const ADMIN_REQUEST_TIMEOUT_MS = 30000;
const SESSION_TTL_MS = 15 * 60 * 1000;
const QUANTITY_TIER_CONCURRENCY = 4;
const TICKET_RECORD_CONCURRENCY = 4;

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
    get(name) { return jar.get(String(name || '').trim()) || ''; },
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

  const raw = async (url, { method = 'GET', form, json, headers = {} } = {}) => {
    assertAllowed(url, allowlist);
    const reqHeaders = {
      ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      ...(json !== undefined ? { 'Content-Type': 'application/json', Accept: 'application/json' } : {}),
      ...headers,
      Cookie: jar.header(),
    };
    const body = json !== undefined
      ? JSON.stringify(json)
      : (form ? (form instanceof URLSearchParams ? form.toString() : new URLSearchParams(form).toString()) : undefined);
    const resp = await fetchImpl(url, {
      method,
      headers: reqHeaders,
      body,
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

  let laravelCsrf = scrapeCsrfMeta(afterLogin.body);

  // 3. Org selection if required
  if (/select-organization/i.test(afterLogin.url)) {
    const of = scrapeOrgForm(afterLogin.body);
    const orgAction = new URL(of.action, afterLogin.url).href;
    const field = of.selectName || 'organization-id';
    const afterOrg = await request('POST', orgAction, { form: { ...of.hidden, [field]: String(organizationId) } });
    if (/select-organization/i.test(afterOrg.url)) {
      throw new Error(`Organization selection failed for org ${organizationId} (still on select-organization)`);
    }
    laravelCsrf = scrapeCsrfMeta(afterOrg.body) || laravelCsrf;
  }

  return { jar, request, base, organizationId: String(organizationId || ''), laravelCsrf };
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

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function getAttr(tag, attrName) {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const m = String(tag || '').match(re);
  if (!m) return null;
  return decodeHtmlEntities(m[1] ?? m[2] ?? m[3] ?? '');
}

function hasBoolAttr(tag, attrName) {
  return new RegExp(`\\b${attrName}(?:\\s*=|\\s|>|\\/)`, 'i').test(String(tag || ''));
}

function scrapeFormValues(html, formMatcher) {
  const forms = String(html || '').match(/<form[\s\S]*?<\/form>/gi) || [];
  let form = '';
  if (typeof formMatcher === 'string' && formMatcher) {
    const idRe = new RegExp(`id=["']${formMatcher.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["']`, 'i');
    form = forms.find((f) => idRe.test(f)) || '';
  } else if (formMatcher instanceof RegExp) {
    form = forms.find((f) => formMatcher.test(f)) || '';
  }
  if (!form) form = forms[0] || '';

  const values = {};
  const disabled = new Set();

  for (const tag of form.match(/<input\b[^>]*>/gi) || []) {
    const name = getAttr(tag, 'name');
    if (!name) continue;
    const type = (getAttr(tag, 'type') || 'text').toLowerCase();
    if (type === 'submit' || type === 'button' || type === 'reset' || type === 'file') continue;
    if (hasBoolAttr(tag, 'disabled')) { disabled.add(name); continue; }
    if (type === 'checkbox' || type === 'radio') {
      if (hasBoolAttr(tag, 'checked')) values[name] = getAttr(tag, 'value') ?? 'on';
      continue;
    }
    values[name] = getAttr(tag, 'value') ?? '';
  }

  for (const match of form.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/gi)) {
    const openTag = match[1] || '';
    const inner = match[2] || '';
    const name = getAttr(openTag, 'name');
    if (!name) continue;
    if (hasBoolAttr(openTag, 'disabled')) { disabled.add(name); continue; }
    const options = [...inner.matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi)];
    const selected = options.find((o) => hasBoolAttr(o[1], 'selected')) || options[0];
    if (selected) {
      const val = getAttr(selected[1], 'value');
      values[name] = val !== null ? val : decodeHtmlEntities(selected[2].trim());
    } else {
      values[name] = '';
    }
  }

  for (const match of form.matchAll(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gi)) {
    const openTag = match[1] || '';
    const inner = match[2] || '';
    const name = getAttr(openTag, 'name');
    if (!name) continue;
    if (hasBoolAttr(openTag, 'disabled')) { disabled.add(name); continue; }
    values[name] = decodeHtmlEntities(inner);
  }

  return { values, disabled, found: Boolean(form) };
}

function parseJsonSafe(body) {
  if (body && typeof body === 'object') return body;
  try { return JSON.parse(String(body || '')); } catch (_) { return { success: false, message: String(body || '') }; }
}

function ticketPagePublicUrl(baseUrl, eventSlug, formName) {
  const slug = String(eventSlug || '').trim();
  if (!slug || !baseUrl) return '';
  try {
    const parsed = new URL(String(baseUrl).replace(/\/$/, ''));
    parsed.hostname = `${slug}.${parsed.hostname}`;
    parsed.pathname = formName && formName !== 'tix' ? `/${String(formName).replace(/^\/+/, '')}` : '/';
    parsed.search = '';
    parsed.hash = '';
    return String(parsed).replace(/\/$/, '');
  } catch (_) {
    return '';
  }
}

async function httpApplyAuctionSettings(entry, eventId, eventSlug, settings) {
  const requested = settings || {};
  if (requested.enabled === false) {
    return { applied: [], skipped: [{ section: 'auctionSettings', reason: 'disabled' }], warnings: [] };
  }

  const session = entry.session;
  const base = session.base;
  const applied = [];
  const skipped = [];
  const warnings = [];
  const record = (r) => {
    if (!r) return;
    if (r.applied) applied.push(r);
    else skipped.push(r);
  };

  await ensureActiveEvent(entry, eventId);

  if (requested.useExistingMerchantAccount !== false) {
    try {
      const checkResp = await session.request('POST', `${base}/ajax/v3/stripe_onboarding.php`, {
        form: { action: 'check_existing_account' },
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
      });
      const checkBody = parseJsonSafe(checkResp.body);
      if (checkResp.status >= 400 || !checkBody?.success) {
        record({ selector: '#stripe-registration', skipped: true, action: 'check_existing_account', reason: checkBody?.message || `check failed with HTTP ${checkResp.status}` });
      } else if (!checkBody.alreadyExists) {
        record({ selector: '#stripe-registration', skipped: true, action: 'check_existing_account', reason: 'no existing Stripe account found for this EIN' });
      } else {
        const assignResp = await session.request('POST', `${base}/ajax/v3/stripe_onboarding.php`, {
          form: { action: 'assign_existing_account' },
          headers: { 'X-Requested-With': 'XMLHttpRequest' },
        });
        const assignBody = parseJsonSafe(assignResp.body);
        if (assignResp.status >= 400 || !assignBody?.success) {
          record({ selector: '#stripe-registration', skipped: true, action: 'assign_existing_account', reason: assignBody?.message || `assign failed with HTTP ${assignResp.status}` });
        } else {
          record({ selector: '#stripe-registration', applied: true, action: 'assign_existing_account', message: assignBody.message || 'Account has been updated' });
        }
      }
    } catch (error) {
      warnings.push({ setting: 'useExistingMerchantAccount', message: error.message });
    }
  }

  const pageResp = await session.request('GET', `${base}/admin/auction_settings.php?expand=payments`);
  if (isLoginOrOrgBounce(pageResp)) {
    const err = new Error('Admin session expired while loading auction settings.');
    err.sessionExpired = true;
    throw err;
  }

  const scraped = scrapeFormValues(pageResp.body, 'auction-settings-form');
  const form = { ...scraped.values };
  const boolVal = (v) => (v ? '1' : '0');

  const configOverrides = [
    ['max_bidding', '#onchange-max_bidding', boolVal(requested.maxBidding)],
    ['show_register', '#onchange-show_register', boolVal(requested.allowBidderRegistration)],
    ['enable_ttr', '#onchange-enable_ttr', boolVal(requested.enableTextToRegister)],
    ['require_address', '#onchange-require_address', boolVal(requested.requireAddress)],
    ['require_cc', '#onchange-require_cc', boolVal(requested.requireCreditCard)],
    ['cc_fee_optout', '#onchange-cc_fee_optout', boolVal(requested.allowAdminFeeOptOut)],
  ];
  if (requested.resetMobileCheckin !== false) {
    configOverrides.push(['mobile_checkin_start', '.checkin_reset_btn', '']);
  }
  if (requested.startingBidderNumber) {
    configOverrides.push(['start_bidder_number', '#onchange-start_bidder_number', String(requested.startingBidderNumber)]);
  }
  if (requested.adminFeePercent) {
    configOverrides.push(['cc_fees', '[name="cc_fees"]', String(requested.adminFeePercent)]);
  }
  if (requested.adminFeeDescription) {
    configOverrides.push(['cc_fee_description', '[name="cc_fee_description"]', String(requested.adminFeeDescription)]);
  }

  const changedFields = [];
  let showRegisterChanged = false;
  for (const [fieldName, selector, targetValue] of configOverrides) {
    if (scraped.disabled.has(fieldName)) {
      record({ selector, skipped: true, reason: 'field disabled' });
      continue;
    }
    if (!(fieldName in form)) {
      record({ selector, skipped: true, reason: 'field not present' });
      continue;
    }
    if (String(form[fieldName]) === String(targetValue)) {
      record({ selector, skipped: true, reason: targetValue === '' ? 'already blank' : 'already set', value: targetValue });
      continue;
    }
    form[fieldName] = String(targetValue);
    changedFields.push({ selector, value: String(targetValue) });
    if (fieldName === 'show_register') showRegisterChanged = true;
  }

  if (changedFields.length > 0) {
    try {
      const saveResp = await session.request('POST', `${base}/ajax/v3/post_user_config.php`, {
        form,
        headers: {
          'X-Requested-With': 'XMLHttpRequest',
          Referer: `${base}/admin/auction_settings.php?expand=payments`,
        },
      });
      const saveBody = parseJsonSafe(saveResp.body);
      const ok = saveResp.status < 400 && (saveBody.resultCode === '001' || saveBody.success === true);
      if (ok) {
        for (const f of changedFields) record({ selector: f.selector, applied: true, value: f.value });
      } else {
        warnings.push({ setting: 'post_user_config', message: saveBody.reason || saveBody.message || `HTTP ${saveResp.status}` });
      }
    } catch (error) {
      warnings.push({ setting: 'post_user_config', message: error.message });
    }
  }

  if (showRegisterChanged) {
    await session.request('POST', `${base}/ajax/admin/landing-page-settings.php`, {
      form: { action: 'update_register', field: 'show_register', value: form.show_register },
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
    }).catch(() => undefined);
  }

  const changeSaveFields = [
    ['enable-crypto', 'enable_crypto', '#enable-crypto', boolVal(requested.enableCrypto)],
    ['enable-link', 'enable_link', '#enable-link', boolVal(requested.enableLink)],
  ];
  for (const [inputName, dataField, selector, targetValue] of changeSaveFields) {
    if (scraped.disabled.has(inputName)) {
      record({ selector, skipped: true, reason: 'field disabled' });
      continue;
    }
    if (!(inputName in scraped.values)) {
      record({ selector, skipped: true, reason: 'field not present' });
      continue;
    }
    if (String(scraped.values[inputName]) === targetValue) {
      record({ selector, skipped: true, reason: 'already set', value: targetValue });
      continue;
    }
    try {
      const r = await session.request('POST', `${base}/ajax/admin/auction-settings.php`, {
        form: { action: 'save-field', field: dataField, value: targetValue },
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
      });
      const body = parseJsonSafe(r.body);
      if (r.status < 400 && body.success !== false) {
        record({ selector, applied: true, value: targetValue });
      } else {
        warnings.push({ selector, message: body.message || `HTTP ${r.status}` });
      }
    } catch (error) {
      warnings.push({ selector, message: error.message });
    }
  }

  if (Array.isArray(requested.customPaymentTypes) && requested.customPaymentTypes.length) {
    let csrf = session.laravelCsrf || scrapeCsrfMeta(pageResp.body);
    if (!csrf && session.organizationId) {
      const orgPage = await session.request('GET', `${base}/app/public/organizations/${session.organizationId}/events`).catch(() => null);
      csrf = scrapeCsrfMeta(orgPage?.body || '');
      if (csrf) session.laravelCsrf = csrf;
    }
    const xsrfCookie = session.jar.get('XSRF-TOKEN');
    const xsrfHeader = xsrfCookie ? decodeURIComponent(xsrfCookie) : csrf;
    for (const name of requested.customPaymentTypes) {
      try {
        const r = await session.request('POST', `${base}/app/public/admin/${eventSlug}/custom-payment-types`, {
          json: { name },
          headers: {
            'X-Requested-With': 'XMLHttpRequest',
            Origin: base,
            Referer: `${base}/admin/auction_settings.php?expand=payments`,
            ...(csrf ? { 'X-CSRF-TOKEN': csrf } : {}),
            ...(xsrfHeader ? { 'X-XSRF-TOKEN': xsrfHeader } : {}),
          },
        });
        const body = parseJsonSafe(r.body);
        if (r.status < 400 && body.success) {
          record({ setting: 'customPaymentTypes', applied: true, name, id: body.custom_payment_type?.id });
        } else {
          warnings.push({ setting: 'customPaymentTypes', name, message: body.message || `HTTP ${r.status}` });
        }
      } catch (error) {
        warnings.push({ setting: 'customPaymentTypes', name, message: error.message });
      }
    }
  }

  return { applied, skipped, warnings };
}

function extractCreatedTicketId(body) {
  const json = parseJsonSafe(body);
  const ticket = Array.isArray(json.ticket) ? json.ticket[0] : json.ticket;
  return ticket?.id ? String(ticket.id) : null;
}

async function httpSaveCustomQuestion(session, targetType, targetId, question) {
  const questionText = String(question?.question || '').trim();
  if (!questionText) return null;
  const base = session.base;

  const saveField = async (field, value, questionId = 0) => {
    const r = await session.request('POST', `${base}/ajax/admin/custom-questions.php`, {
      form: {
        action: 'save-custom-question',
        targetId: String(targetId),
        targetType,
        questionId: String(questionId),
        field,
        value: String(value),
      },
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
    });
    const body = parseJsonSafe(r.body);
    if (r.status >= 400 || !body?.success) {
      throw new Error(body?.message || `Custom question save failed for ${field}`);
    }
    return body;
  };

  const created = await saveField('question', questionText, 0);
  const questionId = created.id;
  if (!questionId) throw new Error(`Custom question "${questionText}" did not return an ID.`);

  const normalizedType = question?.type === 'dropdown' ? 'pick_list' : 'text';
  const normalizedShowOn = targetType === 'underwriting-ticket'
    ? 'ticket'
    : (question?.showOn === 'guest' ? 'guest' : 'ticket');
  const normalizedRequired = normalizedShowOn === 'guest' ? '0' : (question?.required ? '1' : '0');
  const normalizedActive = question?.isActive === false ? '0' : '1';

  if (normalizedType !== 'pick_list') await saveField('type', normalizedType, questionId);
  if (normalizedShowOn !== 'ticket') await saveField('show_on', normalizedShowOn, questionId);
  if (normalizedRequired !== '0') await saveField('is_required', normalizedRequired, questionId);
  if (normalizedActive !== '1') await saveField('is_active', normalizedActive, questionId);

  if (normalizedType === 'pick_list') {
    for (const answer of Array.isArray(question?.answers) ? question.answers : []) {
      const answerText = String(answer || '').trim();
      if (!answerText) continue;
      const r = await session.request('POST', `${base}/ajax/admin/custom-questions.php`, {
        form: { action: 'save-pick-list-option', questionId: String(questionId), id: '0', answer: answerText },
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
      });
      const body = parseJsonSafe(r.body);
      if (r.status >= 400 || !body?.success) {
        throw new Error(body?.message || `Pick-list option save failed for "${answerText}"`);
      }
    }
  }

  return { id: questionId, question: questionText, type: normalizedType, showOn: normalizedShowOn };
}

async function httpApplyTicketPages(entry, eventId, eventSlug, ticketPages, { recordConcurrency = TICKET_RECORD_CONCURRENCY } = {}) {
  const normalized = ticketPages || {};
  if (normalized.enabled === false) {
    return { applied: [], skipped: [{ section: 'ticketPages', reason: 'disabled' }], warnings: [] };
  }
  const plans = buildTicketPagePlans(normalized);
  if (plans.length === 0) {
    return { applied: [], skipped: [{ section: 'ticketPages', reason: 'no pages configured' }], warnings: [] };
  }

  const session = entry.session;
  const base = session.base;
  await ensureActiveEvent(entry, eventId);

  const applied = [];
  const skipped = [];
  const warnings = [];

  for (const plan of plans) {
    const pageConfig = plan.page || {};

    // 1. Create blank ticket page via POST /admin/data/post_manage_tickets.php
    const createdPageResp = await session.request('POST', `${base}/admin/data/post_manage_tickets.php`, { form: {} });
    if (isLoginOrOrgBounce(createdPageResp)) {
      const err = new Error('Admin session expired while creating ticket page.');
      err.sessionExpired = true;
      throw err;
    }
    let currentFormName = '';
    try { currentFormName = new URL(createdPageResp.url).searchParams.get('form_name') || ''; } catch (_) {}
    if (!currentFormName) {
      throw new Error(`Could not determine created ticket form name from redirect URL (${createdPageResp.url}).`);
    }
    applied.push({ section: 'ticketPageForm', action: 'create', formName: currentFormName });

    // 2. Load form defaults and save rename + title + settings
    const formPageResp = await session.request('GET', `${base}/admin/ticket_form.php?form_name=${encodeURIComponent(currentFormName)}`);
    const scrapedForm = scrapeFormValues(formPageResp.body, /ticket-form-id|onblur-form_name/i);
    const formValues = { ...scrapedForm.values };
    const ticketFormId = formValues.id || scrapeTicketFormId(formPageResp.body);
    if (!ticketFormId) {
      throw new Error(`Could not read ticket form ID for "${currentFormName}".`);
    }

    const needsRename = Boolean(plan.targetFormName && currentFormName !== plan.targetFormName);
    const targetFormName = needsRename ? plan.targetFormName : currentFormName;
    const targetTitle = pageConfig.displayName || targetFormName;
    const settings = pageConfig.settings || {};

    formValues.id = String(ticketFormId);
    formValues.event_id = formValues.event_id || String(eventId);
    formValues.form_name = targetFormName;
    formValues.form_title = targetTitle;

    const ticketFormReferer = `${base}/admin/ticket_form.php?form_name=${encodeURIComponent(currentFormName)}`;
    if (needsRename || String(scrapedForm.values.form_title || '') !== String(targetTitle)) {
      const r = await session.request('POST', `${base}/ajax/post_ticket_form.php`, {
        form: formValues,
        headers: { 'X-Requested-With': 'XMLHttpRequest', Referer: ticketFormReferer },
      });
      const body = parseJsonSafe(r.body);
      if (r.status >= 400 || (body.resultCode && body.resultCode !== '001')) {
        warnings.push({ section: 'ticketPageSettings', formName: targetFormName, message: body.reason || body.message || `post_ticket_form failed (HTTP ${r.status})` });
      } else {
        if (needsRename) applied.push({ section: 'ticketPageForm', action: 'rename', from: currentFormName, to: targetFormName });
        applied.push({ section: 'ticketPageSettings', formName: targetFormName, selector: '#onblur-form_title', applied: true, value: targetTitle });
      }
    }
    currentFormName = targetFormName;

    const toggleOverrides = [
      ['no_link', '#onchange-no_link', settings.allowGuestUpdates ? '1' : '0'],
      ['credit_card', '#onchange-credit_card', settings.creditCard ? '1' : '0'],
      ['send_invoice', '#onchange-send_invoice', settings.sendInvoice ? '1' : '0'],
      ['cash', '#onchange-cash', settings.cash ? '1' : '0'],
      ['check_book', '#onchange-check_book', settings.check ? '1' : '0'],
      ['show_qr_code', '#onchange-show_qr_code', settings.showQrCode ? '1' : '0'],
    ];
    const changedToggles = [];
    for (const [field, selector, val] of toggleOverrides) {
      if (String(formValues[field] ?? '') === val) {
        skipped.push({ section: 'ticketPageSettings', formName: currentFormName, selector, skipped: true, reason: 'already set', value: val });
      } else {
        formValues[field] = val;
        changedToggles.push({ selector, value: val });
      }
    }
    if (changedToggles.length > 0) {
      const r = await session.request('POST', `${base}/ajax/v3/post_ticket_form.php`, {
        form: formValues,
        headers: {
          'X-Requested-With': 'XMLHttpRequest',
          Referer: `${base}/admin/ticket_form.php?form_name=${encodeURIComponent(currentFormName)}`,
        },
      });
      const body = parseJsonSafe(r.body);
      if (r.status < 400 && (body.resultCode === '001' || body.success === true)) {
        for (const t of changedToggles) {
          applied.push({ section: 'ticketPageSettings', formName: currentFormName, selector: t.selector, applied: true, value: t.value });
        }
      } else {
        warnings.push({ section: 'ticketPageSettings', formName: currentFormName, message: body.reason || body.message || `v3/post_ticket_form failed (HTTP ${r.status})` });
      }
    }

    // 3. Create individual, sponsor, and underwriting records + their custom questions
    const createdTargets = { individual: [], sponsor: [], underwriting: [] };

    const individualList = Array.isArray(pageConfig.individualTickets) ? pageConfig.individualTickets : [];
    const individualResults = await mapWithConcurrency(individualList, recordConcurrency, async (ticket) => {
      const name = String(ticket.name || 'Ticket');
      const r = await session.request('POST', `${base}/ajax/post_individual_ticket.php`, {
        form: {
          id: '',
          ticket_form_id: String(ticketFormId),
          name,
          price: String(ticket.price ?? 0),
          fmv: String(ticket.fairMarketValue ?? 0),
          qty: String(ticket.ticketsPerPurchase ?? 1),
          drop_down: '10',
          availability: String(ticket.availability ?? 0),
          hide_availability: '1',
          sold_out: '0',
          visible: ticket.visible === false ? '0' : '1',
          sold_out_message: '',
          bullets: '',
        },
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
      });
      const ticketId = extractCreatedTicketId(r.body);
      const qApplied = [];
      if (ticketId) {
        for (const q of Array.isArray(ticket.customQuestions) ? ticket.customQuestions : []) {
          await httpSaveCustomQuestion(session, 'individual-ticket', ticketId, q);
          qApplied.push({ section: 'ticketPageCustomQuestion', type: 'individual', formName: currentFormName, record: name, question: q.question || 'Custom question' });
        }
      }
      return { id: ticketId, name, qApplied };
    });
    for (const res of individualResults) {
      if (res.id) createdTargets.individual.push({ id: res.id, name: res.name });
      applied.push(...res.qApplied);
      applied.push({ section: 'ticketPageRecord', type: 'individual', formName: currentFormName, name: res.name });
    }

    const sponsorList = Array.isArray(pageConfig.sponsors) ? pageConfig.sponsors : [];
    const sponsorResults = await mapWithConcurrency(sponsorList, recordConcurrency, async (sponsor) => {
      const title = String(sponsor.title || 'Sponsor');
      const r = await session.request('POST', `${base}/ajax/post_sponsor_ticket.php`, {
        form: {
          id: '',
          ticket_form_id: String(ticketFormId),
          title,
          price: String(sponsor.price ?? 0),
          fmv: String(sponsor.fairMarketValue ?? 0),
          ticket: String(sponsor.ticketsPerPurchase ?? 0),
          availability: String(sponsor.availability ?? 0),
          hide_availability: '1',
          sold_out: '0',
          visible: sponsor.visible === false ? '0' : '1',
          sold_out_message: '',
          bullets: '',
        },
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
      });
      const sponsorId = extractCreatedTicketId(r.body);
      const qApplied = [];
      if (sponsorId) {
        for (const q of Array.isArray(sponsor.customQuestions) ? sponsor.customQuestions : []) {
          await httpSaveCustomQuestion(session, 'sponsor-ticket', sponsorId, q);
          qApplied.push({ section: 'ticketPageCustomQuestion', type: 'sponsor', formName: currentFormName, record: title, question: q.question || 'Custom question' });
        }
      }
      return { id: sponsorId, name: title, qApplied };
    });
    for (const res of sponsorResults) {
      if (res.id) createdTargets.sponsor.push({ id: res.id, name: res.name });
      applied.push(...res.qApplied);
      applied.push({ section: 'ticketPageRecord', type: 'sponsor', formName: currentFormName, name: res.name });
    }

    const underwritingList = Array.isArray(pageConfig.underwriting) ? pageConfig.underwriting : [];
    const underwritingResults = await mapWithConcurrency(underwritingList, recordConcurrency, async (uw) => {
      const title = String(uw.title || 'Underwriting');
      const r = await session.request('POST', `${base}/ajax/post_underwriting_ticket.php`, {
        form: {
          id: '',
          ticket_form_id: String(ticketFormId),
          title,
          price: String(uw.price ?? 0),
          fmv: String(uw.fairMarketValue ?? 0),
          availability: String(uw.availability ?? 0),
          hide_availability: '1',
          sold_out: '0',
          visible: uw.visible === false ? '0' : '1',
          sold_out_message: '',
          bullets: '',
        },
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
      });
      const uwId = extractCreatedTicketId(r.body);
      const qApplied = [];
      if (uwId) {
        for (const q of Array.isArray(uw.customQuestions) ? uw.customQuestions : []) {
          await httpSaveCustomQuestion(session, 'underwriting-ticket', uwId, q);
          qApplied.push({ section: 'ticketPageCustomQuestion', type: 'underwriting', formName: currentFormName, record: title, question: q.question || 'Custom question' });
        }
      }
      return { id: uwId, name: title, qApplied };
    });
    for (const res of underwritingResults) {
      if (res.id) createdTargets.underwriting.push({ id: res.id, name: res.name });
      applied.push(...res.qApplied);
      applied.push({ section: 'ticketPageRecord', type: 'underwriting', formName: currentFormName, name: res.name });
    }

    // 4. Selections
    for (const selection of Array.isArray(pageConfig.selections) ? pageConfig.selections : []) {
      const choice = String(selection?.name || '').trim();
      if (!choice) continue;
      const selectable = resolveSelectionSelectable(selection, createdTargets, ticketFormId);
      if (selectable.warning) {
        warnings.push({ section: 'ticketPageSelection', formName: currentFormName, name: choice, message: selectable.warning });
      }
      const r = await session.request('POST', `${base}/ajax/admin/modify-tickets.php`, {
        form: {
          action: 'save-meal-choice',
          id: '0',
          ticket_form_id: String(ticketFormId),
          choice,
          description: String(selection?.description || ''),
          selectable_id: String(selectable.id),
          selectable_type: selectable.type,
        },
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
      });
      const body = parseJsonSafe(r.body);
      if (r.status >= 400 || !body?.success) {
        warnings.push({ section: 'ticketPageSelection', formName: currentFormName, name: choice, message: body?.message || `HTTP ${r.status}` });
      } else {
        applied.push({ section: 'ticketPageSelection', formName: currentFormName, name: choice, id: body?.selection?.id || null, showOn: selectable.label });
      }
    }

    const pageCustomQuestions = Array.isArray(pageConfig.pageCustomQuestions) ? pageConfig.pageCustomQuestions : [];
    if (pageCustomQuestions.length > 0) {
      warnings.push({ formName: currentFormName, feature: 'pageCustomQuestions', message: 'Page-level custom questions are not wired yet.' });
    }
  }

  const firstFormName = plans[0]?.targetFormName || 'tix';
  const publicUrl = ticketPagePublicUrl(base, eventSlug, firstFormName);
  return { applied, skipped, warnings, publicUrl, primaryFormName: firstFormName };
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
      copyAuctionSettings: 'false',
      copyBidders: 'false',
      copyBidderCustomQuestions: 'false',
      copyItems: 'false',
      copyItemCustomQuestions: 'false',
      copyLandingPage: 'false',
      copyDonationTTGSettings: 'false',
      copyDonationTTGCustomQuestions: 'false',
      copyTicketPages: 'false',
      copyTicketCustomQuestions: 'false',
      copyTableSeating: 'false',
      moveTicketSales: 'false',
      copyComposedTexts: 'false',
      copyComposedEmails: 'false',
      copyMerchantAccount: 'false',
      copyCustomCss: 'false',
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

    let auctionSettingsResult = null;
    if (payload.auctionSettings && payload.auctionSettings.enabled !== false) {
      try {
        auctionSettingsResult = await httpApplyAuctionSettings(entry, id, eventSlug, payload.auctionSettings);
      } catch (error) {
        auctionSettingsResult = { applied: [], skipped: [], warnings: [{ section: 'auctionSettings', message: error.message }] };
      }
    }

    let ticketPagesResult = null;
    if (payload.ticketPages && payload.ticketPages.enabled) {
      try {
        ticketPagesResult = await httpApplyTicketPages(entry, id, eventSlug, payload.ticketPages);
      } catch (error) {
        ticketPagesResult = { applied: [], skipped: [], warnings: [{ section: 'ticketPages', message: error.message }] };
      }
    }

    return {
      ok: true,
      eventId: id,
      eventSlug,
      eventName: e.name,
      adminUrl: `${base}/events/${eventSlug}`,
      publicUrl: ticketPagesResult?.publicUrl || ticketPagePublicUrl(base, eventSlug),
      auctionSettings: auctionSettingsResult,
      ticketPages: ticketPagesResult,
    };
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
  scrapeFormValues,
  adminLogin,
  httpCreateEvent,
  httpApplyAuctionSettings,
  httpApplyTicketPages,
  httpApplyPostItemConfig,
  scrapeCsrfMeta,
  scrapeTicketFormId,
  toDateOnly,
  digitsOnly,
  parseEventResult,
  QUANTITY_TIER_CONCURRENCY,
  TICKET_RECORD_CONCURRENCY,
};
