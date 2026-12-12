#!/usr/bin/env node

/**
 * Browser fallback for mkEvent (two narrow jobs only):
 *   1. `create-event`: headed 2FA login (e.g. cboca.io) + admin AJAX/wizard event
 *      creation, saving session cookies for admin-http.cjs to apply setup over HTTP.
 *   2. `post-create-activity`: public ticket credit-card browser checkout handoff
 *      when Direct Stripe HTTP hits a reCAPTCHA gate.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  toDateOnly,
  adminSessionFileName,
  mapWithConcurrency,
  withRetry,
  buildTicketPagePlans,
  adminEventUrl,
  ticketPagePublicUrl,
  resolveSelectionSelectable,
  buildCheckoutPerson,
  buildTicketPurchaseSeedData,
  buildTicketPurchaseRequestData,
  resolvePostCreatePurchaseTarget,
  resolvePostCreatePurchaseTargetForOrdinal,
  buildTicketPurchaseExecutionPlan,
  assignDonationFlags,
  resolveTicketPurchasePaymentSupport,
  buildButlerCheckoutPlan,
  buildButlerCheckoutPostData,
  filterPostCreateAuctionItems,
  filterPostCreateDonationItems,
  buildAuctionActivityPools,
  chooseBidderForAuctionItem,
  buildTicketPageItemAttachmentPlans,
} = require('./src/main/clickbid-helpers.cjs');

// ponytail: MKEVENT_HEADED=1 shows the browser so a human can type a 2FA code.
// Session cookies are saved per host + adminEmail so only the first login prompts.
function isTruthyEnv(val) {
  if (val === undefined || val === null || val === '') return false;
  const normalized = String(val).trim().toLowerCase();
  return normalized !== '0' && normalized !== 'false';
}
const HEADED = isTruthyEnv(process.env.MKEVENT_HEADED);
const LOG_DIR = process.env.MKEVENT_LOG_DIR || path.join(os.tmpdir(), 'mkEvent-logs');
const SESSION_DIR = process.env.MKEVENT_SESSION_DIR || LOG_DIR;
const sessionFileFor = (baseUrl, adminEmail) => path.join(SESSION_DIR, adminSessionFileName(new URL(baseUrl).hostname, adminEmail));
const API_TICKET_PURCHASE_CONCURRENCY = 4;
// Browser/Stripe checkout purchases (credit card, and donation-bearing purchases
// routed there) run in parallel up to this limit. Raised from 2 to 4 to cut
// post-create time; override with MKEVENT_CC_PURCHASE_CONCURRENCY if stage/Stripe
// rate-limits show up (lower it) or the host can handle more (raise it).
const CREDIT_CARD_TICKET_PURCHASE_CONCURRENCY = Math.max(
  1,
  Number(process.env.MKEVENT_CC_PURCHASE_CONCURRENCY) || 6,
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
    'playwright-core',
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


async function waitForLoginOutcome(page, timeout = 30000, { headed = HEADED } = {}) {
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
      if (!headed) return { ok: false, message: '2FA code required. Set MKEVENT_HEADED=1 and enter the code in the browser window.' };
      process.stderr.write('[fallback] 2FA prompt shown - enter the code in the browser window (5 min)...\n');
      await page.waitForURL(/.*\/(select-organization|organizations|events|welcome)/, { timeout: 300000 });
      return { ok: true, url: page.url() };
    });

  const race = Promise.race([urlPromise, errorPromise, twoFactorPromise]);
  // Silence rejections from whichever two branches lose the race (timeout or browser close).
  urlPromise.catch(() => undefined);
  errorPromise.catch(() => undefined);
  twoFactorPromise.catch(() => undefined);
  const result = await race;
  if (!result.ok) {
    throw new Error(`Admin login failed: ${result.message}`);
  }
  return result;
}

async function loginToAdminSession(page, payload, { selectOrg = true, headed = HEADED } = {}) {
  const sessionFile = sessionFileFor(payload.baseUrl, payload.adminEmail);
  const legacySessionFile = sessionFileFor(payload.baseUrl);
  const readableFile = fs.existsSync(sessionFile) ? sessionFile : (fs.existsSync(legacySessionFile) ? legacySessionFile : null);
  if (readableFile) {
    try {
      await page.context().addCookies(JSON.parse(fs.readFileSync(readableFile, 'utf8')).cookies);
      process.stderr.write('[fallback] Loaded saved admin session cookies\n');
    } catch (_) {}
  }
  process.stderr.write(`[fallback] Navigating to login: ${payload.baseUrl}/admin/login.php\n`);
  await page.goto(`${payload.baseUrl}/admin/login.php`, { waitUntil: 'domcontentloaded' });
  process.stderr.write(`[fallback] Login page URL: ${page.url()}\n`);
  if (await page.locator('#username').isVisible()) {
    await page.locator('#username').fill(payload.adminEmail);
    await page.locator('#password').fill(payload.adminPassword);
    await page.locator('#login').click();
    process.stderr.write('[fallback] Login clicked, waiting for post-login navigation...\n');
    await waitForLoginOutcome(page, 30000, { headed });
  } else {
    process.stderr.write('[fallback] Saved session still valid, skipping login\n');
  }
  try {
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    await page.context().storageState({ path: sessionFile });
  } catch (err) {
    process.stderr.write(`[fallback] Warning: could not save admin session cookies (${err.message})\n`);
  }
  process.stderr.write(`[fallback] Post-login URL: ${page.url()}\n`);
  if (selectOrg) {
    await maybeSelectOrganization(page, payload.organizationId);
    process.stderr.write(`[fallback] After org selection, URL: ${page.url()}\n`);
  }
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

function elapsedSeconds(startedAt) {
  return ((Date.now() - startedAt) / 1000).toFixed(1);
}

async function acceptCookieBannerIfPresent(page) {
  const acceptButton = page.getByRole('button', { name: 'Accept' });
  if (typeof acceptButton.count === 'function' && await acceptButton.count() === 0) return;
  const target = typeof acceptButton.first === 'function' ? acceptButton.first() : acceptButton;
  if (await target.isVisible({ timeout: 250 }).catch(() => false)) {
    await target.click({ timeout: 1000 }).catch(() => undefined);
  }
}

async function gotoResolvedPublicTicketPage(page, publicUrl) {
  if (!publicUrl) {
    throw new Error('Cannot open public ticket checkout because no public ticket URL was resolved.');
  }
  // Use domcontentloaded instead of load + 10s networkidle — Stripe/analytics beacons
  // keep network active for seconds, while setTicketQuantityByIndex already waits for
  // the rendered "Add" button before interacting.
  await page.goto(publicUrl, { waitUntil: 'domcontentloaded' });
  process.stderr.write(`[fallback] Public ticket checkout landed at: ${page.url()}\n`);
  await acceptCookieBannerIfPresent(page);
}

// Keep headed CC checkout windows off-screen in normal state rather than minimized:
// Windows DWM throttles requestAnimationFrame on minimized windows (~1Hz), which
// makes Playwright's actionability checks slow down every click. Moving the window
// off-screen at (-32000, -32000) keeps full 60fps rendering while staying invisible
// across any monitor layout, and snaps it back onscreen if a CAPTCHA appears.
const HIDDEN_WINDOW_BOUNDS = Object.freeze({ left: -32000, top: -32000, width: 1280, height: 900, windowState: 'normal' });
const VISIBLE_WINDOW_BOUNDS = Object.freeze({ left: 120, top: 80, width: 1280, height: 900, windowState: 'normal' });

async function setCheckoutWindowState(page, mode) {
  try {
    const context = typeof page?.context === 'function' ? page.context() : null;
    if (!context || typeof context.newCDPSession !== 'function') return false;
    const cdp = await context.newCDPSession(page);
    try {
      const target = await cdp.send('Browser.getWindowForTarget');
      const windowId = target?.windowId;
      if (!windowId) return false;
      const isHide = mode === 'hidden' || mode === 'minimized';
      const bounds = isHide ? { ...HIDDEN_WINDOW_BOUNDS } : { ...VISIBLE_WINDOW_BOUNDS };
      await cdp.send('Browser.setWindowBounds', { windowId, bounds });
      if (!isHide && typeof page.bringToFront === 'function') {
        await page.bringToFront().catch(() => undefined);
      }
      return true;
    } finally {
      await cdp.detach().catch(() => undefined);
    }
  } catch (_) {
    return false;
  }
}

function shouldBlockAnalyticsOrMedia(urlStr, resourceType) {
  const type = String(resourceType || '').toLowerCase();
  const url = String(urlStr || '').toLowerCase();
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
  return type === 'media'
    || type === 'font'
    || url.includes('googletagmanager.com')
    || url.includes('google-analytics.com')
    || url.includes('doubleclick.net')
    || url.includes('hotjar.com')
    || url.includes('intercom.io')
    || url.includes('connect.facebook.net');
}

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

async function createReusableCheckoutWorkerPool(browserOrPage, size, { blockNonEssential = true, hideUntilCaptcha = false } = {}) {
  const browser = typeof browserOrPage?.newContext === 'function'
    ? browserOrPage
    : (typeof browserOrPage?.context === 'function' && typeof browserOrPage.context()?.browser === 'function'
      ? browserOrPage.context().browser()
      : null);
  if (!browser || typeof browser.newContext !== 'function') {
    return null;
  }
  const slotCount = Math.max(1, Number(size) || 1);
  const idle = [];
  const all = [];
  const waiters = [];
  let closed = false;

  const createSlot = async () => {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    try {
      if (typeof context.route === 'function') {
        const shouldBlock = blockNonEssential ? shouldBlockNonEssentialResource : shouldBlockAnalyticsOrMedia;
        await context.route('**/*', (route) => {
          const req = route.request();
          if (shouldBlock(req.url(), req.resourceType())) {
            return route.abort();
          }
          return route.continue();
        });
      }
      const page = await context.newPage();
      if (hideUntilCaptcha) {
        await setCheckoutWindowState(page, 'hidden');
      }
      return { context, page };
    } catch (err) {
      await context.close().catch(() => undefined);
      throw err;
    }
  };

  const settled = await Promise.allSettled(Array.from({ length: slotCount }, () => createSlot()));
  let firstError = null;
  for (const entry of settled) {
    if (entry.status === 'fulfilled') {
      all.push(entry.value);
      idle.push(entry.value);
    } else if (!firstError) {
      firstError = entry.reason;
    }
  }
  if (firstError) {
    await Promise.all(all.map((slot) => slot.context.close().catch(() => undefined)));
    throw firstError;
  }

  return {
    async acquire() {
      if (closed) throw new Error('Checkout worker pool is closed.');
      const slot = idle.length > 0
        ? idle.pop()
        : await new Promise((resolve, reject) => waiters.push({ resolve, reject }));
      if (typeof slot.context.clearCookies === 'function') {
        await slot.context.clearCookies().catch(() => undefined);
      }
      if (typeof slot.page.url === 'function' && slot.page.url() !== 'about:blank' && typeof slot.page.goto === 'function') {
        await slot.page.goto('about:blank').catch(() => undefined);
      }
      if (hideUntilCaptcha) {
        await setCheckoutWindowState(slot.page, 'hidden');
      }
      return slot;
    },
    release(slot) {
      if (closed) return;
      if (hideUntilCaptcha) {
        setCheckoutWindowState(slot.page, 'hidden').catch(() => undefined);
      }
      if (waiters.length > 0) {
        waiters.shift().resolve(slot);
      } else {
        idle.push(slot);
      }
    },
    async close() {
      closed = true;
      while (waiters.length > 0) {
        waiters.shift().reject(new Error('Checkout worker pool closed.'));
      }
      await Promise.all(all.map((slot) => slot.context.close().catch(() => undefined)));
    },
  };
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

