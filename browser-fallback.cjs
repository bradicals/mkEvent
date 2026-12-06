#!/usr/bin/env node

/**
 * Browser-based event creation fallback for mkEvent.
 *
 * When the V4 REST API's POST /organizations/{org}/events route is unavailable
 * ("Unrecognized endpoint"), this script drives a headless Chromium through the
 * admin UI to create the event via the internal AJAX endpoint.
 *
 * Flow (mirrors clickbid-tests/tests/setup/event-setup.spec.ts Phase 0):
 *   1. Login at /admin/login.php
 *   2. Handle "Select Organization" page if it appears (super-user search path)
 *   3. Navigate to /butler/event-utilities.php to grab a CSRF token
 *   4. POST to /ajax/admin/organization/events.php with all event data
 *   5. Parse JSON response → return { ok, eventId, eventSlug, adminUrl, publicUrl }
 */

const { fakerEN_US } = require('@faker-js/faker');

// ponytail: MKEVENT_HEADED=1 shows the browser so a human can type a 2FA code.
// Session cookies are saved per host so only the first login of a run prompts.
const HEADED = Boolean(process.env.MKEVENT_HEADED);
const LOG_DIR = process.env.MKEVENT_LOG_DIR || require('path').join(require('os').tmpdir(), 'mkEvent-logs');
const sessionFileFor = (baseUrl) => require('path').join(LOG_DIR, `admin-session-${new URL(baseUrl).hostname}.json`);
const API_TICKET_PURCHASE_CONCURRENCY = 4;
// Browser/Stripe checkout purchases (credit card, and donation-bearing purchases
// routed there) run in parallel up to this limit. Raised from 2 to 4 to cut
// post-create time; override with MKEVENT_CC_PURCHASE_CONCURRENCY if stage/Stripe
// rate-limits show up (lower it) or the host can handle more (raise it).
const CREDIT_CARD_TICKET_PURCHASE_CONCURRENCY = Math.max(
  1,
  Number(process.env.MKEVENT_CC_PURCHASE_CONCURRENCY) || 4,
);
// How long to wait for the public checkout's "Add" control to render before
// giving up on a browser ticket purchase. ponytail: short, non-retryable — when
// the ticket-page JS doesn't render (e.g. the bidapp asset bundles 403 from the
// CDN, or markup shifts), the button never appears, so a long actionability wait
// would just hang ~30s per attempt. Fail fast with a clear cause instead.
const TICKET_ADD_BUTTON_TIMEOUT_MS = 12000;

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data || '{}'));
    process.stdin.on('error', reject);
  });
}

function resolvePlaywrightCandidate(candidate) {
  if (!candidate) return null;
  const mod = require(candidate);
  if (mod.chromium || mod.firefox || mod.webkit) return mod;
  if (mod.playwright && (mod.playwright.chromium || mod.playwright.firefox || mod.playwright.webkit)) {
    return mod.playwright;
  }
  return null;
}

function requirePlaywright() {
  const explicit = process.env.MKEVENT_PLAYWRIGHT_MODULE;
  const candidates = [
    explicit,
    'playwright',
    '@playwright/test',
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      const mod = resolvePlaywrightCandidate(candidate);
      if (mod) return mod;
    } catch (_) {
      // try next
    }
  }

  throw new Error(
    'Playwright is not installed for mkEvent browser fallback. Install playwright in ~/mkEvent (for example: npm install playwright && npx playwright install chromium) or set MKEVENT_PLAYWRIGHT_MODULE to a resolvable module path.'
  );
}

function toDateOnly(dateStr) {
  return String(dateStr || '').trim().split(/[ T]/)[0] || '';
}

/**
 * Handle the "Select Organization" page that appears for multi-org/super users.
 *
 * Mirrors SelectOrganizationPage POM from clickbid-tests:
 *   - Super user path: fill #search-organization, click result li[data-id], click "Go To Organization"
 *   - Non-super path: select#organization-id dropdown
 *
 * Returns true if org selection was performed, false if not needed.
 */
async function maybeSelectOrganization(page, organizationId) {
  // Wait for post-login navigation to settle
  await page.waitForURL(
    /.*\/(select-organization|organizations|events|welcome)/,
    { timeout: 30000 },
  );

  // If we didn't land on select-organization, nothing to do
  if (!page.url().includes('select-organization.php')) {
    return false;
  }

  // Try the super-user search path first (mirrors the POM's isSuperUser=true)
  // The POM just fills + waits — no count() guard that could race with DOM load.
  const searchInput = page.locator('#search-organization');
  try {
    await searchInput.waitFor({ state: 'visible', timeout: 5000 });
    // Super-user search path
    await searchInput.fill(String(organizationId));
    const resultItem = page
      .locator('.search-results-list-org')
      .locator(`li[data-id="${organizationId}"]`);
    await resultItem.waitFor({ state: 'visible', timeout: 10000 });
    await resultItem.click();
  } catch (_) {
    // Search input not found or no results — fall through to dropdown
    await page.locator('select#organization-id').selectOption({ value: String(organizationId) });
  }

  await page.getByRole('button', { name: 'Go To Organization' }).click();
  await page.waitForLoadState('domcontentloaded');
  return true;
}


async function switchToEvent(page, baseUrl, eventId) {
  process.stderr.write(`[fallback] Switching session to new event ${eventId}...\n`);
  await page.goto(`${baseUrl}/admin/event.php`, { waitUntil: 'domcontentloaded' });
  const navPromise = page.waitForURL(/welcome\.php/, { timeout: 10000, waitUntil: 'domcontentloaded' });
  await page.evaluate((targetEventId) => {
    const form = document.createElement('form');
    form.method = 'POST';
    form.action = '/admin/event.php';
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = 'event-id';
    input.value = targetEventId;
    form.appendChild(input);
    document.body.appendChild(form);
    form.submit();
  }, String(eventId));
  await navPromise;
  process.stderr.write(`[fallback] Switched to event, URL: ${page.url()}\n`);
}

async function waitForAjax(page, action, timeout = 15000) {
  await Promise.all([
    page.waitForResponse(
      (resp) => resp.url().includes('/ajax/') && resp.status() < 500,
      { timeout },
    ),
    action(),
  ]);
}

async function setSelectValue(page, selector, value) {
  if (value === undefined || value === null || value === '') {
    return { selector, skipped: true, reason: 'no value requested' };
  }

  const state = await page.evaluate((sel) => {
    const field = document.querySelector(sel);
    if (!field) return { exists: false };
    return {
      exists: true,
      value: field.value,
      disabled: Boolean(field.disabled),
      options: Array.from(field.options || []).map((option) => option.value),
    };
  }, selector);

  if (!state.exists) return { selector, skipped: true, reason: 'field not present' };
  if (state.disabled) return { selector, skipped: true, reason: 'field disabled' };
  const stringValue = String(value);
  if (state.options.length && !state.options.includes(stringValue)) {
    return { selector, skipped: true, reason: `option ${stringValue} not available` };
  }
  if (state.value === stringValue) {
    return { selector, skipped: true, reason: 'already set', value: stringValue };
  }

  await waitForAjax(page, () => page.evaluate(({ sel, val }) => {
    const field = document.querySelector(sel);
    field.value = val;
    field.dispatchEvent(new Event('change', { bubbles: true }));
  }, { sel: selector, val: stringValue }));

  return { selector, applied: true, value: stringValue };
}

async function setInputValue(page, selector, value) {
  if (value === undefined || value === null || value === '') {
    return { selector, skipped: true, reason: 'no value requested' };
  }

  const state = await page.evaluate((sel) => {
    const field = document.querySelector(sel);
    if (!field) return { exists: false };
    return { exists: true, value: field.value, disabled: Boolean(field.disabled) };
  }, selector);

  if (!state.exists) return { selector, skipped: true, reason: 'field not present' };
  if (state.disabled) return { selector, skipped: true, reason: 'field disabled' };
  const stringValue = String(value);
  if (state.value === stringValue) {
    return { selector, skipped: true, reason: 'already set', value: stringValue };
  }

  await waitForAjax(page, () => page.evaluate(({ sel, val }) => {
    const field = document.querySelector(sel);
    field.value = val;
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
    // Some admin inputs commit on blur rather than change (e.g. the fee fields),
    // so fire blur/focusout too. Harmless for change-committed fields.
    field.dispatchEvent(new Event('blur', { bubbles: true }));
    field.dispatchEvent(new Event('focusout', { bubbles: true }));
  }, { sel: selector, val: stringValue }));

  return { selector, applied: true, value: stringValue };
}

async function stripeOnboardingPost(page, action) {
  return page.evaluate(async (postAction) => {
    const body = new URLSearchParams({ action: postAction });
    const response = await fetch('/ajax/v3/stripe_onboarding.php', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: body.toString(),
    });
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (_) {
      json = { success: false, message: text };
    }
    return { status: response.status, body: json };
  }, action);
}

// Ticket 7720: create a per-event custom "Other" payment type via ClickBid's
// Laravel endpoint. In-page fetch so session cookies + the page's csrf meta
// ride along (mirrors ClickBid's own admin fetch helper).
async function postCustomPaymentType(page, eventSlug, name) {
  return page.evaluate(async ({ slug, typeName }) => {
    const csrf = document.querySelector('meta[name="csrf-token"]')?.getAttribute('content') || '';
    const response = await fetch(`/app/public/admin/${slug}/custom-payment-types`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-CSRF-TOKEN': csrf,
      },
      body: JSON.stringify({ name: typeName }),
    });
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (_) {
      json = { success: false, message: text };
    }
    return { status: response.status, body: json };
  }, { slug: eventSlug, typeName: name });
}

async function seedCustomPaymentTypes(page, eventSlug, names) {
  const applied = [];
  const warnings = [];
  for (const name of (Array.isArray(names) ? names : [])) {
    try {
      const result = await postCustomPaymentType(page, eventSlug, name);
      if (result.status < 400 && result.body?.success) {
        applied.push({ setting: 'customPaymentTypes', applied: true, name, id: result.body?.custom_payment_type?.id });
      } else {
        warnings.push({ setting: 'customPaymentTypes', name, message: result.body?.message || `HTTP ${result.status}` });
      }
    } catch (error) {
      warnings.push({ setting: 'customPaymentTypes', name, message: error.message });
    }
  }
  return { applied, warnings };
}

async function assignExistingMerchantAccount(page) {
  process.stderr.write('[fallback] Checking for existing Stripe merchant account...\n');
  const check = await stripeOnboardingPost(page, 'check_existing_account');
  if (check.status >= 400 || !check.body?.success) {
    return {
      selector: '#stripe-registration',
      skipped: true,
      action: 'check_existing_account',
      reason: check.body?.message || `check failed with HTTP ${check.status}`,
    };
  }

  if (!check.body.alreadyExists) {
    return {
      selector: '#stripe-registration',
      skipped: true,
      action: 'check_existing_account',
      reason: 'no existing Stripe account found for this EIN',
      check: { id: check.body.id, ein: check.body.ein, countryId: check.body.countryId },
    };
  }

  process.stderr.write('[fallback] Assigning existing Stripe merchant account via AJAX...\n');
  const assign = await stripeOnboardingPost(page, 'assign_existing_account');
  if (assign.status >= 400 || !assign.body?.success) {
    return {
      selector: '#stripe-registration',
      skipped: true,
      action: 'assign_existing_account',
      reason: assign.body?.message || `assign failed with HTTP ${assign.status}`,
    };
  }

  return {
    selector: '#stripe-registration',
    applied: true,
    action: 'assign_existing_account',
    message: assign.body.message || 'Account has been updated',
  };
}

async function resetMobileCheckin(page) {
  const current = await page.evaluate(() => {
    const field = document.querySelector('#onchange-mobile_checkin_start');
    return field ? field.value : null;
  });
  if (current === null) return { selector: '.checkin_reset_btn', skipped: true, reason: 'mobile check-in field not present' };
  if (current === '') return { selector: '.checkin_reset_btn', skipped: true, reason: 'already blank' };

  await waitForAjax(page, () => page.evaluate(() => {
    const button = document.querySelector('.checkin_reset_btn');
    if (button) button.click();
  }));
  return { selector: '.checkin_reset_btn', applied: true };
}

async function waitForLoginOutcome(page, timeout = 30000) {
  const urlPromise = page.waitForURL(
    /.*\/(select-organization|organizations|events|welcome)/,
    { timeout },
  ).then(() => ({ ok: true, url: page.url() }));

  const errorPromise = page.locator('.alert, .alert-warning, .alert-danger, .error, [role="alert"]')
    .filter({ hasText: /Credentials could not be matched|invalid|incorrect|not matched|failed/i })
    .first()
    .waitFor({ state: 'visible', timeout })
    .then(async () => ({
      ok: false,
      message: (await page.locator('.alert, .alert-warning, .alert-danger, .error, [role="alert"]')
        .filter({ hasText: /Credentials could not be matched|invalid|incorrect|not matched|failed/i })
        .first()
        .innerText()).trim(),
    }));

  const twoFactorPromise = page.getByText(/enter token sent to/i).first()
    .waitFor({ state: 'visible', timeout })
    .then(async () => {
      if (!HEADED) return { ok: false, message: '2FA code required. Set MKEVENT_HEADED=1 and enter the code in the browser window.' };
      process.stderr.write('[fallback] 2FA prompt shown - enter the code in the browser window (5 min)...\n');
      await page.waitForURL(/.*\/(select-organization|organizations|events|welcome)/, { timeout: 300000 });
      return { ok: true, url: page.url() };
    });

  const result = await Promise.race([urlPromise, errorPromise, twoFactorPromise]);
  if (!result.ok) {
    throw new Error(`Admin login failed: ${result.message}`);
  }
  return result;
}

async function loginToAdminSession(page, payload) {
  const sessionFile = sessionFileFor(payload.baseUrl);
  try {
    await page.context().addCookies(JSON.parse(require('fs').readFileSync(sessionFile, 'utf8')).cookies);
    process.stderr.write('[fallback] Loaded saved admin session cookies\n');
  } catch (_) {}
  process.stderr.write(`[fallback] Navigating to login: ${payload.baseUrl}/admin/login.php\n`);
  await page.goto(`${payload.baseUrl}/admin/login.php`, { waitUntil: 'domcontentloaded' });
  process.stderr.write(`[fallback] Login page URL: ${page.url()}\n`);
  if (await page.locator('#username').isVisible()) {
    await page.locator('#username').fill(payload.adminEmail);
    await page.locator('#password').fill(payload.adminPassword);
    await page.locator('#login').click();
    process.stderr.write('[fallback] Login clicked, waiting for post-login navigation...\n');
    await waitForLoginOutcome(page, 30000);
  } else {
    process.stderr.write('[fallback] Saved session still valid, skipping login\n');
  }
  try { await page.context().storageState({ path: sessionFile }); } catch (_) {}
  process.stderr.write(`[fallback] Post-login URL: ${page.url()}\n`);
  await maybeSelectOrganization(page, payload.organizationId);
  process.stderr.write(`[fallback] After org selection, URL: ${page.url()}\n`);
}

async function ensureSessionEventContext(page, payload) {
  const currentUrl = page.url();
  if (!currentUrl.includes('/admin/welcome.php')) {
    process.stderr.write('[fallback] Selecting first event for session context...\n');
    const firstCard = page.locator('div.event-card').first();
    await firstCard.waitFor({ state: 'visible', timeout: 15000 });
    const eventAdminButton = firstCard.getByRole('button', { name: 'Event Admin' });
    await eventAdminButton.click();
    await page.waitForURL(/.*\/(welcome|manage)/, { timeout: 15000 });
    process.stderr.write(`[fallback] Event selected, URL: ${page.url()}\n`);
  } else {
    process.stderr.write('[fallback] Already on welcome page (single-event org), session OK.\n');
  }
}

async function fetchCsrfTokenFromButler(page, payload) {
  process.stderr.write('[fallback] Navigating to butler for CSRF token...\n');
  await page.goto(`${payload.baseUrl}/butler/event-utilities.php`, { waitUntil: 'domcontentloaded' });
  process.stderr.write(`[fallback] Butler page URL: ${page.url()}\n`);

  const csrfToken = await page.evaluate(() => {
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta?.getAttribute('content') ?? '';
  });

  process.stderr.write(`[fallback] CSRF token: ${csrfToken ? csrfToken.slice(0, 8) + '...' : '(empty)'}\n`);

  if (!csrfToken) {
    throw new Error('Could not find CSRF token on butler page. The admin session may not have been established correctly.');
  }
  return csrfToken;
}

async function applyAuctionSettings(page, baseUrl, eventId, eventSlug, settings) {
  const requested = settings || {};
  if (requested.enabled === false) {
    return { applied: [], skipped: [{ section: 'auctionSettings', reason: 'disabled' }], warnings: [] };
  }

  const applied = [];
  const skipped = [];
  const warnings = [];
  const record = (result) => {
    if (!result) return;
    if (result.applied) applied.push(result);
    else skipped.push(result);
  };

  await switchToEvent(page, baseUrl, eventId);
  process.stderr.write('[fallback] Navigating to auction settings...\n');
  await page.goto(`${baseUrl}/admin/auction_settings.php?expand=payments`, { waitUntil: 'domcontentloaded' });

  if (requested.useExistingMerchantAccount !== false) {
    try {
      record(await assignExistingMerchantAccount(page));
      await page.goto(`${baseUrl}/admin/auction_settings.php?expand=payments`, { waitUntil: 'domcontentloaded' });
    } catch (error) {
      warnings.push({ setting: 'useExistingMerchantAccount', message: error.message });
    }
  }

  const boolValue = (value) => value ? '1' : '0';
  const settingsMap = [
    ['#onchange-max_bidding', boolValue(requested.maxBidding)],
    ['#onchange-show_register', boolValue(requested.allowBidderRegistration)],
    ['#onchange-enable_ttr', boolValue(requested.enableTextToRegister)],
    ['#onchange-require_address', boolValue(requested.requireAddress)],
    ['#onchange-require_cc', boolValue(requested.requireCreditCard)],
    ['#onchange-cc_fee_optout', boolValue(requested.allowAdminFeeOptOut)],
    ['#enable-crypto', boolValue(requested.enableCrypto)],
    ['#enable-link', boolValue(requested.enableLink)],
  ];

  for (const [selector, value] of settingsMap) {
    try {
      record(await setSelectValue(page, selector, value));
    } catch (error) {
      warnings.push({ selector, message: error.message });
    }
  }

  if (requested.resetMobileCheckin !== false) {
    try {
      record(await resetMobileCheckin(page));
    } catch (error) {
      warnings.push({ selector: '.checkin_reset_btn', message: error.message });
    }
  }

  if (requested.startingBidderNumber) {
    try {
      record(await setInputValue(page, '#onchange-start_bidder_number', requested.startingBidderNumber));
    } catch (error) {
      warnings.push({ selector: '#onchange-start_bidder_number', message: error.message });
    }
  }

  if (requested.adminFeePercent) {
    try {
      record(await setInputValue(page, '[name="cc_fees"]', requested.adminFeePercent));
    } catch (error) {
      warnings.push({ selector: '[name="cc_fees"]', message: error.message });
    }
  }

  if (requested.adminFeeDescription) {
    try {
      record(await setInputValue(page, '[name="cc_fee_description"]', requested.adminFeeDescription));
    } catch (error) {
      warnings.push({ selector: '[name="cc_fee_description"]', message: error.message });
    }
  }

  if (Array.isArray(requested.customPaymentTypes) && requested.customPaymentTypes.length) {
    const seeded = await seedCustomPaymentTypes(page, eventSlug, requested.customPaymentTypes);
    seeded.applied.forEach(record);
    warnings.push(...seeded.warnings);
  }

  process.stderr.write(`[fallback] Auction settings applied=${applied.length}, skipped=${skipped.length}, warnings=${warnings.length}\n`);
  return { applied, skipped, warnings };
}

