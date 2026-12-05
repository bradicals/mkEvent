// src/main/admin-http.cjs
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  buildTicketPageItemAttachmentPlans,
  buildTicketPagePlans,
  resolveSelectionSelectable,
  buildTicketPurchaseSeedData,
  buildTicketPurchaseRequestData,
  buildTicketPurchaseExecutionPlan,
  buildButlerCheckoutPlan,
  buildButlerCheckoutPostData,
  buildAuctionActivityPools,
  chooseBidderForAuctionItem,
  filterPostCreateAuctionItems,
  filterPostCreateDonationItems,
  resolvePostCreatePurchaseTarget,
  resolvePostCreatePurchaseTargetForOrdinal,
  resolveTicketPurchasePaymentSupport,
  assignDonationFlags,
  withRetry,
} = require('../../browser-fallback.cjs');

// ponytail: per-request ceiling so a stalled admin fetch can't hang event creation
// indefinitely; raise if a real admin call legitimately runs longer.
const ADMIN_REQUEST_TIMEOUT_MS = 30000;
const SESSION_TTL_MS = 15 * 60 * 1000;
const QUANTITY_TIER_CONCURRENCY = 4;
const TICKET_RECORD_CONCURRENCY = 4;
const TICKET_PURCHASE_HTTP_CONCURRENCY = 6;
const POST_CREATE_ACTIVITY_CONCURRENCY = 4;
const PAYMENT_METHOD_IDS = Object.freeze({ credit_card: 1, check: 2, cash: 5, invoice: 8 });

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
  // Never wipe an existing payment processor if <select name="pay_method_id"> omitted or left it blank.
  if (!form.pay_method_id || form.pay_method_id === '0') {
    const orgPayMethodMatch = String(pageResp.body || '').match(/id=["']org-pay_method_id["'][^>]*value=["'](\d+)["']/i);
    if (orgPayMethodMatch && Number(orgPayMethodMatch[1]) > 0) {
      form.pay_method_id = orgPayMethodMatch[1];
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

  const containers = raw.match(/<article\b[^>]*\bticket-container\b[^>]*>[\s\S]*?<\/article>/gi) || [];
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
  for (const m of String(html || '').matchAll(/<[^>]*\bcustom-payment-type-row\b[^>]*>[\s\S]*?<\/(?:div|tr|li)>/gi)) {
    const block = m[0];
    const openTag = block.match(/^<[^>]+>/)?.[0] || '';
    const ds = extractDataset(openTag);
    const inputTag = block.match(/<input\b[^>]*name=["']custom-payment-type["'][^>]*>/i)?.[0] || '';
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
      taxAmount: parseFloat(ds.taxAmount || 0),
      typeId: parseInt(ds.typeId || 0, 10),
      fmv: ds.fmv || 0,
      quantityCount: ds.quantityCount || 0,
      quantityPurchased: ds.quantityPurchased || 0,
      subTotal: parseFloat(ds.subTotal || 0),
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

function buildBidderDisplayName(bidder) {
  const first = String(bidder?.first_name || bidder?.firstName || '').trim();
  const last = String(bidder?.last_name || bidder?.lastName || '').trim();
  return [first, last].filter(Boolean).join(' ') || `Bidder ${bidder?.bidder_number || bidder?.id || ''}`.trim();
}

function randomIntInclusive(min, max) {
  const low = Math.min(min, max);
  const high = Math.max(min, max);
  return Math.floor(Math.random() * (high - low + 1)) + low;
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
    const csrf = scrapeCsrfMeta(resp.body)
      || (adminSession.jar?.get('XSRF-TOKEN') ? decodeURIComponent(adminSession.jar.get('XSRF-TOKEN')) : '');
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
    const postOnce = (token) => adminSession.request('POST', url, {
      json: {},
      headers: {
        'X-Requested-With': 'XMLHttpRequest',
        Accept: 'application/json',
        ...(token ? { 'X-CSRF-TOKEN': token } : {}),
      },
    });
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

  const mode = adminSession.loginAsBidderMode || null;
  if (mode === 'legacy') {
    const res = await tryLegacy();
    if (!res.unsupported) {
      if (res.error) throw res.error;
      return res;
    }
    adminSession.loginAsBidderMode = null;
    const fallback = await tryLaravel();
    if (fallback.error) throw fallback.error;
    if (fallback.unsupported) {
      throw new Error(`Failed to get login-as-bidder token for bidder ${bidderId}: legacy HTTP ${res.status}, Laravel HTTP ${fallback.status}`);
    }
    return fallback;
  }

  const primary = await tryLaravel();
  if (!primary.unsupported) {
    if (primary.error) throw primary.error;
    return primary;
  }
  const fallback = await tryLegacy();
  if (fallback.error) throw fallback.error;
  if (fallback.unsupported) {
    throw new Error(`Failed to get login-as-bidder token for bidder ${bidderId}: Laravel HTTP ${primary.status}, legacy HTTP ${fallback.status}`);
  }
  return fallback;
}

function createHttpBidderSessionPool({ fetchImpl, adminSession, base, eventSlug, allowlist }) {
  const cache = new Map();

  const authenticate = async (bidderId) => {
    const tokenData = await requestLoginAsBidderToken(adminSession, base, eventSlug, bidderId);

    const bidderRequester = buildSessionRequester({ fetchImpl, baseUrl: base, allowlist });
    const loginResp = await bidderRequester.request('POST', `${base}/app/public/bidapp/${eventSlug}/login-as-bidder`, {
      form: { bidder_id: String(bidderId), token: String(tokenData.token) },
    });

    let csrfToken = scrapeCsrfMeta(loginResp.body);
    let xsrfToken = bidderRequester.jar.get('XSRF-TOKEN') ? decodeURIComponent(bidderRequester.jar.get('XSRF-TOKEN')) : '';
    if (!csrfToken && !xsrfToken) {
      const auctionHtml = await bidderRequester.request('GET', `${base}/app/public/bidapp/${eventSlug}/auction`);
      csrfToken = scrapeCsrfMeta(auctionHtml.body);
      const afterXsrf = bidderRequester.jar.get('XSRF-TOKEN');
      if (!csrfToken && afterXsrf) xsrfToken = decodeURIComponent(afterXsrf);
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

async function getCachedStripePublishableKey(session, base, organizationId) {
  const key = `${base}|${organizationId}`;
  if (stripePublishableKeyCache.has(key)) return stripePublishableKeyCache.get(key);
  const resp = await session.request('GET', `${base}/app/public/api/stripe/v3/organizations/${organizationId}/key`, {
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

async function httpApplyPostCreateActivity(payload, {
  fetchImpl = fetch,
  allowlist,
  sessionPool,
  sessionDir,
  purchaseConcurrency = TICKET_PURCHASE_HTTP_CONCURRENCY,
  activityConcurrency = POST_CREATE_ACTIVITY_CONCURRENCY,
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

  const base = String(payload.baseUrl).replace(/\/$/, '');
  const eventId = String(payload.eventId);
  const eventSlug = String(payload.eventSlug);

  return withAdminSession({
    fetchImpl, baseUrl: base, adminEmail: payload.adminEmail, adminPassword: payload.adminPassword,
    organizationId: payload.organizationId, allowlist, sessionPool, sessionDir,
  }, async (entry) => {
    const session = entry.session;
    await ensureActiveEvent(entry, eventId);

    const eligibleBidders = (Array.isArray(payload.bidders) ? payload.bidders : []).filter((b) => Number(b?.id) > 0);
    const auctionItems = filterPostCreateAuctionItems(payload.items, normalized.auctionActivity);
    const donationItems = filterPostCreateDonationItems(payload.items);
    const bidderPool = createHttpBidderSessionPool({ fetchImpl, adminSession: session, base, eventSlug, allowlist });

    // 1. Ticket purchases over HTTP (API + Direct Stripe, with split CC browser handoff on reCAPTCHA block)
    const runTicketPurchases = async () => {
      const localApplied = [];
      const localSkipped = [];
      const localWarnings = [];
      let browserRetryTicketPurchases = null;

      if (normalized.ticketPurchases?.enabled === false) {
        localSkipped.push({ section: 'ticketPurchase', reason: 'disabled' });
        return { applied: localApplied, skipped: localSkipped, warnings: localWarnings, browserRetryTicketPurchases };
      }

      const resolvedTarget = resolvePostCreatePurchaseTarget(normalized, payload.ticketPages);
      if (resolvedTarget.warning && !resolvedTarget.targetConfig) {
        localSkipped.push({ section: 'ticketPurchase', reason: resolvedTarget.warning });
        localWarnings.push({ section: 'ticketPurchase', message: resolvedTarget.warning });
        return { applied: localApplied, skipped: localSkipped, warnings: localWarnings, browserRetryTicketPurchases };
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
        const formName = resolvedTarget.formName || 'tix';
        const directPublicUrl = `${base}/app/public/bidapp/${eventSlug}/tickets/${encodeURIComponent(formName)}`;
        const publicFetcher = buildSessionRequester({ fetchImpl, baseUrl: base, allowlist });
        let publicUrl = directPublicUrl;
        let publicResp = await publicFetcher.request('GET', directPublicUrl);
        if (publicResp.status >= 400) {
          const modifyResp = await session.request('GET', `${base}/admin/modify_tickets.php?form_name=${encodeURIComponent(formName)}`);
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
        const hasAnyTarget = Object.values(snapshot.targets || {}).some((arr) => Array.isArray(arr) && arr.length > 0);
        if (!hasAnyTarget) {
          throw new Error(`Could not resolve ticket options from HTML for ${formName}.`);
        }
        const resolvedOrgId = snapshot.organizationId || String(payload.organizationId || '');
        const resolvedEventId = snapshot.eventId || String(payload.eventId || '');
        const donationFlags = assignDonationFlags(supportedPlan, normalized.ticketPurchases?.donationPurchaseCount);
        const hasCreditCard = supportedPlan.includes('credit_card');
        if (hasCreditCard && (!resolvedOrgId || !resolvedEventId)) {
          throw new Error(`Could not resolve Stripe ticket form metadata from HTML for ${formName}.`);
        }
        const publishableKey = hasCreditCard
          ? await getCachedStripePublishableKey(session, base, resolvedOrgId)
          : null;

        const validateUrl = `${base}/app/public/bidapp/${eventSlug}/tickets/${encodeURIComponent(formName)}/validate`;
        const storeUrl = `${base}/app/public/bidapp/${eventSlug}/tickets/${encodeURIComponent(formName)}`;
        const requestedDonationAmt = Number(normalized.ticketPurchases?.donationAmount) || 0;

        let creditCardBlockedByRecaptcha = false;
        let creditCardBlockReason = '';
        const deferredCreditCards = [];

        const results = await mapWithConcurrency(supportedPlan, purchaseConcurrency, async (paymentMethod, purchaseIndex) => {
          const purchaseTarget = resolvePostCreatePurchaseTargetForOrdinal(resolvedTarget, purchaseIndex);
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
              // Use a per-purchase guest requester so public ticket checkouts never contend on the admin PHP/Laravel session lock.
              const guestRequester = buildSessionRequester({ fetchImpl, baseUrl: base, allowlist });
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

              const valResp = await guestRequester.request('POST', validateUrl, { json: requestData });
              if (valResp.status >= 400) {
                throw new Error(`HTTP ticket purchase failed at validate (HTTP ${valResp.status}): ${String(valResp.body).slice(0, 400)}`);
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

              const storeResp = await guestRequester.request('POST', storeUrl, {
                json: paymentIntentId ? { ...requestData, paymentIntentId } : requestData,
              });
              if (storeResp.status >= 400) {
                throw new Error(`HTTP ticket purchase failed at store (HTTP ${storeResp.status}): ${String(storeResp.body).slice(0, 400)}`);
              }

              return {
                purchaser,
                guestCount: requestData.guests.length ?? expectedGuests,
                via,
                donationApplied,
                warning: donationWarning,
              };
            }, {
              attempts: 3,
              shouldRetry: (err) => !err?.nonRetryable,
            });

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
            if (paymentMethod === 'credit_card' && error?.recaptchaRequired) {
              creditCardBlockedByRecaptcha = true;
              creditCardBlockReason = error.message;
              return {
                deferredCreditCard: {
                  purchaseIndex,
                  addDonation,
                  targetLabel: purchaseTarget.targetLabel,
                  reason: error.message,
                },
              };
            }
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
        });

        for (const r of results) {
          if (r?.applied) localApplied.push(r.applied);
          if (r?.warning) localWarnings.push(r.warning);
          if (r?.skipped) localSkipped.push(r.skipped);
          if (r?.deferredCreditCard) deferredCreditCards.push(r.deferredCreditCard);
        }

        if (deferredCreditCards.length > 0) {
          browserRetryTicketPurchases = {
            count: deferredCreditCards.length,
            donationCount: deferredCreditCards.filter((d) => d.addDonation).length,
            donationAmount: requestedDonationAmt,
            formName,
            publicUrl: snapshot.publicUrl || publicUrl,
            requiresInteractiveRecaptcha: creditCardBlockedByRecaptcha,
            reason: creditCardBlockReason || deferredCreditCards[0].reason || 'Direct Stripe credit-card checkout requires browser handoff.',
            ordinals: deferredCreditCards.map((d) => ({
              purchaseIndex: d.purchaseIndex,
              addDonation: d.addDonation,
            })),
          };
        }
      }

      return { applied: localApplied, skipped: localSkipped, warnings: localWarnings, browserRetryTicketPurchases };
    };

    // 2. Auction bids (sequential per item, concurrent across distinct items)
    const runAuctionActivity = async () => {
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
      const pools = buildAuctionActivityPools(eligibleBidders, auctionItems, fastCount + maxCount);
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

      const bucketResults = await mapWithConcurrency([...bucketsByItem.values()], activityConcurrency, async (bucket) => {
        const bucketApplied = [];
        const bucketWarnings = [];
        for (const step of bucket) {
          try {
            const { requester, csrfToken, xsrfToken } = await bidderPool.get(step.bidder.id);
            const bidResp = await requester.request('POST', `${base}/app/public/bidapp/${eventSlug}/auction/bids/${step.item.id}`, {
              json: step.maxAmount
                ? { type: 'max_bid', amount: step.amount, max_amount: step.maxAmount }
                : { type: 'fast_bid', amount: step.amount },
              headers: bidappJsonHeaders(csrfToken, xsrfToken),
            });
            if (bidResp.status >= 400) {
              throw new Error(String(bidResp.body || `HTTP ${bidResp.status}`).slice(0, 300));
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
            bucketWarnings.push({
              section: 'auctionActivity',
              bidder: buildBidderDisplayName(step.bidder),
              item: step.item.item_name || `Item ${step.item.id}`,
              message: `Bid failed: ${error.message}`,
            });
            bidderPool.discard(step.bidder.id);
          }
        }
        return { bucketApplied, bucketWarnings };
      });

      for (const br of bucketResults) {
        localApplied.push(...br.bucketApplied);
        localWarnings.push(...br.bucketWarnings);
      }
      return { applied: localApplied, skipped: localSkipped, warnings: localWarnings, biddingBidderIds };
    };

    // 3. Donation activity (concurrent)
    const runDonationActivity = async () => {
      const localApplied = [];
      const localSkipped = [];
      const localWarnings = [];

      if (!normalized.donationActivity?.enabled) {
        return { applied: localApplied, skipped: localSkipped, warnings: localWarnings };
      }
      if (eligibleBidders.length === 0) {
        localSkipped.push({ section: 'donationActivity', reason: 'no bidders available for impersonation' });
        return { applied: localApplied, skipped: localSkipped, warnings: localWarnings };
      }
      if (donationItems.length === 0) {
        localSkipped.push({ section: 'donationActivity', reason: 'no donation items were created' });
        return { applied: localApplied, skipped: localSkipped, warnings: localWarnings };
      }

      const donationCount = Math.max(0, Number(normalized.donationActivity.donationCount) || 0);
      const donationTasks = Array.from({ length: donationCount }, (_, idx) => ({
        bidder: eligibleBidders[idx % eligibleBidders.length],
        item: donationItems[idx % donationItems.length],
        amount: randomIntInclusive(
          Math.max(1, Number(normalized.donationActivity.amountMin) || 1),
          Math.max(1, Number(normalized.donationActivity.amountMax) || 1),
        ),
        isAnonymous: Math.random() * 100 < (Number(normalized.donationActivity.anonymousRate) || 0),
      }));

      const donResults = await mapWithConcurrency(donationTasks, activityConcurrency, async (task) => {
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
          });
          if (r.status >= 400) {
            throw new Error(String(r.body || `HTTP ${r.status}`).slice(0, 300));
          }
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
          bidderPool.discard(task.bidder.id);
          return {
            warning: {
              section: 'donationActivity',
              bidder: buildBidderDisplayName(task.bidder),
              item: task.item.item_name || `Donation ${task.item.id}`,
              message: `Donation failed: ${error.message}`,
            },
          };
        }
      });

      for (const dr of donResults) {
        if (dr?.applied) localApplied.push(dr.applied);
        if (dr?.warning) localWarnings.push(dr.warning);
      }
      return { applied: localApplied, skipped: localSkipped, warnings: localWarnings };
    };

    // 4. Butler checkouts (pure HTTP; runs after auctionActivity and prioritizes bidders who actually bid)
    const runButlerCheckouts = async (biddingBidderIds) => {
      const localApplied = [];
      const localSkipped = [];
      const localWarnings = [];

      if (!normalized.butlerCheckouts?.enabled) {
        return { applied: localApplied, skipped: localSkipped, warnings: localWarnings };
      }

      const perTypeEntries = Object.entries(normalized.butlerCheckouts.perType || {}).filter(([, count]) => Number(count) > 0);
      if (eligibleBidders.length === 0) {
        localSkipped.push({ section: 'butlerCheckouts', reason: 'no seeded bidders to check out' });
        return { applied: localApplied, skipped: localSkipped, warnings: localWarnings };
      }
      if (!perTypeEntries.length) {
        localSkipped.push({ section: 'butlerCheckouts', reason: 'no checkout counts configured' });
        return { applied: localApplied, skipped: localSkipped, warnings: localWarnings };
      }

      const [asPage, butlerPage] = await Promise.all([
        session.request('GET', `${base}/admin/auction_settings.php?expand=payments`),
        session.request('GET', `${base}/butler/event-utilities.php`),
      ]);
      const typeIds = scrapeCustomPaymentTypeRows(asPage.body);
      const csrfToken = scrapeCsrfMeta(butlerPage.body);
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

      const winnersFirst = [
        ...eligibleBidders.filter((b) => biddingBidderIds?.has(String(b.id))),
        ...eligibleBidders.filter((b) => !biddingBidderIds?.has(String(b.id))),
      ];
      const queue = [...winnersFirst];
      for (const planEntry of plan) {
        let done = false;
        while (queue.length && !done) {
          const bidder = queue.shift();
          try {
            const sumResp = await session.request('POST', `${base}/ajax/butler/event-utilities.php`, {
              form: { action: 'get-bidder-by-id', csrf: csrfToken, bidder_id: String(bidder.id) },
              headers: { 'X-Requested-With': 'XMLHttpRequest' },
            });
            const sumBody = parseJsonSafe(sumResp.body);
            const winning = sumBody?.bidder?.winning || {};
            const hasWinning = ((winning.before_closing?.length || 0) + (winning.after_closing?.length || 0)) > 0;
            if (!hasWinning || sumBody?.bidder?.checkout_queue_exists) continue;

            const pageResp = await session.request('POST', `${base}/butler/checkout.php`, {
              form: { csrf: csrfToken, 'bidder-id': String(bidder.id), loc: 'butler' },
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
            localWarnings.push({
              section: 'butlerCheckouts',
              bidder: buildBidderDisplayName(bidder),
              paymentType: planEntry.typeName,
              message: error.message,
            });
          }
        }
        if (!done) {
          localWarnings.push({
            section: 'butlerCheckouts',
            paymentType: planEntry.typeName,
            message: 'no remaining bidders with unpaid winning bids',
          });
        }
      }

      return { applied: localApplied, skipped: localSkipped, warnings: localWarnings };
    };

    // Run independent sections concurrently; butlerCheckouts starts as soon as auctionActivity finishes.
    const [ticketOutcome, auctionAndButlerOutcome, donationOutcome] = await Promise.all([
      runTicketPurchases(),
      runAuctionActivity().then(async (auctionRes) => {
        const butlerRes = await runButlerCheckouts(auctionRes.biddingBidderIds);
        return { auctionRes, butlerRes };
      }),
      runDonationActivity(),
    ]);

    const applied = [
      ...ticketOutcome.applied,
      ...auctionAndButlerOutcome.auctionRes.applied,
      ...donationOutcome.applied,
      ...auctionAndButlerOutcome.butlerRes.applied,
    ];
    const skipped = [
      ...ticketOutcome.skipped,
      ...auctionAndButlerOutcome.auctionRes.skipped,
      ...donationOutcome.skipped,
      ...auctionAndButlerOutcome.butlerRes.skipped,
    ];
    const warnings = [
      ...ticketOutcome.warnings,
      ...auctionAndButlerOutcome.auctionRes.warnings,
      ...donationOutcome.warnings,
      ...auctionAndButlerOutcome.butlerRes.warnings,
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
        ...(ticketOutcome.browserRetryTicketPurchases
          ? { browserRetryTicketPurchases: ticketOutcome.browserRetryTicketPurchases }
          : {}),
      },
    };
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
  scrapePublicTicketFormSnapshot,
  scrapeLaunchTicketUrl,
  scrapeCustomPaymentTypeRows,
  scrapeButlerCheckoutHtml,
  adminLogin,
  httpCreateEvent,
  httpApplyAuctionSettings,
  httpApplyTicketPages,
  httpApplyPostItemConfig,
  httpApplyPostCreateActivity,
  isRecaptchaChallenge,
  requestLoginAsBidderToken,
  stripePublishableKeyCache,
  scrapeCsrfMeta,
  scrapeTicketFormId,
  toDateOnly,
  digitsOnly,
  parseEventResult,
  QUANTITY_TIER_CONCURRENCY,
  TICKET_RECORD_CONCURRENCY,
};