// Batch-fill all guest cards in a single DOM pass (eliminates ~80 serial Playwright IPC
// round trips on 8-guest sponsor purchases) while dispatching real input/change/blur events.
// Returns true if every card was filled cleanly, or false to fall back to Playwright locators.
async function fillGuestCardsFast(page, sectionSelector, guests) {
  if (typeof page.evaluate !== 'function' || !Array.isArray(guests) || guests.length === 0) return false;
  try {
    return await page.evaluate(({ selector, people }) => {
      const setControlValue = (el, value) => {
        if (!el) return false;
        const proto = el.tagName === 'SELECT'
          ? HTMLSelectElement.prototype
          : el.tagName === 'TEXTAREA'
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, value);
        else el.value = value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.dispatchEvent(new Event('blur', { bubbles: true }));
        return true;
      };
      const scoped = selector ? Array.from(document.querySelectorAll(`${selector} .guest-card`)) : [];
      const cards = scoped.length ? scoped : Array.from(document.querySelectorAll('.guest-card'));
      if (!cards.length) return false;
      for (let i = 0; i < cards.length; i += 1) {
        const card = cards[i];
        const person = people[i] || people[people.length - 1];
        const first = card.querySelector('input[name="first-name"]');
        const last = card.querySelector('input[name="last-name"]');
        const email = card.querySelector('input[name="email"]');
        const phone = card.querySelector('input[name="phone"]');
        if (!first || !last || !email || !phone) return false;
        setControlValue(first, person.firstName);
        setControlValue(last, person.lastName);
        setControlValue(email, person.email);
        setControlValue(phone, person.phone);
        const sel = card.querySelector('select[name="selection"]');
        if (sel && sel.options && sel.options.length > 1) {
          sel.selectedIndex = 1;
          sel.dispatchEvent(new Event('input', { bubbles: true }));
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          const notes = card.querySelector('.selection-notes');
          if (notes) setControlValue(notes, 'Seeded by mkEvent');
        }
        const required = card.querySelectorAll('.custom-question-response[data-required]');
        for (const req of required) {
          if (req.tagName === 'SELECT') {
            if (req.options && req.options.length > 1) {
              req.selectedIndex = 1;
              req.dispatchEvent(new Event('change', { bubbles: true }));
            }
          } else {
            setControlValue(req, 'Seeded by mkEvent');
          }
        }
      }
      return true;
    }, { selector: sectionSelector, people: guests });
  } catch (_) {
    return false;
  }
}