function buildTicketPagePlans(ticketPages) {
  const pages = Array.isArray(ticketPages?.pages) ? ticketPages.pages : [];
  const seen = new Set();

  return pages.map((page, index) => {
    const requested = String(page?.formName || '').trim();
    let targetFormName = requested;

    if (!targetFormName || seen.has(targetFormName)) {
      let suffix = index + 1;
      targetFormName = index === 0 ? 'tix' : `tix_${suffix}`;
      while (seen.has(targetFormName)) {
        suffix += 1;
        targetFormName = `tix_${suffix}`;
      }
    }

    seen.add(targetFormName);
    return {
      index,
      page,
      initialFormName: null,
      targetFormName,
    };
  });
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

async function setBlurValue(page, selector, value, responseSubstring) {
  if (value === undefined || value === null) {
    return { selector, skipped: true, reason: 'no value requested' };
  }

  const state = await page.evaluate((sel) => {
    const field = document.querySelector(sel);
    if (!field) return { exists: false };
    return {
      exists: true,
      value: field.value,
      disabled: Boolean(field.disabled),
    };
  }, selector);

  if (!state.exists) return { selector, skipped: true, reason: 'field not present' };
  if (state.disabled) return { selector, skipped: true, reason: 'field disabled' };

  const stringValue = String(value);
  if (state.value === stringValue) {
    return { selector, skipped: true, reason: 'already set', value: stringValue };
  }

  await Promise.all([
    page.waitForResponse(
      (resp) =>
        resp.url().includes('/ajax/') &&
        (!responseSubstring || resp.url().includes(responseSubstring)) &&
        resp.status() < 500,
      { timeout: 15000 },
    ),
    page.evaluate(({ sel, val }) => {
      const field = document.querySelector(sel);
      if (!field) return;
      field.value = val;
      const $ = window.$;
      if ($) $(field).blur();
      else field.blur();
    }, { sel: selector, val: stringValue }),
  ]);

  return { selector, applied: true, value: stringValue };
}

async function createNewTicketPage(page, baseUrl) {
  await page.goto(`${baseUrl}/admin/manage_tickets.php`, { waitUntil: 'domcontentloaded' });

  await Promise.all([
    page.waitForURL(/modify_tickets\.php\?form_name=/, { timeout: 15000, waitUntil: 'domcontentloaded' }),
    page.getByRole('button', { name: 'Create New Ticket Page' }).click(),
  ]);

  const url = new URL(page.url());
  const formName = url.searchParams.get('form_name');
  if (!formName) {
    throw new Error('Could not determine created ticket form name from redirect URL.');
  }
  return formName;
}

async function renameTicketPage(page, baseUrl, currentFormName, targetFormName) {
  if (!targetFormName || currentFormName === targetFormName) {
    return { formName: currentFormName, skipped: true, reason: 'already named' };
  }

  await page.goto(`${baseUrl}/admin/ticket_form.php?form_name=${encodeURIComponent(currentFormName)}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#onblur-form_name', { state: 'visible', timeout: 10000 });
  await page.locator('#onblur-form_name').fill(targetFormName);

  await Promise.all([
    page.waitForResponse(
      (resp) => resp.url().includes('post_ticket_form.php') && resp.status() === 200,
      { timeout: 15000 },
    ),
    page.locator('#onblur-form_name').blur(),
  ]);

  const confirmOk = page.locator('#confirmOverlay').getByRole('link', { name: 'Ok' });
  if (await confirmOk.count()) {
    await confirmOk.click();
    await page.waitForURL(new RegExp(`form_name=${encodeURIComponent(targetFormName)}`), { timeout: 15000 });
  }

  return { formName: targetFormName, applied: true };
}

async function createTicketRecord(page, selectorMap) {
  const {
    addButtonName,
    formVisibleSelector,
    saveResponseSubstring,
    fields,
    completeButtonName,
  } = selectorMap;

  await page.getByRole('button', { name: addButtonName }).click();
  await page.waitForSelector(formVisibleSelector, { state: 'visible', timeout: 10000 });

  const [saveResponse] = await Promise.all([
    page.waitForResponse(
      (resp) => resp.url().includes(saveResponseSubstring) && resp.status() === 200,
      { timeout: 15000 },
    ),
    page.evaluate((fieldEntries) => {
      const $ = window.$;
      for (const [selector, value] of fieldEntries) {
        const field = document.querySelector(selector);
        if (field) field.value = value;
      }
      const firstSelector = fieldEntries[0]?.[0];
      const firstField = firstSelector ? document.querySelector(firstSelector) : null;
      if (!firstField) return;
      if ($) $(firstField).blur();
      else firstField.blur();
    }, Object.entries(fields)),
  ]);
  const saveResult = await saveResponse.json().catch(() => null);

  await page.getByRole('button', { name: completeButtonName }).click();
  await page.waitForSelector('#all_tickets_wrapper', { state: 'visible', timeout: 10000 });
  return saveResult;
}

function extractCreatedTicketId(saveResult) {
  if (!saveResult) return null;
  const ticket = Array.isArray(saveResult.ticket) ? saveResult.ticket[0] : saveResult.ticket;
  return ticket?.id ? String(ticket.id) : null;
}

async function postAdminForm(page, url, payload, extraHeaders = {}) {
  return page.evaluate(async ({ targetUrl, body, headers }) => {
    const response = await fetch(targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
        ...(headers || {}),
      },
      body: new URLSearchParams(body).toString(),
    });
    const text = await response.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch (_) {
      json = { success: false, message: text };
    }
    return { status: response.status, body: json };
  }, { targetUrl: url, body: payload, headers: extraHeaders });
}

async function saveCustomQuestion(page, targetType, targetId, question) {
  const questionText = String(question?.question || '').trim();
  if (!questionText) return null;

  const saveField = async (field, value, questionId = 0) => {
    const result = await postAdminForm(page, '/ajax/admin/custom-questions.php', {
      action: 'save-custom-question',
      targetId: String(targetId),
      targetType,
      questionId: String(questionId),
      field,
      value: String(value),
    });
    if (result.status >= 400 || !result.body?.success) {
      throw new Error(result.body?.message || `Custom question save failed for ${field}`);
    }
    return result.body;
  };

  const created = await saveField('question', questionText, 0);
  const questionId = created.id;
  if (!questionId) {
    throw new Error(`Custom question "${questionText}" did not return an ID.`);
  }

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
      const optionResult = await postAdminForm(page, '/ajax/admin/custom-questions.php', {
        action: 'save-pick-list-option',
        questionId: String(questionId),
        id: '0',
        answer: answerText,
      });
      if (optionResult.status >= 400 || !optionResult.body?.success) {
        throw new Error(optionResult.body?.message || `Pick-list option save failed for "${answerText}"`);
      }
    }
  }

  return { id: questionId, question: questionText, type: normalizedType, showOn: normalizedShowOn };
}

function resolveSelectionSelectable(selection, createdTargets, ticketFormId) {
  const showOnType = selection?.showOnType;
  if (!showOnType || showOnType === 'ticket-form') {
    return { id: String(ticketFormId), type: 'ticket-form', label: 'All', warning: null };
  }

  const showOnIndex = Math.max(0, Number(selection?.showOnIndex) || 0);
  const targetGroup = showOnType === 'individual-ticket'
    ? createdTargets?.individual
    : showOnType === 'sponsor-ticket'
      ? createdTargets?.sponsor
      : null;
  const resolvedTarget = Array.isArray(targetGroup) ? targetGroup[showOnIndex] : null;

  if (!resolvedTarget?.id) {
    return {
      id: String(ticketFormId),
      type: 'ticket-form',
      label: 'All',
      warning: `Selection target "${showOnType}:${showOnIndex}" was not found. Falling back to All.`,
    };
  }

  return {
    id: String(resolvedTarget.id),
    type: showOnType,
    label: `${resolvedTarget.name || 'Selection target'}${showOnType === 'individual-ticket' ? ' (Individual)' : ' (Sponsor)'}`,
    warning: null,
  };
}

async function saveSelection(page, ticketFormId, selection, selectable) {
  const choice = String(selection?.name || '').trim();
  if (!choice) return null;

  const result = await postAdminForm(page, '/ajax/admin/modify-tickets.php', {
    action: 'save-meal-choice',
    id: '0',
    ticket_form_id: String(ticketFormId),
    choice,
    description: String(selection?.description || ''),
    selectable_id: String(selectable.id),
    selectable_type: selectable.type,
  });

  if (result.status >= 400 || !result.body?.success) {
    throw new Error(result.body?.message || `Selection save failed for "${choice}"`);
  }

  return result.body?.selection || null;
}

async function applyTicketPageSettings(page, baseUrl, formName, ticketPage) {
  const settings = ticketPage?.settings || {};
  await page.goto(`${baseUrl}/admin/ticket_form.php?form_name=${encodeURIComponent(formName)}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#onblur-form_title', { state: 'visible', timeout: 10000 });

  const applied = [];
  const skipped = [];
  const warnings = [];

  const record = (result) => {
    if (!result) return;
    if (result.applied) applied.push(result);
    else skipped.push(result);
  };

  const settingCalls = [
    () => setBlurValue(page, '#onblur-form_title', ticketPage?.displayName || formName, 'post_ticket_form.php'),
    () => setSelectValue(page, '#onchange-no_link', settings.allowGuestUpdates ? '1' : '0'),
    () => setSelectValue(page, '#onchange-credit_card', settings.creditCard ? '1' : '0'),
    () => setSelectValue(page, '#onchange-send_invoice', settings.sendInvoice ? '1' : '0'),
    () => setSelectValue(page, '#onchange-cash', settings.cash ? '1' : '0'),
    () => setSelectValue(page, '#onchange-check_book', settings.check ? '1' : '0'),
    () => setSelectValue(page, '#onchange-show_qr_code', settings.showQrCode ? '1' : '0'),
  ];

  for (const call of settingCalls) {
    try {
      record(await call());
    } catch (error) {
      warnings.push({ message: error.message });
    }
  }

  return { applied, skipped, warnings };
}

function collectTicketPageWarnings(pageConfig, formName) {
  const warnings = [];
  const pageCustomQuestions = Array.isArray(pageConfig?.pageCustomQuestions) ? pageConfig.pageCustomQuestions : [];

  if (pageCustomQuestions.length > 0) {
    warnings.push({ formName, feature: 'pageCustomQuestions', message: 'Page-level custom questions are not wired yet.' });
  }

  return warnings;
}

const CHECKOUT_PERSON_POOL_SIZE = 2000;
let checkoutPersonPool = null;
const PUBLIC_TICKET_FORM_CACHE = new Map();

function getCheckoutPersonPool() {
  if (!checkoutPersonPool) {
    checkoutPersonPool = buildCheckoutPersonPool(CHECKOUT_PERSON_POOL_SIZE);
  }
  return checkoutPersonPool;
}

function createCheckoutFaker(seed) {
  const faker = fakerEN_US;
  faker.seed(seed);
  return faker;
}

function buildCheckoutPersonPool(size) {
  const pool = [];
  const usedNames = new Set();
  for (let index = 0; index < size; index += 1) {
    const faker = createCheckoutFaker(10000 + index);
    let firstName = faker.person.firstName();
    let lastName = faker.person.lastName();
    let fullName = `${firstName} ${lastName}`;
    if (usedNames.has(fullName)) {
      const middleInitial = String.fromCharCode(65 + (index % 26));
      firstName = `${firstName} ${middleInitial}.`;
      fullName = `${firstName} ${lastName}`;
    }
    usedNames.add(fullName);

    const address = faker.location.streetAddress();
    const localPart = `${firstName}.${lastName}.${index}`
      .replace(/[^a-zA-Z0-9.]/g, '')
      .replace(/\.{2,}/g, '.')
      .replace(/^\.+|\.+$/g, '')
      .toLowerCase();
    pool.push({
      firstName,
      lastName,
      // Use SendGrid's official sink domain so ClickBid's SendGrid /validate-email
      // accepts it (example.com returns isValid=false and gets cleared) while
      // outbound test emails are safely discarded without bouncing.
      email: `${localPart}@sink.sendgrid.net`,
      phone: faker.helpers.replaceSymbols('555#######'),
      address,
      city: faker.location.city(),
      state: faker.location.state(),
      postalCode: faker.location.zipCode('#####'),
    });
  }
  return pool;
}

function buildCheckoutPerson(index) {
  const pool = getCheckoutPersonPool();
  const normalizedIndex = Math.max(0, Number(index) || 0);
  const fromPool = pool[normalizedIndex % pool.length];
  const cycleIndex = Math.floor(normalizedIndex / pool.length);
  if (cycleIndex === 0) {
    return { ...fromPool };
  }

  return {
    ...fromPool,
    firstName: `${fromPool.firstName} ${String.fromCharCode(65 + ((cycleIndex - 1) % 26))}.${cycleIndex > 26 ? cycleIndex : ''}`,
    email: fromPool.email.replace('@', `.${cycleIndex}@`),
  };
}

function publicTicketFormCacheKey(baseUrl, eventSlug, formName) {
  return `${String(baseUrl || '').replace(/\/$/, '')}::${String(eventSlug || '').trim()}::${String(formName || 'tix').trim() || 'tix'}`;
}

function cloneJson(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

async function mapWithConcurrency(items, concurrency, worker) {
  const list = Array.isArray(items) ? items : [];
  const limit = Math.max(1, Math.min(list.length || 1, Number(concurrency) || 1));
  const results = new Array(list.length);
  let nextIndex = 0;

  const runWorker = async () => {
    while (true) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      if (currentIndex >= list.length) return;
      results[currentIndex] = await worker(list[currentIndex], currentIndex);
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

// Run an async operation with bounded retries. `attempts` is the total number of
// tries (1 initial + retries). Used for flaky browser/Stripe checkout steps where
// a single slow response (modal/navigation timeout) should not fail the whole
// purchase. `shouldRetry(error)` can veto a retry for non-transient failures.
async function withRetry(fn, { attempts = 3, shouldRetry = () => true, onRetry } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (error) {
      lastError = error;
      if (attempt < attempts && shouldRetry(error)) {
        if (typeof onRetry === 'function') onRetry(error, attempt);
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

function elapsedSeconds(startedAt) {
  return ((Date.now() - startedAt) / 1000).toFixed(1);
}

function buildTicketPurchaseSeedData(postCreateActivity, resolvedTarget, purchaseOrdinal = 0) {
  const purchase = postCreateActivity.ticketPurchases;
  const seedBase = (purchaseOrdinal * 37) + (Number(resolvedTarget.targetIndex) * 11);
  const purchaser = buildCheckoutPerson(seedBase);
  const purchaseType = purchaseTypeForTarget(resolvedTarget.targetType);
  const unitCount = Math.max(1, Number(purchase.quantity) || 1);
  const ticketsPerUnit = Math.max(1, Number(resolvedTarget.targetConfig?.ticketsPerPurchase) || 1);
  const expectedGuests = purchaseType === 'underwriting' ? 0 : Math.max(0, ticketsPerUnit * unitCount);
  const guestSeeds = [];
  for (let index = 0; index < expectedGuests; index += 1) {
    guestSeeds.push(index === 0 ? { ...purchaser } : buildCheckoutPerson(seedBase + index));
  }
  return {
    seedBase,
    purchaser,
    purchaseType,
    unitCount,
    ticketsPerUnit,
    expectedGuests,
    guestSeeds,
  };
}

function buildTicketPurchaseRequestData(snapshotTarget, purchaser, guestSeeds, paymentMethodId, unitCount, donationOption = null) {
  const purchaseObj = {
    ...cloneJson(snapshotTarget.dataset),
    current: String(snapshotTarget.purchaseType === 'underwriting' ? 1 : unitCount),
    questions: cloneJson(snapshotTarget.questions || []),
  };

  const purchases = [purchaseObj];
  let donationAmount = 0;
  if (donationOption && donationOption.dataset && Number(donationOption.amount) > 0) {
    donationAmount = Math.round(Number(donationOption.amount) * 100) / 100;
    purchases.push({
      ...cloneJson(donationOption.dataset),
      current: String(donationAmount),
      questions: cloneJson(donationOption.questions || []),
    });
  }

  const guests = guestSeeds.map((guest) => ({
    firstName: guest.firstName,
    lastName: guest.lastName,
    email: guest.email,
    phone: guest.phone,
    ticketType: snapshotTarget.dataset.type,
    ticketId: snapshotTarget.dataset.id,
    questions: [],
  }));

  const unitPrice = parseFloat(snapshotTarget.dataset.price) || 0;
  const total = Math.round(((unitPrice * Number(purchaseObj.current)) + donationAmount) * 100) / 100;

  return {
    registrant: {
      company: null,
      firstName: purchaser.firstName,
      lastName: purchaser.lastName,
      email: purchaser.email,
      phone: purchaser.phone,
      address: purchaser.address,
      address2: '',
      city: purchaser.city,
      state: purchaser.state,
      postalCode: purchaser.postalCode,
      country: 'US',
    },
    copyGuestIndex: guests.length > 0 ? 0 : -1,
    purchases,
    guests,
    adminFeeOptOut: false,
    adminDiscount: 0,
    total,
    paymentMethod: paymentMethodId,
    paymentIntentId: false,
    saveCard: false,
    rsvp: false,
  };
}

async function acceptCookieBannerIfPresent(page) {
  const acceptButton = page.getByRole('button', { name: 'Accept' });
  if (await acceptButton.isVisible({ timeout: 2000 }).catch(() => false)) {
    await acceptButton.click().catch(() => undefined);
  }
}

async function gotoPublicTicketPage(page, baseUrl, eventSlug, formName) {
  const formToUse = formName || 'tix';
  const adminModifyUrl = `${baseUrl}/admin/modify_tickets.php?form_name=${encodeURIComponent(formToUse)}`;
  process.stderr.write(`[fallback] Resolving public ticket URL via admin: ${adminModifyUrl}\n`);
  await page.goto(adminModifyUrl, { waitUntil: 'domcontentloaded' });

  const launchLink = page.getByRole('link', { name: /Launch Ticket Page/i }).first();
  await launchLink.waitFor({ state: 'attached', timeout: 10000 });
  const href = await launchLink.getAttribute('href');
  if (!href) {
    throw new Error('Launch Ticket Page link has no href attribute on the admin Modify Tickets page.');
  }
  const resolvedUrl = new URL(href, baseUrl).toString();
  process.stderr.write(`[fallback] Launch Ticket Page resolved to: ${resolvedUrl}\n`);

  await page.goto(resolvedUrl, { waitUntil: 'load' });
  await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => undefined);
  process.stderr.write(`[fallback] Public ticket page landed at: ${page.url()}\n`);
  await acceptCookieBannerIfPresent(page);
  return page.url();
}

async function gotoResolvedPublicTicketPage(page, publicUrl) {
  if (!publicUrl) {
    throw new Error('Cannot open public ticket checkout because no public ticket URL was resolved.');
  }
  await page.goto(publicUrl, { waitUntil: 'load' });
  await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => undefined);
  process.stderr.write(`[fallback] Public ticket checkout landed at: ${page.url()}\n`);
  await acceptCookieBannerIfPresent(page);
}

const PUBLIC_TICKET_FORM_INFLIGHT = new Map();

function shouldBlockNonEssentialResource(urlStr, resourceType) {
  const type = String(resourceType || '').toLowerCase();
  const url = String(urlStr || '').toLowerCase();
  // Never interfere with Stripe or Google reCAPTCHA resources.
  if (
    url.includes('stripe.com')
    || url.includes('stripe.network')
    || url.includes('recaptcha')
    || url.includes('gstatic.com')
    || url.includes('google.com')
    || url.includes('googleapis.com')
  ) {
    return false;
  }
  if (type === 'image' || type === 'media' || type === 'font') {
    return true;
  }
  if (url.includes('googletagmanager.com') || url.includes('google-analytics.com') || url.includes('kit.fontawesome.com')) {
    return true;
  }
  return false;
}

async function createReusableCheckoutWorkerPool(referencePage, size, { blockNonEssential = true } = {}) {
  const currentContext = referencePage.context();
  const browser = typeof currentContext.browser === 'function' ? currentContext.browser() : null;
  if (!browser || typeof browser.newContext !== 'function') {
    return null;
  }
  const slotCount = Math.max(1, Number(size) || 1);
  const idle = [];
  const all = [];
  const waiters = [];

  for (let i = 0; i < slotCount; i += 1) {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    if (blockNonEssential && typeof context.route === 'function') {
      await context.route('**/*', (route) => {
        const req = route.request();
        if (shouldBlockNonEssentialResource(req.url(), req.resourceType())) {
          return route.abort();
        }
        return route.continue();
      });
    }
    const page = await context.newPage();
    const slot = { context, page };
    idle.push(slot);
    all.push(slot);
  }

  return {
    async acquire() {
      const slot = idle.length > 0
        ? idle.pop()
        : await new Promise((resolve) => waiters.push(resolve));
      if (typeof slot.context.clearCookies === 'function') {
        await slot.context.clearCookies().catch(() => undefined);
      }
      return slot;
    },
    release(slot) {
      if (waiters.length > 0) {
        waiters.shift()(slot);
      } else {
        idle.push(slot);
      }
    },
    async close() {
      await Promise.all(all.map((slot) => slot.context.close().catch(() => undefined)));
    },
  };
}

async function getPublicTicketFormSnapshot(page, baseUrl, eventSlug, formName) {
  const cacheKey = publicTicketFormCacheKey(baseUrl, eventSlug, formName);
  if (PUBLIC_TICKET_FORM_CACHE.has(cacheKey)) {
    return cloneJson(PUBLIC_TICKET_FORM_CACHE.get(cacheKey));
  }
  if (PUBLIC_TICKET_FORM_INFLIGHT.has(cacheKey)) {
    const shared = await PUBLIC_TICKET_FORM_INFLIGHT.get(cacheKey);
    return cloneJson(shared);
  }

  const inflight = (async () => {
    const publicUrl = await gotoPublicTicketPage(page, baseUrl, eventSlug, formName);
    const snapshot = await page.evaluate(() => {
      const stripePaymentForm = document.querySelector('#stripe-payment-form');
      const extractQuestions = (scope) => {
        if (!scope) return [];
        return Array.from(scope.querySelectorAll('.custom-question, .custom-question-response')).flatMap((question) => {
          const questionId = question.dataset.id;
          if (!questionId) return [];
          let answer = '';
          if (question.tagName === 'SELECT') {
            const option = Array.from(question.options || []).find((entry) => entry.value && entry.value.trim());
            answer = option ? option.value : '';
          } else {
            answer = 'QA Automation';
          }
          return answer ? [{ questionId, answer }] : [];
        });
      };

      const buildTarget = (element, purchaseType) => ({
        purchaseType,
        dataset: { ...element.dataset },
        questions: extractQuestions(element.closest('.ticket-container')),
      });

      return {
        organizationId: stripePaymentForm?.dataset.organizationId || '',
        eventId: stripePaymentForm?.dataset.eventId || '',
        targets: {
          individual: Array.from(document.querySelectorAll('.counter'))
            .filter((counter) => counter.dataset.type === 'individual')
            .map((counter) => buildTarget(counter, 'individual')),
          sponsor: Array.from(document.querySelectorAll('.counter'))
            .filter((counter) => counter.dataset.type === 'sponsor')
            .map((counter) => buildTarget(counter, 'sponsor')),
          underwriting: Array.from(document.querySelectorAll('.underwriting-ticket-checkbox'))
            .map((checkbox) => buildTarget(checkbox, 'underwriting')),
        },
        donations: Array.from(document.querySelectorAll('.donation-amount')).map((input) => ({
          dataset: { ...input.dataset },
          questions: extractQuestions(input.closest('.ticket-container')),
        })),
        hasDonationSection: Boolean(document.querySelector(
          'section.donation .ticket-container, section.donation .donation-amount, .page.donation .ticket-container, .page.donation .donation-amount'
        )),
      };
    });

    if (!snapshot.organizationId || !snapshot.eventId) {
      throw new Error(`Could not resolve Stripe ticket form metadata for ${formName || 'tix'}.`);
    }

    snapshot.publicUrl = publicUrl || ticketPagePublicUrl(baseUrl, eventSlug, formName);
    PUBLIC_TICKET_FORM_CACHE.set(cacheKey, snapshot);
    return snapshot;
  })().finally(() => {
    PUBLIC_TICKET_FORM_INFLIGHT.delete(cacheKey);
  });

  PUBLIC_TICKET_FORM_INFLIGHT.set(cacheKey, inflight);
  const resolved = await inflight;
  return cloneJson(resolved);
}

// Map the historic label argument to the stable data-target value used in the
// ticket-page wizard markup (e.g. <input name="ticket-nav" data-target="donation">
// and <button data-target="donation">). The visible label for a step can be
// customized per event (e.g. "Make a donation"), so matching the label text is
// unreliable; data-target never changes.
const TICKET_SECTION_TARGETS = {
  tickets: 'individual',
  individual: 'individual',
  'ticket guests': 'ticket-guests',
  'ticket-guests': 'ticket-guests',
  sponsorships: 'sponsor',
  sponsor: 'sponsor',
  'sponsor guests': 'sponsor-guests',
  'sponsor-guests': 'sponsor-guests',
  'guest details': 'guest-details',
  'guest-details': 'guest-details',
  underwriting: 'underwriting',
  donation: 'donation',
  'quantity items': 'quantity-item',
  'quantity-item': 'quantity-item',
  payment: 'payment',
};

async function navigateTicketPurchaseSection(page, label) {
  const key = String(label).trim().toLowerCase();
  const dataTarget = TICKET_SECTION_TARGETS[key] || null;

  // Primary: navigate by the stable data-target attribute (label-independent).
  if (dataTarget) {
    const navRadio = page.locator(`input[name="ticket-nav"][data-target="${dataTarget}"]`).first();
    if (await navRadio.count()) {
      await navRadio.click();
      return true;
    }
    const continueButton = page.locator(`button[data-target="${dataTarget}"]`).first();
    if (await continueButton.count()) {
      await continueButton.click();
      return true;
    }
  }

  // Fallback: legacy accessible-name match (kept for resilience if markup shifts).
  const exactMatcher = new RegExp(`^${String(label).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i');
  const radio = page.getByRole('radio', { name: exactMatcher });
  if (await radio.count()) {
    await radio.first().click();
    return true;
  }
  const button = page.getByRole('button', { name: exactMatcher }).first();
  if (await button.count()) {
    await button.click();
    return true;
  }
  return false;
}

async function setTicketQuantityByIndex(page, index, quantity, sectionSelector = '') {
  const scope = sectionSelector && await page.locator(sectionSelector).count()
    ? page.locator(sectionSelector).first()
    : page;
  const addButton = scope.getByRole('button', { name: /^Add 1 / }).nth(index);
  // Confirm the ticket UI actually rendered the "Add" control before clicking it.
  // If it never appears, the public checkout's front-end assets likely failed to
  // load (e.g. CDN 403 on the bidapp JS bundles), so the wizard never initialized
  // and no click sequence can recover it — fail fast and non-retryably with a
  // clear cause instead of hanging ~30s on actionability per attempt.
  try {
    await addButton.waitFor({ state: 'visible', timeout: TICKET_ADD_BUTTON_TIMEOUT_MS });
  } catch (_) {
    const err = new Error(
      'Public ticket checkout did not render an "Add" control — the page\'s front-end '
      + 'assets may be failing to load (e.g. CDN 403 on the bidapp JS bundles). '
      + 'Skipping browser ticket purchase.',
    );
    err.ticketPageUnavailable = true;
    throw err;
  }
  for (let i = 0; i < quantity; i += 1) {
    await addButton.click();
  }
}

async function fillRequiredFields(fields) {
  const count = await fields.count();
  for (let index = 0; index < count; index += 1) {
    const field = fields.nth(index);
    const tagName = await field.evaluate((node) => node.tagName.toLowerCase());
    if (tagName === 'select') {
      const optionCount = await field.locator('option').count();
      if (optionCount > 1) {
        await field.selectOption({ index: 1 });
      }
    } else {
      await field.fill('Seeded by mkEvent');
    }
  }
}

async function fillRequiredTicketQuestionsByIndex(page, index, sectionSelector = '') {
  const scope = sectionSelector && await page.locator(sectionSelector).count()
    ? page.locator(sectionSelector).first()
    : page;
  const addButton = scope.getByRole('button', { name: /^Add 1 / }).nth(index);
  const ticketArticle = addButton.locator('..').locator('..');
  await fillRequiredFields(ticketArticle.locator('.custom-question-response[data-required]'));
}

async function fillVisibleGuestCard(page, person, advanceAfterFill = true, cardLocator = null) {
  const card = cardLocator || page.locator('.guest-card:visible').first();
  const firstNameByName = card.locator('input[name="first-name"]').first();
  if (await firstNameByName.count()) {
    await firstNameByName.fill(person.firstName);
    await card.locator('input[name="last-name"]').first().fill(person.lastName);
    await card.locator('input[name="email"]').first().fill(person.email);
    await card.locator('input[name="phone"]').first().fill(person.phone);
  } else {
    await card.getByRole('textbox', { name: 'First Name' }).first().fill(person.firstName);
    await card.getByRole('textbox', { name: 'Last Name' }).first().fill(person.lastName);
    await card.getByRole('textbox', { name: 'Email Address' }).first().fill(person.email);
    await card.getByRole('textbox', { name: /(Phone|Mobile) Number/ }).first().fill(person.phone);
  }

  const selectionField = card.locator('select[name="selection"]:visible').first();
  if (await selectionField.count()) {
    const optionCount = await selectionField.locator('option').count();
    if (optionCount > 1) {
      await selectionField.selectOption({ index: 1 });
    }
    const notesField = card.locator('.selection-notes:visible').first();
    if (await notesField.count()) {
      await notesField.fill('Seeded by mkEvent');
    }
  }

  await fillRequiredFields(card.locator('.custom-question-response[data-required]:visible'));

  if (advanceAfterFill) {
    const nextButton = page.getByRole('button', { name: 'Next slide' }).first();
    if (await nextButton.count() && await nextButton.isVisible().catch(() => false)) {
      await nextButton.click().catch(() => undefined);
    }
  }
}

async function fillPurchaserDetails(page, person) {
  const scope = await page.locator('section.payment').count()
    ? page.locator('section.payment').first()
    : page;
  const fillField = async (selector, roleName, value, required = false) => {
    const bySelector = scope.locator(selector).first();
    if (await bySelector.count()) {
      await bySelector.fill(value);
      return;
    }
    const byRole = scope.getByRole('textbox', { name: roleName }).first();
    if (required || await byRole.count()) {
      await byRole.fill(value);
    }
  };

  await fillField('input[name="purchaser-first-name"]', 'First Name *', person.firstName, true);
  await fillField('input[name="purchaser-last-name"]', 'Last Name *', person.lastName, true);
  await fillField('input[name="purchaser-email"]', 'Email Address *', person.email, true);
  await fillField('input[name="purchaser-phone"]', /^(Phone|Mobile) Number \*$/, person.phone, true);

  await fillField('input[name="purchaser-address"]', 'Street Address *', person.address, false);
  await fillField('input[name="purchaser-city"]', 'City *', person.city, false);

  const stateSelect = scope.locator('select[name="purchaser-state"]:visible').first();
  if (await stateSelect.count()) {
    await stateSelect.selectOption({ label: person.state }).catch(() => stateSelect.selectOption(person.state));
  } else {
    const stateField = scope.getByRole('combobox', { name: 'State *' }).first();
    if (await stateField.count()) {
      await stateField.selectOption({ label: person.state }).catch(() => stateField.selectOption(person.state));
    }
  }

  await fillField('input[name="purchaser-postal-code"]', 'Postal Code *', person.postalCode, false);

  // ClickBid runs async SendGrid email validation on #purchaser-email focusout,
  // temporarily disabling the input and clearing it if SendGrid rejects the address.
  // Wait for validation to settle before clicking Credit Card (validateCheckout()).
  const emailInput = scope.locator('input[name="purchaser-email"]').first();
  if (await emailInput.count()) {
    await page.waitForFunction(() => {
      const el = document.querySelector('section.payment input[name="purchaser-email"], #purchaser-email');
      return !el || !el.disabled;
    }, { timeout: 10000 }).catch(() => undefined);
    const currentEmail = await emailInput.inputValue().catch(() => '');
    if (!currentEmail.trim()) {
      throw new Error(`Purchaser email "${person.email}" was cleared by ClickBid email validation.`);
    }
  }
}

async function selectCreditCard(page) {
  const cardLabel = page.locator('label[for="payment-credit-card"], label:has-text("Credit Card"), [class*="radio"]:has-text("Credit Card")').first();
  if (!await cardLabel.count()) {
    throw new Error('Credit card payment option is not available on the public ticket page.');
  }
  await cardLabel.click();
  const radio = page.locator('#payment-credit-card').first();
  if (await radio.count()) {
    await radio.check({ timeout: 2000 }).catch(() => undefined);
  } else {
    const roleRadio = page.getByRole('radio', { name: 'Credit Card' });
    if (await roleRadio.count()) {
      await roleRadio.check({ timeout: 2000 }).catch(() => undefined);
    }
  }
  const stripeFrame = page.frameLocator('iframe[name*="__privateStripeFrame"]').first();
  await stripeFrame.getByPlaceholder('1234 1234 1234 1234').waitFor({ state: 'visible', timeout: 15000 });
}

async function fillStripeCard(page, cardNumber = '4242424242424242', expiry = '1230', cvc = '123', zip = '33101') {
  const stripeFrame = page.frameLocator('iframe[name*="__privateStripeFrame"]').first();
  await stripeFrame.getByPlaceholder('1234 1234 1234 1234').fill(cardNumber);
  await stripeFrame.getByPlaceholder('MM / YY').fill(expiry);
  await stripeFrame.getByPlaceholder('CVC').fill(cvc);
  // Stripe can draw the ZIP field a moment after the others. A skipped ZIP leaves the card
  // incomplete and Submit disabled, so give the field a couple of seconds to appear.
  const zipField = stripeFrame.getByPlaceholder('12345');
  if (await zipField.waitFor({ state: 'visible', timeout: 2000 }).then(() => true, () => false)) {
    await zipField.fill(zip);
  }
  await page.locator('button.submit-payment').waitFor({ state: 'visible', timeout: 10000 });
}

// reCAPTCHA solving for the test environments' create-payment guard.
// Design: docs/superpowers/specs/2026-12-05-recaptcha-jev-solver-design.md
const RECAPTCHA_JEV_URL = 'https://api.typesafe.ai/v1/systemone';
const RECAPTCHA_JEV_MODEL = 'jev-preview';
const RECAPTCHA_PICK_THRESHOLD = 0.5;
const RECAPTCHA_ASSET_REF = 'recaptcha-grid-image';
// size=invisible is the score-based badge frame, which has no checkbox to tick.
const RECAPTCHA_ANCHOR_FRAME = 'iframe[src*="recaptcha/api2/anchor"]:not([src*="size=invisible"]), iframe[src*="recaptcha/enterprise/anchor"]:not([src*="size=invisible"])';
const RECAPTCHA_CHALLENGE_FRAME = 'iframe[src*="recaptcha/api2/bframe"], iframe[src*="recaptcha/enterprise/bframe"]';
const RECAPTCHA_REJECTED = '.rc-imageselect-incorrect-response:visible, .rc-imageselect-error-select-more:visible, .rc-imageselect-error-dynamic-more:visible, .rc-imageselect-error-select-something:visible';
const RECAPTCHA_TARGET_WORD ='.rc-imageselect-desc-wrapper strong, .rc-imageselect-desc-no-canonical strong, .rc-imageselect-desc strong';

function buildRecaptchaGridRequest(target, tileCount, imageBase64) {
  const side = { 9: 3, 16: 4 }[tileCount];
  // Backticks mark state references in Jev instructions, so none may come from the page.
  const what = String(target || '').replace(/`/g, '').trim();
  if (!side || !what) return null;
  const questions = {};
  for (let n = 1; n <= tileCount; n += 1) {
    const where = `(row ${Math.ceil(n / side)}, column ${((n - 1) % side) + 1})`;
    questions[`c${n}`] = {
      type: 'noul',
      instructions: side === 3
        ? `\`grid\` is a 3x3 grid of 9 separate photos, numbered 1 to 9 left to right, top to bottom. Does photo ${n} ${where} show ${what}, even partially?`
        : `\`grid\` is one photo cut into a 4x4 grid of 16 tiles, numbered 1 to 16 left to right, top to bottom. Does tile ${n} ${where} show any part of ${what}?`,
    };
  }
  return {
    model: RECAPTCHA_JEV_MODEL,
    state: { grid: RECAPTCHA_ASSET_REF },
    assets: { [RECAPTCHA_ASSET_REF]: { type: 'image', format: 'jpg', data_base64: imageBase64 } },
    questions,
  };
}

function pickRecaptchaTiles(answers, tileCount, threshold = RECAPTCHA_PICK_THRESHOLD) {
  const tiles = [];
  for (let n = 1; n <= tileCount; n += 1) {
    const probability = answers?.[`c${n}`]?.noul;
    if (typeof probability === 'number' && probability >= threshold) tiles.push(n);
  }
  return tiles;
}

// Resolves to the 1-based tiles to click, or null when the layout is not one we know how to describe.
async function askJevForRecaptchaTiles(target, tileCount, imageBuffer, { apiKey, fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  const request = buildRecaptchaGridRequest(target, tileCount, imageBuffer.toString('base64'));
  if (!request) return null;
  const resp = await fetchImpl(RECAPTCHA_JEV_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'TypeSafe-Danger-Zone-Images': 'true',
    },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) {
    throw new Error(`Jev request failed (HTTP ${resp.status}): ${String(await resp.text()).slice(0, 300)}`);
  }
  return pickRecaptchaTiles((await resp.json()).answers, tileCount);
}

// Only the ticked checkbox counts: a score-based reCAPTCHA on the same page keeps
// [name="g-recaptcha-response"] filled, so that field would report solved too early.
async function recaptchaIsSolved(anchorFrame) {
  return await anchorFrame.locator('#recaptcha-anchor[aria-checked="true"]').count() > 0;
}

// Replacement photos fade in, and a half-faded photo is easy to misjudge. Two identical
// screenshots in a row mean the grid has stopped changing; give up waiting after maxWaitMs.
async function screenshotSettledRecaptchaGrid(page, challenge, { maxWaitMs = 6000, intervalMs = 300 } = {}) {
  const grid = challenge.locator('.rc-imageselect-target');
  let shot = await grid.screenshot({ type: 'jpeg', quality: 80 });
  for (let waited = 0; waited < maxWaitMs; waited += intervalMs) {
    await page.waitForTimeout(intervalMs);
    const next = await grid.screenshot({ type: 'jpeg', quality: 80 });
    if (next.equals(shot)) break;
    shot = next;
  }
  return shot;
}

// Keeps what the solver was shown, next to the failure screenshots, so a failed solve can be read afterwards.
function saveRecaptchaGrid(dir, name, image) {
  try {
    const fs = require('fs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(require('path').join(dir, name), image);
  } catch (_) {
    // diagnostics only; never worth failing a solve over
  }
}

// Never throws: any failure returns false so the caller's wait-for-a-person path still runs.
// A round is one look at the grid. Only Verify presses count against the answer budget, because
// "click until none are left" grids take several looks per answer; maxRounds stops a grid that
// never runs out of new photos.
async function solveRecaptcha(page, {
  apiKey = process.env.TYPESAFE_API_KEY, fetchImpl = fetch, maxVerifies = 5, maxRounds = 25, gridDir = LOG_DIR,
} = {}) {
  if (!apiKey) {
    process.stderr.write('[fallback] TYPESAFE_API_KEY is not set; leaving reCAPTCHA to a person.\n');
    return false;
  }
  try {
    // Stop waiting for a checkbox as soon as the checkout succeeds without one.
    const anchorElement = await Promise.race([
      page.waitForSelector(RECAPTCHA_ANCHOR_FRAME, { timeout: 10000 }),
      page.waitForURL(/confirmation/, { timeout: 10000 }).then(() => null),
    ]).catch(() => null);
    if (!anchorElement) return false;
    const anchorFrame = await anchorElement.contentFrame();
    // A click sent just after the box appears can be delivered to the page instead of the box's
    // frame, so the box never sees it. If nothing happened, click it once more.
    let challengeElement = null;
    for (let attempt = 1; attempt <= 2 && !challengeElement; attempt += 1) {
      if (attempt === 2) process.stderr.write('[fallback] reCAPTCHA box did not respond; clicking it again.\n');
      await anchorFrame.locator('#recaptcha-anchor').click({ timeout: 5000 });
      await page.waitForTimeout(1500);
      if (await recaptchaIsSolved(anchorFrame)) return true;
      challengeElement = await page.waitForSelector(RECAPTCHA_CHALLENGE_FRAME, { state: 'visible', timeout: 5000 }).catch(() => null);
    }
    if (!challengeElement) return await recaptchaIsSolved(anchorFrame);
    const challenge = await challengeElement.contentFrame();
    const tileLocator = challenge.locator('.rc-imageselect-tile');

    const solveStamp = new Date().toISOString().replace(/[:.]/g, '-');
    let verifies = 0;
    let round = 0;
    while (round < maxRounds && verifies < maxVerifies) {
      round += 1;
      // No grid on screen means either Google accepted the last Verify late, or it is refusing to serve one.
      const gridShown = await challenge.locator('.rc-imageselect-tile img').first()
        .waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false);
      if (!gridShown) return await recaptchaIsSolved(anchorFrame);
      const target = (await challenge.locator(RECAPTCHA_TARGET_WORD).first().innerText({ timeout: 3000 })).trim();
      const tileCount = await tileLocator.count();
      const screenshot = await screenshotSettledRecaptchaGrid(page, challenge);
      const tiles = await askJevForRecaptchaTiles(target, tileCount, screenshot, { apiKey, fetchImpl });
      if (!tiles) {
        process.stderr.write(`[fallback] reCAPTCHA layout with ${tileCount} tiles is not supported; leaving it to a person.\n`);
        return false;
      }
      const gridName = `recaptcha-${solveStamp}-round${String(round).padStart(2, '0')}-${target.replace(/[^a-z0-9]+/gi, '_')}-picked-${tiles.join('-') || 'none'}.jpg`;
      saveRecaptchaGrid(gridDir, gridName, screenshot);
      if (round === 1) process.stderr.write(`[fallback] reCAPTCHA grid images are kept in ${gridDir} as recaptcha-${solveStamp}-*.jpg\n`);
      process.stderr.write(`[fallback] reCAPTCHA round ${round}: target "${target}", ${tileCount} tiles, picking [${tiles.join(', ')}]\n`);

      for (const tileNumber of tiles) {
        const tile = tileLocator.nth(tileNumber - 1);
        const alreadySelected = await tile.evaluate((el) => el.classList.contains('rc-imageselect-tileselected'));
        if (!alreadySelected) await tile.click();
      }
      await page.waitForTimeout(600);

      // On "click until none are left" grids a clicked tile is swapped for a new photo and never
      // stays selected, so the new photos need their own round before Verify.
      const replacing = tiles.length > 0 && (
        await challenge.locator('.rc-imageselect-dynamic-selected').count() > 0
        || await challenge.locator('.rc-imageselect-tileselected').count() === 0
      );
      if (replacing) {
        await challenge.waitForFunction(() => !document.querySelector('.rc-imageselect-dynamic-selected'), null, { timeout: 8000 }).catch(() => {});
        await page.waitForTimeout(700);
        continue;
      }

      await challenge.locator('#recaptcha-verify-button').click();
      verifies += 1;
      // Acceptance can take a few seconds; a visible error line means the answer was rejected.
      for (let waited = 0; waited < 5000; waited += 500) {
        await page.waitForTimeout(500);
        if (await recaptchaIsSolved(anchorFrame)) return true;
        if (await challenge.locator(RECAPTCHA_REJECTED).count()) break;
      }
    }
    process.stderr.write(`[fallback] reCAPTCHA not solved after ${verifies} Verify presses over ${round} rounds; leaving it to a person.\n`);
    return false;
  } catch (err) {
    // A bad header value makes fetch quote the Authorization header in its error, so mask the key.
    process.stderr.write(`[fallback] reCAPTCHA solver stopped: ${String(err.message).split(apiKey).join('***')}\n`);
    return false;
  }
}

// Clicks Submit and reports whether the confirmation dialog opened.
// A click sent right after a scroll can be delivered to what was under that spot before the
// scroll, which is Stripe's card frame, so Submit never receives it. That stray click only
// focuses the card number, so clicking Submit once more is safe.
// The page enables Submit only once Stripe reports the card form complete. When it stays
// disabled, say what each card field held (lengths only, never the digits) and keep a screenshot.
async function describeDisabledSubmit(page, logDir) {
  const fields = await page.frameLocator('iframe[name*="__privateStripeFrame"]').first()
    .locator('input, select')
    .evaluateAll((elements) => elements.map((el) => {
      const label = el.placeholder || el.getAttribute('aria-label') || el.name;
      if (!label || el.type === 'hidden') return ''; // Stripe's own helper inputs
      const value = el.tagName === 'SELECT' ? `"${el.value}"` : (el.value ? `${el.value.length} characters` : 'empty');
      const invalid = el.getAttribute('aria-invalid') === 'true' ? ', marked invalid' : '';
      return `${label}: ${value}${invalid}${el.offsetParent ? '' : ', hidden'}`;
    }).filter(Boolean))
    .catch((err) => [`could not be read (${String(err.message).split('\n')[0]})`]);
  let screenshot = 'not saved';
  try {
    const fs = require('fs');
    fs.mkdirSync(logDir, { recursive: true });
    const screenshotPath = require('path').join(logDir, `fallback-failure-${new Date().toISOString().replace(/[:.]/g, '-')}-submit-disabled.png`);
    await page.screenshot({ path: screenshotPath, fullPage: true });
    screenshot = screenshotPath;
  } catch (_) {
    // diagnostics only
  }
  return `Submit stayed disabled, so the card form never reported complete. Card fields: ${fields.join('; ') || 'none found'}. Screenshot: ${screenshot}`;
}

async function openConfirmationModal(page, logDir = LOG_DIR) {
  const submitButton = page.locator('button.submit-payment');
  const confirmationModal = page.locator('#confirmation-modal');
  const opened = (timeout) => confirmationModal.waitFor({ state: 'visible', timeout }).then(() => true, () => false);
  await submitButton.scrollIntoViewIfNeeded();
  await submitButton.click().catch(async (err) => {
    if (await submitButton.isDisabled().catch(() => false)) throw new Error(await describeDisabledSubmit(page, logDir));
    throw err;
  });
  if (await opened(2000)) return true;
  process.stderr.write('[fallback] Confirmation modal did not open; clicking Submit again.\n');
  // Short timeout: if the modal opened late it now covers Submit, and this click must not hang on it.
  await submitButton.click({ timeout: 2000 }).catch(() => undefined);
  return opened(5000);
}

async function completeTicketCheckout(page, { interactiveRecaptcha = false, logDir = LOG_DIR } = {}) {
  if (!await openConfirmationModal(page, logDir)) {
    const checkoutIssue = await page.evaluate(() => {
      const invalidField = document.querySelector('[aria-invalid="true"], .is-invalid, .error, .invalid');
      if (invalidField) {
        const label = invalidField.getAttribute('aria-label')
          || invalidField.getAttribute('name')
          || invalidField.getAttribute('id')
          || invalidField.textContent
          || invalidField.className
          || 'unknown field';
        return `Checkout validation failed near ${String(label).trim()}`;
      }
      const dialog = document.querySelector('#confirmation-modal');
      if (dialog && dialog.hasAttribute('open')) return '';
      return 'Checkout confirmation modal did not open after submit.';
    });
    throw new Error(checkoutIssue || 'Checkout confirmation modal did not open after submit.');
  }
  await page.locator('.confirm-checkout').click();
  if (interactiveRecaptcha) {
    process.stderr.write('[fallback] Waiting for checkout confirmation (if reCAPTCHA appears, check the box and click Submit to finish)…\n');
    if (await solveRecaptcha(page)) {
      // The page wants the whole submit again: Submit reopens the confirmation dialog, and its
      // Checkout button is what sends the payment with the solved captcha.
      if (await openConfirmationModal(page).catch(() => false)) {
        await page.locator('.confirm-checkout').click({ timeout: 5000 }).catch(() => {});
      }
    }
  }
  await page.waitForURL(/confirmation/, { timeout: interactiveRecaptcha ? 120000 : 30000 });
  await page.getByRole('heading', { name: 'Thank You' }).waitFor({ state: 'visible', timeout: 15000 });
}

function resolvePostCreatePurchaseTarget(postCreateActivity, ticketPages) {
  const pages = Array.isArray(ticketPages?.pages) ? ticketPages.pages : [];
  const purchase = postCreateActivity?.ticketPurchases || {};
  const pageIndex = Math.max(0, Number(purchase.pageIndex) || 0);
  const pageConfig = pages[pageIndex] || pages[0] || null;

  if (!pageConfig) {
    return {
      pageConfig: null,
      formName: 'tix',
      targetType: 'individual-ticket',
      targetIndex: 0,
      targetConfig: null,
      targetLabel: 'Ticket',
      guestsPerUnit: 0,
      warning: 'No ticket pages were configured for post-create activity.',
    };
  }

  const targetMode = purchase.targetMode === 'mixed' ? 'mixed' : 'specific';
  const candidates = [
    ...(Array.isArray(pageConfig.individualTickets) ? pageConfig.individualTickets : []).map((ticket, index) => ({
      targetType: 'individual-ticket',
      targetIndex: index,
      targetConfig: ticket,
      targetLabel: `${ticket.name || `Ticket ${index + 1}`}`,
      guestsPerUnit: Math.max(0, Number(ticket.ticketsPerPurchase) || 0),
    })),
    ...(Array.isArray(pageConfig.sponsors) ? pageConfig.sponsors : []).map((sponsor, index) => ({
      targetType: 'sponsor-ticket',
      targetIndex: index,
      targetConfig: sponsor,
      targetLabel: `${sponsor.title || `Sponsor ${index + 1}`}`,
      guestsPerUnit: Math.max(0, Number(sponsor.ticketsPerPurchase) || 0),
    })),
  ];

  if (targetMode === 'mixed') {
    if (candidates.length === 0) {
      return {
        pageConfig,
        formName: pageConfig.formName || 'tix',
        targetMode,
        targetType: 'individual-ticket',
        targetIndex: 0,
        targetConfig: null,
        targetLabel: 'Ticket',
        guestsPerUnit: 0,
        candidates: [],
        warning: `No purchasable ticket or sponsor options were configured on ${pageConfig.formName || 'tix'}.`,
      };
    }

    return {
      pageConfig,
      formName: pageConfig.formName || 'tix',
      targetMode,
      targetType: candidates[0].targetType,
      targetIndex: candidates[0].targetIndex,
      targetConfig: candidates[0].targetConfig,
      targetLabel: candidates[0].targetLabel,
      guestsPerUnit: candidates[0].guestsPerUnit,
      candidates,
      warning: null,
    };
  }

  const targetType = purchase.targetType === 'sponsor-ticket' ? 'sponsor-ticket' : 'individual-ticket';
  const targetIndex = Math.max(0, Number(purchase.targetIndex) || 0);
  const targetPool = targetType === 'sponsor-ticket' ? pageConfig.sponsors : pageConfig.individualTickets;
  const targetConfig = targetPool[targetIndex] || targetPool[0] || null;

  if (!targetConfig) {
    return {
      pageConfig,
      formName: pageConfig.formName || 'tix',
      targetMode,
      targetType,
      targetIndex,
      targetConfig: null,
      targetLabel: targetType === 'sponsor-ticket' ? 'Sponsor' : 'Ticket',
      guestsPerUnit: 0,
      candidates,
      warning: `No ${targetType === 'sponsor-ticket' ? 'sponsor levels' : 'individual tickets'} were configured on ${pageConfig.formName || 'tix'}.`,
    };
  }

  return {
    pageConfig,
    formName: pageConfig.formName || 'tix',
    targetMode,
    targetType,
    targetIndex,
    targetConfig,
    targetLabel: targetType === 'sponsor-ticket'
      ? (targetConfig.title || 'Sponsor')
      : (targetConfig.name || 'Ticket'),
    guestsPerUnit: Math.max(0, Number(targetConfig.ticketsPerPurchase) || 0),
    candidates,
    warning: null,
  };
}

function resolvePostCreatePurchaseTargetForOrdinal(resolvedTarget, purchaseOrdinal = 0) {
  const candidates = Array.isArray(resolvedTarget?.candidates) ? resolvedTarget.candidates : [];
  if (resolvedTarget?.targetMode !== 'mixed' || candidates.length === 0) {
    return resolvedTarget;
  }
  const candidate = candidates[purchaseOrdinal % candidates.length] || candidates[0];
  return {
    ...resolvedTarget,
    targetType: candidate.targetType,
    targetIndex: candidate.targetIndex,
    targetConfig: candidate.targetConfig,
    targetLabel: candidate.targetType === 'sponsor-ticket'
      ? `${candidate.targetLabel} (Sponsor)`
      : `${candidate.targetLabel} (Individual)`,
    guestsPerUnit: candidate.guestsPerUnit,
  };
}

const PAYMENT_METHOD_IDS = Object.freeze({
  credit_card: 1,
  check: 2,
  cash: 5,
  invoice: 8,
});

const ITEM_TYPE_IDS = Object.freeze({
  silent: 10,
  live: 20,
  donation: 30,
  quantity: 40,
});

function purchaseTypeForTarget(targetType) {
  if (targetType === 'sponsor-ticket') return 'sponsor';
  if (targetType === 'underwriting-ticket') return 'underwriting';
  return 'individual';
}

function buildTicketPurchaseExecutionPlan(ticketPurchases) {
  const paymentMix = ticketPurchases?.paymentMix || {};
  const plan = [];
  ['check', 'cash', 'invoice', 'credit_card'].forEach((method) => {
    const count = Math.max(0, Number(paymentMix[method]) || 0);
    for (let index = 0; index < count; index += 1) {
      plan.push(method);
    }
  });
  if (plan.length === 0) {
    plan.push(ticketPurchases?.paymentMethod || 'check');
  }
  return plan;
}

// maxTotal bounds plan expansion (each checkout consumes at least one bidder,
// so the caller passes the bidder count) — recipes are arbitrary JSON and a
// non-finite or huge count must not hang or exhaust memory here.
function buildButlerCheckoutPlan(perType, typeIdsByName, maxTotal = Infinity) {
  const plan = [];
  const warnings = [];
  let requestedTotal = 0;
  Object.entries(perType || {}).forEach(([name, count]) => {
    const match = typeIdsByName.get(String(name).toLowerCase());
    if (!match) {
      warnings.push({ section: 'butlerCheckouts', name, message: `custom payment type "${name}" not found on the event` });
      return;
    }
    const n = Math.max(0, Math.floor(Number(count) || 0));
    if (!Number.isFinite(n)) {
      warnings.push({ section: 'butlerCheckouts', name, message: `${JSON.stringify(count)} is not a usable count` });
      return;
    }
    requestedTotal += n;
    for (let i = 0; i < n && plan.length < maxTotal; i += 1) plan.push({ typeName: match.name, typeId: match.id });
  });
  if (requestedTotal > plan.length) {
    warnings.push({
      section: 'butlerCheckouts',
      message: `requested ${requestedTotal} checkouts exceed the ${plan.length} available bidders; capped`,
    });
  }
  return { plan, warnings };
}

// Builds the urlencoded fields for POST /ajax/butler/checkout.php exactly like
// ClickBid's butler checkout.js: rows are a JSON string (max_input_vars dodge),
// payTypeId=99 is "Other" (skips payment processing), checkOutMethodId=4 is
// the Butler channel. The server enforces sum(rows subTotal+taxAmount) ==
// its own recomputed total == totalAmount, so totals derive from the rows.
function buildButlerCheckoutPostData({ csrfToken, bidderId, scraped, customPaymentTypeId }) {
  const round2 = (n) => Math.round(n * 100) / 100;
  const taxAmount = scraped.rows.reduce((sum, row) => sum + (Number(row.taxAmount) || 0), 0);
  const totalAmount = scraped.rows.reduce(
    (sum, row) => sum + (Number(row.subTotal) || 0) + (Number(row.taxAmount) || 0),
    0,
  );
  return {
    action: 'checkout',
    csrf: csrfToken,
    bidderId: String(bidderId),
    fmvAmount: String(scraped.fmvAmount ?? 0),
    bidAmount: String(scraped.bidAmount ?? 0),
    donationAmount: String(scraped.donationAmount ?? 0),
    taxAmount: String(round2(taxAmount)),
    totalAmount: String(round2(totalAmount)),
    payTypeId: '99',
    checkOutMethodId: '4',
    checkNumber: '',
    firstName: scraped.firstName || '',
    lastName: scraped.lastName || '',
    address: scraped.address || '',
    address2: scraped.address2 || '',
    city: scraped.city || '',
    state: scraped.state || '',
    zip: scraped.zip || '',
    rows: JSON.stringify(scraped.rows),
    ...(customPaymentTypeId ? { customPaymentTypeId: String(customPaymentTypeId) } : {}),
  };
}

// Reads {id, name} for every custom payment type from the server-rendered
// auction-settings rows (ClickBid has no GET/list route for these).
async function readCustomPaymentTypeIds(page, baseUrl) {
  await page.goto(`${baseUrl}/admin/auction_settings.php?expand=payments`, { waitUntil: 'domcontentloaded' });
  const rows = await page.evaluate(() => (
    Array.from(document.querySelectorAll('.custom-payment-type-row'))
      .map((row) => ({
        id: row.dataset.id || '',
        name: row.querySelector('input[name="custom-payment-type"]')?.value?.trim() || '',
      }))
      .filter((row) => row.id && row.name)
  ));
  return new Map(rows.map((row) => [row.name.toLowerCase(), row]));
}

// Light JSON probe: does this bidder have unpaid winning bids right now?
async function fetchButlerBidderSummary(page, baseUrl, csrfToken, bidderId) {
  const result = await postAdminForm(page, `${baseUrl}/ajax/butler/event-utilities.php`, {
    action: 'get-bidder-by-id',
    csrf: csrfToken,
    bidder_id: String(bidderId),
  });
  const bidder = result.body?.bidder;
  const winning = bidder?.winning || {};
  return {
    hasWinning: ((winning.before_closing?.length || 0) + (winning.after_closing?.length || 0)) > 0,
    queued: Boolean(bidder?.checkout_queue_exists),
  };
}

// POSTs the butler checkout PAGE for a bidder and scrapes the server-rendered
// row checkboxes + totals + bidder fields — the same data ClickBid's own JS
// posts, which guarantees the server's three-way total check passes.
async function scrapeButlerCheckoutPage(page, baseUrl, csrfToken, bidderId) {
  await page.evaluate(({ url, csrf, bidder }) => {
    window.__mkeventNavPending = true;
    const form = document.createElement('form');
    form.method = 'POST';
    form.action = url;
    const add = (name, value) => {
      const input = document.createElement('input');
      input.type = 'hidden';
      input.name = name;
      input.value = value;
      form.appendChild(input);
    };
    add('csrf', csrf);
    add('bidder-id', bidder);
    add('loc', 'butler');
    document.body.appendChild(form);
    form.submit();
  }, { url: `${baseUrl}/butler/checkout.php`, csrf: csrfToken, bidder: String(bidderId) });
  // The marker dies with the old document, so this resolves after navigation.
  await page.waitForFunction(() => !window.__mkeventNavPending, { timeout: 20000 });
  await page.waitForLoadState('domcontentloaded');

  return page.evaluate(() => {
    const rows = [];
    document.querySelectorAll('.item-row:checked').forEach((checkbox) => {
      if (checkbox.id === 'credit-card-fees') return; // card fees never apply to payTypeId=99
      rows.push({
        itemId: checkbox.dataset.itemId || 0,
        bidId: checkbox.dataset.bidId || 0,
        taxable: checkbox.dataset.taxable || 0,
        taxRate: checkbox.dataset.taxRate || 0,
        taxAmount: parseFloat(checkbox.dataset.taxAmount || 0),
        typeId: parseInt(checkbox.dataset.typeId || 0, 10),
        fmv: checkbox.dataset.fmv || 0,
        quantityCount: checkbox.dataset.quantityCount || 0,
        quantityPurchased: checkbox.dataset.quantityPurchased || 0,
        subTotal: parseFloat(checkbox.dataset.subTotal || 0),
      });
    });
    const val = (sel) => document.querySelector(sel)?.value ?? '';
    return {
      rows,
      queued: Boolean(document.querySelector('#checkout-message')),
      firstName: val('input[name="first-name"]').trim(),
      lastName: val('input[name="last-name"]').trim(),
      address: val('input[name="address"]').trim(),
      address2: val('input[name="address2"]').trim(),
      city: val('input[name="city"]').trim(),
      state: val('input[name="state"]').trim(),
      zip: val('input[name="zip"]').trim(),
      fmvAmount: parseFloat(val('input[name="fmv-amount"]') || 0) || 0,
      bidAmount: parseFloat(val('input[name="bid-amount"]') || 0) || 0,
      donationAmount: parseFloat(val('input[name="donation-amount"]') || 0) || 0,
    };
  });
}

async function applyButlerCheckouts(page, baseUrl, butlerCheckouts, bidders, applied, skipped, warnings) {
  const requested = butlerCheckouts || {};
  const perTypeEntries = Object.entries(requested.perType || {}).filter(([, count]) => Number(count) > 0);
  if (!perTypeEntries.length) {
    skipped.push({ section: 'butlerCheckouts', reason: 'no checkout counts configured' });
    return;
  }

  // Admin page first, then butler pages — one navigation each.
  let typeIds;
  let csrfToken;
  try {
    typeIds = await readCustomPaymentTypeIds(page, baseUrl);
    csrfToken = await fetchCsrfTokenFromButler(page, { baseUrl });
  } catch (error) {
    warnings.push({ section: 'butlerCheckouts', message: `setup failed: ${error.message}` });
    skipped.push({ section: 'butlerCheckouts', reason: 'setup failed (see warnings)' });
    return;
  }

  const { plan, warnings: planWarnings } = buildButlerCheckoutPlan(requested.perType, typeIds, bidders.length);
  warnings.push(...planWarnings);
  if (!plan.length) {
    skipped.push({ section: 'butlerCheckouts', reason: 'no matching custom payment types on the event' });
    return;
  }

  const queue = [...bidders];
  for (const entry of plan) {
    let done = false;
    while (queue.length && !done) {
      const bidder = queue.shift();
      try {
        const summary = await fetchButlerBidderSummary(page, baseUrl, csrfToken, bidder.id);
        if (!summary.hasWinning || summary.queued) continue;

        const scraped = await scrapeButlerCheckoutPage(page, baseUrl, csrfToken, bidder.id);
        if (scraped.queued || !scraped.rows.length) continue;

        const postData = buildButlerCheckoutPostData({
          csrfToken,
          bidderId: bidder.id,
          scraped,
          customPaymentTypeId: entry.typeId,
        });
        const result = await postAdminForm(page, `${baseUrl}/ajax/butler/checkout.php`, postData, { 'X-CSRF-TOKEN': csrfToken });
        if (result.status < 400 && result.body?.success) {
          applied.push({
            section: 'butlerCheckouts',
            bidder: buildBidderDisplayName(bidder),
            paymentType: entry.typeName,
            total: postData.totalAmount,
          });
          done = true;
        } else {
          warnings.push({
            section: 'butlerCheckouts',
            bidder: buildBidderDisplayName(bidder),
            paymentType: entry.typeName,
            message: result.body?.message || `HTTP ${result.status}`,
          });
        }
      } catch (error) {
        warnings.push({
          section: 'butlerCheckouts',
          bidder: buildBidderDisplayName(bidder),
          paymentType: entry.typeName,
          message: error.message,
        });
      }
    }
    if (!done) {
      warnings.push({
        section: 'butlerCheckouts',
        paymentType: entry.typeName,
        message: 'no remaining bidders with unpaid winning bids',
      });
    }
  }
}

function resolveTicketPurchasePaymentSupport(pageConfig) {
  const settings = pageConfig?.settings || {};
  return {
    check: settings.check !== false,
    cash: Boolean(settings.cash),
    invoice: settings.sendInvoice !== false,
    credit_card: settings.creditCard !== false,
  };
}

function buildBidderDisplayName(bidder) {
  const first = String(bidder?.first_name || bidder?.firstName || '').trim();
  const last = String(bidder?.last_name || bidder?.lastName || '').trim();
  return [first, last].filter(Boolean).join(' ') || `Bidder ${bidder?.bidder_number || bidder?.id || ''}`.trim();
}

function filterPostCreateAuctionItems(items, activity) {
  const source = Array.isArray(items) ? items : [];
  return source.filter((item) => (
    (activity?.includeSilent !== false && Number(item?.item_type_id) === ITEM_TYPE_IDS.silent)
    || (activity?.includeLive !== false && Number(item?.item_type_id) === ITEM_TYPE_IDS.live)
  ));
}

function filterPostCreateDonationItems(items) {
  return (Array.isArray(items) ? items : [])
    .filter((item) => Number(item?.item_type_id) === ITEM_TYPE_IDS.donation);
}

function pickRoundRobin(list, index) {
  if (!Array.isArray(list) || list.length === 0) return null;
  return list[index % list.length] || null;
}

function pickRandom(list) {
  if (!Array.isArray(list) || list.length === 0) return null;
  return list[Math.floor(Math.random() * list.length)] || null;
}

function pickRandomSubset(list, count) {
  const source = Array.isArray(list) ? [...list] : [];
  const limit = Math.max(0, Math.min(source.length, Number(count) || 0));
  for (let index = source.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    [source[index], source[swapIndex]] = [source[swapIndex], source[index]];
  }
  return source.slice(0, limit);
}

function randomIntInclusive(min, max) {
  const low = Math.min(min, max);
  const high = Math.max(min, max);
  return Math.floor(Math.random() * (high - low + 1)) + low;
}

function buildAuctionActivityPools(bidders, items, totalActions) {
  const bidderList = Array.isArray(bidders) ? bidders : [];
  const itemList = Array.isArray(items) ? items : [];
  const actionCount = Math.max(0, Number(totalActions) || 0);
  const activeBidderCount = Math.min(
    bidderList.length,
    Math.max(1, Math.min(12, Math.ceil(actionCount / 2) || 1)),
  );
  const hotItemCount = Math.min(
    itemList.length,
    Math.max(1, Math.min(8, Math.ceil(actionCount / 3) || 1)),
  );
  return {
    activeBidders: pickRandomSubset(bidderList, activeBidderCount),
    hotItems: pickRandomSubset(itemList, hotItemCount),
  };
}

function chooseAuctionItem(hotItems, itemBidCounts) {
  const ranked = (Array.isArray(hotItems) ? hotItems : [])
    .map((item) => ({ item, count: itemBidCounts.get(String(item.id)) || 0 }))
    .sort((left, right) => left.count - right.count);
  if (ranked.length === 0) return null;
  const contenders = ranked.slice(0, Math.max(1, Math.ceil(ranked.length / 2)));
  return pickRandom(contenders)?.item || ranked[0].item;
}

function chooseBidderForAuctionItem(activeBidders, itemId, itemBidderHistory, lastBidderByItem) {
  const source = Array.isArray(activeBidders) ? activeBidders : [];
  const itemKey = String(itemId);
  const seenForItem = itemBidderHistory.get(itemKey) || new Set();
  const lastBidderId = String(lastBidderByItem.get(itemKey) || '');

  let candidates = source.filter((bidder) => !seenForItem.has(String(bidder.id)));
  if (!candidates.length) {
    candidates = source.filter((bidder) => String(bidder.id) !== lastBidderId);
  }
  if (!candidates.length) {
    candidates = source;
  }
  return pickRandom(candidates);
}

const loginAsBidderRouteModeByHost = new Map();
const manageBiddersCsrfByHost = new Map();

function scrapeCsrfMetaFromHtml(html) {
  const text = String(html || '');
  const m = text.match(/<meta[^>]+name=["']csrf-token["'][^>]+content=["']([^"']+)["']/i)
    || text.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']csrf-token["']/i);
  return m ? m[1] : '';
}

async function fetchPlaywrightManageBiddersCsrf(adminPage, baseUrl, eventSlug, { forceRefresh = false } = {}) {
  const hostKey = `${baseUrl}|${eventSlug}`;
  if (!forceRefresh && manageBiddersCsrfByHost.has(hostKey)) {
    return manageBiddersCsrfByHost.get(hostKey);
  }
  const resp = await adminPage.request.get(`${baseUrl}/app/public/admin/${encodeURIComponent(eventSlug)}/manage-bidders`);
  if (resp.status() === 404 || resp.status() === 405 || /not_found\.php/i.test(resp.url())) {
    loginAsBidderRouteModeByHost.set(baseUrl, 'legacy');
    return '';
  }
  const html = await resp.text();
  const csrf = scrapeCsrfMetaFromHtml(html);
  if (csrf) manageBiddersCsrfByHost.set(hostKey, csrf);
  return csrf;
}

async function requestPlaywrightLoginAsBidderToken(adminPage, baseUrl, eventSlug, bidderId) {
  const tryLaravel = async () => {
    let csrf = await fetchPlaywrightManageBiddersCsrf(adminPage, baseUrl, eventSlug);
    if (loginAsBidderRouteModeByHost.get(baseUrl) === 'legacy') {
      return { unsupported: true, status: 404 };
    }
    const url = `${baseUrl}/app/public/admin/${encodeURIComponent(eventSlug)}/manage-bidders/bidders/${encodeURIComponent(bidderId)}/login-as-bidder`;
    const postOnce = (token) => adminPage.request.post(url, {
      data: {},
      headers: {
        'X-Requested-With': 'XMLHttpRequest',
        Accept: 'application/json',
        ...(token ? { 'X-CSRF-TOKEN': token } : {}),
      },
    });
    let resp = await postOnce(csrf);
    if (resp.status() === 419) {
      manageBiddersCsrfByHost.delete(`${baseUrl}|${eventSlug}`);
      csrf = await fetchPlaywrightManageBiddersCsrf(adminPage, baseUrl, eventSlug, { forceRefresh: true });
      if (loginAsBidderRouteModeByHost.get(baseUrl) === 'legacy') {
        return { unsupported: true, status: 404 };
      }
      resp = await postOnce(csrf);
    }
    if (resp.status() === 404 || resp.status() === 405 || /not_found\.php/i.test(resp.url())) {
      return { unsupported: true, status: resp.status() };
    }
    const data = await resp.json().catch(() => null);
    if (!resp.ok() || data?.success === false || !data?.token) {
      return { error: new Error(`Failed to get login-as-bidder token for bidder ${bidderId} via Laravel route: ${resp.status()}`) };
    }
    loginAsBidderRouteModeByHost.set(baseUrl, 'laravel');
    return { token: String(data.token), url: data.url || null };
  };

  const tryLegacy = async () => {
    const resp = await adminPage.request.post(`${baseUrl}/ajax/admin/manage-bidders.php`, {
      form: {
        action: 'log_in_as_bidder',
        bidderId: String(bidderId),
      },
      headers: {
        'X-Requested-With': 'XMLHttpRequest',
      },
    });
    if (resp.status() === 404 || resp.status() === 405 || /not_found\.php/i.test(resp.url())) {
      return { unsupported: true, status: resp.status() };
    }
    const data = await resp.json().catch(() => null);
    if (!resp.ok() || data?.success === false || !data?.token) {
      return { error: new Error(`Failed to get login-as-bidder token for bidder ${bidderId}: ${resp.status()}`) };
    }
    loginAsBidderRouteModeByHost.set(baseUrl, 'legacy');
    return { token: String(data.token), url: data.url || null };
  };

  const mode = loginAsBidderRouteModeByHost.get(baseUrl) || null;
  if (mode === 'legacy') {
    const res = await tryLegacy();
    if (!res.unsupported) {
      if (res.error) throw res.error;
      return res;
    }
    loginAsBidderRouteModeByHost.delete(baseUrl);
    const fallback = await tryLaravel();
    if (fallback.error) throw fallback.error;
    if (fallback.unsupported) {
      throw new Error(`Failed to get login-as-bidder token for bidder ${bidderId}: legacy ${res.status}, Laravel ${fallback.status}`);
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
    throw new Error(`Failed to get login-as-bidder token for bidder ${bidderId}: Laravel ${primary.status}, legacy ${fallback.status}`);
  }
  return fallback;
}

async function authenticateAsBidder(adminPage, browser, bidderId, eventSlug, baseUrl) {
  const tokenData = await requestPlaywrightLoginAsBidderToken(adminPage, baseUrl, eventSlug, bidderId);

  const bidderContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const bidderPage = await bidderContext.newPage();
  await bidderPage.request.post(`${baseUrl}/app/public/bidapp/${eventSlug}/login-as-bidder`, {
    form: {
      bidder_id: String(bidderId),
      token: tokenData.token,
    },
  });
  try {
    await bidderPage.goto(`${baseUrl}/app/public/bidapp/${eventSlug}/auction`, {
      waitUntil: 'domcontentloaded',
      timeout: 45000,
    });
  } catch (error) {
    process.stderr.write(`[fallback] Bidder ${bidderId} auction page load timed out once; retrying: ${error.message}\n`);
    await bidderPage.goto(`${baseUrl}/app/public/bidapp/${eventSlug}/auction`, {
      waitUntil: 'commit',
      timeout: 45000,
    });
  }
  return { bidderContext, bidderPage };
}

function createBidderSessionCache(authenticate) {
  const sessions = new Map();

  const get = async (bidderId) => {
    const key = String(bidderId);
    if (!sessions.has(key)) {
      const sessionPromise = Promise.resolve()
        .then(() => authenticate(bidderId))
        .catch((error) => {
          sessions.delete(key);
          throw error;
        });
      sessions.set(key, sessionPromise);
    }
    return sessions.get(key);
  };

  const discard = async (bidderId) => {
    const key = String(bidderId);
    const sessionPromise = sessions.get(key);
    sessions.delete(key);
    if (!sessionPromise) return;
    try {
      const session = await sessionPromise;
      await session?.bidderContext?.close?.().catch(() => undefined);
    } catch (_) {
      // Failed session creation already removed the cache entry.
    }
  };

  const closeAll = async () => {
    const sessionPromises = Array.from(sessions.values());
    sessions.clear();
    await Promise.all(sessionPromises.map(async (sessionPromise) => {
      try {
        const session = await sessionPromise;
        await session?.bidderContext?.close?.().catch(() => undefined);
      } catch (_) {
        // Ignore cleanup failures.
      }
    }));
  };

  return { get, discard, closeAll };
}

async function readBidappCsrfToken(page) {
  const token = await page.evaluate(() => {
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta?.getAttribute('content') || '';
  });
  if (token) return token;
  const cookies = await page.context().cookies();
  const xsrf = cookies.find((cookie) => cookie.name === 'XSRF-TOKEN');
  return xsrf ? decodeURIComponent(xsrf.value) : '';
}

function bidappHeaders(csrfToken) {
  const headers = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
  };
  if (csrfToken) {
    headers['X-CSRF-TOKEN'] = csrfToken;
    headers['X-XSRF-TOKEN'] = csrfToken;
  }
  return headers;
}

async function parseApiResponseBody(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch (_) {
    return text;
  }
}

async function postJson(page, url, data, extraHeaders = {}) {
  const response = await page.request.post(url, {
    data,
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      ...extraHeaders,
    },
  });
  const body = await parseApiResponseBody(response);
  return { response, body };
}

async function findOrganizationEventBySlug(page, baseUrl, organizationId, slug, attempts = 3) {
  const wantedSlug = String(slug || '').trim().toLowerCase();
  if (!wantedSlug) return null;

  const eventsUrl = `${baseUrl}/app/public/organizations/${organizationId}/events?status=all&sort_by=keyword`;
  for (let attempt = 0; attempt < Math.max(1, attempts); attempt += 1) {
    await page.goto(eventsUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => undefined);
    const found = await page.evaluate((targetSlug) => {
      const cards = Array.from(document.querySelectorAll('.event-card'));
      for (const card of cards) {
        const keyword = card.querySelector('.keyword')?.textContent?.trim().toLowerCase();
        if (keyword !== targetSlug) continue;
        const eventData = card.querySelector('.event-data');
        const title = card.querySelector('header span')?.textContent?.trim() || '';
        return {
          id: card.dataset.id || eventData?.dataset.id || '',
          slug: keyword,
          name: title,
        };
      }
      return null;
    }, wantedSlug);
    if (found?.id) return found;
    if (attempt < attempts - 1) {
      await page.waitForTimeout(1000);
    }
  }
  return null;
}

async function readOrganizationEventsSummary(page, baseUrl, organizationId) {
  const eventsUrl = `${baseUrl}/app/public/organizations/${organizationId}/events?status=all&sort_by=keyword`;
  await page.goto(eventsUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => undefined);
  return page.evaluate(() => {
    const headingText = document.body?.innerText?.match(/All Events\s*-\s*(\d+)/i)?.[0] || '';
    const visibleCount = Number(document.body?.innerText?.match(/All Events\s*-\s*(\d+)/i)?.[1] || 0);
    const cards = Array.from(document.querySelectorAll('.event-card')).map((card) => ({
      id: card.dataset.id || '',
      keyword: card.querySelector('.keyword')?.textContent?.trim() || '',
      name: card.querySelector('header span')?.textContent?.trim() || '',
    }));
    return {
      headingText,
      visibleCount,
      cardCount: cards.length,
      keywords: cards.map((card) => card.keyword).filter(Boolean).slice(0, 20),
    };
  });
}

async function recoverCreatedEventFromFailedAdminResponse(page, payload, failureMessage) {
  const recovered = await findOrganizationEventBySlug(
    page,
    payload.baseUrl,
    payload.organizationId,
    payload.event?.slug,
  );
  if (!recovered?.id) return null;

  process.stderr.write(
    `[fallback] Event create response failed, but event was found on org events page: ` +
    `event.id=${recovered.id}, keyword=${recovered.slug}. Original failure: ${failureMessage}\n`
  );
  return {
    success: true,
    id: recovered.id,
    slug: recovered.slug,
    recoveredFromFailedResponse: true,
  };
}

async function describeFailedEventCreation(page, payload, failureMessage) {
  try {
    const summary = await readOrganizationEventsSummary(page, payload.baseUrl, payload.organizationId);
    const parts = [
      failureMessage,
      `Org events page summary: ${summary.headingText || `${summary.visibleCount || summary.cardCount} visible event(s)`}.`,
    ];
    if (summary.keywords?.length) {
      parts.push(`Visible keywords: ${summary.keywords.join(', ')}.`);
    }
    return parts.join(' ');
  } catch (error) {
    return `${failureMessage} Unable to read org events page after failure: ${error.message}`;
  }
}

async function clickNewEventNext(page, expectedSection) {
  const nextButton = page.locator('button[name="new-event-next-page"]');
  await nextButton.click();
  if (expectedSection) {
    await page.locator(`.new-event-page[data-section="${expectedSection}"]`).waitFor({ state: 'visible', timeout: 10000 });
  }
}

async function createEventViaAdminWizard(page, payload, originalFailureMessage) {
  const eventsUrl = `${payload.baseUrl}/app/public/organizations/${payload.organizationId}/events`;
  process.stderr.write(`[fallback] Direct AJAX create failed; trying real admin Add Event wizard. Original failure: ${originalFailureMessage}\n`);
  process.stderr.write(`[fallback] Opening org events page for wizard: ${eventsUrl}\n`);
  await page.goto(eventsUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => undefined);

  const addButton = page.locator('button[name="add-event"]');
  await addButton.waitFor({ state: 'visible', timeout: 15000 });
  await addButton.click();
  await page.locator('.new-event-modal').waitFor({ state: 'visible', timeout: 10000 });

  await page.locator('input[name="new-event-keyword"]').fill(payload.event.slug);
  await page.locator('input[name="new-event-name"]').fill(payload.event.name);
  await page.locator('input[name="new-event-start-date"]').fill(toDateOnly(payload.event.startDate));
  await page.locator('input[name="new-event-closing-date"]').fill(toDateOnly(payload.event.endDate));
  await page.locator('input[name="new-event-on-call-date"]').fill(toDateOnly(payload.event.onCallDate || payload.event.endDate || payload.event.startDate));
  await page.locator('select[name="new-event-time-zone"]').selectOption(payload.event.timezone || 'America/New_York');
  await clickNewEventNext(page, 'contact-info');

  await page.locator('input[name="new-event-first-name"]').fill(payload.event.contactFirstName || 'QA');
  await page.locator('input[name="new-event-last-name"]').fill(payload.event.contactLastName || 'Automation');
  await page.locator('input[name="new-event-phone"]').fill(payload.event.contactPhone || '5550000000');
  await page.locator('input[name="new-event-email"]').fill(payload.event.contactEmail || 'qa-event@example.com');
  await page.locator('input[name="new-event-email"]').blur();
  await page.waitForTimeout(750);
  await clickNewEventNext(page, 'event-options');
  await clickNewEventNext(page, 'confirm');

  const responsePromise = page.waitForResponse((response) => (
    response.url().includes('/ajax/admin/organization/events.php') &&
    response.request().method() === 'POST'
  ), { timeout: 60000 });
  await page.locator('button[name="save-new-event"]').click();
  const response = await responsePromise;
  const result = await parseApiResponseBody(response);

  if (typeof result === 'string') {
    throw new Error(
      `Admin wizard event creation returned non-JSON response ` +
      `(HTTP ${response.status()}, ${response.url()}): ` +
      `${result.trim() ? result.trim().slice(0, 1000) : '(empty response)'}`
    );
  }

  if (!response.ok() || !result?.success) {
    const uiMessage = await page.locator('#new-event-error-message').innerText({ timeout: 1000 }).catch(() => '');
    throw new Error(
      `Admin wizard event creation failed with HTTP ${response.status()}: ` +
      `${result?.message || uiMessage || JSON.stringify(result)}`
    );
  }

  process.stderr.write(`[fallback] Admin wizard created event.id=${result.id}, keyword=${payload.event.slug}\n`);
  return result;
}

function stripeFormBody(params) {
  const body = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value === undefined || value === null || value === '') return;
    body.append(key, String(value));
  });
  return body;
}

async function postStripeForm(url, publishableKey, params) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${publishableKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: stripeFormBody(params),
  });

  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch (_) {
    body = text;
  }

  if (!response.ok || body?.error) {
    const message = body?.error?.message || body?.message || text || `Stripe request failed: ${response.status}`;
    throw new Error(message);
  }

  return body;
}

async function fetchStripePublishableKey(page, baseUrl, organizationId) {
  const response = await page.request.get(`${baseUrl}/app/public/api/stripe/v3/organizations/${organizationId}/key`, {
    headers: { Accept: 'application/json' },
  });
  const body = await parseApiResponseBody(response);
  if (!response.ok() || !body?.publicKey) {
    throw new Error(`Stripe public key request failed: ${typeof body === 'string' ? body : JSON.stringify(body)}`);
  }
  return body.publicKey;
}

async function createStripePaymentMethod(publishableKey, purchaser) {
  return postStripeForm('https://api.stripe.com/v1/payment_methods', publishableKey, {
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
}

async function confirmStripePaymentIntent(publishableKey, paymentIntentId, clientSecret, paymentMethodId, returnUrl) {
  return postStripeForm(`https://api.stripe.com/v1/payment_intents/${paymentIntentId}/confirm`, publishableKey, {
    client_secret: clientSecret,
    payment_method: paymentMethodId,
    return_url: returnUrl,
  });
}

async function placeBidappBid(page, baseUrl, eventSlug, itemId, amount, maxAmount = null) {
  const csrfToken = await readBidappCsrfToken(page);
  const response = await page.request.post(`${baseUrl}/app/public/bidapp/${eventSlug}/auction/bids/${itemId}`, {
    data: maxAmount
      ? { type: 'max_bid', amount, max_amount: maxAmount }
      : { type: 'fast_bid', amount },
    headers: bidappHeaders(csrfToken),
  });
  const body = await parseApiResponseBody(response);
  if (!response.ok()) {
    throw new Error(typeof body === 'string' ? body : JSON.stringify(body));
  }
  return body;
}

async function placeBidappDonation(page, baseUrl, eventSlug, itemId, amount, isAnonymous = false) {
  const csrfToken = await readBidappCsrfToken(page);
  const response = await page.request.post(`${baseUrl}/app/public/bidapp/${eventSlug}/donate/${itemId}`, {
    data: {
      one_time_amount: amount,
      recurring_amount: 0,
      is_anonymous: isAnonymous,
      admin_fee_opt_out: false,
      hide_notes: true,
      notes: '',
    },
    headers: bidappHeaders(csrfToken),
  });
  const body = await parseApiResponseBody(response);
  if (!response.ok()) {
    throw new Error(typeof body === 'string' ? body : JSON.stringify(body));
  }
  return body;
}

async function performApiTicketPurchase(page, baseUrl, eventSlug, postCreateActivity, resolvedTarget, paymentMethod = 'check', purchaseOrdinal = 0) {
  const formName = resolvedTarget.formName;
  const { purchaser, purchaseType, unitCount, expectedGuests, guestSeeds } = buildTicketPurchaseSeedData(
    postCreateActivity,
    resolvedTarget,
    purchaseOrdinal,
  );
  const paymentMethodId = PAYMENT_METHOD_IDS[paymentMethod] || PAYMENT_METHOD_IDS.check;
  const snapshot = await getPublicTicketFormSnapshot(page, baseUrl, eventSlug, formName);
  const snapshotTargets = snapshot.targets?.[purchaseType] || [];
  const snapshotTarget = snapshotTargets[resolvedTarget.targetIndex] || snapshotTargets[0] || null;
  if (!snapshotTarget) {
    throw new Error(`No ${purchaseType} ticket element found at index ${resolvedTarget.targetIndex}`);
  }
  const requestData = buildTicketPurchaseRequestData(snapshotTarget, purchaser, guestSeeds, paymentMethodId, unitCount);
  process.stderr.write(`[fallback] API ticket purchase: ${purchaseType} index=${resolvedTarget.targetIndex} qty=${unitCount} payment=${paymentMethod}\n`);
  const validateUrl = `${baseUrl}/app/public/bidapp/${eventSlug}/tickets/${formName}/validate`;
  const storeUrl = `${baseUrl}/app/public/bidapp/${eventSlug}/tickets/${formName}`;
  const validateResult = await postJson(page, validateUrl, requestData);
  if (!validateResult.response.ok()) {
    const bodyStr = typeof validateResult.body === 'string' ? validateResult.body : JSON.stringify(validateResult.body);
    throw new Error(`API ticket purchase failed at validate (HTTP ${validateResult.response.status()}): ${bodyStr.slice(0, 600)}`);
  }
  const storeResult = await postJson(page, storeUrl, requestData);
  if (!storeResult.response.ok()) {
    const bodyStr = typeof storeResult.body === 'string' ? storeResult.body : JSON.stringify(storeResult.body);
    throw new Error(`API ticket purchase failed at store (HTTP ${storeResult.response.status()}): ${bodyStr.slice(0, 600)}`);
  }

  process.stderr.write(`[fallback] API ticket purchase OK: total=$${requestData.total} guests=${requestData.guests.length}\n`);

  return {
    purchaser,
    guestCount: requestData.guests.length ?? expectedGuests,
    donationApplied: false,
    // Donations never route through the API path (they require the credit-card
    // browser checkout), so there is no donation warning to surface here.
    warning: null,
  };
}

async function performDirectStripeTicketPurchase(page, baseUrl, eventSlug, postCreateActivity, resolvedTarget, purchaseOrdinal = 0, addDonation = false) {
  const purchase = postCreateActivity.ticketPurchases;
  const formName = resolvedTarget.formName;
  process.stderr.write(`[fallback] Direct Stripe purchase ${purchaseOrdinal + 1}: preparing ${resolvedTarget.targetLabel} on ${formName}\n`);
  const { purchaser, purchaseType, unitCount, expectedGuests, guestSeeds } = buildTicketPurchaseSeedData(
    postCreateActivity,
    resolvedTarget,
    purchaseOrdinal,
  );
  const snapshot = await getPublicTicketFormSnapshot(page, baseUrl, eventSlug, formName);
  const snapshotTargets = snapshot.targets?.[purchaseType] || [];
  const snapshotTarget = snapshotTargets[resolvedTarget.targetIndex] || snapshotTargets[0] || null;
  if (!snapshotTarget) {
    throw new Error(`No ${purchaseType} ticket element found at index ${resolvedTarget.targetIndex}`);
  }

  const donationTarget = (addDonation && Array.isArray(snapshot.donations) && snapshot.donations[0])
    ? { ...snapshot.donations[0], amount: Number(purchase?.donationAmount) || 0 }
    : null;
  const donationApplied = Boolean(donationTarget && donationTarget.amount > 0);
  const requestData = buildTicketPurchaseRequestData(
    snapshotTarget,
    purchaser,
    guestSeeds,
    PAYMENT_METHOD_IDS.credit_card,
    unitCount,
    donationApplied ? donationTarget : null,
  );
  const validateUrl = `${baseUrl}/app/public/bidapp/${eventSlug}/tickets/${formName}/validate`;
  const storeUrl = `${baseUrl}/app/public/bidapp/${eventSlug}/tickets/${formName}`;
  const validateResult = await postJson(page, validateUrl, requestData);
  if (!validateResult.response.ok()) {
    const bodyStr = typeof validateResult.body === 'string' ? validateResult.body : JSON.stringify(validateResult.body);
    throw new Error(`Direct Stripe ticket purchase failed at validate (HTTP ${validateResult.response.status()}): ${bodyStr.slice(0, 600)}`);
  }
  process.stderr.write(`[fallback] Direct Stripe purchase ${purchaseOrdinal + 1}: validate OK\n`);

  const publishableKey = await fetchStripePublishableKey(page, baseUrl, snapshot.organizationId);
  process.stderr.write(`[fallback] Direct Stripe purchase ${purchaseOrdinal + 1}: Stripe public key OK\n`);
  const intentResult = await postJson(
    page,
    `${baseUrl}/app/public/api/stripe/v3/organizations/${snapshot.organizationId}/events/${snapshot.eventId}/create-payment`,
    {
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
  );
  if (!intentResult.response.ok() || !intentResult.body?.paymentIntentId || !intentResult.body?.clientSecretId) {
    const bodyStr = typeof intentResult.body === 'string' ? intentResult.body : JSON.stringify(intentResult.body);
    throw new Error(`Direct Stripe payment intent failed (HTTP ${intentResult.response.status()}): ${bodyStr.slice(0, 600)}`);
  }
  process.stderr.write(`[fallback] Direct Stripe purchase ${purchaseOrdinal + 1}: payment intent ${intentResult.body.paymentIntentId} created\n`);

  const paymentMethod = await createStripePaymentMethod(publishableKey, purchaser);
  process.stderr.write(`[fallback] Direct Stripe purchase ${purchaseOrdinal + 1}: payment method ${paymentMethod.id} created\n`);
  const confirmedIntent = await confirmStripePaymentIntent(
    publishableKey,
    intentResult.body.paymentIntentId,
    intentResult.body.clientSecretId,
    paymentMethod.id,
    ticketPagePublicUrl(baseUrl, eventSlug, formName),
  );
  const confirmedStatus = String(confirmedIntent?.status || '');
  if (!['requires_capture', 'succeeded', 'processing'].includes(confirmedStatus)) {
    throw new Error(`Direct Stripe confirm returned unexpected status: ${confirmedStatus || 'unknown'}`);
  }
  process.stderr.write(`[fallback] Direct Stripe purchase ${purchaseOrdinal + 1}: confirm status ${confirmedStatus}\n`);

  const storeResult = await postJson(page, storeUrl, {
    ...requestData,
    paymentIntentId: intentResult.body.paymentIntentId,
  });
  if (!storeResult.response.ok()) {
    const bodyStr = typeof storeResult.body === 'string' ? storeResult.body : JSON.stringify(storeResult.body);
    throw new Error(`Direct Stripe ticket purchase failed at store (HTTP ${storeResult.response.status()}): ${bodyStr.slice(0, 600)}`);
  }

  process.stderr.write(`[fallback] Direct Stripe purchase ${purchaseOrdinal + 1}: store OK total=$${requestData.total} guests=${requestData.guests.length}\n`);

  return {
    purchaser,
    guestCount: requestData.guests.length ?? expectedGuests,
    donationApplied,
    warning: null,
    via: 'direct-stripe',
  };
}

async function createTemporaryCheckoutPage(referencePage) {
  const currentContext = referencePage.context();
  const browser = typeof currentContext.browser === 'function'
    ? currentContext.browser()
    : null;

  if (!browser || typeof browser.newContext !== 'function') {
    throw new Error('Unable to create an isolated checkout browser context for credit-card ticket purchase fallback.');
  }

  const checkoutContext = await browser.newContext({
    ignoreHTTPSErrors: true,
  });
  const checkoutPage = await checkoutContext.newPage();
  return {
    page: checkoutPage,
    close: async () => checkoutContext.close().catch(() => undefined),
  };
}

async function performSeededTicketPurchase(page, baseUrl, eventSlug, postCreateActivity, resolvedTarget, purchaseOrdinal = 0, addDonation = false, options = {}) {
  const purchase = postCreateActivity.ticketPurchases;
  const { purchaser, guestSeeds } = buildTicketPurchaseSeedData(postCreateActivity, resolvedTarget, purchaseOrdinal);
  const formName = resolvedTarget.formName;
  let donationWarning = null;
  let resolvedPublicUrl = options.publicTicketUrl || '';

  if (!options.skipDirectStripe) {
    const snapshot = await getPublicTicketFormSnapshot(page, baseUrl, eventSlug, formName);
    resolvedPublicUrl = snapshot.publicUrl || resolvedPublicUrl;
    if (addDonation && !snapshot.hasDonationSection) {
      donationWarning = 'Donation was requested, but no donation section was available on the public ticket page. Completed credit-card ticket purchase without donation via direct Stripe.';
    }
    const shouldAttemptDirectStripe = !addDonation || Boolean(donationWarning) || Boolean(snapshot.donations?.length);

    if (shouldAttemptDirectStripe) {
      try {
        const result = await performDirectStripeTicketPurchase(
          page,
          baseUrl,
          eventSlug,
          postCreateActivity,
          resolvedTarget,
          purchaseOrdinal,
          Boolean(addDonation && !donationWarning),
        );
        if (donationWarning) {
          return { ...result, warning: donationWarning };
        }
        return result;
      } catch (error) {
        process.stderr.write(`[fallback] Direct Stripe ticket purchase failed; falling back to browser checkout: ${error.message}\n`);
      }
    }
  }

  const pooledSlot = options.checkoutPool ? await options.checkoutPool.acquire() : null;
  const checkoutSession = pooledSlot
    ? { page: pooledSlot.page, close: async () => options.checkoutPool.release(pooledSlot) }
    : await createTemporaryCheckoutPage(page);
  const checkoutPage = checkoutSession.page;
  try {
    await gotoResolvedPublicTicketPage(checkoutPage, resolvedPublicUrl || ticketPagePublicUrl(baseUrl, eventSlug, formName));
    const isSponsor = resolvedTarget.targetType === 'sponsor-ticket';
    const ticketSectionSelector = isSponsor ? 'section.sponsor' : 'section.individual';
    await navigateTicketPurchaseSection(checkoutPage, isSponsor ? 'Sponsorships' : 'Tickets');

    await setTicketQuantityByIndex(checkoutPage, resolvedTarget.targetIndex, purchase.quantity, ticketSectionSelector);
    await fillRequiredTicketQuestionsByIndex(checkoutPage, resolvedTarget.targetIndex, ticketSectionSelector);

    const expectedGuests = Math.max(0, resolvedTarget.guestsPerUnit * purchase.quantity);
    if (expectedGuests > 0) {
      const guestSectionKey = isSponsor ? 'sponsor-guests' : 'ticket-guests';
      const navigatedGuestSection = await navigateTicketPurchaseSection(checkoutPage, guestSectionKey)
        || await navigateTicketPurchaseSection(checkoutPage, 'Guest Details');
      const scopedGuestCards = checkoutPage.locator(`section.${guestSectionKey} .guest-card`);
      const guestCardsLocator = (navigatedGuestSection && await scopedGuestCards.count())
        ? scopedGuestCards
        : checkoutPage.locator('.guest-card');
      const guestCards = await guestCardsLocator.count();
      for (let index = 0; index < guestCards; index += 1) {
        const guest = guestSeeds[index] || buildCheckoutPerson(((purchaseOrdinal * 37) + (Number(resolvedTarget.targetIndex) * 11)) + index);
        await fillVisibleGuestCard(checkoutPage, guest, index < guestCards - 1, guestCardsLocator.nth(index));
      }
    }

    if (addDonation) {
      const donationSectionVisible = await navigateTicketPurchaseSection(checkoutPage, 'donation');
      const donationInput = checkoutPage.locator('section.donation .donation-amount').first();
      if (donationSectionVisible && await donationInput.count()) {
        await donationInput.fill(String(Number(purchase.donationAmount).toFixed(2)));
        await donationInput.blur();
      } else {
        donationWarning = 'Donation was requested, but no donation section was available on the public ticket page.';
      }
    }

    await navigateTicketPurchaseSection(checkoutPage, 'Payment');
    await fillPurchaserDetails(checkoutPage, purchaser);
    await selectCreditCard(checkoutPage);
    await fillStripeCard(checkoutPage);
    await completeTicketCheckout(checkoutPage, { interactiveRecaptcha: Boolean(options.requiresInteractiveRecaptcha) });

    return {
      purchaser,
      guestCount: expectedGuests,
      donationApplied: Boolean(addDonation && !donationWarning),
      warning: donationWarning,
      via: 'browser-ui',
    };
  } finally {
    await checkoutSession.close();
  }
}

// Decide whether a purchase must go through the browser/Stripe checkout instead
// of the fast API path. Credit-card purchases always do. A purchase that requests
// a donation also must, because the API ticket-purchase path cannot attach a
// donation (it only warns) — the donation amount is filled in the public checkout UI.
// Donations are seeded only through the credit-card/Stripe browser checkout, so
// routing is purely by payment method: credit_card -> browser, everything else
// -> fast API.
function shouldUseBrowserCheckout(paymentMethod) {
  return paymentMethod === 'credit_card';
}

// Mark which entries of the execution plan also add a donation: the first
// `donationPurchaseCount` credit-card purchases. Non-credit-card purchases never
// donate (their checkout can't). Returns a boolean array parallel to the plan.
function assignDonationFlags(executionPlan, donationPurchaseCount) {
  const plan = Array.isArray(executionPlan) ? executionPlan : [];
  let remaining = Math.max(0, Number(donationPurchaseCount) || 0);
  return plan.map((method) => {
    if (method === 'credit_card' && remaining > 0) {
      remaining -= 1;
      return true;
    }
    return false;
  });
}

function ticketPurchaseConcurrencyForPlan(executionPlan) {
  const methods = Array.isArray(executionPlan) ? executionPlan : [];
  // Any credit-card purchase runs the slower browser/Stripe checkout.
  return methods.some((method) => shouldUseBrowserCheckout(method))
    ? CREDIT_CARD_TICKET_PURCHASE_CONCURRENCY
    : API_TICKET_PURCHASE_CONCURRENCY;
}

async function applyPostCreateActivity(page, baseUrl, eventSlug, postCreateActivity, ticketPages, bidders = [], items = [], options = {}) {
  const normalized = postCreateActivity || {};
  if (normalized.enabled === false) {
    return { applied: [], skipped: [{ section: 'postCreateActivity', reason: 'disabled' }], warnings: [] };
  }

  const resolvedTarget = resolvePostCreatePurchaseTarget(normalized, ticketPages);
  const applied = [];
  const skipped = [];
  const warnings = [];

  if (normalized.ticketPurchases?.enabled !== false) {
    if (resolvedTarget.warning && !resolvedTarget.targetConfig) {
      skipped.push({ section: 'ticketPurchase', reason: resolvedTarget.warning });
      warnings.push({ section: 'ticketPurchase', message: resolvedTarget.warning });
    } else {
      const paymentSupport = resolveTicketPurchasePaymentSupport(resolvedTarget.pageConfig);
      const executionPlan = buildTicketPurchaseExecutionPlan(normalized.ticketPurchases);
      const supportedExecutionPlan = executionPlan.filter((method) => paymentSupport[method] !== false);
      const skippedMethods = executionPlan.filter((method) => paymentSupport[method] === false);
      if (supportedExecutionPlan.length > 0 && !(options.skipDirectStripe && options.publicTicketUrl)) {
        await getPublicTicketFormSnapshot(page, baseUrl, eventSlug, resolvedTarget.formName).catch(() => undefined);
      }
      if (skippedMethods.length > 0) {
        const counts = skippedMethods.reduce((acc, method) => {
          acc[method] = (acc[method] || 0) + 1;
          return acc;
        }, {});
        Object.entries(counts).forEach(([method, count]) => {
          warnings.push({
            section: 'ticketPurchase',
            formName: resolvedTarget.formName,
            target: resolvedTarget.targetLabel,
            message: `Skipped ${count} ${method.replace('_', ' ')} purchase(s) because that payment method is not enabled on the selected ticket page.`,
          });
        });
      }
      // Captcha runs used to go one at a time so a person could click through each challenge.
      // Installed Chrome is rarely challenged and the solver takes the rest, so they run in
      // parallel like any other (8 purchases: 68 s at 4 at a time vs 135 s, cbodev2, 2026-12-05).
      const concurrency = ticketPurchaseConcurrencyForPlan(supportedExecutionPlan);
      const customOrdinals = Array.isArray(options.purchaseOrdinals) && options.purchaseOrdinals.length === supportedExecutionPlan.length
        ? options.purchaseOrdinals
        : null;
      // The first donationPurchaseCount credit-card purchases also add a donation.
      const donationFlags = customOrdinals
        ? customOrdinals.map((o) => Boolean(o.addDonation))
        : assignDonationFlags(supportedExecutionPlan, normalized.ticketPurchases?.donationPurchaseCount);
      const donatingCount = donationFlags.filter(Boolean).length;
      const hasBrowserCards = supportedExecutionPlan.some((method) => shouldUseBrowserCheckout(method));
      const checkoutPool = hasBrowserCards
        ? await createReusableCheckoutWorkerPool(page, concurrency, { blockNonEssential: !options.requiresInteractiveRecaptcha })
        : null;
      process.stderr.write(`[fallback] Ticket purchase execution plan: ${supportedExecutionPlan.length} supported purchase(s), concurrency=${concurrency}, donating=${donatingCount}, skipDirectStripe=${Boolean(options.skipDirectStripe)}\n`);
      const ticketStartedAt = Date.now();
      let purchaseResults = [];
      try {
        purchaseResults = await mapWithConcurrency(supportedExecutionPlan, concurrency, async (paymentMethod, idx) => {
          const purchaseOrdinal = customOrdinals ? Number(customOrdinals[idx].purchaseIndex) : idx;
          const purchaseTarget = resolvePostCreatePurchaseTargetForOrdinal(resolvedTarget, purchaseOrdinal);
          const useApi = !shouldUseBrowserCheckout(paymentMethod);
          const addDonation = donationFlags[idx] === true;
          try {
            const result = await withRetry(
              () => (useApi
                ? performApiTicketPurchase(page, baseUrl, eventSlug, normalized, purchaseTarget, paymentMethod, purchaseOrdinal)
                : performSeededTicketPurchase(page, baseUrl, eventSlug, normalized, purchaseTarget, purchaseOrdinal, addDonation, {
                  ...options,
                  checkoutPool,
                })),
              {
                attempts: options.requiresInteractiveRecaptcha ? 1 : 3,
                shouldRetry: (err) => !err?.ticketPageUnavailable,
                onRetry: (err, attempt) => process.stderr.write(
                  `[fallback] Purchase ${purchaseOrdinal + 1} attempt ${attempt} failed (${err.message}); retrying…\n`,
                ),
              },
            );
            return {
              applied: {
              section: 'ticketPurchase',
              formName: resolvedTarget.formName,
              target: purchaseTarget.targetLabel,
              paymentMethod,
              via: result.via || (useApi ? 'api' : 'browser-ui'),
              purchaserEmail: result.purchaser.email,
              guests: result.guestCount,
              donation: result.donationApplied ? normalized.ticketPurchases.donationAmount : 0,
              },
              warning: result.warning ? {
                section: 'ticketPurchase',
                formName: resolvedTarget.formName,
                target: purchaseTarget.targetLabel,
                message: result.warning,
              } : null,
            };
          } catch (error) {
            return {
              warning: {
              section: 'ticketPurchase',
              formName: resolvedTarget.formName,
              target: purchaseTarget.targetLabel,
              message: `Purchase ${purchaseOrdinal + 1} failed: ${error.message}`,
              },
              skipped: {
              section: 'ticketPurchase',
              formName: resolvedTarget.formName,
              target: purchaseTarget.targetLabel,
              reason: `purchase ${purchaseOrdinal + 1} failed`,
              },
            };
          }
        });
      } finally {
        if (checkoutPool) await checkoutPool.close().catch(() => undefined);
      }
      purchaseResults.forEach((result) => {
        if (!result) return;
        if (result.applied) applied.push(result.applied);
        if (result.warning) warnings.push(result.warning);
        if (result.skipped) skipped.push(result.skipped);
      });
      process.stderr.write(`[fallback] Ticket purchase activity completed in ${elapsedSeconds(ticketStartedAt)}s\n`);
    }
  } else {
    skipped.push({ section: 'ticketPurchase', reason: 'disabled' });
  }

  const eligibleBidders = (Array.isArray(bidders) ? bidders : [])
    .filter((bidder) => Number(bidder?.id) > 0);
  const auctionItems = filterPostCreateAuctionItems(items, normalized.auctionActivity);
  const donationItems = filterPostCreateDonationItems(items);
  const browser = page.context().browser();
  const bidderSessions = browser
    ? createBidderSessionCache((bidderId) => authenticateAsBidder(page, browser, bidderId, eventSlug, baseUrl))
    : null;

  try {
    if (normalized.auctionActivity?.enabled) {
      if (eligibleBidders.length === 0) {
        skipped.push({ section: 'auctionActivity', reason: 'no bidders available for impersonation' });
      } else if (auctionItems.length === 0) {
        skipped.push({ section: 'auctionActivity', reason: 'no eligible silent/live items were created' });
      } else if (!bidderSessions) {
        skipped.push({ section: 'auctionActivity', reason: 'browser context unavailable for bidder impersonation' });
      } else {
        const auctionStartedAt = Date.now();
        const totalBidActions = Math.max(0, Number(normalized.auctionActivity.bidCount) || 0)
          + Math.max(0, Number(normalized.auctionActivity.maxBidCount) || 0);
        const pools = buildAuctionActivityPools(eligibleBidders, auctionItems, totalBidActions);
        const activeBidders = pools.activeBidders.length ? pools.activeBidders : eligibleBidders;
        const hotItems = pools.hotItems.length ? pools.hotItems : auctionItems;
        const itemState = new Map();
        const itemBidCounts = new Map();
        const itemBidderHistory = new Map();
        const lastBidderByItem = new Map();
        const runBidAction = async (actionIndex, type) => {
          const item = chooseAuctionItem(hotItems, itemBidCounts);
          const bidder = chooseBidderForAuctionItem(activeBidders, item?.id, itemBidderHistory, lastBidderByItem);
          if (!bidder || !item) return;
          const bidIncrement = Math.max(1, Number(item.bid_increment) || 1);
          const current = itemState.get(String(item.id)) || Math.max(Number(item.starting_bid) || bidIncrement, bidIncrement);
          const amount = current;
          const maxAmount = type === 'max'
            ? amount + (bidIncrement * randomIntInclusive(2, 5))
            : null;
          let bidderPage;
          try {
            ({ bidderPage } = await bidderSessions.get(bidder.id));
            await placeBidappBid(bidderPage, baseUrl, eventSlug, item.id, amount, maxAmount);
            itemState.set(String(item.id), (maxAmount || amount) + bidIncrement);
            itemBidCounts.set(String(item.id), (itemBidCounts.get(String(item.id)) || 0) + 1);
            if (!itemBidderHistory.has(String(item.id))) itemBidderHistory.set(String(item.id), new Set());
            itemBidderHistory.get(String(item.id)).add(String(bidder.id));
            lastBidderByItem.set(String(item.id), String(bidder.id));
            applied.push({
              section: 'auctionActivity',
              mode: type === 'max' ? 'maxBid' : 'bid',
              bidder: buildBidderDisplayName(bidder),
              item: item.item_name || `Item ${item.id}`,
              amount,
              maxAmount,
            });
          } catch (error) {
            warnings.push({
              section: 'auctionActivity',
              bidder: buildBidderDisplayName(bidder),
              item: item.item_name || `Item ${item.id}`,
              message: `Bid failed: ${error.message}`,
            });
            await bidderSessions.discard(bidder.id);
          }
        };

        for (let index = 0; index < (normalized.auctionActivity.bidCount || 0); index += 1) {
          await runBidAction(index, 'fast');
        }
        for (let index = 0; index < (normalized.auctionActivity.maxBidCount || 0); index += 1) {
          await runBidAction(index + (normalized.auctionActivity.bidCount || 0), 'max');
        }
        process.stderr.write(`[fallback] Auction activity completed in ${elapsedSeconds(auctionStartedAt)}s\n`);
      }
    }

    if (normalized.donationActivity?.enabled) {
      if (eligibleBidders.length === 0) {
        skipped.push({ section: 'donationActivity', reason: 'no bidders available for impersonation' });
      } else if (donationItems.length === 0) {
        skipped.push({ section: 'donationActivity', reason: 'no donation items were created' });
      } else if (!bidderSessions) {
        skipped.push({ section: 'donationActivity', reason: 'browser context unavailable for bidder impersonation' });
      } else {
        const donationStartedAt = Date.now();
        const donationCount = Math.max(0, Number(normalized.donationActivity.donationCount) || 0);
        for (let index = 0; index < donationCount; index += 1) {
          const bidder = pickRoundRobin(eligibleBidders, index);
          const item = pickRoundRobin(donationItems, index);
          const amount = randomIntInclusive(
            Math.max(1, Number(normalized.donationActivity.amountMin) || 1),
            Math.max(1, Number(normalized.donationActivity.amountMax) || 1),
          );
          const isAnonymous = Math.random() * 100 < (Number(normalized.donationActivity.anonymousRate) || 0);
          let bidderPage;
          try {
            ({ bidderPage } = await bidderSessions.get(bidder.id));
            await placeBidappDonation(bidderPage, baseUrl, eventSlug, item.id, amount, isAnonymous);
            applied.push({
              section: 'donationActivity',
              bidder: buildBidderDisplayName(bidder),
              item: item.item_name || `Donation ${item.id}`,
              amount,
              anonymous: isAnonymous,
            });
          } catch (error) {
            warnings.push({
              section: 'donationActivity',
              bidder: buildBidderDisplayName(bidder),
              item: item.item_name || `Donation ${item.id}`,
              message: `Donation failed: ${error.message}`,
            });
            await bidderSessions.discard(bidder.id);
          }
        }
        process.stderr.write(`[fallback] Donation activity completed in ${elapsedSeconds(donationStartedAt)}s\n`);
      }
    }

    if (normalized.butlerCheckouts?.enabled) {
      if (eligibleBidders.length === 0) {
        skipped.push({ section: 'butlerCheckouts', reason: 'no seeded bidders to check out' });
      } else {
        const butlerStartedAt = Date.now();
        await applyButlerCheckouts(page, baseUrl, normalized.butlerCheckouts, eligibleBidders, applied, skipped, warnings);
        process.stderr.write(`[fallback] Butler checkout activity completed in ${elapsedSeconds(butlerStartedAt)}s\n`);
      }
    }
  } finally {
    await bidderSessions?.closeAll();
  }

  if (!applied.length && !skipped.length) {
    skipped.push({ section: 'postCreateActivity', reason: 'no configured activity was applied' });
  }

  process.stderr.write(`[fallback] Post-create activity applied=${applied.length}, skipped=${skipped.length}, warnings=${warnings.length}\n`);
  return { applied, skipped, warnings };
}

async function applyTicketPages(page, baseUrl, eventId, eventSlug, ticketPages) {
  const normalized = ticketPages || {};
  if (normalized.enabled === false) {
    return { applied: [], skipped: [{ section: 'ticketPages', reason: 'disabled' }], warnings: [] };
  }

  const plans = buildTicketPagePlans(normalized);
  if (plans.length === 0) {
    return { applied: [], skipped: [{ section: 'ticketPages', reason: 'no pages configured' }], warnings: [] };
  }

  await switchToEvent(page, baseUrl, eventId);
  const applied = [];
  const skipped = [];
  const warnings = [];

  for (const plan of plans) {
    const pageConfig = plan.page || {};
    let currentFormName = plan.initialFormName;

    process.stderr.write(`[fallback] Preparing ticket page "${plan.targetFormName}"...\n`);
    if (!currentFormName) {
      currentFormName = await createNewTicketPage(page, baseUrl);
      applied.push({ section: 'ticketPageForm', action: 'create', formName: currentFormName });
    }

    if (currentFormName !== plan.targetFormName) {
      const renameResult = await renameTicketPage(page, baseUrl, currentFormName, plan.targetFormName);
      if (renameResult.applied) applied.push({ section: 'ticketPageForm', action: 'rename', from: currentFormName, to: plan.targetFormName });
      else skipped.push(renameResult);
      currentFormName = plan.targetFormName;
    }

    const settingsResult = await applyTicketPageSettings(page, baseUrl, currentFormName, pageConfig);
    applied.push(...settingsResult.applied.map((entry) => ({ ...entry, section: 'ticketPageSettings', formName: currentFormName })));
    skipped.push(...settingsResult.skipped.map((entry) => ({ ...entry, section: 'ticketPageSettings', formName: currentFormName })));
    warnings.push(...settingsResult.warnings.map((entry) => ({ ...entry, section: 'ticketPageSettings', formName: currentFormName })));

    await page.goto(`${baseUrl}/admin/modify_tickets.php?form_name=${encodeURIComponent(currentFormName)}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#all_tickets_wrapper', { state: 'visible', timeout: 10000 });
    const ticketFormId = await page.locator('#i_ticket_form_id').inputValue();
    const createdTargets = {
      individual: [],
      sponsor: [],
      underwriting: [],
    };

    for (const ticket of Array.isArray(pageConfig.individualTickets) ? pageConfig.individualTickets : []) {
      const saveResult = await createTicketRecord(page, {
        addButtonName: 'Add Ticket',
        formVisibleSelector: '#individual_ticket_form',
        saveResponseSubstring: '/ajax/post_individual_ticket.php',
        fields: {
          '#onblur_i-name': String(ticket.name || 'Ticket'),
          '#onblur_i-price': String(ticket.price ?? 0),
          '#onblur_i-fmv': String(ticket.fairMarketValue ?? 0),
          '#onblur_i-qty': String(ticket.ticketsPerPurchase ?? 1),
          '#onblur_i-availability': String(ticket.availability ?? 0),
        },
        completeButtonName: 'Complete and Go Back',
      });
      await setSelectValue(page, '#onchange_i-visible', ticket.visible === false ? '0' : '1');
      const ticketId = extractCreatedTicketId(saveResult);
      if (ticketId) {
        createdTargets.individual.push({ id: ticketId, name: ticket.name || 'Ticket' });
        for (const question of Array.isArray(ticket.customQuestions) ? ticket.customQuestions : []) {
          await saveCustomQuestion(page, 'individual-ticket', ticketId, question);
          applied.push({ section: 'ticketPageCustomQuestion', type: 'individual', formName: currentFormName, record: ticket.name || 'Ticket', question: question.question || 'Custom question' });
        }
      }
      applied.push({ section: 'ticketPageRecord', type: 'individual', formName: currentFormName, name: ticket.name || 'Ticket' });
    }

    for (const sponsor of Array.isArray(pageConfig.sponsors) ? pageConfig.sponsors : []) {
      const saveResult = await createTicketRecord(page, {
        addButtonName: 'Add Sponsor Level',
        formVisibleSelector: '#sponsor_ticket_form',
        saveResponseSubstring: '/ajax/post_sponsor_ticket.php',
        fields: {
          '#onblur_s-title': String(sponsor.title || 'Sponsor'),
          '#onblur_s-price': String(sponsor.price ?? 0),
          '#onblur_s-fmv': String(sponsor.fairMarketValue ?? 0),
          '#onblur_s-ticket': String(sponsor.ticketsPerPurchase ?? 0),
          '#onblur_s-availability': String(sponsor.availability ?? 0),
        },
        completeButtonName: 'Complete and Go Back',
      });
      await setSelectValue(page, '#onchange_s-visible', sponsor.visible === false ? '0' : '1');
      const sponsorId = extractCreatedTicketId(saveResult);
      if (sponsorId) {
        createdTargets.sponsor.push({ id: sponsorId, name: sponsor.title || 'Sponsor' });
        for (const question of Array.isArray(sponsor.customQuestions) ? sponsor.customQuestions : []) {
          await saveCustomQuestion(page, 'sponsor-ticket', sponsorId, question);
          applied.push({ section: 'ticketPageCustomQuestion', type: 'sponsor', formName: currentFormName, record: sponsor.title || 'Sponsor', question: question.question || 'Custom question' });
        }
      }
      applied.push({ section: 'ticketPageRecord', type: 'sponsor', formName: currentFormName, name: sponsor.title || 'Sponsor' });
    }

    for (const underwriting of Array.isArray(pageConfig.underwriting) ? pageConfig.underwriting : []) {
      const saveResult = await createTicketRecord(page, {
        addButtonName: 'Add Underwriting',
        formVisibleSelector: '#underwriting_ticket_form',
        saveResponseSubstring: '/ajax/post_underwriting_ticket.php',
        fields: {
          '#onblur_u-title': String(underwriting.title || 'Underwriting'),
          '#onblur_u-price': String(underwriting.price ?? 0),
          '#onblur_u-fmv': String(underwriting.fairMarketValue ?? 0),
          '#onblur_u-availability': String(underwriting.availability ?? 0),
        },
        completeButtonName: 'Complete and Go Back',
      });
      await setSelectValue(page, '#onchange_u-visible', underwriting.visible === false ? '0' : '1');
      const underwritingId = extractCreatedTicketId(saveResult);
      if (underwritingId) {
        createdTargets.underwriting.push({ id: underwritingId, name: underwriting.title || 'Underwriting' });
        for (const question of Array.isArray(underwriting.customQuestions) ? underwriting.customQuestions : []) {
          await saveCustomQuestion(page, 'underwriting-ticket', underwritingId, question);
          applied.push({ section: 'ticketPageCustomQuestion', type: 'underwriting', formName: currentFormName, record: underwriting.title || 'Underwriting', question: question.question || 'Custom question' });
        }
      }
      applied.push({ section: 'ticketPageRecord', type: 'underwriting', formName: currentFormName, name: underwriting.title || 'Underwriting' });
    }

    for (const selection of Array.isArray(pageConfig.selections) ? pageConfig.selections : []) {
      const selectable = resolveSelectionSelectable(selection, createdTargets, ticketFormId);
      if (selectable.warning) {
        warnings.push({ section: 'ticketPageSelection', formName: currentFormName, name: selection.name || 'Selection', message: selectable.warning });
      }
      const selectionResult = await saveSelection(page, ticketFormId, selection, selectable);
      applied.push({
        section: 'ticketPageSelection',
        formName: currentFormName,
        name: selection.name || 'Selection',
        id: selectionResult?.id || null,
        showOn: selectable.label,
      });
    }

    warnings.push(...collectTicketPageWarnings(pageConfig, currentFormName));
  }

  const firstFormName = plans[0]?.targetFormName || 'tix';
  const publicUrl = ticketPagePublicUrl(baseUrl, eventSlug, firstFormName);
  process.stderr.write(`[fallback] Ticket pages applied=${applied.length}, skipped=${skipped.length}, warnings=${warnings.length}\n`);
  return { applied, skipped, warnings, publicUrl, primaryFormName: firstFormName };
}

function mapCreatedItemsByIndex(items, indexKey) {
  return new Map(
    (Array.isArray(items) ? items : [])
      .filter((item) => item && item.id)
      .map((item) => [Number(item[indexKey]), item]),
  );
}

function resolveAttachedItemsForPage(page, itemConfig) {
  const bulkIndexes = Array.isArray(page?.[itemConfig.bulkIndexKey]) ? page[itemConfig.bulkIndexKey] : [];
  const exactIndexes = Array.isArray(page?.[itemConfig.exactIndexKey]) ? page[itemConfig.exactIndexKey] : [];
  const bulkResolvedItems = bulkIndexes
    .map((bulkIndex) => itemConfig.byBulkIndex.get(Number(bulkIndex)) || null)
    .filter(Boolean);
  const exactResolvedItems = exactIndexes
    .map((exactIndex) => itemConfig.byExactIndex.get(Number(exactIndex)) || null)
    .filter(Boolean);
  return {
    resolvedItems: [...bulkResolvedItems, ...exactResolvedItems],
    missingBulkIndexes: bulkIndexes.filter((bulkIndex) => !itemConfig.byBulkIndex.has(Number(bulkIndex))),
    missingExactIndexes: exactIndexes.filter((exactIndex) => !itemConfig.byExactIndex.has(Number(exactIndex))),
  };
}

function buildTicketPageItemAttachmentPlans(ticketPages, quantityItems, donationItems) {
  const pages = Array.isArray(ticketPages?.pages) ? ticketPages.pages : [];
  const quantityConfig = {
    type: 'quantity',
    bulkIndexKey: 'quantityItemBulkIndexes',
    exactIndexKey: 'quantityItemExactIndexes',
    byBulkIndex: mapCreatedItemsByIndex(quantityItems, 'bulkIndex'),
    byExactIndex: mapCreatedItemsByIndex(quantityItems, 'exactIndex'),
  };
  const donationConfig = {
    type: 'donation',
    bulkIndexKey: 'donationItemBulkIndexes',
    exactIndexKey: 'donationItemExactIndexes',
    byBulkIndex: mapCreatedItemsByIndex(donationItems, 'bulkIndex'),
    byExactIndex: mapCreatedItemsByIndex(donationItems, 'exactIndex'),
  };

  return pages.flatMap((page, pageIndex) => {
    const quantity = resolveAttachedItemsForPage(page, quantityConfig);
    const donation = resolveAttachedItemsForPage(page, donationConfig);
    return [{
      pageIndex,
      formName: String(page?.formName || '').trim() || 'tix',
      resolvedItems: [...quantity.resolvedItems, ...donation.resolvedItems],
      missingQuantityBulkIndexes: quantity.missingBulkIndexes,
      missingQuantityExactIndexes: quantity.missingExactIndexes,
      missingDonationBulkIndexes: donation.missingBulkIndexes,
      missingDonationExactIndexes: donation.missingExactIndexes,
    }];
  });
}

async function applyQuantityItemTier(page, item, csrfToken) {
  const tiers = Array.isArray(item?.quantity_tiers) ? item.quantity_tiers : [];
  const applied = [];
  const skipped = [];

  for (const tier of tiers) {
    const quantity = Math.max(1, Number(tier?.quantity) || 0);
    const price = Math.max(0, Number(tier?.price) || 0);
    if (!quantity) {
      skipped.push({ section: 'quantityItemTier', itemId: String(item.id), reason: 'missing quantity' });
      continue;
    }

    const result = await postAdminForm(page, '/ajax/admin/manage-items.php', {
      action: 'set_item_quantity',
      id: 'new',
      quantity: String(quantity),
      price: String(price),
      item_id: String(item.id),
    }, csrfToken ? { 'X-CSRF-TOKEN': csrfToken } : {});

    if (result.status >= 400 || result.body?.success === false) {
      throw new Error(result.body?.message || `Quantity tier save failed for item ${item.id}`);
    }

    applied.push({
      section: 'quantityItemTier',
      itemId: String(item.id),
      itemName: item.item_name || 'Quantity item',
      quantity,
      price,
    });
  }

  return { applied, skipped };
}

async function syncTicketPageItems(page, baseUrl, formName, resolvedItems) {
  await page.goto(`${baseUrl}/admin/ticket_form.php?form_name=${encodeURIComponent(formName)}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#onblur-form_title', { state: 'visible', timeout: 10000 });

  const ticketFormId = await page.locator('#ticket-form-id').inputValue();
  const itemIds = resolvedItems.map((item) => String(item.id));
  const result = await page.evaluate(async ({ formId, ids }) => {
    const body = new URLSearchParams();
    body.append('action', 'sync-items');
    body.append('formId', String(formId));
    for (const id of ids) body.append('itemIds[]', String(id));

    const response = await fetch('/ajax/admin/ticket-form.php', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: body.toString(),
    });
    const text = await response.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch (_) {
      json = { success: false, message: text };
    }
    return { status: response.status, body: json };
  }, { formId: ticketFormId, ids: itemIds });

  if (result.status >= 400 || result.body?.success === false) {
    throw new Error(result.body?.message || `Quantity item sync failed for ticket page ${formName}`);
  }

  return {
    section: 'ticketPageItems',
    formName,
    ticketFormId: String(ticketFormId),
    itemIds,
  };
}

async function applyPostItemConfig(payload) {
  const playwright = requirePlaywright();
  const browserType = playwright[payload.browser || 'chromium'];
  if (!browserType?.launch) {
    throw new Error(`Unsupported Playwright browser: ${payload.browser}`);
  }

  const browser = await browserType.launch({
    headless: !HEADED,
    args: ['--ignore-certificate-errors'],
  });
  const page = await browser.newPage();

  try {
    await loginToAdminSession(page, payload);
    await ensureSessionEventContext(page, payload);
    const csrfToken = await fetchCsrfTokenFromButler(page, payload);
    await switchToEvent(page, payload.baseUrl, payload.eventId);

    const applied = [];
    const skipped = [];
    const warnings = [];
    const quantityItems = Array.isArray(payload.quantityItems) ? payload.quantityItems : [];
    const donationItems = Array.isArray(payload.donationItems) ? payload.donationItems : [];

    for (const item of quantityItems) {
      const result = await applyQuantityItemTier(page, item, csrfToken);
      applied.push(...result.applied);
      skipped.push(...result.skipped);
    }

    const plans = buildTicketPageItemAttachmentPlans(payload.ticketPages, quantityItems, donationItems);
    for (const plan of plans) {
      if (plan.missingQuantityBulkIndexes.length > 0) {
        warnings.push({
          section: 'ticketPageQuantityItems',
          formName: plan.formName,
          message: `Some selected bulk quantity items were not created: bulk indexes ${plan.missingQuantityBulkIndexes.join(', ')}`,
        });
      }
      if (plan.missingQuantityExactIndexes.length > 0) {
        warnings.push({
          section: 'ticketPageQuantityItems',
          formName: plan.formName,
          message: `Some selected quantity items were not created: exact indexes ${plan.missingQuantityExactIndexes.join(', ')}`,
        });
      }
      if (plan.missingDonationBulkIndexes.length > 0) {
        warnings.push({
          section: 'ticketPageDonationItems',
          formName: plan.formName,
          message: `Some selected bulk donation items were not created: bulk indexes ${plan.missingDonationBulkIndexes.join(', ')}`,
        });
      }
      if (plan.missingDonationExactIndexes.length > 0) {
        warnings.push({
          section: 'ticketPageDonationItems',
          formName: plan.formName,
          message: `Some selected donation items were not created: exact indexes ${plan.missingDonationExactIndexes.join(', ')}`,
        });
      }

      if (plan.resolvedItems.length === 0) continue;
      applied.push(await syncTicketPageItems(page, payload.baseUrl, plan.formName, plan.resolvedItems));
    }

    return {
      ok: true,
      eventId: String(payload.eventId),
      postItemConfig: { applied, skipped, warnings },
    };
  } finally {
    await browser.close().catch(() => undefined);
  }
}

/**
 * Create an event via the admin AJAX endpoint.
 *
 * Mirrors clickbid-tests/tests/setup/event-setup.spec.ts Phase 0:
 *   - Grabs CSRF token from a butler page meta tag
 *   - POSTs to /ajax/admin/organization/events.php with action=create-event
 *   - Parses the JSON response for the new event ID and slug
 */
async function createEventViaAdmin(payload) {
  const playwright = requirePlaywright();
  const browserType = playwright[payload.browser || 'chromium'];
  if (!browserType?.launch) {
    throw new Error(`Unsupported Playwright browser: ${payload.browser}`);
  }

  const browser = await browserType.launch({
    headless: !HEADED,
    args: ['--ignore-certificate-errors'],
  });
  const page = await browser.newPage();

  try {
    await loginToAdminSession(page, payload);
    await ensureSessionEventContext(page, payload);
    const csrfToken = await fetchCsrfTokenFromButler(page, payload);

    // ── Step 4: Create event via AJAX ──────────────────────────────────
    // POST to /ajax/admin/organization/events.php with action=create-event.
    // This is the same endpoint the admin wizard form submits to, but called
    // directly — no multi-step wizard navigation needed.
    const eventCreateForm = {
      action: 'create-event',
      reuseKeyword: '',  // empty = create new event (don't reuse existing keyword)
      keyword: payload.event.slug,
      eventName: payload.event.name,
      eventStartDate: toDateOnly(payload.event.startDate),
      eventClosingDate: toDateOnly(payload.event.endDate),
      eventOnCallDate: toDateOnly(payload.event.onCallDate || payload.event.endDate || payload.event.startDate),
      timeZone: payload.event.timezone || 'America/Chicago',
      openAuctionEarly: 'true',
      firstName: payload.event.contactFirstName,
      lastName: payload.event.contactLastName,
      email: payload.event.contactEmail,
      phone: payload.event.contactPhone,
      // Don't copy anything from an existing event — start clean
      copyFromEvent: '0',
      copyAuctionSettings: 'false',
      copyBidders: 'false',
      copyItems: 'false',
      copyLandingPage: 'false',
      copyTicketPages: 'false',
      copyTableSeating: 'false',
      moveTicketSales: 'false',
      copyComposedTexts: 'false',
      copyComposedEmails: 'false',
      copyMerchantAccount: 'false',
      copyCustomCss: 'false',
    };
    process.stderr.write(
      `[fallback] Submitting admin event create AJAX: keyword=${eventCreateForm.keyword}, ` +
      `start=${eventCreateForm.eventStartDate}, closing=${eventCreateForm.eventClosingDate}, ` +
      `onCall=${eventCreateForm.eventOnCallDate}, timezone=${eventCreateForm.timeZone}, ` +
      `contact=${eventCreateForm.email}, phone=${eventCreateForm.phone}\n`
    );
    const createEventResponse = await page.request.post(`${payload.baseUrl}/ajax/admin/organization/events.php`, {
      form: eventCreateForm,
      headers: {
        'X-Requested-With': 'XMLHttpRequest',
      },
    });
    let result = await parseApiResponseBody(createEventResponse);

    if (typeof result === 'string') {
      const responseText = result.trim();
      const failureMessage =
        `AJAX event creation returned non-JSON response ` +
        `(HTTP ${createEventResponse.status()}, ${createEventResponse.url()}): ` +
        `${responseText ? responseText.slice(0, 1000) : '(empty response)'}`;
      result = await recoverCreatedEventFromFailedAdminResponse(page, payload, failureMessage);
      if (!result) {
        try {
          result = await createEventViaAdminWizard(page, payload, failureMessage);
        } catch (wizardError) {
          throw new Error(await describeFailedEventCreation(page, payload, `${failureMessage} Wizard fallback also failed: ${wizardError.message}`));
        }
      }
    }

    if (!createEventResponse.ok()) {
      const failureMessage = `AJAX event creation failed with HTTP ${createEventResponse.status()}: ${JSON.stringify(result)}`;
      const recovered = await recoverCreatedEventFromFailedAdminResponse(page, payload, failureMessage);
      if (!recovered) {
        try {
          result = await createEventViaAdminWizard(page, payload, failureMessage);
        } catch (wizardError) {
          throw new Error(await describeFailedEventCreation(page, payload, `${failureMessage} Wizard fallback also failed: ${wizardError.message}`));
        }
      } else {
        result = recovered;
      }
    }

    if (!result.success) {
      const rawMessage = result.message || JSON.stringify(result);
      if (/keyword/i.test(rawMessage) && /already/i.test(rawMessage)) {
        throw new Error(
          `Event keyword "${payload.event.slug}" is already in use on ClickBid. ` +
          `Change the Event keyword in the Event Details section and try again.`
        );
      }
      throw new Error(`AJAX event creation failed: ${rawMessage}`);
    }

    const eventId = String(result.id ?? result.data?.id);
    const eventSlug = result.slug ?? result.data?.slug ?? payload.event.slug;

    if (!eventId) {
      throw new Error(
        `AJAX event creation returned success but no event ID. Response: ${JSON.stringify(result)}`
      );
    }

    let auctionSettingsResult = null;
    if (payload.auctionSettings && payload.auctionSettings.enabled !== false) {
      auctionSettingsResult = await applyAuctionSettings(page, payload.baseUrl, eventId, eventSlug, payload.auctionSettings);
    }

    let ticketPagesResult = null;
    if (payload.ticketPages && payload.ticketPages.enabled) {
      ticketPagesResult = await applyTicketPages(page, payload.baseUrl, eventId, eventSlug, payload.ticketPages);
    }
    return {
      ok: true,
      eventId,
      eventSlug,
      eventName: payload.event.name,
      adminUrl: `${payload.baseUrl}/events/${eventSlug}`,
      publicUrl: ticketPagesResult?.publicUrl || ticketPagePublicUrl(payload.baseUrl, eventSlug),
      auctionSettings: auctionSettingsResult,
      ticketPages: ticketPagesResult,
    };
  } catch (err) {
    // Screenshot on failure for diagnostics
    const pathMod = require('path');
    const logDir = LOG_DIR;
    try {
      const fs = require('fs');
      if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const screenshotPath = pathMod.join(logDir, `fallback-failure-${ts}.png`);
      await page.screenshot({ path: screenshotPath, fullPage: true });
      process.stderr.write(`\n[Screenshot saved: ${screenshotPath}]\n`);
    } catch (_) {
      // best-effort — don't mask the original error
    }
    throw err;
  } finally {
    await browser.close().catch(() => undefined);
  }
}

// The test environments' create-payment guard shows a reCAPTCHA to Playwright's bundled
// Chromium, which tells the page it is automated. Installed Chrome with that flag off was
// not challenged (cbodev2, 2026-12-05), so captcha runs use it when it will start.
async function launchCheckoutBrowser(browserType, { headed = false, captchaRun = false } = {}) {
  const bundled = { headless: !headed, args: ['--ignore-certificate-errors'] };
  if (captchaRun && browserType.name() === 'chromium') {
    try {
      return await browserType.launch({
        ...bundled,
        channel: 'chrome',
        args: [...bundled.args, '--disable-blink-features=AutomationControlled'],
        ignoreDefaultArgs: ['--enable-automation'],
      });
    } catch (err) {
      process.stderr.write(`[fallback] Could not start installed Chrome (${String(err.message).split('\n')[0]}); using bundled Chromium, so a reCAPTCHA is likely.\n`);
    }
  }
  return browserType.launch(bundled);
}

async function applyStandalonePostCreateActivity(payload) {
  const playwright = requirePlaywright();
  const browserType = playwright[payload.browser || 'chromium'];
  if (!browserType?.launch) {
    throw new Error(`Unsupported Playwright browser: ${payload.browser}`);
  }

  const pca = payload.postCreateActivity || {};
  const needsAdminSession = !(
    payload.skipAdminLogin
    && payload.publicTicketUrl
    && !pca.auctionActivity?.enabled
    && !pca.donationActivity?.enabled
    && !pca.butlerCheckouts?.enabled
  );

  const browser = await launchCheckoutBrowser(browserType, {
    headed: HEADED || Boolean(payload.headed),
    captchaRun: Boolean(payload.requiresInteractiveRecaptcha),
  });
  const page = await browser.newPage();

  try {
    if (needsAdminSession) {
      await loginToAdminSession(page, payload);
      await ensureSessionEventContext(page, payload);
      await switchToEvent(page, payload.baseUrl, payload.eventId);
    } else {
      process.stderr.write(`[fallback] Skipping admin login for scoped public ticket checkout: ${payload.publicTicketUrl}\n`);
    }
    const result = await applyPostCreateActivity(
      page,
      payload.baseUrl,
      payload.eventSlug,
      payload.postCreateActivity,
      payload.ticketPages,
      payload.bidders,
      payload.items,
      {
        publicTicketUrl: payload.publicTicketUrl || '',
        skipDirectStripe: Boolean(payload.skipDirectStripe),
        requiresInteractiveRecaptcha: Boolean(payload.requiresInteractiveRecaptcha),
        purchaseOrdinals: payload.purchaseOrdinals || null,
      },
    );
    return {
      ok: true,
      eventId: String(payload.eventId),
      eventSlug: payload.eventSlug,
      postCreateActivity: result,
    };
  } finally {
    await browser.close().catch(() => undefined);
  }
}

async function main() {
  const payload = JSON.parse(await readStdin());
  const result = payload.action === 'post-item-config'
    ? await applyPostItemConfig(payload)
    : payload.action === 'post-create-activity'
      ? await applyStandalonePostCreateActivity(payload)
      : await createEventViaAdmin(payload);
  process.stdout.write(JSON.stringify(result));
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write((error && error.stack) ? error.stack : String(error));
    process.exit(1);
  });
}

module.exports = {
  applyAuctionSettings,
  applyPostItemConfig,
  applyStandalonePostCreateActivity,
  applyQuantityItemTier,
  assignExistingMerchantAccount,
  buildAuctionActivityPools,
  buildCheckoutPerson,
  buildTicketPurchaseRequestData,
  buildTicketPurchaseSeedData,
  buildTicketPurchaseExecutionPlan,
  buildButlerCheckoutPlan,
  buildButlerCheckoutPostData,
  applyButlerCheckouts,
  readCustomPaymentTypeIds,
  fetchButlerBidderSummary,
  scrapeButlerCheckoutPage,
  buildTicketPageItemAttachmentPlans,
  createBidderSessionCache,
  createReusableCheckoutWorkerPool,
  createTemporaryCheckoutPage,
  shouldBlockNonEssentialResource,
  gotoResolvedPublicTicketPage,
  chooseBidderForAuctionItem,
  filterPostCreateAuctionItems,
  filterPostCreateDonationItems,
  resolveTicketPurchasePaymentSupport,
  seedCustomPaymentTypes,
  navigateTicketPurchaseSection,
  shouldUseBrowserCheckout,
  assignDonationFlags,
  withRetry,
  ticketPurchaseConcurrencyForPlan,
  API_TICKET_PURCHASE_CONCURRENCY,
  CREDIT_CARD_TICKET_PURCHASE_CONCURRENCY,
  createEventViaAdmin,
  ensureSessionEventContext,
  fetchCsrfTokenFromButler,
  findOrganizationEventBySlug,
  readOrganizationEventsSummary,
  loginToAdminSession,
  main,
  readStdin,
  setInputValue,
  setSelectValue,
  syncTicketPageItems,
  switchToEvent,
  waitForLoginOutcome,
  requirePlaywright,
  resolvePlaywrightCandidate,
  buildTicketPagePlans,
  resolvePostCreatePurchaseTarget,
  resolvePostCreatePurchaseTargetForOrdinal,
  resolveSelectionSelectable,
  buildRecaptchaGridRequest,
  pickRecaptchaTiles,
  askJevForRecaptchaTiles,
  solveRecaptcha,
  launchCheckoutBrowser,
  completeTicketCheckout,
  fillStripeCard,
};
