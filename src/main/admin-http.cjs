// src/main/admin-http.cjs
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  PAYMENT_METHOD_IDS,
  toDateOnly,
  safeDecodeUriComponent,
  adminSessionFileName,
  scrapeCsrfMeta,
  mapWithConcurrency,
  withRetry,
  buildTicketPageItemAttachmentPlans,
  buildTicketPagePlans,
  adminEventUrl,
  ticketPagePublicUrl,
  extractCreatedTicketId,
  resolveSelectionSelectable,
  buildTicketPurchaseSeedData,
  buildTicketPurchaseRequestData,
  buildTicketPurchaseExecutionPlan,
  buildButlerCheckoutPlan,
  buildButlerCheckoutPostData,
  buildBidderDisplayName,
  buildAuctionActivityPools,
  chooseBidderForAuctionItem,
  filterPostCreateAuctionItems,
  filterPostCreateDonationItems,
  randomIntInclusive,
  resolvePostCreatePurchaseTarget,
  resolvePostCreatePurchaseTargetForOrdinal,
  resolveTicketPurchasePaymentSupport,
  assignDonationFlags,
} = require('./clickbid-helpers.cjs');

// ponytail: per-request ceiling so a stalled admin fetch can't hang event creation
// indefinitely; raise if a real admin call legitimately runs longer.
const ADMIN_REQUEST_TIMEOUT_MS = 30000;
const SESSION_TTL_MS = 15 * 60 * 1000;
const QUANTITY_TIER_CONCURRENCY = 6;
const TICKET_RECORD_CONCURRENCY = 6;
const TICKET_PURCHASE_HTTP_CONCURRENCY = 7;
const CREDIT_CARD_HTTP_CONCURRENCY = 5;
const POST_CREATE_ACTIVITY_CONCURRENCY = 6;
const BUTLER_PROBE_CONCURRENCY = 5;

function createAbortError(message = 'Run cancelled by user') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'run_cancelled';
  err.cancelled = true;
  return err;
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : createAbortError();
  }
}

function combineSignals(timeoutMs, externalSignal) {
  throwIfAborted(externalSignal);
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([timeoutSignal, externalSignal]);
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort(externalSignal.reason || createAbortError());
  const onTimeout = () => controller.abort(timeoutSignal.reason);
  externalSignal.addEventListener('abort', onAbort, { once: true });
  timeoutSignal.addEventListener('abort', onTimeout, { once: true });
  return controller.signal;
}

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

function assertAllowed(urlStr, allowlist, { allowSubdomains = false } = {}) {
  // Fail closed: admin requests carry credentials, so refuse unless a real allowlist is present.
  if (!allowlist || typeof allowlist.has !== 'function' || allowlist.size === 0) {
    throw new Error('Refusing admin HTTP request: no ClickBid host allowlist configured.');
  }
  let url = null;
  try { url = new URL(urlStr); } catch (_) { url = null; }
  if (!url || url.protocol !== 'https:') throw new Error(`Refusing non-HTTPS admin target '${urlStr}'.`);
  const host = url.hostname || '';
  if (!host) throw new Error("Host '(unknown)' is not an allowed ClickBid target.");
  if (allowlist.has(host)) return;
  if (allowSubdomains) {
    for (const allowed of allowlist) {
      if (host.endsWith(`.${allowed}`)) return;
    }
  }
  throw new Error(`Host '${host}' is not an allowed ClickBid target.`);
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
  };
}