async function fillPurchaserDetails(page, person) {
  // Fast single-DOM pass for standard ClickBid purchaser inputs, firing input/change/focusout/blur
  // so SendGrid email validation and payment validation react identically to manual typing.
  const fastFilled = typeof page.evaluate === 'function'
    ? await page.evaluate((p) => {
      const scope = document.querySelector('section.payment') || document;
      const setVal = (el, val, fireFocusOut = false) => {
        if (!el) return false;
        const proto = el.tagName === 'SELECT'
          ? HTMLSelectElement.prototype
          : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, val);
        else el.value = val;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        if (fireFocusOut) el.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
        el.dispatchEvent(new Event('blur', { bubbles: true }));
        return true;
      };
      const first = scope.querySelector('input[name="purchaser-first-name"]');
      const last = scope.querySelector('input[name="purchaser-last-name"]');
      const email = scope.querySelector('input[name="purchaser-email"]');
      const phone = scope.querySelector('input[name="purchaser-phone"]');
      if (!first || !last || !email || !phone) return false;
      setVal(first, p.firstName);
      setVal(last, p.lastName);
      setVal(email, p.email, true);
      setVal(phone, p.phone);
      const addr = scope.querySelector('input[name="purchaser-address"]');
      if (addr) setVal(addr, p.address);
      const city = scope.querySelector('input[name="purchaser-city"]');
      if (city) setVal(city, p.city);
      const stateSel = scope.querySelector('select[name="purchaser-state"]');
      if (stateSel && stateSel.options) {
        const match = Array.from(stateSel.options).find(
          (o) => o.text.trim() === p.state || o.value === p.state,
        );
        if (match) setVal(stateSel, match.value);
      }
      const zip = scope.querySelector('input[name="purchaser-postal-code"]');
      if (zip) setVal(zip, p.postalCode);
      return true;
    }, person).catch(() => false)
    : false;

  const scope = await page.locator('section.payment').count()
    ? page.locator('section.payment').first()
    : page;

  if (!fastFilled) {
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
  }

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
  // incomplete and Submit disabled, so give the field a couple of seconds to appear — unless
  // Submit is already enabled, which means Stripe already considers the card complete.
  const zipField = stripeFrame.getByPlaceholder('12345');
  const zipReady = zipField.waitFor({ state: 'visible', timeout: 2000 }).then(() => 'zip', () => 'none');
  const submitReady = typeof page.waitForFunction === 'function'
    ? page.waitForFunction(() => {
      const btn = document.querySelector('button.submit-payment');
      return Boolean(btn && !btn.disabled);
    }, { timeout: 2000 }).then(() => 'submit', () => 'none')
    : null;
  const winner = submitReady ? await Promise.race([zipReady, submitReady]) : await zipReady;
  if (submitReady) {
    zipReady.catch(() => undefined);
    submitReady.catch(() => undefined);
  }
  if (winner === 'zip') {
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
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), image);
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
    const anchorPromise = page.waitForSelector(RECAPTCHA_ANCHOR_FRAME, { timeout: 10000 });
    const confirmPromise = page.waitForURL(/confirmation/, { timeout: 10000 }).then(() => null);
    const race = Promise.race([anchorPromise, confirmPromise]);
    anchorPromise.catch(() => null);
    confirmPromise.catch(() => null);
    const anchorElement = await race.catch(() => null);
    if (!anchorElement) return false;
    const anchorFrame = await anchorElement.contentFrame();
    if (!anchorFrame) return false;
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
    if (!challenge) return await recaptchaIsSolved(anchorFrame);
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
    fs.mkdirSync(logDir, { recursive: true });
    const screenshotPath = path.join(logDir, `fallback-failure-${new Date().toISOString().replace(/[:.]/g, '-')}-submit-disabled.png`);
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

async function completeTicketCheckout(page, { interactiveRecaptcha = false, hideUntilCaptcha = false, logDir = LOG_DIR } = {}) {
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
  let revealedForCaptcha = false;
  if (interactiveRecaptcha) {
    process.stderr.write('[fallback] Waiting for checkout confirmation (if reCAPTCHA appears, check the box and click Submit to finish)…\n');
    if (await solveRecaptcha(page)) {
      // The page wants the whole submit again: Submit reopens the confirmation dialog, and its
      // Checkout button is what sends the payment with the solved captcha.
      const reopened = await openConfirmationModal(page, logDir);
      if (!reopened) {
        throw new Error('Checkout confirmation modal did not reopen after reCAPTCHA.');
      }
      await page.locator('.confirm-checkout').click({ timeout: 5000 });
    } else if (hideUntilCaptcha && typeof page.waitForSelector === 'function') {
      // Keep the checkout window minimized unless a visible reCAPTCHA actually appears.
      const captchaFrame = page.waitForSelector(
        `${RECAPTCHA_ANCHOR_FRAME}, ${RECAPTCHA_CHALLENGE_FRAME}`,
        { state: 'visible', timeout: 120000 },
      ).then(() => 'captcha', () => 'none');
      const confirmUrl = page.waitForURL(/confirmation/, { timeout: 120000 }).then(() => 'confirmed', () => 'timeout');
      const first = await Promise.race([captchaFrame, confirmUrl]);
      captchaFrame.catch(() => undefined);
      confirmUrl.catch(() => undefined);
      if (first === 'captcha') {
        revealedForCaptcha = await setCheckoutWindowState(page, 'normal');
        process.stderr.write('[fallback] reCAPTCHA appeared — showing browser window so you can complete it.\n');
      }
    }
  }
  try {
    await page.waitForURL(/confirmation/, { timeout: interactiveRecaptcha ? 120000 : 30000 });
    await page.getByRole('heading', { name: 'Thank You' }).waitFor({ state: 'visible', timeout: 15000 });
  } finally {
    if (revealedForCaptcha) {
      await setCheckoutWindowState(page, 'hidden');
    }
  }
}