function buildSessionRequester({ fetchImpl = fetch, baseUrl, allowlist, jar = createJar(), allowSubdomains = false, defaultSignal = null }) {
  const base = String(baseUrl).replace(/\/$/, '');

  const raw = async (url, { method = 'GET', form, json, headers = {}, signal = null } = {}) => {
    assertAllowed(url, allowlist, { allowSubdomains });
    const effectiveSignal = signal || defaultSignal;
    throwIfAborted(effectiveSignal);
    const reqHeaders = {
      ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      ...(json !== undefined ? { 'Content-Type': 'application/json', Accept: 'application/json' } : {}),
      ...headers,
      ...(jar.size() > 0 ? { Cookie: jar.header() } : {}),
    };
    const body = json !== undefined
      ? JSON.stringify(json)
      : (form ? (form instanceof URLSearchParams ? form.toString() : new URLSearchParams(form).toString()) : undefined);
    const resp = await fetchImpl(url, {
      method,
      headers: reqHeaders,
      body,
      redirect: 'manual',
      signal: combineSignals(ADMIN_REQUEST_TIMEOUT_MS, effectiveSignal),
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
      resp = await raw(cur, { method: 'GET', signal: opts.signal || null });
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

function loadSavedPlaywrightCookies(sessionDir, baseUrl, adminEmail) {
  if (!sessionDir || !baseUrl) return null;
  let host;
  try { host = new URL(baseUrl).hostname; } catch (_) { return null; }
  const scopedPath = path.join(sessionDir, adminSessionFileName(host, adminEmail));
  const legacyPath = path.join(sessionDir, `admin-session-${host}.json`);
  const filePath = fs.existsSync(scopedPath) ? scopedPath : (fs.existsSync(legacyPath) ? legacyPath : null);
  if (!filePath) return null;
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

async function tryResumeSavedSession({ fetchImpl = fetch, baseUrl, organizationId, adminEmail, allowlist, sessionDir }) {
  const jar = loadSavedPlaywrightCookies(sessionDir, baseUrl, adminEmail);
  if (!jar) return null;
  const session = buildSessionRequester({ fetchImpl, baseUrl, allowlist, jar });
  try {
    const probe = await session.request('GET', `${session.base}/admin/welcome.php`);
    if (/\/admin\/login\.php/i.test(probe.url) || /type=["']password["']/i.test(probe.body)) {
      return null;
    }
    let finalBody = probe.body;
    if (/select-organization/i.test(probe.url)) {
      const of = scrapeOrgForm(probe.body);
      const orgAction = new URL(of.action, probe.url).href;
      const field = of.selectName || 'organization-id';
      const afterOrg = await session.request('POST', orgAction, { form: { ...of.hidden, [field]: String(organizationId) } });
      if (/select-organization/i.test(afterOrg.url) || /\/admin\/login\.php/i.test(afterOrg.url)) return null;
      finalBody = afterOrg.body;
    }
    return {
      jar: session.jar,
      request: session.request,
      base: session.base,
      organizationId: String(organizationId || ''),
      laravelCsrf: scrapeCsrfMeta(finalBody),
    };
  } catch (_) {
    return null;
  }
}

function scrapeHiddenToken(html) {
  const inputTags = String(html || '').match(/<input\b[^>]*>/gi) || [];
  for (const tag of inputTags) {
    if (!/\bid=["']token["']/i.test(tag)) continue;
    const m = tag.match(/\bvalue=["']([^"']+)["']/i);
    if (m && m[1] && m[1].trim()) return m[1].trim();
  }
  return '';
}

async function adminLogin({ fetchImpl = fetch, baseUrl, adminEmail, adminPassword, organizationId, allowlist, sessionDir }) {
  // Preserve persistent saved cookies (such as ClickBid's `trusted-device-*` 2FA
  // trust cookie) while dropping any stale PHPSESSID so GET /admin/login.php always
  // yields a clean login form without re-triggering 2FA SMS/email codes.
  const savedJar = loadSavedPlaywrightCookies(sessionDir, baseUrl, adminEmail);
  const jar = createJar();
  if (savedJar) {
    for (const pair of savedJar.header().split('; ')) {
      const idx = pair.indexOf('=');
      if (idx <= 0) continue;
      const name = pair.slice(0, idx);
      if (/^phpsessid$/i.test(name)) continue;
      jar.set(name, pair.slice(idx + 1));
    }
  }
  const { raw, request, base } = buildSessionRequester({ fetchImpl, baseUrl, allowlist, jar });

  // 1. GET login page (csrf + session cookie)
  const loginUrl = `${base}/admin/login.php`;
  const getResp = await raw(loginUrl);
  const form = scrapeLoginForm(await getResp.text());

  // 2. POST credentials, follow to landing
  const action = new URL(form.action, loginUrl).href;
  const afterLogin = await request('POST', action, {
    form: { ...form.inputs, [form.userField]: adminEmail, [form.passField]: adminPassword },
  });
  if (/enter token sent to/i.test(afterLogin.body || '') || /two[-_]?factor|2fa/i.test(afterLogin.url || '')) {
    const err = new Error('Admin login requires 2FA verification.');
    err.requires2FA = true;
    throw err;
  }
  if (/\/admin\/login\.php/i.test(afterLogin.url) || /type=["']password["']/i.test(afterLogin.body)) {
    throw new Error(`Admin login failed: landed on ${afterLogin.url}`);
  }

  let laravelCsrf = scrapeCsrfMeta(afterLogin.body);
  let adminApiToken = scrapeHiddenToken(afterLogin.body);

  // 3. Org selection if required (skip when caller passes no organizationId, e.g. cross-org super-admin snapshot)
  if (/select-organization/i.test(afterLogin.url) && String(organizationId || '').trim()) {
    const of = scrapeOrgForm(afterLogin.body);
    const orgAction = new URL(of.action, afterLogin.url).href;
    const field = of.selectName || 'organization-id';
    const afterOrg = await request('POST', orgAction, { form: { ...of.hidden, [field]: String(organizationId) } });
    if (/select-organization/i.test(afterOrg.url)) {
      throw new Error(`Organization selection failed for org ${organizationId} (still on select-organization)`);
    }
    laravelCsrf = scrapeCsrfMeta(afterOrg.body) || laravelCsrf;
    adminApiToken = scrapeHiddenToken(afterOrg.body) || adminApiToken;
  }

  return { jar, request, base, organizationId: String(organizationId || ''), laravelCsrf, adminApiToken };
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
    const resumed = opts.skipResume ? null : await tryResumeSavedSession({
      fetchImpl: opts.fetchImpl,
      baseUrl: opts.baseUrl,
      organizationId: opts.organizationId,
      adminEmail: opts.adminEmail,
      allowlist: opts.allowlist,
      sessionDir: dir,
    });
    const session = resumed || await adminLogin({ ...opts, sessionDir: dir });
    const entry = { session, createdAt: Date.now(), activeEventId: null };
    cache.set(key, entry);
    return entry;
  }

  function invalidate(opts) {
    cache.delete(keyFor(opts));
  }

  return { acquire, invalidate };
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
    const fresh = await pool.acquire({ ...opts, skipResume: true });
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
  return new RegExp(`\\b${attrName}(?:\\s*=|\\s|>|\\/|$)`, 'i').test(String(tag || ''));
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
  // Never wipe an existing payment processor if <select name="pay_method_id"> omitted or left it blank.
  if (!form.pay_method_id || form.pay_method_id === '0') {
    const orgPayMethodTag = String(pageResp.body || '').match(/<input\b[^>]*\bid=["']org-pay_method_id["'][^>]*>/i)?.[0] || '';
    const orgPayMethodVal = getAttr(orgPayMethodTag, 'value');
    if (orgPayMethodVal && /^\d+$/.test(orgPayMethodVal) && Number(orgPayMethodVal) > 0) {
      form.pay_method_id = orgPayMethodVal;
    }
  }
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
  if (typeof requested.mobileCheckout === 'boolean') {
    configOverrides.push(['mobile_checkout', '#onchange-mobile_checkout', boolVal(requested.mobileCheckout)]);
  }
  if (typeof requested.chargeQuantityImmediately === 'boolean') {
    configOverrides.push(['quantity_charge_immediately', '#onchange-quantity_charge_immediately', boolVal(requested.chargeQuantityImmediately)]);
  }
  if (typeof requested.autoAssignBidderNumber === 'boolean') {
    configOverrides.push(['auto_assign_bidder_number', '#onchange-auto_assign_bidder_number', boolVal(requested.autoAssignBidderNumber)]);
  }
  if (typeof requested.requireBidderNumberAtCheckin === 'boolean') {
    configOverrides.push(['require_bidder_number_at_checkin', '#onchange-require_bidder_number_at_checkin', boolVal(requested.requireBidderNumberAtCheckin)]);
  }

  const taxOverrides = [];
  if (requested.salesTaxPercent !== undefined && requested.salesTaxPercent !== null && String(requested.salesTaxPercent).trim() !== '') {
    taxOverrides.push(['state_sales_tax', '#onblur_ut-state_sales_tax', String(requested.salesTaxPercent).trim()]);
  }
  if (requested.taxCalculationId !== undefined && requested.taxCalculationId !== null && String(requested.taxCalculationId).trim() !== '') {
    taxOverrides.push(['tax_calculation_id', '#onchange_ut-tax_calculation_id', String(requested.taxCalculationId).trim()]);
  }

  const featureOverrides = [];
  if (typeof requested.showFmvPreview === 'boolean') {
    featureOverrides.push(['show_fmv_preview', '#onchange_uf-show_fmv_preview', boolVal(requested.showFmvPreview)]);
  }
  if (typeof requested.showFmvBrowse === 'boolean') {
    featureOverrides.push(['show_fmv_browse', '#onchange_uf-show_fmv_browse', boolVal(requested.showFmvBrowse)]);
  }
  if (typeof requested.showFmvReceipt === 'boolean') {
    featureOverrides.push(['show_fmv_receipt', '#onchange_uf-show_fmv_receipt', boolVal(requested.showFmvReceipt)]);
  }

  const collectDiffs = (overrides) => {
    const changed = [];
    for (const [fieldName, selector, targetValue] of overrides) {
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
      changed.push({ fieldName, selector, value: String(targetValue) });
    }
    return changed;
  };

  const changedFields = collectDiffs(configOverrides);
  const changedTaxFields = collectDiffs(taxOverrides);
  const changedFeatureFields = collectDiffs(featureOverrides);
  const showRegisterChanged = changedFields.some((f) => f.fieldName === 'show_register');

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

  if (changedTaxFields.length > 0) {
    try {
      const taxForm = { ...form, slug: form.slug || eventSlug };
      const saveResp = await session.request('POST', `${base}/ajax/post_user_taxes.php`, {
        form: taxForm,
        headers: {
          'X-Requested-With': 'XMLHttpRequest',
          Referer: `${base}/admin/auction_settings.php?expand=payments`,
        },
      });
      const saveBody = parseJsonSafe(saveResp.body);
      const ok = saveResp.status < 400 && (saveBody.resultCode === '001' || saveBody.success === true);
      if (ok) {
        for (const f of changedTaxFields) record({ selector: f.selector, applied: true, value: f.value });
      } else {
        warnings.push({ setting: 'post_user_taxes', message: saveBody.reason || saveBody.error || saveBody.message || `HTTP ${saveResp.status}` });
      }
    } catch (error) {
      warnings.push({ setting: 'post_user_taxes', message: error.message });
    }
  }

  if (changedFeatureFields.length > 0) {
    try {
      const featureForm = { ...form, slug: form.slug || eventSlug };
      const saveResp = await session.request('POST', `${base}/ajax/post_user_features.php`, {
        form: featureForm,
        headers: {
          'X-Requested-With': 'XMLHttpRequest',
          Referer: `${base}/admin/auction_settings.php?expand=payments`,
        },
      });
      const saveBody = parseJsonSafe(saveResp.body);
      const ok = saveResp.status < 400 && (saveBody.resultCode === '001' || saveBody.success === true);
      if (ok) {
        for (const f of changedFeatureFields) record({ selector: f.selector, applied: true, value: f.value });
      } else {
        warnings.push({ setting: 'post_user_features', message: saveBody.reason || saveBody.error || saveBody.message || `HTTP ${saveResp.status}` });
      }
    } catch (error) {
      warnings.push({ setting: 'post_user_features', message: error.message });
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
    const existingRows = scrapeCustomPaymentTypeRows(pageResp.body);
    const createdTypeMap = new Map();
    for (const [k, v] of existingRows) {
      createdTypeMap.set(k, v);
    }
    const missingNames = [];
    const seenRequested = new Set();
    for (const rawName of requested.customPaymentTypes) {
      const name = String(rawName || '').trim();
      if (!name) continue;
      const key = name.toLowerCase();
      if (seenRequested.has(key)) continue;
      seenRequested.add(key);
      if (existingRows.has(key)) {
        const match = existingRows.get(key);
        record({ setting: 'customPaymentTypes', skipped: true, reason: 'already exists', name: match.name || name, id: match.id });
      } else {
        missingNames.push(name);
      }
    }

    if (missingNames.length > 0) {
      let csrf = session.laravelCsrf || scrapeCsrfMeta(pageResp.body);
      if (!csrf && session.organizationId) {
        const orgPage = await session.request('GET', `${base}/app/public/organizations/${session.organizationId}/events`).catch(() => null);
        csrf = scrapeCsrfMeta(orgPage?.body || '');
        if (csrf) session.laravelCsrf = csrf;
      }
      const xsrfCookie = session.jar.get('XSRF-TOKEN');
      const xsrfHeader = safeDecodeUriComponent(xsrfCookie);
      const customTypeResults = await mapWithConcurrency(missingNames, 4, async (name) => {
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
            return { ok: true, name, id: body.custom_payment_type?.id };
          }
          return { ok: false, name, message: body.message || `HTTP ${r.status}` };
        } catch (error) {
          return { ok: false, name, message: error.message };
        }
      });
      for (const res of customTypeResults) {
        if (res.ok) {
          record({ setting: 'customPaymentTypes', applied: true, name: res.name, id: res.id });
          if (res.id) {
            createdTypeMap.set(res.name.toLowerCase(), { id: String(res.id), name: res.name });
          }
        } else {
          warnings.push({ setting: 'customPaymentTypes', name: res.name, message: res.message });
        }
      }
    }
    if (createdTypeMap.size > 0) {
      if (!entry.customPaymentTypesByEvent) entry.customPaymentTypesByEvent = new Map();
      const existing = entry.customPaymentTypesByEvent.get(String(eventId)) || new Map();
      for (const [k, v] of createdTypeMap) existing.set(k, v);
      entry.customPaymentTypesByEvent.set(String(eventId), existing);
    }
  }

  return { applied, skipped, warnings };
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

  const metaUpdates = [];
  if (normalizedType !== 'pick_list') metaUpdates.push(saveField('type', normalizedType, questionId));
  if (normalizedShowOn !== 'ticket') metaUpdates.push(saveField('show_on', normalizedShowOn, questionId));
  if (normalizedRequired !== '0') metaUpdates.push(saveField('is_required', normalizedRequired, questionId));
  if (normalizedActive !== '1') metaUpdates.push(saveField('is_active', normalizedActive, questionId));
  if (metaUpdates.length > 0) await Promise.all(metaUpdates);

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
  let firstCreatedFormName = '';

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
        formValues.form_name = currentFormName;
      } else {
        if (needsRename) applied.push({ section: 'ticketPageForm', action: 'rename', from: currentFormName, to: targetFormName });
        applied.push({ section: 'ticketPageSettings', formName: targetFormName, selector: '#onblur-form_title', applied: true, value: targetTitle });
        currentFormName = targetFormName;
      }
    } else {
      currentFormName = targetFormName;
    }
    if (!firstCreatedFormName) firstCreatedFormName = currentFormName;
    // Remember the form ID so httpApplyPostItemConfig can skip re-fetching ticket_form.php.
    if (!entry.ticketFormIds) entry.ticketFormIds = new Map();
    entry.ticketFormIds.set(`${eventId}:${currentFormName}`, String(ticketFormId));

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
    const recordSpecs = [
      {
        type: 'individual',
        questionTargetType: 'individual-ticket',
        endpoint: 'post_individual_ticket.php',
        items: Array.isArray(pageConfig.individualTickets) ? pageConfig.individualTickets : [],
        labelFor: (t) => String(t.name || 'Ticket'),
        formFor: (t, label) => ({
          name: label,
          qty: String(t.ticketsPerPurchase ?? 1),
          drop_down: '10',
        }),
      },
      {
        type: 'sponsor',
        questionTargetType: 'sponsor-ticket',
        endpoint: 'post_sponsor_ticket.php',
        items: Array.isArray(pageConfig.sponsors) ? pageConfig.sponsors : [],
        labelFor: (s) => String(s.title || 'Sponsor'),
        formFor: (s, label) => ({
          title: label,
          ticket: String(s.ticketsPerPurchase ?? 0),
        }),
      },
      {
        type: 'underwriting',
        questionTargetType: 'underwriting-ticket',
        endpoint: 'post_underwriting_ticket.php',
        items: Array.isArray(pageConfig.underwriting) ? pageConfig.underwriting : [],
        labelFor: (u) => String(u.title || 'Underwriting'),
        formFor: (_u, label) => ({ title: label }),
      },
    ];

    const specResults = await Promise.all(recordSpecs.map(async (spec) => {
      const results = await mapWithConcurrency(spec.items, recordConcurrency, async (rec) => {
        const label = spec.labelFor(rec);
        const r = await session.request('POST', `${base}/ajax/${spec.endpoint}`, {
          form: {
            id: '',
            ticket_form_id: String(ticketFormId),
            ...spec.formFor(rec, label),
            price: String(rec.price ?? 0),
            fmv: String(rec.fairMarketValue ?? 0),
            availability: String(rec.availability ?? 0),
            hide_availability: '1',
            sold_out: '0',
            visible: rec.visible === false ? '0' : '1',
            sold_out_message: '',
            bullets: '',
          },
          headers: { 'X-Requested-With': 'XMLHttpRequest' },
        });
        const body = parseJsonSafe(r.body);
        const recId = extractCreatedTicketId(r.body);
        const failed = r.status >= 400 || (body.resultCode && body.resultCode !== '001') || !recId;
        const qApplied = [];
        if (!failed) {
          const questions = Array.isArray(rec.customQuestions) ? rec.customQuestions : [];
          const qResults = await mapWithConcurrency(questions, 3, async (q) => {
            await httpSaveCustomQuestion(session, spec.questionTargetType, recId, q);
            return { section: 'ticketPageCustomQuestion', type: spec.type, formName: currentFormName, record: label, question: q.question || 'Custom question' };
          });
          qApplied.push(...qResults);
        }
        return {
          id: failed ? null : recId,
          name: label,
          qApplied,
          error: failed ? (body.reason || body.message || `${spec.endpoint.replace('.php', '')} failed (HTTP ${r.status})`) : null,
        };
      });
      return { spec, results };
    }));
    for (const { spec, results } of specResults) {
      for (const res of results) {
        if (res.error) {
          warnings.push({ section: 'ticketPageRecord', type: spec.type, formName: currentFormName, name: res.name, message: res.error });
          continue;
        }
        createdTargets[spec.type].push({ id: res.id, name: res.name });
        applied.push(...res.qApplied);
        applied.push({ section: 'ticketPageRecord', type: spec.type, formName: currentFormName, name: res.name });
      }
    }

    // 4. Selections
    const validSelections = (Array.isArray(pageConfig.selections) ? pageConfig.selections : [])
      .map((selection) => ({ selection, choice: String(selection?.name || '').trim() }))
      .filter((item) => Boolean(item.choice));
    const selectionResults = await mapWithConcurrency(validSelections, recordConcurrency, async ({ selection, choice }) => {
      const selectable = resolveSelectionSelectable(selection, createdTargets, ticketFormId);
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
      return { choice, selectable, status: r.status, body };
    });
    for (const res of selectionResults) {
      if (res.selectable.warning) {
        warnings.push({ section: 'ticketPageSelection', formName: currentFormName, name: res.choice, message: res.selectable.warning });
      }
      if (res.status >= 400 || !res.body?.success) {
        warnings.push({ section: 'ticketPageSelection', formName: currentFormName, name: res.choice, message: res.body?.message || `HTTP ${res.status}` });
      } else {
        applied.push({ section: 'ticketPageSelection', formName: currentFormName, name: res.choice, id: res.body?.selection?.id || null, showOn: res.selectable.label });
      }
    }

    const pageCustomQuestions = Array.isArray(pageConfig.pageCustomQuestions) ? pageConfig.pageCustomQuestions : [];
    if (pageCustomQuestions.length > 0) {
      warnings.push({ formName: currentFormName, feature: 'pageCustomQuestions', message: 'Page-level custom questions are not wired yet.' });
    }
  }

  const firstFormName = firstCreatedFormName || plans[0]?.targetFormName || 'tix';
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

    const { auctionSettings: auctionSettingsResult, ticketPages: ticketPagesResult } = await applyEventSetupWithEntry(entry, id, eventSlug, payload);

    return {
      ok: true,
      eventId: id,
      eventSlug,
      eventName: e.name,
      adminUrl: adminEventUrl(base, eventSlug),
      publicUrl: ticketPagesResult?.publicUrl || ticketPagePublicUrl(base, eventSlug),
      auctionSettings: auctionSettingsResult,
      ticketPages: ticketPagesResult,
    };
  });
}

async function applyEventSetupWithEntry(entry, eventId, eventSlug, payload) {
  let auctionSettingsResult = null;
  if (payload.auctionSettings && payload.auctionSettings.enabled !== false) {
    try {
      auctionSettingsResult = await httpApplyAuctionSettings(entry, eventId, eventSlug, payload.auctionSettings);
    } catch (error) {
      auctionSettingsResult = { applied: [], skipped: [], warnings: [{ section: 'auctionSettings', message: error.message }] };
    }
  }

  let ticketPagesResult = null;
  if (payload.ticketPages && payload.ticketPages.enabled) {
    try {
      ticketPagesResult = await httpApplyTicketPages(entry, eventId, eventSlug, payload.ticketPages);
    } catch (error) {
      ticketPagesResult = { applied: [], skipped: [], warnings: [{ section: 'ticketPages', message: error.message }] };
    }
  }

  return { auctionSettings: auctionSettingsResult, ticketPages: ticketPagesResult };
}

async function httpApplyEventSetup(payload, { fetchImpl = fetch, allowlist, sessionPool, sessionDir } = {}) {
  const base = String(payload.baseUrl).replace(/\/$/, '');
  const eventId = String(payload.eventId);
  const eventSlug = String(payload.eventSlug || payload.event?.slug || '');
  return withAdminSession({
    fetchImpl, baseUrl: base, adminEmail: payload.adminEmail, adminPassword: payload.adminPassword,
    organizationId: payload.organizationId, allowlist, sessionPool, sessionDir,
  }, async (entry) => {
    const { auctionSettings, ticketPages } = await applyEventSetupWithEntry(entry, eventId, eventSlug, payload);
    return {
      ok: true,
      eventId,
      eventSlug,
      auctionSettings,
      ticketPages,
      publicUrl: ticketPages?.publicUrl || ticketPagePublicUrl(base, eventSlug),
    };
  });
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
    if (!entry.butlerCsrfByEvent) entry.butlerCsrfByEvent = new Map();
    entry.butlerCsrfByEvent.set(String(payload.eventId), csrf);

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
      const ok = r.status < 400 && parseJsonSafe(r.body)?.success !== false;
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
    const activePlans = plans.filter((plan) => plan.resolvedItems.length > 0);
    const syncResults = await mapWithConcurrency(activePlans, tierConcurrency, async (plan) => {
      let formId = entry.ticketFormIds?.get(`${payload.eventId}:${plan.formName}`) || '';
      if (!formId) {
        const form = await session.request('GET', `${base}/admin/ticket_form.php?form_name=${encodeURIComponent(plan.formName)}`);
        formId = scrapeTicketFormId(form.body);
      }
      const body = new URLSearchParams();
      body.append('action', 'sync-items');
      body.append('formId', String(formId));
      for (const it of plan.resolvedItems) body.append('itemIds[]', String(it.id));
      const r = await postForm(`${base}/ajax/admin/ticket-form.php`, body);
      const ok = r.status < 400 && parseJsonSafe(r.body)?.success !== false;
      return { plan, ok, status: r.status };
    });
    for (const { plan, ok, status } of syncResults) {
      if (!ok) warnings.push({ section: 'ticketPageItems', formName: plan.formName, message: `sync-items failed (HTTP ${status})` });
      else applied.push({ section: 'ticketPageItems', formName: plan.formName, itemCount: plan.resolvedItems.length });
    }

    return { ok: true, eventId: String(payload.eventId), postItemConfig: { applied, skipped, warnings } };
  });
}

function extractDataset(tag) {
  const dataset = {};
  for (const m of String(tag || '').matchAll(/\bdata-([a-z0-9-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const key = m[1].toLowerCase().replace(/-([a-z0-9])/g, (_, ch) => ch.toUpperCase());
    dataset[key] = decodeHtmlEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return dataset;
}

function extractQuestionsFromScope(scopeHtml) {
  const questions = [];
  const tags = [
    ...(String(scopeHtml || '').match(/<select\b[^>]*>[\s\S]*?<\/select>/gi) || []),
    ...(String(scopeHtml || '').match(/<(?:input|textarea)\b[^>]*>/gi) || []),
  ];
  for (const block of tags) {
    const openTag = block.match(/^<[^>]+>/)?.[0] || block;
    const cls = getAttr(openTag, 'class') || '';
    if (!/\bcustom-question(?:-response)?\b/i.test(cls)) continue;
    const ds = extractDataset(openTag);
    if (!ds.id) continue;
    let answer = '';
    if (/^<select\b/i.test(block)) {
      const opts = [...block.matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi)];
      const firstNonEmpty = opts.find((o) => {
        const val = getAttr(o[1], 'value');
        return val && val.trim();
      });
      answer = firstNonEmpty ? getAttr(firstNonEmpty[1], 'value') : '';
    } else {
      answer = 'QA Automation';
    }
    if (answer) questions.push({ questionId: ds.id, answer });
  }
  return questions;
}

function scrapePublicTicketFormSnapshot(html, publicUrl = '') {
  const raw = String(html || '');
  const stripeFormTag = raw.match(/<[^>]*\bid=["']stripe-payment-form["'][^>]*>/i)?.[0] || '';
  const stripeDs = extractDataset(stripeFormTag);

  const containerRe = /<article\b[^>]*\bticket-container\b[^>]*>[\s\S]*?<\/article>/gi;
  const containers = raw.match(containerRe) || [];
  const scopes = containers.length > 0 ? containers : [raw];

  const targets = { individual: [], sponsor: [], underwriting: [] };
  const donations = [];

  for (const scope of scopes) {
    const questions = extractQuestionsFromScope(scope);
    for (const tag of scope.match(/<input\b[^>]*>/gi) || []) {
      const cls = getAttr(tag, 'class') || '';
      const ds = extractDataset(tag);
      if (/\bcounter\b/i.test(cls)) {
        if (ds.type === 'individual') targets.individual.push({ purchaseType: 'individual', dataset: ds, questions });
        else if (ds.type === 'sponsor') targets.sponsor.push({ purchaseType: 'sponsor', dataset: ds, questions });
      } else if (/\bunderwriting-ticket-checkbox\b/i.test(cls)) {
        targets.underwriting.push({ purchaseType: 'underwriting', dataset: ds, questions });
      } else if (/\bdonation-amount\b/i.test(cls)) {
        donations.push({ dataset: ds, questions });
      }
    }
  }

  // Donation inputs frequently live outside <article class="ticket-container"> (e.g. <section class="donation">).
  if (containers.length > 0) {
    const outsideContainers = raw.replace(containerRe, '');
    const outsideQuestions = extractQuestionsFromScope(outsideContainers);
    for (const tag of outsideContainers.match(/<input\b[^>]*>/gi) || []) {
      const cls = getAttr(tag, 'class') || '';
      if (/\bdonation-amount\b/i.test(cls)) {
        donations.push({ dataset: extractDataset(tag), questions: outsideQuestions });
      }
    }
  }

  return {
    organizationId: stripeDs.organizationId || '',
    eventId: stripeDs.eventId || '',
    targets,
    donations,
    hasDonationSection: donations.length > 0,
    publicUrl,
  };
}

function scrapeLaunchTicketUrl(html, baseUrl) {
  for (const m of String(html || '').matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    if (!/Launch Ticket Page/i.test(m[2] || '')) continue;
    const href = getAttr(m[1], 'href');
    if (href) {
      try { return new URL(href, baseUrl).toString(); } catch (_) { return ''; }
    }
  }
  return '';
}

function scrapeCustomPaymentTypeRows(html) {
  const map = new Map();
  const raw = String(html || '');
  const starts = [...raw.matchAll(/<[^>]*\bcustom-payment-type-row\b[^>]*>/gi)];
  for (let i = 0; i < starts.length; i += 1) {
    const openTag = starts[i][0];
    const startIdx = starts[i].index;
    const endIdx = i + 1 < starts.length ? starts[i + 1].index : raw.length;
    const block = raw.slice(startIdx, endIdx);
    const ds = extractDataset(openTag);
    const inputTag = block.match(/<input\b[^>]*\bname=["']custom-payment-type["'][^>]*>/i)?.[0] || '';
    const name = (getAttr(inputTag, 'value') || '').trim();
    if (ds.id && name) map.set(name.toLowerCase(), { id: ds.id, name });
  }
  return map;
}

function scrapeButlerCheckoutHtml(html) {
  const raw = String(html || '');
  const rows = [];
  for (const tag of raw.match(/<input\b[^>]*>/gi) || []) {
    const cls = getAttr(tag, 'class') || '';
    if (!/\bitem-row\b/i.test(cls)) continue;
    if (!hasBoolAttr(tag, 'checked')) continue;
    if (getAttr(tag, 'id') === 'credit-card-fees') continue;
    const ds = extractDataset(tag);
    rows.push({
      itemId: ds.itemId || 0,
      bidId: ds.bidId || 0,
      taxable: ds.taxable || 0,
      taxRate: ds.taxRate || 0,
      taxAmount: parseFloat(ds.taxAmount) || 0,
      typeId: parseInt(ds.typeId, 10) || 0,
      fmv: ds.fmv || 0,
      quantityCount: ds.quantityCount || 0,
      quantityPurchased: ds.quantityPurchased || 0,
      subTotal: parseFloat(ds.subTotal) || 0,
    });
  }
  const inputVal = (name) => {
    const re = new RegExp(`<input\\b[^>]*\\bname=["']${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["'][^>]*>`, 'i');
    const tag = raw.match(re)?.[0] || '';
    return (getAttr(tag, 'value') || '').trim();
  };
  return {
    rows,
    queued: /id=["']checkout-message["']/i.test(raw),
    firstName: inputVal('first-name'),
    lastName: inputVal('last-name'),
    address: inputVal('address'),
    address2: inputVal('address2'),
    city: inputVal('city'),
    state: inputVal('state'),
    zip: inputVal('zip'),
    fmvAmount: parseFloat(inputVal('fmv-amount') || 0) || 0,
    bidAmount: parseFloat(inputVal('bid-amount') || 0) || 0,
    donationAmount: parseFloat(inputVal('donation-amount') || 0) || 0,
  };
}

async function postStripeApi(fetchImpl, url, publishableKey, params) {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === '') continue;
    body.append(k, String(v));
  }
  const resp = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${publishableKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: body.toString(),
    signal: AbortSignal.timeout(ADMIN_REQUEST_TIMEOUT_MS),
  });
  const text = await resp.text().catch(() => '');
  const json = parseJsonSafe(text);
  if (resp.status >= 400 || json?.error) {
    throw new Error(json?.error?.message || json?.message || text || `Stripe request failed: HTTP ${resp.status}`);
  }
  return json;
}

async function ensureManageBiddersLaravelCsrf(adminSession, base, eventSlug, { forceRefresh = false } = {}) {
  if (!forceRefresh && adminSession.laravelCsrf) return adminSession.laravelCsrf;
  if (!forceRefresh && adminSession._manageBiddersCsrfPromise) {
    return adminSession._manageBiddersCsrfPromise;
  }
  const url = `${base}/app/public/admin/${encodeURIComponent(eventSlug)}/manage-bidders`;
  const promise = (async () => {
    const resp = await adminSession.request('GET', url);
    if (resp.status === 404 || resp.status === 405 || /not_found\.php/i.test(resp.url || '')) {
      adminSession.loginAsBidderMode = 'legacy';
      return '';
    }
    const csrf = scrapeCsrfMeta(resp.body);
    if (csrf) adminSession.laravelCsrf = csrf;
    return csrf;
  })().finally(() => {
    if (adminSession._manageBiddersCsrfPromise === promise) {
      adminSession._manageBiddersCsrfPromise = null;
    }
  });
  adminSession._manageBiddersCsrfPromise = promise;
  return promise;
}

async function requestLoginAsBidderToken(adminSession, base, eventSlug, bidderId) {
  const tryLaravel = async () => {
    let csrf = await ensureManageBiddersLaravelCsrf(adminSession, base, eventSlug);
    if (adminSession.loginAsBidderMode === 'legacy') {
      return { unsupported: true, status: 404 };
    }
    const url = `${base}/app/public/admin/${encodeURIComponent(eventSlug)}/manage-bidders/bidders/${encodeURIComponent(bidderId)}/login-as-bidder`;
    const postOnce = (token) => {
      const xsrf = safeDecodeUriComponent(adminSession.jar?.get('XSRF-TOKEN'));
      return adminSession.request('POST', url, {
        json: {},
        headers: {
          'X-Requested-With': 'XMLHttpRequest',
          Accept: 'application/json',
          ...(token ? { 'X-CSRF-TOKEN': token } : {}),
          ...(!token && xsrf ? { 'X-XSRF-TOKEN': xsrf } : {}),
        },
      });
    };
    let resp = await postOnce(csrf);
    if (resp.status === 419) {
      adminSession.laravelCsrf = '';
      csrf = await ensureManageBiddersLaravelCsrf(adminSession, base, eventSlug, { forceRefresh: true });
      if (adminSession.loginAsBidderMode === 'legacy') {
        return { unsupported: true, status: 404 };
      }
      resp = await postOnce(csrf);
    }
    if (resp.status === 404 || resp.status === 405 || /not_found\.php/i.test(resp.url || '')) {
      return { unsupported: true, status: resp.status };
    }
    const data = parseJsonSafe(resp.body);
    if (resp.status >= 400 || data?.success === false || !data?.token) {
      return { error: new Error(`Failed to get login-as-bidder token for bidder ${bidderId} via Laravel route: HTTP ${resp.status}`) };
    }
    adminSession.loginAsBidderMode = 'laravel';
    return { token: String(data.token), url: data.url || null };
  };

  const tryLegacy = async () => {
    const resp = await adminSession.request('POST', `${base}/ajax/admin/manage-bidders.php`, {
      form: { action: 'log_in_as_bidder', bidderId: String(bidderId) },
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
    });
    if (resp.status === 404 || resp.status === 405 || /not_found\.php/i.test(resp.url || '')) {
      return { unsupported: true, status: resp.status };
    }
    const data = parseJsonSafe(resp.body);
    if (resp.status >= 400 || data?.success === false || !data?.token) {
      return { error: new Error(`Failed to get login-as-bidder token for bidder ${bidderId}: HTTP ${resp.status}`) };
    }
    adminSession.loginAsBidderMode = 'legacy';
    return { token: String(data.token), url: data.url || null };
  };

  const runners = adminSession.loginAsBidderMode === 'legacy'
    ? [['legacy', tryLegacy], ['Laravel', tryLaravel]]
    : [['Laravel', tryLaravel], ['legacy', tryLegacy]];

  const statuses = [];
  for (const [label, run] of runners) {
    const res = await run();
    if (!res.unsupported) {
      if (res.error) throw res.error;
      return res;
    }
    if (label === 'legacy') adminSession.loginAsBidderMode = null;
    statuses.push(`${label} HTTP ${res.status}`);
  }
  throw new Error(`Failed to get login-as-bidder token for bidder ${bidderId}: ${statuses.join(', ')}`);
}

function createHttpBidderSessionPool({ fetchImpl, adminSession, base, eventSlug, allowlist, signal = null }) {
  const cache = new Map();
  let loginCount = 0;

  const authenticate = async (bidderId) => {
    throwIfAborted(signal);
    loginCount += 1;
    const tokenData = await requestLoginAsBidderToken(adminSession, base, eventSlug, bidderId);

    const bidderRequester = buildSessionRequester({ fetchImpl, baseUrl: base, allowlist, defaultSignal: signal });
    const loginResp = await bidderRequester.request('POST', `${base}/app/public/bidapp/${eventSlug}/login-as-bidder`, {
      form: { bidder_id: String(bidderId), token: String(tokenData.token) },
    });

    let csrfToken = scrapeCsrfMeta(loginResp.body);
    let xsrfToken = safeDecodeUriComponent(bidderRequester.jar.get('XSRF-TOKEN'));
    if (!csrfToken && !xsrfToken) {
      const auctionHtml = await bidderRequester.request('GET', `${base}/app/public/bidapp/${eventSlug}/auction`);
      csrfToken = scrapeCsrfMeta(auctionHtml.body);
      const afterXsrf = bidderRequester.jar.get('XSRF-TOKEN');
      if (!csrfToken && afterXsrf) xsrfToken = safeDecodeUriComponent(afterXsrf);
    }

    return { requester: bidderRequester, csrfToken, xsrfToken };
  };

  return {
    get(bidderId) {
      const key = String(bidderId);
      if (!cache.has(key)) {
        const p = authenticate(bidderId).catch((err) => {
          cache.delete(key);
          throw err;
        });
        cache.set(key, p);
      }
      return cache.get(key);
    },
    discard(bidderId) {
      cache.delete(String(bidderId));
    },
    getLoginCount() {
      return loginCount;
    },
  };
}

function bidappJsonHeaders(csrfToken, xsrfToken = '') {
  const headers = { 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json' };
  if (csrfToken) {
    headers['X-CSRF-TOKEN'] = csrfToken;
  } else if (xsrfToken) {
    headers['X-XSRF-TOKEN'] = xsrfToken;
  }
  return headers;
}

const stripePublishableKeyCache = new Map();
const recaptchaGatedHosts = new Set();
const RECAPTCHA_HOST_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function recaptchaCacheFile(sessionDir) {
  return sessionDir ? path.join(sessionDir, 'recaptcha-hosts.json') : null;
}

function loadPersistedRecaptchaHosts(sessionDir) {
  const file = recaptchaCacheFile(sessionDir);
  if (!file) return;
  try {
    if (!fs.existsSync(file)) return;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const now = Date.now();
    const entries = Array.isArray(parsed) ? parsed : [];
    for (const item of entries) {
      const host = String(item?.host || '').trim().toLowerCase();
      const ts = Number(item?.ts) || 0;
      if (host && (now - ts) < RECAPTCHA_HOST_TTL_MS) {
        recaptchaGatedHosts.add(host);
      }
    }
  } catch (_) { /* best-effort cache load */ }
}

function persistRecaptchaHost(sessionDir, host) {
  const cleanHost = String(host || '').trim().toLowerCase();
  if (!cleanHost) return;
  recaptchaGatedHosts.add(cleanHost);
  const file = recaptchaCacheFile(sessionDir);
  if (!file) return;
  try {
    const now = Date.now();
    let existing = [];
    if (fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (Array.isArray(parsed)) existing = parsed;
      } catch (_) { existing = []; }
    }
    const byHost = new Map();
    for (const item of existing) {
      const h = String(item?.host || '').trim().toLowerCase();
      const ts = Number(item?.ts) || 0;
      if (h && (now - ts) < RECAPTCHA_HOST_TTL_MS) byHost.set(h, ts);
    }
    byHost.set(cleanHost, now);
    const out = [...byHost.entries()].map(([h, ts]) => ({ host: h, ts }));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(out, null, 2), 'utf8');
    fs.renameSync(`${file}.tmp`, file);
  } catch (_) { /* best-effort cache save */ }
}

function hostKeyFromUrl(urlStr) {
  try {
    return new URL(String(urlStr || '')).hostname.toLowerCase();
  } catch (_) {
    return '';
  }
}

async function getCachedStripePublishableKey(requester, base, organizationId) {
  const key = `${base}|${organizationId}`;
  if (stripePublishableKeyCache.has(key)) return stripePublishableKeyCache.get(key);
  const resp = await requester.request('GET', `${base}/app/public/api/stripe/v3/organizations/${organizationId}/key`, {
    headers: { Accept: 'application/json' },
  });
  const body = parseJsonSafe(resp.body);
  if (resp.status >= 400 || !body?.publicKey) {
    throw new Error(`Stripe public key request failed (HTTP ${resp.status}): ${String(resp.body || '').slice(0, 300)}`);
  }
  stripePublishableKeyCache.set(key, body.publicKey);
  return body.publicKey;
}

function isRecaptchaChallenge(status, body) {
  if (status !== 400 && status !== 429) return false;
  const parsed = typeof body === 'string' ? parseJsonSafe(body) : body;
  if (parsed && (parsed.v2SiteKey || /recaptcha|not a robot/i.test(String(parsed.message || '')))) {
    return true;
  }
  return /v2SiteKey|recaptcha|not a robot/i.test(String(body || ''));
}

// 1. Ticket purchases over HTTP (API + Direct Stripe, with split CC browser handoff on reCAPTCHA block)
async function runHttpTicketPurchases({ session, fetchImpl, allowlist, base, eventSlug, payload, normalized, purchaseConcurrency, cardConcurrency = CREDIT_CARD_HTTP_CONCURRENCY, onDeferredCreditCards, signal, reportProgress, sessionDir }) {
  const startedAt = Date.now();
  const localApplied = [];
  const localSkipped = [];
  const localWarnings = [];
  let browserRetryTicketPurchases = null;
  let ccHandoffSec = null;
  let nonCardFallbackValidates = 0;

  const withMetrics = () => ({
    applied: localApplied,
    skipped: localSkipped,
    warnings: localWarnings,
    browserRetryTicketPurchases,
    metrics: {
      ticketsSec: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
      ccHandoffSec,
      nonCardFallbackValidates,
    },
  });

  if (normalized.ticketPurchases?.enabled === false) {
        localSkipped.push({ section: 'ticketPurchase', reason: 'disabled' });
        return withMetrics();
      }

      const resolvedTarget = resolvePostCreatePurchaseTarget(normalized, payload.ticketPages);
      if (resolvedTarget.warning && !resolvedTarget.targetConfig) {
        localSkipped.push({ section: 'ticketPurchase', reason: resolvedTarget.warning });
        localWarnings.push({ section: 'ticketPurchase', message: resolvedTarget.warning });
        return withMetrics();
      }

      const paymentSupport = resolveTicketPurchasePaymentSupport(resolvedTarget.pageConfig);
      const executionPlan = buildTicketPurchaseExecutionPlan(normalized.ticketPurchases);
      const supportedPlan = executionPlan.filter((m) => paymentSupport[m] !== false);
      const skippedMethods = executionPlan.filter((m) => paymentSupport[m] === false);
      if (skippedMethods.length > 0) {
        const counts = skippedMethods.reduce((acc, m) => { acc[m] = (acc[m] || 0) + 1; return acc; }, {});
        for (const [method, count] of Object.entries(counts)) {
          localWarnings.push({
            section: 'ticketPurchase',
            formName: resolvedTarget.formName,
            target: resolvedTarget.targetLabel,
            message: `Skipped ${count} ${method.replace('_', ' ')} purchase(s) because that payment method is not enabled on the selected ticket page.`,
          });
        }
      }

      if (supportedPlan.length > 0) {
        throwIfAborted(signal);
        const formName = resolvedTarget.formName || 'tix';
        const directPublicUrl = `${base}/app/public/bidapp/${eventSlug}/tickets/${encodeURIComponent(formName)}`;
        const donationFlags = assignDonationFlags(supportedPlan, normalized.ticketPurchases?.donationPurchaseCount);
        const requestedDonationAmt = Number(normalized.ticketPurchases?.donationAmount) || 0;
        const indexedPlan = supportedPlan.map((paymentMethod, purchaseIndex) => ({ paymentMethod, purchaseIndex }));
        const nonCardTasks = indexedPlan.filter((t) => t.paymentMethod !== 'credit_card');
        const cardTasks = indexedPlan.filter((t) => t.paymentMethod === 'credit_card');
        const hostKey = hostKeyFromUrl(base);

        let creditCardBlockedByRecaptcha = Boolean(hostKey && recaptchaGatedHosts.has(hostKey) && cardTasks.length > 0);
        let creditCardBlockReason = creditCardBlockedByRecaptcha
          ? `Cached reCAPTCHA gate for ${hostKey}; handing credit-card checkouts directly to browser.`
          : '';
        let earlyHandoffId = null;
        let earlyHandoffTriggered = false;
        const deferredCreditCards = [];
        let completedTicketCount = 0;
        let activeTicketTotal = creditCardBlockedByRecaptcha ? nonCardTasks.length : indexedPlan.length;
        let resolvedPublicUrlForHandoff = directPublicUrl;
        reportProgress?.('tickets', 0, activeTicketTotal);

        const buildRetrySummary = (items) => {
          if (!items.length) return null;
          return {
            count: items.length,
            donationCount: items.filter((d) => d.addDonation).length,
            donationAmount: requestedDonationAmt,
            formName,
            publicUrl: resolvedPublicUrlForHandoff || directPublicUrl,
            requiresInteractiveRecaptcha: creditCardBlockedByRecaptcha,
            reason: creditCardBlockReason || items[0].reason || 'Direct Stripe credit-card checkout requires browser handoff.',
            ordinals: items.map((d) => ({
              purchaseIndex: d.purchaseIndex,
              addDonation: d.addDonation,
            })),
            ...(earlyHandoffId ? { handoffId: earlyHandoffId } : {}),
          };
        };

        const triggerEarlyCreditCardHandoff = () => {
          if (earlyHandoffTriggered || cardTasks.length === 0) return;
          earlyHandoffTriggered = true;
          ccHandoffSec = Number(((Date.now() - startedAt) / 1000).toFixed(1));
          activeTicketTotal = nonCardTasks.length;
          reportProgress?.('tickets', completedTicketCount, activeTicketTotal);
          if (typeof onDeferredCreditCards !== 'function') return;
          const allCardItems = cardTasks.map((t) => ({
            purchaseIndex: t.purchaseIndex,
            addDonation: donationFlags[t.purchaseIndex] === true,
            reason: creditCardBlockReason,
          }));
          const retryInfo = buildRetrySummary(allCardItems);
          try {
            const id = onDeferredCreditCards(retryInfo);
            if (typeof id === 'string' && id) earlyHandoffId = id;
          } catch (_) { /* caller falls back to sequential handoff if early launch fails */ }
        };

        // If this host already required reCAPTCHA on an earlier run, launch the off-screen
        // browser checkout immediately at T=0 before even fetching the public ticket HTML.
        if (creditCardBlockedByRecaptcha) {
          triggerEarlyCreditCardHandoff();
        }

        // If there are no non-CC tickets to execute over HTTP and all CC tickets were
        // immediately handed off to the browser, skip scraping the ticket HTML altogether.
        if (creditCardBlockedByRecaptcha && nonCardTasks.length === 0) {
          for (const task of cardTasks) {
            const purchaseTarget = resolvePostCreatePurchaseTargetForOrdinal(resolvedTarget, task.purchaseIndex, { requirePaid: true });
            deferredCreditCards.push({
              purchaseIndex: task.purchaseIndex,
              addDonation: donationFlags[task.purchaseIndex] === true,
              targetLabel: purchaseTarget.targetLabel,
              reason: creditCardBlockReason,
            });
          }
          browserRetryTicketPurchases = buildRetrySummary(deferredCreditCards);
          return withMetrics();
        }

        const publicFetcher = buildSessionRequester({ fetchImpl, baseUrl: base, allowlist, allowSubdomains: true, defaultSignal: signal });
        let publicUrl = directPublicUrl;
        let publicResp = await publicFetcher.request('GET', directPublicUrl);
        if (publicResp.status >= 400) {
          const modifyResp = await session.request('GET', `${base}/admin/modify_tickets.php?form_name=${encodeURIComponent(formName)}`, { signal });
          const launchUrl = scrapeLaunchTicketUrl(modifyResp.body, base);
          if (launchUrl) {
            publicUrl = launchUrl;
            publicResp = await publicFetcher.request('GET', launchUrl);
          }
        }
        if (publicResp.status >= 400) {
          throw new Error(`Public ticket page returned HTTP ${publicResp.status} for ${formName}.`);
        }
        const snapshot = scrapePublicTicketFormSnapshot(publicResp.body, publicResp.url || publicUrl);
        resolvedPublicUrlForHandoff = snapshot.publicUrl || publicUrl;
        const hasAnyTarget = Object.values(snapshot.targets || {}).some((arr) => Array.isArray(arr) && arr.length > 0);
        if (!hasAnyTarget) {
          throw new Error(`Could not resolve ticket options from HTML for ${formName}.`);
        }
        const resolvedOrgId = snapshot.organizationId || String(payload.organizationId || '');
        const resolvedEventId = snapshot.eventId || String(payload.eventId || '');
        const hasHttpCreditCard = cardTasks.length > 0 && !creditCardBlockedByRecaptcha;
        if (hasHttpCreditCard && (!resolvedOrgId || !resolvedEventId)) {
          throw new Error(`Could not resolve Stripe ticket form metadata from HTML for ${formName}.`);
        }

        const validateUrl = `${base}/app/public/bidapp/${eventSlug}/tickets/${encodeURIComponent(formName)}/validate`;
        const storeUrl = `${base}/app/public/bidapp/${eventSlug}/tickets/${encodeURIComponent(formName)}`;
        let nonCardValidateRequired = false;

        const runSinglePurchase = async ({ paymentMethod, purchaseIndex }) => {
          throwIfAborted(signal);
          const purchaseTarget = resolvePostCreatePurchaseTargetForOrdinal(resolvedTarget, purchaseIndex, {
            requirePaid: paymentMethod === 'credit_card',
          });
          const addDonation = donationFlags[purchaseIndex] === true;
          if (paymentMethod === 'credit_card' && creditCardBlockedByRecaptcha) {
            return {
              deferredCreditCard: {
                purchaseIndex,
                addDonation,
                targetLabel: purchaseTarget.targetLabel,
                reason: creditCardBlockReason,
              },
            };
          }

          const donationWarning = (addDonation && !snapshot.hasDonationSection)
            ? 'Donation was requested, but no donation section was available on the public ticket page. Completed credit-card ticket purchase without donation via direct Stripe.'
            : null;
          try {
            const outcome = await withRetry(async () => {
              throwIfAborted(signal);
              // Use a per-purchase guest requester so public ticket checkouts never contend on the admin PHP/Laravel session lock.
              const guestRequester = buildSessionRequester({ fetchImpl, baseUrl: base, allowlist, defaultSignal: signal });
              const { purchaser, purchaseType, unitCount, expectedGuests, guestSeeds } = buildTicketPurchaseSeedData(
                normalized,
                purchaseTarget,
                purchaseIndex,
              );
              const snapshotTargets = snapshot.targets?.[purchaseType] || [];
              const snapshotTarget = snapshotTargets[purchaseTarget.targetIndex] || snapshotTargets[0] || null;
              if (!snapshotTarget) {
                throw new Error(`No ${purchaseType} ticket element found at index ${purchaseTarget.targetIndex}`);
              }
              const paymentMethodId = PAYMENT_METHOD_IDS[paymentMethod] || PAYMENT_METHOD_IDS.check;
              const donationOption = (addDonation && snapshot.hasDonationSection && requestedDonationAmt > 0 && snapshot.donations[0])
                ? { ...snapshot.donations[0], amount: requestedDonationAmt }
                : null;
              const donationApplied = Boolean(donationOption);
              const requestData = buildTicketPurchaseRequestData(snapshotTarget, purchaser, guestSeeds, paymentMethodId, unitCount, donationOption);

              // Skip /validate for non-CC purchases (cuts 50% of ticket HTTP calls); fall back
              // automatically if /store ever returns 400/422 without prior validation.
              const needsValidateFirst = paymentMethod === 'credit_card' || nonCardValidateRequired;
              if (needsValidateFirst) {
                const valResp = await guestRequester.request('POST', validateUrl, { json: requestData });
                if (valResp.status >= 400) {
                  throw new Error(`HTTP ticket purchase failed at validate (HTTP ${valResp.status}): ${String(valResp.body).slice(0, 400)}`);
                }
              }

              let paymentIntentId = false;
              let via = 'http-api';
              if (paymentMethod === 'credit_card') {
                via = 'http-direct-stripe';
                const intentResp = await guestRequester.request(
                  'POST',
                  `${base}/app/public/api/stripe/v3/organizations/${resolvedOrgId}/events/${resolvedEventId}/create-payment`,
                  {
                    json: {
                      amount: requestData.total,
                      offSession: false,
                      metadata: {
                        first_name: purchaser.firstName,
                        last_name: purchaser.lastName,
                        address: purchaser.address || '',
                        city: purchaser.city || '',
                        state: purchaser.state || '',
                        zip: purchaser.postalCode || '',
                        email: purchaser.email,
                        phone: purchaser.phone,
                      },
                      createCustomer: true,
                      setupFutureUsage: 'off_session',
                      captureMethod: 'manual',
                    },
                  },
                );
                const intentBody = parseJsonSafe(intentResp.body);
                if (intentResp.status >= 400 || !intentBody?.paymentIntentId || !intentBody?.clientSecretId) {
                  const err = new Error(`Direct Stripe payment intent failed (HTTP ${intentResp.status}): ${String(intentResp.body).slice(0, 400)}`);
                  if (isRecaptchaChallenge(intentResp.status, intentBody || intentResp.body)) {
                    err.recaptchaRequired = true;
                    err.nonRetryable = true;
                  } else if (intentResp.status === 429) {
                    err.nonRetryable = true;
                  }
                  throw err;
                }

                // Fetch Stripe key via public requester (never contending on admin PHP session)
                // and only after create-payment succeeds (never wasted when reCAPTCHA gates it).
                const publishableKey = await getCachedStripePublishableKey(guestRequester, base, resolvedOrgId);

                const pm = await postStripeApi(fetchImpl, 'https://api.stripe.com/v1/payment_methods', publishableKey, {
                  type: 'card',
                  'card[number]': '4242424242424242',
                  'card[exp_month]': '12',
                  'card[exp_year]': '2035',
                  'card[cvc]': '123',
                  'billing_details[name]': `${purchaser.firstName} ${purchaser.lastName}`.trim(),
                  'billing_details[email]': purchaser.email,
                  'billing_details[phone]': purchaser.phone,
                  'billing_details[address][line1]': purchaser.address,
                  'billing_details[address][city]': purchaser.city,
                  'billing_details[address][state]': purchaser.state,
                  'billing_details[address][postal_code]': purchaser.postalCode,
                  'billing_details[address][country]': 'US',
                });

                const confirmed = await postStripeApi(
                  fetchImpl,
                  `https://api.stripe.com/v1/payment_intents/${intentBody.paymentIntentId}/confirm`,
                  publishableKey,
                  {
                    client_secret: intentBody.clientSecretId,
                    payment_method: pm.id,
                    return_url: ticketPagePublicUrl(base, eventSlug, formName),
                  },
                );
                const status = String(confirmed?.status || '');
                if (!['requires_capture', 'succeeded', 'processing'].includes(status)) {
                  throw new Error(`Direct Stripe confirm returned unexpected status: ${status || 'unknown'}`);
                }
                paymentIntentId = intentBody.paymentIntentId;
              }

              let storeResp = await guestRequester.request('POST', storeUrl, {
                json: paymentIntentId ? { ...requestData, paymentIntentId } : requestData,
              });
              if (!needsValidateFirst && (storeResp.status === 400 || storeResp.status === 422)) {
                nonCardValidateRequired = true;
                nonCardFallbackValidates += 1;
                const valResp = await guestRequester.request('POST', validateUrl, { json: requestData });
                if (valResp.status >= 400) {
                  throw new Error(`HTTP ticket purchase failed at validate (HTTP ${valResp.status}): ${String(valResp.body).slice(0, 400)}`);
                }
                storeResp = await guestRequester.request('POST', storeUrl, { json: requestData });
              }
              if (storeResp.status >= 400) {
                throw new Error(`HTTP ticket purchase failed at store (HTTP ${storeResp.status}): ${String(storeResp.body).slice(0, 400)}`);
              }

              return {
                purchaser,
                guestCount: requestData.guests.length,
                via,
                donationApplied,
                warning: donationWarning,
              };
            }, {
              attempts: 3,
              shouldRetry: (err) => !err?.nonRetryable && !err?.cancelled && err?.name !== 'AbortError',
            });

            completedTicketCount += 1;
            reportProgress?.('tickets', completedTicketCount, activeTicketTotal);
            return {
              applied: {
                section: 'ticketPurchase',
                formName,
                target: purchaseTarget.targetLabel,
                paymentMethod,
                via: outcome.via,
                purchaserEmail: outcome.purchaser.email,
                guests: outcome.guestCount,
                donation: outcome.donationApplied ? normalized.ticketPurchases.donationAmount : 0,
              },
              warning: outcome.warning ? {
                section: 'ticketPurchase',
                formName,
                target: purchaseTarget.targetLabel,
                message: outcome.warning,
              } : null,
            };
          } catch (error) {
            if (error?.cancelled || error?.name === 'AbortError' || signal?.aborted) throw error;
            if (paymentMethod === 'credit_card' && error?.recaptchaRequired) {
              creditCardBlockedByRecaptcha = true;
              creditCardBlockReason = error.message;
              if (hostKey) persistRecaptchaHost(sessionDir, hostKey);
              triggerEarlyCreditCardHandoff();
              return {
                deferredCreditCard: {
                  purchaseIndex,
                  addDonation,
                  targetLabel: purchaseTarget.targetLabel,
                  reason: error.message,
                },
              };
            }
            completedTicketCount += 1;
            reportProgress?.('tickets', completedTicketCount, activeTicketTotal);
            return {
              warning: {
                section: 'ticketPurchase',
                formName,
                target: purchaseTarget.targetLabel,
                message: `Purchase ${purchaseIndex + 1} failed: ${error.message}`,
              },
              skipped: {
                section: 'ticketPurchase',
                formName,
                target: purchaseTarget.targetLabel,
                reason: `purchase ${purchaseIndex + 1} failed`,
              },
            };
          }
        };

        // Run all non-CC purchases plus a single CC probe first so a reCAPTCHA-gated
        // environment short-circuits without firing N wasted parallel create-payment calls.
        const results = new Array(indexedPlan.length);

        const firstBatch = (cardTasks.length > 0 && !creditCardBlockedByRecaptcha)
          ? [cardTasks[0], ...nonCardTasks]
          : nonCardTasks;
        const firstBatchResults = await mapWithConcurrency(firstBatch, purchaseConcurrency, runSinglePurchase);
        firstBatch.forEach((task, idx) => { results[task.purchaseIndex] = firstBatchResults[idx]; });

        if (cardTasks.length > 0 && creditCardBlockedByRecaptcha) {
          for (const task of cardTasks) {
            if (results[task.purchaseIndex]) continue;
            const purchaseTarget = resolvePostCreatePurchaseTargetForOrdinal(resolvedTarget, task.purchaseIndex, { requirePaid: true });
            results[task.purchaseIndex] = {
              deferredCreditCard: {
                purchaseIndex: task.purchaseIndex,
                addDonation: donationFlags[task.purchaseIndex] === true,
                targetLabel: purchaseTarget.targetLabel,
                reason: creditCardBlockReason,
              },
            };
          }
        } else if (cardTasks.length > 1) {
          const remainingCards = cardTasks.slice(1);
          const restResults = await mapWithConcurrency(remainingCards, Math.min(purchaseConcurrency, cardConcurrency), runSinglePurchase);
          remainingCards.forEach((task, idx) => { results[task.purchaseIndex] = restResults[idx]; });
        }

        for (const r of results) {
          if (r?.applied) localApplied.push(r.applied);
          if (r?.warning) localWarnings.push(r.warning);
          if (r?.skipped) localSkipped.push(r.skipped);
          if (r?.deferredCreditCard) deferredCreditCards.push(r.deferredCreditCard);
        }

        if (deferredCreditCards.length > 0) {
          browserRetryTicketPurchases = buildRetrySummary(deferredCreditCards);
        }
      }

      return withMetrics();
}

// 2. Auction bids (sequential per item, concurrent across distinct items)
async function runHttpAuctionActivity({ base, eventSlug, normalized, eligibleBidders, auctionItems, bidderPool, activityConcurrency, signal, reportProgress, precomputedPools }) {
      const localApplied = [];
      const localSkipped = [];
      const localWarnings = [];
      const biddingBidderIds = new Set();

      if (!normalized.auctionActivity?.enabled) {
        return { applied: localApplied, skipped: localSkipped, warnings: localWarnings, biddingBidderIds };
      }
      if (eligibleBidders.length === 0) {
        localSkipped.push({ section: 'auctionActivity', reason: 'no bidders available for impersonation' });
        return { applied: localApplied, skipped: localSkipped, warnings: localWarnings, biddingBidderIds };
      }
      if (auctionItems.length === 0) {
        localSkipped.push({ section: 'auctionActivity', reason: 'no eligible silent/live items were created' });
        return { applied: localApplied, skipped: localSkipped, warnings: localWarnings, biddingBidderIds };
      }

      const fastCount = Math.max(0, Number(normalized.auctionActivity.bidCount) || 0);
      const maxCount = Math.max(0, Number(normalized.auctionActivity.maxBidCount) || 0);
      const pools = precomputedPools || buildAuctionActivityPools(eligibleBidders, auctionItems, fastCount + maxCount);
      const activeBidders = pools.activeBidders.length ? pools.activeBidders : eligibleBidders;
      const hotItems = pools.hotItems.length ? pools.hotItems : auctionItems;

      const itemBidCounts = new Map();
      const itemBidderHistory = new Map();
      const lastBidderByItem = new Map();
      const itemState = new Map();
      const bucketsByItem = new Map();

      const scheduleBid = (type) => {
        const item = hotItems
          .map((it) => ({ item: it, count: itemBidCounts.get(String(it.id)) || 0 }))
          .sort((a, b) => a.count - b.count)[0]?.item;
        const bidder = chooseBidderForAuctionItem(activeBidders, item?.id, itemBidderHistory, lastBidderByItem);
        if (!item || !bidder) return;
        const key = String(item.id);
        const inc = Math.max(1, Number(item.bid_increment) || 1);
        const current = itemState.get(key) || Math.max(Number(item.starting_bid) || inc, inc);
        const amount = current;
        const maxAmount = type === 'max' ? amount + (inc * randomIntInclusive(2, 5)) : null;
        itemState.set(key, (maxAmount || amount) + inc);
        itemBidCounts.set(key, (itemBidCounts.get(key) || 0) + 1);
        if (!itemBidderHistory.has(key)) itemBidderHistory.set(key, new Set());
        itemBidderHistory.get(key).add(String(bidder.id));
        lastBidderByItem.set(key, String(bidder.id));
        if (!bucketsByItem.has(key)) bucketsByItem.set(key, []);
        bucketsByItem.get(key).push({ item, bidder, type, amount, maxAmount });
      };

      for (let i = 0; i < fastCount; i += 1) scheduleBid('fast');
      for (let i = 0; i < maxCount; i += 1) scheduleBid('max');

      const totalBidSteps = [...bucketsByItem.values()].reduce((sum, b) => sum + b.length, 0);
      let completedBidSteps = 0;
      if (totalBidSteps > 0) reportProgress?.('bids', 0, totalBidSteps);

      // Pre-authenticate all unique scheduled bidders in parallel so hot-item bid
      // chains don't stall waiting for login-as-bidder round trips mid-sequence.
      const scheduledBidderIds = [...new Set(
        [...bucketsByItem.values()].flat().map((step) => step.bidder.id),
      )];
      await mapWithConcurrency(scheduledBidderIds, activityConcurrency, (id) => {
        throwIfAborted(signal);
        return bidderPool.get(id).catch((err) => {
          if (err?.cancelled || err?.name === 'AbortError' || signal?.aborted) throw err;
          return undefined;
        });
      });

      const bucketResults = await mapWithConcurrency([...bucketsByItem.values()], activityConcurrency, async (bucket) => {
        const bucketApplied = [];
        const bucketWarnings = [];
        for (const step of bucket) {
          throwIfAborted(signal);
          try {
            const { requester, csrfToken, xsrfToken } = await bidderPool.get(step.bidder.id);
            const bidResp = await requester.request('POST', `${base}/app/public/bidapp/${eventSlug}/auction/bids/${step.item.id}`, {
              json: step.maxAmount
                ? { type: 'max_bid', amount: step.amount, max_amount: step.maxAmount }
                : { type: 'fast_bid', amount: step.amount },
              headers: bidappJsonHeaders(csrfToken, xsrfToken),
              signal,
            });
            const bidBody = parseJsonSafe(bidResp.body);
            if (bidResp.status >= 400 || bidBody?.type === 'danger' || bidBody?.type === 'error' || bidBody?.success === false) {
              throw new Error(String(bidBody?.message || bidResp.body || `HTTP ${bidResp.status}`).slice(0, 300));
            }
            biddingBidderIds.add(String(step.bidder.id));
            bucketApplied.push({
              section: 'auctionActivity',
              mode: step.type === 'max' ? 'maxBid' : 'bid',
              bidder: buildBidderDisplayName(step.bidder),
              item: step.item.item_name || `Item ${step.item.id}`,
              amount: step.amount,
              maxAmount: step.maxAmount,
            });
          } catch (error) {
            if (error?.cancelled || error?.name === 'AbortError' || signal?.aborted) throw error;
            bucketWarnings.push({
              section: 'auctionActivity',
              bidder: buildBidderDisplayName(step.bidder),
              item: step.item.item_name || `Item ${step.item.id}`,
              message: `Bid failed: ${error.message}`,
            });
            bidderPool.discard(step.bidder.id);
          } finally {
            completedBidSteps += 1;
            reportProgress?.('bids', completedBidSteps, totalBidSteps);
          }
        }
        return { bucketApplied, bucketWarnings };
      });

      for (const br of bucketResults) {
        localApplied.push(...br.bucketApplied);
        localWarnings.push(...br.bucketWarnings);
      }
      return { applied: localApplied, skipped: localSkipped, warnings: localWarnings, biddingBidderIds };
}

// 3. Donation activity (concurrent; reuses auction activeBidders to avoid duplicate login-as-bidder round trips)
async function runHttpDonationActivity({ base, eventSlug, normalized, eligibleBidders, preferredDonationBidders, donationItems, bidderPool, activityConcurrency, signal, reportProgress }) {
      const localApplied = [];
      const localSkipped = [];
      const localWarnings = [];
      const donatingBidderIds = new Set();

      if (!normalized.donationActivity?.enabled) {
        return { applied: localApplied, skipped: localSkipped, warnings: localWarnings, donatingBidderIds };
      }
      if (eligibleBidders.length === 0) {
        localSkipped.push({ section: 'donationActivity', reason: 'no bidders available for impersonation' });
        return { applied: localApplied, skipped: localSkipped, warnings: localWarnings, donatingBidderIds };
      }
      if (donationItems.length === 0) {
        localSkipped.push({ section: 'donationActivity', reason: 'no donation items were created' });
        return { applied: localApplied, skipped: localSkipped, warnings: localWarnings, donatingBidderIds };
      }

      const donorPool = (Array.isArray(preferredDonationBidders) && preferredDonationBidders.length > 0)
        ? preferredDonationBidders
        : eligibleBidders;
      const donationCount = Math.max(0, Number(normalized.donationActivity.donationCount) || 0);
      const donationTasks = Array.from({ length: donationCount }, (_, idx) => ({
        bidder: donorPool[idx % donorPool.length],
        item: donationItems[idx % donationItems.length],
        amount: randomIntInclusive(
          Math.max(1, Number(normalized.donationActivity.amountMin) || 1),
          Math.max(1, Number(normalized.donationActivity.amountMax) || 1),
        ),
        isAnonymous: Math.random() * 100 < (Number(normalized.donationActivity.anonymousRate) || 0),
      }));

      let completedDonations = 0;
      if (donationTasks.length > 0) reportProgress?.('donations', 0, donationTasks.length);

      // Pre-authenticate unique donating bidders in parallel (shares cached sessions with auction pool).
      const uniqueDonorIds = [...new Set(donationTasks.map((task) => task.bidder.id))];
      await mapWithConcurrency(uniqueDonorIds, activityConcurrency, (id) => {
        throwIfAborted(signal);
        return bidderPool.get(id).catch((err) => {
          if (err?.cancelled || err?.name === 'AbortError' || signal?.aborted) throw err;
          return undefined;
        });
      });

      const donResults = await mapWithConcurrency(donationTasks, activityConcurrency, async (task) => {
        throwIfAborted(signal);
        try {
          const { requester, csrfToken, xsrfToken } = await bidderPool.get(task.bidder.id);
          const r = await requester.request('POST', `${base}/app/public/bidapp/${eventSlug}/donate/${task.item.id}`, {
            json: {
              one_time_amount: task.amount,
              recurring_amount: 0,
              is_anonymous: task.isAnonymous,
              admin_fee_opt_out: false,
              hide_notes: true,
              notes: '',
            },
            headers: bidappJsonHeaders(csrfToken, xsrfToken),
            signal,
          });
          const donBody = parseJsonSafe(r.body);
          if (r.status >= 400 || donBody?.type === 'danger' || donBody?.type === 'error' || donBody?.success === false) {
            throw new Error(String(donBody?.message || r.body || `HTTP ${r.status}`).slice(0, 300));
          }
          donatingBidderIds.add(String(task.bidder.id));
          return {
            applied: {
              section: 'donationActivity',
              bidder: buildBidderDisplayName(task.bidder),
              item: task.item.item_name || `Donation ${task.item.id}`,
              amount: task.amount,
              anonymous: task.isAnonymous,
            },
          };
        } catch (error) {
          if (error?.cancelled || error?.name === 'AbortError' || signal?.aborted) throw error;
          bidderPool.discard(task.bidder.id);
          return {
            warning: {
              section: 'donationActivity',
              bidder: buildBidderDisplayName(task.bidder),
              item: task.item.item_name || `Donation ${task.item.id}`,
              message: `Donation failed: ${error.message}`,
            },
          };
        } finally {
          completedDonations += 1;
          reportProgress?.('donations', completedDonations, donationTasks.length);
        }
      });

      for (const dr of donResults) {
        if (dr?.applied) localApplied.push(dr.applied);
        if (dr?.warning) localWarnings.push(dr.warning);
      }
      return { applied: localApplied, skipped: localSkipped, warnings: localWarnings, donatingBidderIds };
}

// 4. Butler checkouts (pure HTTP; runs after auction & donation activity and scans only bidders who bid or donated)
async function runHttpButlerCheckouts({ entry, session, base, eventId, normalized, eligibleBidders, signal, reportProgress }, biddingBidderIds, donatingBidderIds) {
      const localApplied = [];
      const localSkipped = [];
      const localWarnings = [];

      if (!normalized.butlerCheckouts?.enabled) {
        return { applied: localApplied, skipped: localSkipped, warnings: localWarnings };
      }
      throwIfAborted(signal);

      const perTypeEntries = Object.entries(normalized.butlerCheckouts.perType || {}).filter(([, count]) => Number(count) > 0);
      if (eligibleBidders.length === 0) {
        localSkipped.push({ section: 'butlerCheckouts', reason: 'no seeded bidders to check out' });
        return { applied: localApplied, skipped: localSkipped, warnings: localWarnings };
      }
      if (!perTypeEntries.length) {
        localSkipped.push({ section: 'butlerCheckouts', reason: 'no checkout counts configured' });
        return { applied: localApplied, skipped: localSkipped, warnings: localWarnings };
      }

      const cachedTypes = entry?.customPaymentTypesByEvent?.get(String(eventId)) || null;
      const allTypesCached = Boolean(cachedTypes && perTypeEntries.every(([name]) => cachedTypes.has(String(name).toLowerCase())));
      const cachedCsrf = entry?.butlerCsrfByEvent?.get(String(eventId)) || '';

      const [asPage, butlerPage] = await Promise.all([
        allTypesCached ? Promise.resolve(null) : session.request('GET', `${base}/admin/auction_settings.php?expand=payments`, { signal }),
        cachedCsrf ? Promise.resolve(null) : session.request('GET', `${base}/butler/event-utilities.php`, { signal }),
      ]);
      const typeIds = allTypesCached ? cachedTypes : scrapeCustomPaymentTypeRows(asPage.body);
      const csrfToken = cachedCsrf || scrapeCsrfMeta(butlerPage.body);
      if (csrfToken && entry) {
        if (!entry.butlerCsrfByEvent) entry.butlerCsrfByEvent = new Map();
        entry.butlerCsrfByEvent.set(String(eventId), csrfToken);
      }
      if (!csrfToken) {
        localWarnings.push({ section: 'butlerCheckouts', message: 'setup failed: could not read Butler CSRF token' });
        localSkipped.push({ section: 'butlerCheckouts', reason: 'setup failed (see warnings)' });
        return { applied: localApplied, skipped: localSkipped, warnings: localWarnings };
      }

      const { plan, warnings: planWarnings } = buildButlerCheckoutPlan(normalized.butlerCheckouts.perType, typeIds, eligibleBidders.length);
      localWarnings.push(...planWarnings);
      if (!plan.length) {
        localSkipped.push({ section: 'butlerCheckouts', reason: 'no matching custom payment types on the event' });
        return { applied: localApplied, skipped: localSkipped, warnings: localWarnings };
      }

      const hasActiveSeededActivity = Boolean(
        (biddingBidderIds && biddingBidderIds.size > 0)
        || (donatingBidderIds && donatingBidderIds.size > 0),
      );
      const seenIds = new Set();
      const pushUnique = (list, target) => {
        for (const b of list) {
          const id = String(b.id);
          if (seenIds.has(id)) continue;
          seenIds.add(id);
          target.push(b);
        }
      };
      const queue = [];
      pushUnique(eligibleBidders.filter((b) => biddingBidderIds?.has(String(b.id))), queue);
      pushUnique(eligibleBidders.filter((b) => donatingBidderIds?.has(String(b.id))), queue);
      // On a brand-new event where bids/donations ran, only those active bidders can
      // have unpaid winning items — skip serially polling 60+ untouched bidders.
      if (!hasActiveSeededActivity) {
        pushUnique(eligibleBidders, queue);
      }

      let completedButler = 0;
      reportProgress?.('butler', 0, plan.length);

      // Probe candidates in parallel batches sized to remaining checkouts needed
      // so we don't over-probe when early bidders already have unpaid wins.
      const verifiedWinners = [];
      const refillWinners = async (needed) => {
        while (verifiedWinners.length < needed && queue.length > 0) {
          throwIfAborted(signal);
          const deficit = Math.max(1, needed - verifiedWinners.length);
          const batchSize = Math.min(queue.length, Math.min(BUTLER_PROBE_CONCURRENCY, deficit));
          const batch = queue.splice(0, batchSize);
          const probed = await mapWithConcurrency(batch, BUTLER_PROBE_CONCURRENCY, async (bidder) => {
            throwIfAborted(signal);
            try {
              const sumResp = await session.request('POST', `${base}/ajax/butler/event-utilities.php`, {
                form: { action: 'get-bidder-by-id', csrf: csrfToken, bidder_id: String(bidder.id) },
                headers: { 'X-Requested-With': 'XMLHttpRequest' },
                signal,
              });
              const sumBody = parseJsonSafe(sumResp.body);
              const winning = sumBody?.bidder?.winning || {};
              const hasWinning = ((winning.before_closing?.length || 0) + (winning.after_closing?.length || 0)) > 0;
              return (hasWinning && !sumBody?.bidder?.checkout_queue_exists) ? bidder : null;
            } catch (err) {
              if (err?.cancelled || err?.name === 'AbortError' || signal?.aborted) throw err;
              return null;
            }
          });
          for (const winner of probed) {
            if (winner) verifiedWinners.push(winner);
          }
        }
      };

      for (let planIdx = 0; planIdx < plan.length; planIdx += 1) {
        const planEntry = plan[planIdx];
        const remainingPlan = plan.length - planIdx;
        await refillWinners(remainingPlan);
        let done = false;
        while ((verifiedWinners.length > 0 || queue.length > 0) && !done) {
          if (verifiedWinners.length === 0) await refillWinners(remainingPlan);
          if (verifiedWinners.length === 0) break;
          const bidder = verifiedWinners.shift();
          throwIfAborted(signal);
          try {
            const pageResp = await session.request('POST', `${base}/butler/checkout.php`, {
              form: { csrf: csrfToken, 'bidder-id': String(bidder.id), loc: 'butler' },
              signal,
            });
            const scraped = scrapeButlerCheckoutHtml(pageResp.body);
            if (scraped.queued || !scraped.rows.length) continue;

            const postData = buildButlerCheckoutPostData({
              csrfToken,
              bidderId: bidder.id,
              scraped,
              customPaymentTypeId: planEntry.typeId,
            });
            const coResp = await session.request('POST', `${base}/ajax/butler/checkout.php`, {
              form: postData,
              headers: { 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-TOKEN': csrfToken },
              signal,
            });
            const coBody = parseJsonSafe(coResp.body);
            if (coResp.status < 400 && coBody?.success) {
              localApplied.push({
                section: 'butlerCheckouts',
                bidder: buildBidderDisplayName(bidder),
                paymentType: planEntry.typeName,
                total: postData.totalAmount,
              });
              done = true;
            } else {
              localWarnings.push({
                section: 'butlerCheckouts',
                bidder: buildBidderDisplayName(bidder),
                paymentType: planEntry.typeName,
                message: coBody?.message || `HTTP ${coResp.status}`,
              });
            }
          } catch (error) {
            if (error?.cancelled || error?.name === 'AbortError' || signal?.aborted) throw error;
            localWarnings.push({
              section: 'butlerCheckouts',
              bidder: buildBidderDisplayName(bidder),
              paymentType: planEntry.typeName,
              message: error.message,
            });
          }
        }
        completedButler += 1;
        reportProgress?.('butler', completedButler, plan.length);
        if (!done) {
          localWarnings.push({
            section: 'butlerCheckouts',
            paymentType: planEntry.typeName,
            message: 'no remaining bidders with unpaid winning bids',
          });
        }
      }

      return { applied: localApplied, skipped: localSkipped, warnings: localWarnings };
}

async function httpApplyPostCreateActivity(payload, {
  fetchImpl = fetch,
  allowlist,
  sessionPool,
  sessionDir,
  purchaseConcurrency = TICKET_PURCHASE_HTTP_CONCURRENCY,
  cardConcurrency = CREDIT_CARD_HTTP_CONCURRENCY,
  activityConcurrency = POST_CREATE_ACTIVITY_CONCURRENCY,
  onDeferredCreditCards,
  onProgress,
  signal,
} = {}) {
  const normalized = payload.postCreateActivity || {};
  if (normalized.enabled === false) {
    return {
      ok: true,
      eventId: String(payload.eventId),
      eventSlug: payload.eventSlug,
      postCreateActivity: { applied: [], skipped: [{ section: 'postCreateActivity', reason: 'disabled' }], warnings: [] },
    };
  }

  throwIfAborted(signal);
  const pcaStartedAt = Date.now();
  loadPersistedRecaptchaHosts(sessionDir);
  const base = String(payload.baseUrl).replace(/\/$/, '');
  const eventId = String(payload.eventId);
  const eventSlug = String(payload.eventSlug);

  const progressCounts = {
    tickets: { done: 0, total: 0 },
    bids: { done: 0, total: 0 },
    donations: { done: 0, total: 0 },
    butler: { done: 0, total: 0 },
  };
  const reportProgress = (bucket, done, total) => {
    if (typeof onProgress !== 'function') return;
    if (progressCounts[bucket]) {
      progressCounts[bucket] = { done: Math.max(0, done), total: Math.max(0, total) };
    }
    const parts = [];
    let sumDone = 0;
    let sumTotal = 0;
    const labels = [
      ['tickets', 'Tickets'],
      ['bids', 'Bids'],
      ['donations', 'Donations'],
      ['butler', 'Butler'],
    ];
    for (const [key, label] of labels) {
      const c = progressCounts[key];
      if (c.total > 0) {
        sumDone += Math.min(c.done, c.total);
        sumTotal += c.total;
        parts.push(`${label} ${Math.min(c.done, c.total)}/${c.total}`);
      }
    }
    const ratio = sumTotal > 0 ? Math.min(1, sumDone / sumTotal) : 0;
    try {
      onProgress({
        phase: 'activityHttp',
        ratio,
        label: parts.length ? parts.join(' · ') : 'Running post-create activity…',
        counts: { ...progressCounts },
      });
    } catch (_) { /* listener errors must not break activity */ }
  };

  return withAdminSession({
    fetchImpl, baseUrl: base, adminEmail: payload.adminEmail, adminPassword: payload.adminPassword,
    organizationId: payload.organizationId, allowlist, sessionPool, sessionDir,
  }, async (entry) => {
    throwIfAborted(signal);
    const session = entry.session;
    await ensureActiveEvent(entry, eventId);

    const eligibleBidders = (Array.isArray(payload.bidders) ? payload.bidders : []).filter((b) => Number(b?.id) > 0);
    const auctionItems = filterPostCreateAuctionItems(payload.items, normalized.auctionActivity);
    const donationItems = filterPostCreateDonationItems(payload.items);
    const totalPlannedBids = normalized.auctionActivity?.enabled
      ? Math.max(0, Number(normalized.auctionActivity.bidCount) || 0) + Math.max(0, Number(normalized.auctionActivity.maxBidCount) || 0)
      : 0;
    const precomputedPools = (normalized.auctionActivity?.enabled && eligibleBidders.length > 0 && auctionItems.length > 0)
      ? buildAuctionActivityPools(eligibleBidders, auctionItems, totalPlannedBids)
      : null;

    const ctx = {
      entry,
      session,
      fetchImpl,
      allowlist,
      base,
      eventId,
      eventSlug,
      payload,
      normalized,
      eligibleBidders,
      preferredDonationBidders: precomputedPools?.activeBidders || eligibleBidders,
      precomputedPools,
      auctionItems,
      donationItems,
      bidderPool: createHttpBidderSessionPool({ fetchImpl, adminSession: session, base, eventSlug, allowlist, signal }),
      purchaseConcurrency,
      cardConcurrency,
      activityConcurrency,
      onDeferredCreditCards,
      signal,
      reportProgress,
      sessionDir,
    };

    // Run tickets, bids, and donations concurrently; Butler starts once both bids
    // and donations finish so it has both biddingBidderIds and donatingBidderIds.
    const timed = async (fn) => {
      const t0 = Date.now();
      const out = await fn();
      return { out, sec: Number(((Date.now() - t0) / 1000).toFixed(1)) };
    };
    const [ticketOutcome, { auctionRes, donationRes, butlerRes, bidsSec, donationsSec, butlerSec }] = await Promise.all([
      runHttpTicketPurchases(ctx),
      Promise.all([
        timed(() => runHttpAuctionActivity(ctx)),
        timed(() => runHttpDonationActivity(ctx)),
      ]).then(async ([aTimed, dTimed]) => {
        const bTimed = await timed(() => runHttpButlerCheckouts(ctx, aTimed.out.biddingBidderIds, dTimed.out.donatingBidderIds));
        return {
          auctionRes: aTimed.out,
          donationRes: dTimed.out,
          butlerRes: bTimed.out,
          bidsSec: aTimed.sec,
          donationsSec: dTimed.sec,
          butlerSec: bTimed.sec,
        };
      }),
    ]);

    const timings = {
      totalSec: Number(((Date.now() - pcaStartedAt) / 1000).toFixed(1)),
      ticketsSec: ticketOutcome.metrics?.ticketsSec ?? 0,
      ccHandoffSec: ticketOutcome.metrics?.ccHandoffSec ?? null,
      nonCardFallbackValidates: ticketOutcome.metrics?.nonCardFallbackValidates ?? 0,
      bidsSec,
      donationsSec,
      butlerSec,
      bidderLogins: ctx.bidderPool.getLoginCount(),
    };

    const applied = [
      ...ticketOutcome.applied,
      ...auctionRes.applied,
      ...donationRes.applied,
      ...butlerRes.applied,
    ];
    const skipped = [
      ...ticketOutcome.skipped,
      ...auctionRes.skipped,
      ...donationRes.skipped,
      ...butlerRes.skipped,
    ];
    const warnings = [
      ...ticketOutcome.warnings,
      ...auctionRes.warnings,
      ...donationRes.warnings,
      ...butlerRes.warnings,
    ];

    if (!applied.length && !skipped.length && !ticketOutcome.browserRetryTicketPurchases) {
      skipped.push({ section: 'postCreateActivity', reason: 'no configured activity was applied' });
    }

    return {
      ok: true,
      eventId,
      eventSlug,
      postCreateActivity: {
        applied,
        skipped,
        warnings,
        timings,
        ...(ticketOutcome.browserRetryTicketPurchases
          ? { browserRetryTicketPurchases: ticketOutcome.browserRetryTicketPurchases }
          : {}),
      },
    };
  });
}

async function httpManageOrgEvent(operation, payload, { fetchImpl = fetch, allowlist, sessionPool, sessionDir } = {}) {
  if (operation !== 'archive-event' && operation !== 'delete-event') {
    throw new Error(`Unsupported org event operation: ${operation}`);
  }
  const base = String(payload.baseUrl || '').replace(/\/$/, '');
  const eventId = String(payload.eventId || '').trim();
  if (!eventId) throw new Error('Missing eventId.');
  return withAdminSession({
    fetchImpl,
    baseUrl: base,
    adminEmail: payload.adminEmail,
    adminPassword: payload.adminPassword,
    organizationId: payload.organizationId,
    allowlist,
    sessionPool,
    sessionDir,
  }, async (entry) => {
    const resp = await entry.session.request('POST', `${base}/ajax/admin/organization/events.php`, {
      form: {
        action: operation,
        eventId,
      },
      headers: {
        'X-Requested-With': 'XMLHttpRequest',
        Referer: `${base}/app/public/organizations/${payload.organizationId}/events`,
      },
    });
    if (isLoginOrOrgBounce(resp)) {
      const err = new Error(`Admin session expired during ${operation}.`);
      err.sessionExpired = true;
      throw err;
    }
    const json = parseJsonSafe(resp.body);
    if (resp.status >= 400 || json.success !== true) {
      const msg = json.message || json.error || `HTTP ${resp.status}`;
      throw new Error(`${operation === 'delete-event' ? 'Delete' : 'Archive'} event failed: ${msg}`);
    }
    return {
      ok: true,
      action: operation,
      eventId,
      message: json.message || (operation === 'delete-event' ? 'Event has been deleted' : 'Event has been archived'),
      canCreateEvents: json.canCreateEvents,
    };
  });
}

function httpArchiveEvent(payload, opts) {
  return httpManageOrgEvent('archive-event', payload, opts);
}

function httpDeleteEvent(payload, opts) {
  return httpManageOrgEvent('delete-event', payload, opts);
}

module.exports = {
  createJar,
  createSessionPool,
  assertAllowed,
  scrapeLoginForm,
  scrapeHiddenToken,
  scrapeFormValues,
  scrapePublicTicketFormSnapshot,
  scrapeCustomPaymentTypeRows,
  scrapeButlerCheckoutHtml,
  adminLogin,
  httpCreateEvent,
  httpArchiveEvent,
  httpDeleteEvent,
  httpApplyEventSetup,
  httpApplyAuctionSettings,
  httpApplyTicketPages,
  httpApplyPostItemConfig,
  httpApplyPostCreateActivity,
  requestLoginAsBidderToken,
  stripePublishableKeyCache,
  recaptchaGatedHosts,
};