async function parseApiResponseBody(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch (_) {
    return text;
  }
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
  const resolvedPublicUrl = options.publicTicketUrl || ticketPagePublicUrl(baseUrl, eventSlug, formName);

  const pooledSlot = options.checkoutPool ? await options.checkoutPool.acquire() : null;
  const checkoutSession = pooledSlot
    ? { page: pooledSlot.page, close: async () => options.checkoutPool.release(pooledSlot) }
    : await createTemporaryCheckoutPage(page);
  const checkoutPage = checkoutSession.page;
  try {
    await gotoResolvedPublicTicketPage(checkoutPage, resolvedPublicUrl);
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
      const guestPeople = Array.from({ length: guestCards }, (_, index) => (
        guestSeeds[index] || buildCheckoutPerson(((purchaseOrdinal * 37) + (Number(resolvedTarget.targetIndex) * 11)) + index)
      ));
      const fastDone = await fillGuestCardsFast(
        checkoutPage,
        navigatedGuestSection ? `section.${guestSectionKey}` : '',
        guestPeople,
      );
      if (!fastDone) {
        for (let index = 0; index < guestCards; index += 1) {
          await fillVisibleGuestCard(checkoutPage, guestPeople[index], index < guestCards - 1, guestCardsLocator.nth(index));
        }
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
    await completeTicketCheckout(checkoutPage, {
      interactiveRecaptcha: Boolean(options.requiresInteractiveRecaptcha),
      hideUntilCaptcha: Boolean(options.hideUntilCaptcha),
    });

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

function ticketPurchaseConcurrencyForPlan(executionPlan) {
  const methods = Array.isArray(executionPlan) ? executionPlan : [];
  // Any credit-card purchase runs the slower browser/Stripe checkout.
  return methods.some((method) => shouldUseBrowserCheckout(method))
    ? CREDIT_CARD_TICKET_PURCHASE_CONCURRENCY
    : API_TICKET_PURCHASE_CONCURRENCY;
}

async function applyPostCreateActivity(page, baseUrl, eventSlug, postCreateActivity, ticketPages, options = {}) {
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
      const supportedExecutionPlan = executionPlan.filter((method) => paymentSupport[method] !== false && shouldUseBrowserCheckout(method));
      const skippedMethods = executionPlan.filter((method) => paymentSupport[method] === false);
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
      const checkoutPool = supportedExecutionPlan.length > 0
        ? await createReusableCheckoutWorkerPool(options.browser || page, concurrency, {
          blockNonEssential: !options.requiresInteractiveRecaptcha,
          hideUntilCaptcha: Boolean(options.hideUntilCaptcha),
        })
        : null;
      process.stderr.write(`[fallback] Browser CC checkout plan: ${supportedExecutionPlan.length} purchase(s), concurrency=${concurrency}, donating=${donatingCount}\n`);
      const ticketStartedAt = Date.now();
      const totalBrowserPurchases = supportedExecutionPlan.length;
      let completedBrowserPurchases = 0;
      const emitBrowserProgress = () => {
        if (totalBrowserPurchases <= 0) return;
        process.stderr.write(`[progress] ${JSON.stringify({
          phase: 'activityBrowser',
          done: completedBrowserPurchases,
          total: totalBrowserPurchases,
          ratio: Math.min(1, completedBrowserPurchases / totalBrowserPurchases),
          label: `CC checkouts ${completedBrowserPurchases}/${totalBrowserPurchases}`,
        })}\n`);
      };
      emitBrowserProgress();
      let purchaseResults = [];
      const purchaseDurations = [];
      try {
        purchaseResults = await mapWithConcurrency(supportedExecutionPlan, concurrency, async (paymentMethod, idx) => {
          const itemStartedAt = Date.now();
          const purchaseOrdinal = customOrdinals ? Number(customOrdinals[idx].purchaseIndex) : idx;
          const purchaseTarget = resolvePostCreatePurchaseTargetForOrdinal(resolvedTarget, purchaseOrdinal, {
            requirePaid: paymentMethod === 'credit_card',
          });
          const addDonation = donationFlags[idx] === true;
          try {
            const result = await withRetry(
              () => performSeededTicketPurchase(page, baseUrl, eventSlug, normalized, purchaseTarget, purchaseOrdinal, addDonation, {
                ...options,
                checkoutPool,
              }),
              {
                attempts: options.requiresInteractiveRecaptcha ? 1 : 3,
                shouldRetry: (err) => !err?.ticketPageUnavailable,
                onRetry: (err, attempt) => process.stderr.write(
                  `[fallback] Purchase ${purchaseOrdinal + 1} attempt ${attempt} failed (${err.message}); retrying…\n`,
                ),
              },
            );
            purchaseDurations.push((Date.now() - itemStartedAt) / 1000);
            completedBrowserPurchases += 1;
            emitBrowserProgress();
            return {
              applied: {
                section: 'ticketPurchase',
                formName: resolvedTarget.formName,
                target: purchaseTarget.targetLabel,
                paymentMethod,
                via: result.via || 'browser-ui',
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
            purchaseDurations.push((Date.now() - itemStartedAt) / 1000);
            completedBrowserPurchases += 1;
            emitBrowserProgress();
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
      const statsText = purchaseDurations.length
        ? ` (per-checkout min=${Math.min(...purchaseDurations).toFixed(1)}s avg=${(purchaseDurations.reduce((a, b) => a + b, 0) / purchaseDurations.length).toFixed(1)}s max=${Math.max(...purchaseDurations).toFixed(1)}s)`
        : '';
      process.stderr.write(`[fallback] Ticket purchase activity completed in ${elapsedSeconds(ticketStartedAt)}s${statsText}\n`);
    }
  } else {
    skipped.push({ section: 'ticketPurchase', reason: 'disabled' });
  }

  if (!applied.length && !skipped.length) {
    skipped.push({ section: 'postCreateActivity', reason: 'no browser checkout activity was applied' });
  }

  process.stderr.write(`[fallback] Browser checkout applied=${applied.length}, skipped=${skipped.length}, warnings=${warnings.length}\n`);
  return { applied, skipped, warnings };
}

async function createEventViaAdmin(payload) {
  const playwright = requirePlaywright();
  const browserType = playwright[payload.browser || 'chromium'];
  if (!browserType?.launch) {
    throw new Error(`Unsupported Playwright browser: ${payload.browser}`);
  }

  const headed = payload.headed === true || (payload.headed !== false && HEADED);
  const browser = await launchChromiumWithFallback(browserType, {
    headless: !headed,
    args: ['--ignore-certificate-errors'],
  });
  const page = await browser.newPage();

  try {
    await loginToAdminSession(page, payload, { headed });
    await ensureSessionEventContext(page, payload);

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
    } else if (!createEventResponse.ok()) {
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

    return {
      ok: true,
      eventId,
      eventSlug,
      eventName: payload.event.name,
      adminUrl: adminEventUrl(payload.baseUrl, eventSlug),
      publicUrl: ticketPagePublicUrl(payload.baseUrl, eventSlug),
    };
  } catch (err) {
    // Screenshot on failure for diagnostics
    try {
      fs.mkdirSync(LOG_DIR, { recursive: true });
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const screenshotPath = path.join(LOG_DIR, `fallback-failure-${ts}.png`);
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

// Launch bundled Playwright browser when installed; if running from playwright-core
// without a downloaded Chromium binary, fall back to system Chrome then Edge.
async function launchChromiumWithFallback(browserType, options) {
  try {
    return await browserType.launch(options);
  } catch (bundledErr) {
    if (browserType.name() !== 'chromium') throw bundledErr;
    for (const channel of ['chrome', 'msedge']) {
      try {
        return await browserType.launch({ ...options, channel });
      } catch (_) {
        // try next installed browser channel
      }
    }
    throw bundledErr;
  }
}

// The test environments' create-payment guard shows a reCAPTCHA to Playwright's bundled
// Chromium, which tells the page it is automated. Installed Chrome with that flag off was
// not challenged (cbodev2, 2026-12-05), so captcha runs use it when it will start.
async function launchCheckoutBrowser(browserType, { headed = false, captchaRun = false, hideUntilCaptcha = false } = {}) {
  const bundled = { headless: !headed, args: ['--ignore-certificate-errors'] };
  const stealthOpts = {
    ...bundled,
    args: [
      ...bundled.args,
      '--disable-blink-features=AutomationControlled',
      // Keep off-screen checkout windows rendering at full speed without throttling.
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      ...(hideUntilCaptcha ? ['--window-position=-32000,-32000'] : []),
    ],
    ignoreDefaultArgs: ['--enable-automation'],
  };
  if (captchaRun && browserType.name() === 'chromium') {
    try {
      return await browserType.launch({ ...stealthOpts, channel: 'chrome' });
    } catch (err) {
      process.stderr.write(`[fallback] Could not start installed Chrome (${String(err.message).split('\n')[0]}); using bundled Chromium, so a reCAPTCHA is likely.\n`);
      try {
        return await browserType.launch(bundled);
      } catch (bundledErr) {
        try {
          return await browserType.launch({ ...stealthOpts, channel: 'msedge' });
        } catch (_) {
          throw bundledErr;
        }
      }
    }
  }
  return launchChromiumWithFallback(browserType, bundled);
}

async function applyStandalonePostCreateActivity(payload) {
  const playwright = requirePlaywright();
  const browserType = playwright[payload.browser || 'chromium'];
  if (!browserType?.launch) {
    throw new Error(`Unsupported Playwright browser: ${payload.browser}`);
  }

  const headed = payload.headed === true || (payload.headed !== false && HEADED);
  const hideUntilCaptcha = Boolean(
    headed
    && payload.requiresInteractiveRecaptcha
    && !isTruthyEnv(process.env.MKEVENT_SHOW_CHECKOUT_BROWSERS),
  );
  const browser = await launchCheckoutBrowser(browserType, {
    headed,
    captchaRun: Boolean(payload.requiresInteractiveRecaptcha),
    hideUntilCaptcha,
  });

  try {
    process.stderr.write(`[fallback] Running browser CC ticket checkout: ${payload.publicTicketUrl || payload.eventSlug}${hideUntilCaptcha ? ' (hidden unless reCAPTCHA appears)' : ''}\n`);
    const result = await applyPostCreateActivity(
      null,
      payload.baseUrl,
      payload.eventSlug,
      payload.postCreateActivity,
      payload.ticketPages,
      {
        browser,
        publicTicketUrl: payload.publicTicketUrl || '',
        requiresInteractiveRecaptcha: Boolean(payload.requiresInteractiveRecaptcha),
        hideUntilCaptcha,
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

// Opens a headed browser ONLY for interactive 2FA login, saves session cookies
// the instant verification succeeds, and closes the window immediately so
// admin-http.cjs can run event creation and setup over HTTP.
async function captureAdminSession(payload) {
  const playwright = requirePlaywright();
  const browserType = playwright[payload.browser || 'chromium'];
  if (!browserType?.launch) {
    throw new Error(`Unsupported Playwright browser: ${payload.browser}`);
  }

  const browser = await launchChromiumWithFallback(browserType, {
    headless: false,
    args: ['--ignore-certificate-errors'],
  });
  const page = await browser.newPage();

  try {
    await loginToAdminSession(page, payload, { selectOrg: false, headed: true });
    return { ok: true, sessionSaved: true };
  } finally {
    await browser.close().catch(() => undefined);
  }
}

async function main() {
  const payload = JSON.parse(await readStdin());
  const result = payload.action === 'capture-session'
    ? await captureAdminSession(payload)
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
  applyStandalonePostCreateActivity,
  captureAdminSession,
  buildAuctionActivityPools,
  buildCheckoutPerson,
  buildTicketPurchaseRequestData,
  buildTicketPurchaseSeedData,
  buildTicketPurchaseExecutionPlan,
  buildButlerCheckoutPlan,
  buildButlerCheckoutPostData,
  buildTicketPageItemAttachmentPlans,
  createReusableCheckoutWorkerPool,
  createTemporaryCheckoutPage,
  shouldBlockNonEssentialResource,
  gotoResolvedPublicTicketPage,
  chooseBidderForAuctionItem,
  filterPostCreateAuctionItems,
  filterPostCreateDonationItems,
  resolveTicketPurchasePaymentSupport,
  navigateTicketPurchaseSection,
  shouldUseBrowserCheckout,
  assignDonationFlags,
  withRetry,
  ticketPurchaseConcurrencyForPlan,
  API_TICKET_PURCHASE_CONCURRENCY,
  CREDIT_CARD_TICKET_PURCHASE_CONCURRENCY,
  createEventViaAdmin,
  findOrganizationEventBySlug,
  readOrganizationEventsSummary,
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
  setCheckoutWindowState,
};
