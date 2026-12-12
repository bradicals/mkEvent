// Creation Engine — API-first ClickBid V4 adapters for the QA event creator.
// Each adapter wraps the ApiClient and reports progress through structured callbacks.
// Works in browser (window.CreationEngine) and Node (module.exports).

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.CreationEngine = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  const MODEL = (typeof window !== 'undefined' ? window : globalThis).EventModel;
  const HOSTED_EVENT_ROUTE_CACHE_PREFIX = 'mkEvent.hostedEventCreateRoute.';
  const hostedEventRouteCache = new Map();

  function digitsOnly(value) {
    return String(value || '').replace(/\D/g, '');
  }

  function buildFallbackEventPayload(recipe) {
    return {
      slug: recipe.event.slug,
      name: recipe.event.name,
      startDate: recipe.event.startDate,
      endDate: recipe.event.endDate,
      onCallDate: recipe.event.onCallDate || recipe.event.endDate || recipe.event.startDate,
      timezone: recipe.event.timezone,
      contactFirstName: recipe.event.contactFirstName,
      contactLastName: recipe.event.contactLastName,
      contactEmail: recipe.event.contactEmail,
      contactPhone: digitsOnly(recipe.event.contactPhone),
    };
  }

  function logSectionResult(progress, tag, prefix, result, { logSkipped = false } = {}) {
    if (!result) return;
    const appliedCount = result.applied?.length || 0;
    const skippedCount = result.skipped?.length || 0;
    const warningCount = result.warnings?.length || 0;
    progress.info(tag, `${prefix}: ${appliedCount} applied, ${skippedCount} skipped, ${warningCount} warnings.`);
    const labelFor = (e) => [e.section, e.setting, e.selector, e.formName, e.target, e.feature, e.bidder, e.item, e.name]
      .filter(Boolean).join(' · ');
    for (const w of result.warnings || []) {
      const label = labelFor(w);
      progress.warn(tag, `⚠ ${label}${label ? ': ' : ''}${w.message || 'unspecified warning'}`);
    }
    if (logSkipped) {
      for (const s of result.skipped || []) {
        const label = labelFor(s);
        progress.info(tag, `↷ skipped ${label}${label ? ': ' : ''}${s.reason || ''}`);
      }
    }
  }

  function countCollection(value) {
    return Array.isArray(value) ? value.length : 0;
  }

  function hostedEventRouteCacheKey(recipe) {
    return [
      HOSTED_EVENT_ROUTE_CACHE_PREFIX,
      recipe?.environment?.id || '',
      recipe?.environment?.apiBaseUrl || '',
      recipe?.environment?.organizationId || '',
    ].join('|');
  }

  function getStorage() {
    try {
      if (typeof localStorage !== 'undefined') return localStorage;
    } catch (_) {
      return null;
    }
    return null;
  }

  function getHostedEventRouteStatus(recipe) {
    const key = hostedEventRouteCacheKey(recipe);
    if (hostedEventRouteCache.has(key)) return hostedEventRouteCache.get(key);
    const storage = getStorage();
    if (!storage) return null;
    const value = storage.getItem(key);
    if (!value) return null;
    hostedEventRouteCache.set(key, value);
    return value;
  }

  function setHostedEventRouteStatus(recipe, status) {
    const key = hostedEventRouteCacheKey(recipe);
    if (!status) {
      hostedEventRouteCache.delete(key);
      const storage = getStorage();
      if (storage) storage.removeItem(key);
      return;
    }
    hostedEventRouteCache.set(key, status);
    const storage = getStorage();
    if (storage) storage.setItem(key, status);
  }

  // ── ApiClient ────────────────────────────────────────────────────────

  class ClickBidApiClient {
    /**
     * @param {object} opts
     * @param {string} opts.apiBaseUrl   e.g. https://cbodev2.com/api/v4
     * @param {string} opts.orgToken     Bearer token (organization scope)
     * @param {string} opts.proxyUrl     local proxy for CORS
     * @param {AbortSignal} [opts.signal]
     */
    constructor(opts) {
      this.apiBaseUrl = String(opts.apiBaseUrl || '').replace(/\/$/, '');
      this.orgToken = opts.orgToken || '';
      this.proxyUrl = opts.proxyUrl || 'http://localhost:9999/proxy';
      this.signal = opts.signal || null;
    }

    /**
     * Make an API call through the local CORS proxy.
     * @returns {Promise<object>} parsed JSON response body
     * @throws {Error} on non-2xx status or proxy failure
     */
    async request(method, path, body) {
      if (this.signal?.aborted) throw createCancelledError();
      const url = `${this.apiBaseUrl}${path}`;
      const headers = {
        Authorization: `Bearer ${this.orgToken}`,
        Accept: 'application/json',
      };
      if (body !== undefined && body !== null) {
        headers['Content-Type'] = 'application/json';
      }

      const result = await MODEL.apiProxyCall(
        this.proxyUrl,
        url,
        method,
        headers,
        body,
        this.signal ? { signal: this.signal } : undefined,
      );

      if (result.status >= 200 && result.status < 300) {
        try {
          return JSON.parse(result.body);
        } catch (_) {
          return result.body;
        }
      }

      const responseHeaders = result.headers && typeof result.headers === 'object' ? result.headers : {};
      const headerRedirectLocation =
        responseHeaders.location ||
        responseHeaders.Location ||
        responseHeaders.LOCATION ||
        null;

      const bodyText = String(result.body || '');
      const htmlRedirectMatch = bodyText.match(/href=["']([^"']+)["']/i);
      const redirectLocation = headerRedirectLocation || htmlRedirectMatch?.[1] || null;

      let message;
      try {
        const errBody = JSON.parse(bodyText);
        message = errBody.message || errBody.error || `HTTP ${result.status}`;
      } catch (_) {
        if (redirectLocation && result.status >= 300 && result.status < 400) {
          message = `HTTP ${result.status} redirect`;
        } else {
          message = bodyText.slice(0, 200) || `HTTP ${result.status}`;
        }
      }

      if (redirectLocation) {
        message = `${message} (redirect location: ${redirectLocation})`;
      }

      throw new Error(message);
    }

    get(path) { return this.request('GET', path); }
    post(path, body) { return this.request('POST', path, body); }
    patch(path, body) { return this.request('PATCH', path, body); }
  }

  // ── ProgressReporter ──────────────────────────────────────────────────

  class ProgressReporter {
    /**
     * @param {object} callbacks
     * @param {function} callbacks.onLog      ({ kind, tag, msg }) => void
     * @param {function} callbacks.onProgress (percent: number) => void
     */
    constructor(callbacks) {
      this.cb = callbacks || {};
    }

    log(kind, tag, msg) {
      if (typeof this.cb.onLog === 'function') this.cb.onLog({ kind, tag, msg });
    }
    info(tag, msg) {
      this.log('info', tag, msg);
    }
    run(tag, msg) {
      this.log('run', tag, msg);
    }
    ok(tag, msg) {
      this.log('ok', tag, msg);
    }
    error(tag, msg) {
      this.log('error', tag, msg);
    }
    warn(tag, msg) {
      this.log('warn', tag, msg);
    }
    progress(pct, phaseLabel) {
      if (typeof this.cb.onProgress === 'function') this.cb.onProgress(pct, phaseLabel);
    }
  }

  // ── EventAdapter ─────────────────────────────────────────────────────

  class EventAdapter {
    /**
     * @param {ClickBidApiClient} client
     * @param {ProgressReporter} progress
     */
    constructor(client, progress) {
      this.client = client;
      this.progress = progress;
    }

    /**
     * Create an event through the organization-scoped events endpoint.
     * @param {object} recipe   recipe.environment, recipe.event
     * @returns {Promise<object>} created event response
     */
    async create(recipe) {
      const org = recipe.environment.organizationId;
      const { event } = recipe;

      this.progress.run('event', `Creating event "${event.name}"…`);

      const payload = {
        slug: event.slug,
        auction_start: event.startDate,
        event_closing: event.endDate,
        on_call: event.onCallDate || event.endDate || event.startDate,
        timezone: event.timezone,
        event_name: event.name,
        first_name: event.contactFirstName,
        last_name: event.contactLastName,
        email: event.contactEmail,
        phone: digitsOnly(event.contactPhone),
      };

      const created = await this.client.post(`/organizations/${org}/events`, payload);

      const id = created.id || created.data?.id;
      if (!id) {
        throw new Error('Event creation response did not include an event ID.');
      }
      this.progress.ok('event', `Created: event.id=${id}, keyword=${event.slug}`);

      return { created, id };
    }
  }

  class BrowserFallbackAdapter {
    constructor(client, progress) {
      this.client = client;
      this.progress = progress;
    }

    async create(config, recipe, originalError, extraPayload = {}) {
      const missing = [];
      if (!config.api.adminEmail) missing.push('admin login email');
      if (!config.api.adminPassword) missing.push('admin password');
      this.progress.info('event', `Hosted API rejected org-scoped event creation for org ${recipe.environment.organizationId}: ${originalError.message}`);

      if (missing.length) {
        this.progress.error('event', `Browser fallback blocked before launch: missing ${missing.join(' and ')} in Settings.`);
        this.progress.info('event', 'No browser session was launched. Fill the admin credential fields in Settings to allow fallback.');
        throw new Error(`${originalError.message} Browser fallback requires admin login email and password in Settings.`);
      }

      this.progress.info('event', `Browser fallback preflight OK: proxy=${config.api.proxyUrl}, browser=${config.api.browser}, target=${recipe.environment.baseUrl}`);
      this.progress.info('event', extraPayload.headed
        ? `Admin login requires 2FA; opening ${config.api.browser} so you can enter the code…`
        : `Hosted API create route is unavailable; switching to ${config.api.browser} admin UI fallback…`);
      const fallbackResult = await MODEL.browserFallbackCreateEvent(config.api.proxyUrl, {
        baseUrl: recipe.environment.baseUrl,
        organizationId: recipe.environment.organizationId,
        browser: config.api.browser,
        adminEmail: config.api.adminEmail,
        adminPassword: config.api.adminPassword,
        event: buildFallbackEventPayload(recipe),
        auctionSettings: recipe.auctionSettings,
        ticketPages: recipe.ticketPages,
        postCreateActivity: recipe.postCreateActivity,
        ...extraPayload,
      });

      logSectionResult(this.progress, 'settings', 'Browser fallback auction settings', fallbackResult.auctionSettings);
      logSectionResult(this.progress, 'ticket-pages', 'Browser fallback ticket pages', fallbackResult.ticketPages);
      // The AJAX fallback returns eventId directly — use it.
      // Fall back to slug resolution only if the AJAX didn't return an ID.
      let eventId = fallbackResult.eventId;
      if (!eventId) {
        this.progress.info('event', 'Fallback did not return an event ID — resolving from organization events list…');
        const resolved = await this.resolveEventBySlug(recipe.environment.organizationId, recipe.event.slug);
        eventId = resolved.id;
      }
      this.progress.ok('event', `Browser fallback created event.id=${eventId}, keyword=${recipe.event.slug}`);
      return {
        created: fallbackResult,
        id: eventId,
        adminUrl: fallbackResult.adminUrl || MODEL.buildAdminEventUrl(recipe.environment.baseUrl, recipe.event.slug),
        publicUrl: fallbackResult.publicUrl || MODEL.buildPublicEventUrl(recipe.environment.baseUrl, recipe.event.slug),
      };
    }

    async resolveEventBySlug(orgId, slug) {
      this.progress.run('event', 'Resolving browser-created event ID from organization events list…');
      const response = await this.client.get(`/organizations/${orgId}/events?per_page=100`);
      const items = extractResourceItems(response);
      const match = items.find((item) => String(item.slug || '').toLowerCase() === String(slug || '').toLowerCase());
      if (!match?.id) {
        throw new Error(`Browser fallback created the event, but mkEvent could not resolve event ID for slug ${slug}.`);
      }
      return match;
    }
  }

  // ponytail: bulk POSTs run one DB insert per record on the server, and 1775
  // bidders in one request blew past its 30s execution limit (cboca.io, 2026-09-11).
  // Chunk and merge; raise BULK_CHUNK if the server gets faster.
  const BULK_CHUNK = 200;
  async function postInChunks(client, url, key, records, onChunkProgress) {
    const merged = [];
    for (let i = 0; i < records.length; i += BULK_CHUNK) {
      const slice = records.slice(i, i + BULK_CHUNK);
      const resp = await client.post(url, { [key]: slice });
      merged.push(...extractResourceItems(resp));
      if (typeof onChunkProgress === 'function') {
        onChunkProgress(Math.min(records.length, i + slice.length), records.length);
      }
    }
    return { data: merged };
  }

  // Dynamically weights creation phases based on what's actually enabled in the
  // recipe so the progress bar moves smoothly from 0% to 100% instead of stalling
  // at 80% during post-item config and post-create activity.
  class WeightedProgress {
    constructor(progress, weights) {
      this.progress = progress;
      this.weights = weights;
      this.total = Math.max(1, Object.values(weights).reduce((sum, w) => sum + (Number(w) || 0), 0));
      this.fractions = Object.fromEntries(Object.keys(weights).map((k) => [k, 0]));
      this.lastPct = 0;
      this.lastLabel = '';
    }

    set(phase, fraction, label) {
      if (!(phase in this.weights)) return;
      const clamped = Math.max(0, Math.min(1, Number(fraction) || 0));
      if (clamped > this.fractions[phase]) {
        this.fractions[phase] = clamped;
      }
      let earned = 0;
      for (const [k, w] of Object.entries(this.weights)) {
        earned += w * (this.fractions[k] || 0);
      }
      const nextPct = Math.max(this.lastPct, Math.min(99, Math.round((earned / this.total) * 100)));
      const nextLabel = label || this.lastLabel;
      if (nextPct !== this.lastPct || (label && label !== this.lastLabel)) {
        this.lastPct = nextPct;
        this.lastLabel = nextLabel;
        this.progress.progress(nextPct, nextLabel);
      }
    }

    done(phase, label) {
      this.set(phase, 1, label);
    }

    finish(label = 'Event ready') {
      this.lastPct = 100;
      this.lastLabel = label;
      this.progress.progress(100, label);
    }
  }

  function extractResourceItems(response) {
    if (Array.isArray(response)) return response;
    if (Array.isArray(response?.data)) return response.data;
    if (Array.isArray(response?.data?.data)) return response.data.data;
    if (Array.isArray(response?.items)) return response.items;
    return [];
  }

  // Bulk item POST has no per-item collision retry (unlike createOne), and
  // browser-fallback-created events land with pre-seeded items, so the
  // deterministic 1..N numbering collides (issue #5). Detection + renumber
  // helpers for the orchestrator's retry.
  function isItemNumberCollision(error) {
    return String(error?.message || '').toLowerCase().includes('item_number has already been taken');
  }

  function isBidderNumberCollision(error) {
    const message = String(error?.message || '').toLowerCase();
    return message.includes('bidder_number has already been taken') || message.includes('bidder number has already been taken');
  }

  // ClickBid reserves 474747 (Floor) and 585858 (Placeholder) as house bidder numbers.
  const RESERVED_HOUSE_BIDDER_NUMBERS = new Set([474747, 585858]);

  function maxRegularBidderNumber(bidders) {
    return (bidders || []).reduce((max, b) => {
      const n = Number(b?.bidder_number) || 0;
      if (RESERVED_HOUSE_BIDDER_NUMBERS.has(n)) return max;
      return Math.max(max, n);
    }, 0);
  }

  function shiftBulkBidderNumbers(records, offset) {
    for (const record of records || []) {
      if (record && record.bidder_number != null && Number.isFinite(Number(record.bidder_number))) {
        record.bidder_number = Number(record.bidder_number) + offset;
      }
    }
  }

  // Shift every bulk item_number by `offset`. bulkQuantityItems/bulkDonationItems
  // are copies of the bulk records (not references), so they must shift too or
  // ticket-page attachment-by-number stops resolving.
  // Batch exact records through /bulk once there are more than a handful so
  // cloned events with 50-200 exact cohort bidders or items take 1-2 requests
  // instead of tripping ClickBid's API rate limiter ("Too Many Attempts.").
  const EXACT_BULK_THRESHOLD = 5;

  function shiftItemListNumbers(items, offset) {
    for (const record of items || []) {
      if (record && record.item_number != null && Number.isFinite(Number(record.item_number))) {
        record.item_number = Number(record.item_number) + offset;
      }
    }
  }

  function shiftBulkItemNumbers(recipe, offset) {
    const lists = [
      recipe.items.bulk?.records || [],
      recipe.items.bulkQuantityItems || [],
      recipe.items.bulkDonationItems || [],
    ];
    for (const list of lists) {
      for (const record of list) record.item_number = Number(record.item_number) + offset;
    }
  }

  function shouldUseBrowserFallback(error) {
    const message = String(error?.message || '').toLowerCase();
    return message.includes('unrecognized endpoint of organizations/') && message.includes('/events');
  }

  function shouldPreferBrowserFallback(recipe) {
    return recipe?.environment?.id === 'stage';
  }

  function createCancelledError(message = 'Run cancelled by user') {
    const err = new Error(message);
    err.name = 'AbortError';
    err.cancelled = true;
    return err;
  }

  function isCancelledError(err) {
    return Boolean(err && (err.cancelled || err.name === 'AbortError' || err.code === 'run_cancelled'));
  }

  function throwIfCancelled(signal) {
    if (signal?.aborted) throw createCancelledError();
  }

  async function tryHttpCreate(config, recipe, progress, { signal, runId } = {}) {
    if (!config.api.adminEmail || !config.api.adminPassword) return null;
    throwIfCancelled(signal);
    progress.info('event', 'Trying HTTP admin create (no browser)…');
    const r = await MODEL.httpCreateEvent(config.api.proxyUrl, {
      ...(runId ? { runId } : {}),
      baseUrl: recipe.environment.baseUrl, organizationId: recipe.environment.organizationId,
      adminEmail: config.api.adminEmail, adminPassword: config.api.adminPassword,
      event: buildFallbackEventPayload(recipe),
      auctionSettings: recipe.auctionSettings,
      ticketPages: recipe.ticketPages,
    }, signal ? { signal } : undefined);
    logSectionResult(progress, 'settings', 'HTTP admin auction settings', r.auctionSettings);
    logSectionResult(progress, 'ticket-pages', 'HTTP admin ticket pages', r.ticketPages);
    progress.ok('event', `HTTP admin created event.id=${r.eventId}, keyword=${recipe.event.slug}`);
    return {
      created: r,
      id: r.eventId,
      adminUrl: r.adminUrl,
      publicUrl: r.publicUrl || MODEL.buildPublicEventUrl(recipe.environment.baseUrl, recipe.event.slug),
    };
  }

  function extractCreatedResourceId(response) {
    if (!response || typeof response !== 'object') return null;
    return response.id || response.data?.id || response.item?.id || response.item_id || null;
  }

  // Pull the single created record object out of a create-endpoint response, so
  // we can reuse what the POST already returned instead of re-fetching the list.
  function extractCreatedRecord(response) {
    if (!response || typeof response !== 'object') return null;
    if (response.data && typeof response.data === 'object' && !Array.isArray(response.data)) return response.data;
    if (response.item && typeof response.item === 'object') return response.item;
    return extractCreatedResourceId(response) ? response : null;
  }

  function hasTicketPageItemAttachments(ticketPages) {
    const pages = Array.isArray(ticketPages?.pages) ? ticketPages.pages : [];
    return pages.some((page) =>
      (Array.isArray(page?.quantityItemBulkIndexes) && page.quantityItemBulkIndexes.length > 0)
      || (Array.isArray(page?.quantityItemExactIndexes) && page.quantityItemExactIndexes.length > 0)
      || (Array.isArray(page?.donationItemBulkIndexes) && page.donationItemBulkIndexes.length > 0)
      || (Array.isArray(page?.donationItemExactIndexes) && page.donationItemExactIndexes.length > 0)
    );
  }

  function buildCreatedTypedItems(recipe, exactItemResults, createdItemsByNumber = new Map(), bulkKey, exactKey) {
    const bulkItems = Array.isArray(recipe?.items?.[bulkKey]) ? recipe.items[bulkKey] : [];
    const exactItems = Array.isArray(recipe?.items?.[exactKey]) ? recipe.items[exactKey] : [];
    return [
      ...bulkItems.flatMap((item) => {
        const created = createdItemsByNumber.get(String(item.item_number || ''));
        const createdId = extractCreatedResourceId(created);
        if (!createdId) return [];
        return [{
          source: 'bulk',
          bulkIndex: item.bulkIndex,
          id: String(createdId),
          item_number: item.item_number,
          item_name: item.item_name,
          qty: item.qty,
          quantity_tiers: Array.isArray(item.quantity_tiers) ? item.quantity_tiers : [],
        }];
      }),
      ...exactItems.flatMap((item) => {
      const created = exactItemResults[item.exactIndex];
      const createdId = extractCreatedResourceId(created);
      if (!createdId) return [];
      return [{
        source: 'exact',
        exactIndex: item.exactIndex,
        id: String(createdId),
        item_number: item.item_number,
        item_name: item.item_name,
        qty: item.qty,
        quantity_tiers: Array.isArray(item.quantity_tiers) ? item.quantity_tiers : [],
      }];
      }),
    ];
  }

  function buildCreatedQuantityItems(recipe, exactItemResults, createdItemsByNumber = new Map()) {
    return buildCreatedTypedItems(recipe, exactItemResults, createdItemsByNumber, 'bulkQuantityItems', 'exactQuantityItems');
  }

  function buildCreatedDonationItems(recipe, exactItemResults, createdItemsByNumber = new Map()) {
    return buildCreatedTypedItems(recipe, exactItemResults, createdItemsByNumber, 'bulkDonationItems', 'exactDonationItems');
  }

  class BrowserPostCreateActivityAdapter {
    constructor(progress) {
      this.progress = progress;
    }

    async apply(config, recipe, eventId, bidders, items, extraPayload = {}, opts = {}) {
      const fallbackResult = await MODEL.browserFallbackApplyPostCreateActivity(config.api.proxyUrl, {
        baseUrl: recipe.environment.baseUrl,
        organizationId: recipe.environment.organizationId,
        browser: config.api.browser,
        adminEmail: config.api.adminEmail,
        adminPassword: config.api.adminPassword,
        eventId,
        eventSlug: recipe.event.slug,
        ticketPages: recipe.ticketPages,
        postCreateActivity: recipe.postCreateActivity,
        bidders,
        items,
        ...extraPayload,
      }, opts?.signal ? { signal: opts.signal } : undefined);

      const result = fallbackResult.postCreateActivity || fallbackResult;
      logSectionResult(this.progress, 'post-create', 'Browser post-create activity', result, { logSkipped: true });
      return result;
    }
  }

  // ── BidderAdapter ────────────────────────────────────────────────────

  class BidderAdapter {
    constructor(client, progress) {
      this.client = client;
      this.progress = progress;
    }

    async createBulk(eventId, bidders, onChunkProgress) {
      const count = bidders.length;
      this.progress.run('bidders', `Creating ${count} bulk bidders…`);
      const created = await postInChunks(this.client, `/events/${eventId}/bidders/bulk`, 'bidders', bidders, onChunkProgress);
      this.progress.ok('bidders', `${count} bulk bidders created`);
      return created;
    }

    async createOne(eventId, bidder, index, total) {
      const originalNumber = bidder.bidder_number;
      const label = originalNumber || `${index + 1}/${total}`;
      this.progress.run('bidders', `Creating exact bidder ${label}…`);
      try {
        const created = await this.client.post(`/events/${eventId}/bidders`, bidder);
        this.progress.ok('bidders', `Exact bidder created (${label})`);
        return created;
      } catch (err) {
        if (!err.message.includes('bidder number has already been taken')) throw err;
        // Bidder number collision — try the next few numbers before giving up
        const maxAttempts = 20;
        for (let offset = 1; offset <= maxAttempts; offset++) {
          const nextNumber = Number(originalNumber) + offset;
          this.progress.info('bidders', `Bidder number ${originalNumber} taken — trying ${nextNumber}…`);
          try {
            const created = await this.client.post(`/events/${eventId}/bidders`, {
              ...bidder,
              bidder_number: nextNumber,
            });
            this.progress.warn('bidders', `Exact bidder created with adjusted number: ${originalNumber} → ${nextNumber}`);
            return created;
          } catch (retryErr) {
            if (!retryErr.message.includes('bidder number has already been taken')) throw retryErr;
            // still taken, keep trying
          }
        }
        throw new Error(`Bidder number ${originalNumber} and the next ${maxAttempts} numbers are all taken.`);
      }
    }
  }

  // ── ItemAdapter ──────────────────────────────────────────────────────

  class ItemAdapter {
    constructor(client, progress) {
      this.client = client;
      this.progress = progress;
    }

    async createBulk(eventId, items, onChunkProgress) {
      const count = items.length;
      this.progress.run('items', `Creating ${count} bulk items…`);
      const created = await postInChunks(this.client, `/events/${eventId}/items/bulk`, 'items', items, onChunkProgress);
      this.progress.ok('items', `${count} bulk items created`);
      return created;
    }

    async createOne(eventId, item, index, total) {
      const originalNumber = item.item_number;
      const label = originalNumber || `${index + 1}/${total}`;
      this.progress.run('items', `Creating exact item ${label}…`);
      try {
        const created = await this.client.post(`/events/${eventId}/items`, item);
        this.progress.ok('items', `Exact item created (${label})`);
        return created;
      } catch (err) {
        if (!err.message.includes('item number has already been taken')) throw err;
        const maxAttempts = 20;
        for (let offset = 1; offset <= maxAttempts; offset++) {
          const nextNumber = Number(originalNumber) + offset;
          this.progress.info('items', `Item number ${originalNumber} taken — trying ${nextNumber}…`);
          try {
            const created = await this.client.post(`/events/${eventId}/items`, {
              ...item,
              item_number: nextNumber,
            });
            this.progress.warn('items', `Exact item created with adjusted number: ${originalNumber} → ${nextNumber}`);
            return created;
          } catch (retryErr) {
            if (!retryErr.message.includes('item number has already been taken')) throw retryErr;
          }
        }
        throw new Error(`Item number ${originalNumber} and the next ${maxAttempts} numbers are all taken.`);
      }
    }
  }

  // ── Orchestrator ─────────────────────────────────────────────────────

  /**
   * Full event-creation pipeline: event → bidders → items → verify.
   * @param {object} config     full mkEvent config (config.api has credentials)
   * @param {object} recipe     output of EventModel.buildRecipe(config)
   * @param {object} callbacks  { onLog, onProgress }
   * @returns {Promise<object>} { eventId, adminUrl, publicUrl, ... }
   */
  async function createEvent(config, recipe, callbacks) {
    const signal = callbacks?.signal || null;
    const runId = callbacks?.runId || `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const progress = new ProgressReporter(callbacks);
    const client = new ClickBidApiClient({
      apiBaseUrl: recipe.environment.apiBaseUrl,
      orgToken: config.api.orgToken,
      proxyUrl: config.api.proxyUrl,
      signal,
    });

    const hasPostItemWork = (recipe.items.bulkQuantityItems?.length || 0) > 0
      || (recipe.items.exactQuantityItems?.length || 0) > 0
      || (recipe.items.bulkDonationItems?.length || 0) > 0
      || (recipe.items.exactDonationItems?.length || 0) > 0
      || hasTicketPageItemAttachments(recipe.ticketPages);
    const hasPostCreate = Boolean(recipe.postCreateActivity?.enabled && config.api.adminEmail && config.api.adminPassword);
    const hasCcPurchases = Boolean(
      hasPostCreate
      && recipe.postCreateActivity?.ticketPurchases?.enabled !== false
      && (Number(recipe.postCreateActivity?.ticketPurchases?.paymentMix?.credit_card) || 0) > 0,
    );
    const tracker = new WeightedProgress(progress, {
      init: 3,
      slug: 5,
      event: (recipe.ticketPages?.enabled || recipe.auctionSettings?.enabled !== false) ? 24 : 18,
      bidders: (recipe.bidders?.count || 0) > 0 ? 18 : 2,
      items: (recipe.items?.count || 0) > 0 ? 18 : 2,
      postItem: hasPostItemWork ? 8 : 0,
      verify: 4,
      activityHttp: hasPostCreate ? 20 : 0,
      activityBrowser: hasCcPurchases ? 20 : 0,
    });

    const liveLabels = { activityHttp: '', activityBrowser: '' };
    let eventSource = null;
    const openProgressStream = () => {
      if (eventSource || typeof EventSource !== 'function' || !config.api.proxyUrl || typeof MODEL.proxyToolUrl !== 'function') return;
      try {
        const url = MODEL.proxyToolUrl(config.api.proxyUrl, `/fallback/events?runId=${encodeURIComponent(runId)}`);
        eventSource = new EventSource(url);
        eventSource.onmessage = (msg) => {
          try {
            const evt = JSON.parse(msg.data || '{}');
            if (evt.phase === 'activityHttp' || evt.phase === 'activityBrowser') {
              if (evt.label) liveLabels[evt.phase] = evt.label;
              const combined = [liveLabels.activityHttp, liveLabels.activityBrowser].filter(Boolean).join(' · ');
              tracker.set(evt.phase, evt.ratio, combined || evt.label);
            }
          } catch (_) { /* ignore malformed SSE payload */ }
        };
      } catch (_) { eventSource = null; }
    };
    const closeProgressStream = () => {
      if (eventSource) {
        try { eventSource.close(); } catch (_) { /* ignore */ }
        eventSource = null;
      }
    };
    const onAbort = () => {
      closeProgressStream();
      if (typeof MODEL.cancelFallbackRun === 'function') {
        MODEL.cancelFallbackRun(config.api.proxyUrl, runId);
      }
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        throw createCancelledError();
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
    progress.info('init', `Environment: ${recipe.environment.id} (${recipe.environment.apiBaseUrl})`);
    progress.info('init', `Organization: ${recipe.environment.organizationId}`);
    tracker.done('init', 'Checking event keyword…');

    const bidderAdapter = new BidderAdapter(client, progress);
    const itemAdapter = new ItemAdapter(client, progress);

    throwIfCancelled(signal);
    progress.run('event', `Validating keyword "${recipe.event.slug}"…`);
    const slugAvailability = await MODEL.validateEventSlugAvailability(config.api, recipe.event.slug);
    throwIfCancelled(signal);
    if (!slugAvailability.isValid) {
      const reason = slugAvailability.reason || `Event keyword already in use: ${recipe.event.slug}`;
      progress.error('event', `Keyword unavailable: ${reason}`);
      throw new Error(reason);
    }
    progress.ok('event', `Keyword available: ${recipe.event.slug}`);
    tracker.done('slug', 'Creating event & settings…');

    // 1. Create event
    let eventCreation = null;
    try { eventCreation = await tryHttpCreate(config, recipe, progress, { signal, runId }); }
    catch (httpErr) {
      if (isCancelledError(httpErr) || signal?.aborted) throw createCancelledError();
      // Don't fall back (and risk a duplicate event) when the create POST may have
      // succeeded server-side but we couldn't read the new id back.
      if (httpErr.eventLikelyCreated) throw httpErr;
      if (httpErr.requires2FA) {
        progress.info('event', `Admin login requires 2FA; opening ${config.api.browser} so you can enter the code (window closes automatically once verified)…`);
        tracker.set('event', 0.2, 'Waiting for 2FA verification…');
        await MODEL.browserFallbackCaptureSession(config.api.proxyUrl, {
          runId,
          baseUrl: recipe.environment.baseUrl,
          organizationId: recipe.environment.organizationId,
          browser: config.api.browser,
          adminEmail: config.api.adminEmail,
          adminPassword: config.api.adminPassword,
          headed: true,
        }, signal ? { signal } : undefined);
        throwIfCancelled(signal);
        progress.info('event', '2FA verified — continuing event creation over HTTP…');
        tracker.set('event', 0.5, 'Creating event & settings…');
        try { eventCreation = await tryHttpCreate(config, recipe, progress, { signal, runId }); }
        catch (retryErr) {
          if (isCancelledError(retryErr) || signal?.aborted) throw createCancelledError();
          if (retryErr.eventLikelyCreated) throw retryErr;
          progress.info('event', `HTTP admin create failed after 2FA (${retryErr.message}); using browser/API path…`);
        }
      } else {
        progress.info('event', `HTTP admin create failed (${httpErr.message}); using browser/API path…`);
      }
    }
    throwIfCancelled(signal);
    if (!eventCreation) {
      const hostedRouteKnownUnavailable = getHostedEventRouteStatus(recipe) === 'unavailable';
      if (shouldPreferBrowserFallback(recipe)) {
        setHostedEventRouteStatus(recipe, 'unavailable');
        progress.info('event', `Stage environment uses browser/admin event creation directly; skipping hosted API probe for org ${recipe.environment.organizationId}…`);
        eventCreation = await new BrowserFallbackAdapter(client, progress).create(
          config,
          recipe,
          new Error(`Unrecognized endpoint of organizations/${recipe.environment.organizationId}/events`),
          { runId },
        );
      } else if (hostedRouteKnownUnavailable) {
        progress.info('event', `Hosted API create route previously marked unavailable for org ${recipe.environment.organizationId}; skipping probe and using browser fallback…`);
        eventCreation = await new BrowserFallbackAdapter(client, progress).create(
          config,
          recipe,
          new Error(`Unrecognized endpoint of organizations/${recipe.environment.organizationId}/events`),
          { runId },
        );
      } else {
        try {
          eventCreation = await new EventAdapter(client, progress).create(recipe);
          setHostedEventRouteStatus(recipe, 'available');
        } catch (error) {
          if (isCancelledError(error) || signal?.aborted) throw createCancelledError();
          if (!shouldUseBrowserFallback(error)) throw error;
          setHostedEventRouteStatus(recipe, 'unavailable');
          progress.info('event', 'API-first event creation hit a known hosted-route gap; evaluating browser fallback…');
          eventCreation = await new BrowserFallbackAdapter(client, progress).create(config, recipe, error, { runId });
        }
      }
    }
    throwIfCancelled(signal);
    const { created: eventResponse, id: eventId } = eventCreation;
    tracker.done('event', 'Seeding bidders and items…');

    // 2 & 3. Create bidders and items concurrently — they hit independent V4
    //        collections and write separate result arrays. Start post-item config
    //        immediately after items finish (overlapping with large bidder batches).
    const bulkBidderRecords = recipe.bidders.bulk?.records || [];
    const exactBidderRecords = recipe.bidders.exact?.records || [];
    const bulkItemRecords = recipe.items.bulk?.records || [];
    const exactItemRecords = recipe.items.exact?.records || [];
    const totalBiddersTarget = Math.max(1, bulkBidderRecords.length + exactBidderRecords.length);
    const totalItemsTarget = Math.max(1, bulkItemRecords.length + exactItemRecords.length);

    const seedBidders = async () => {
      throwIfCancelled(signal);
      let seeded = [];
      if (bulkBidderRecords.length > 0) {
        let bulkResp;
        try {
          bulkResp = await bidderAdapter.createBulk(eventId, bulkBidderRecords, (done) => {
            tracker.set('bidders', done / totalBiddersTarget, 'Seeding bidders and items…');
          });
        } catch (err) {
          if (isCancelledError(err) || signal?.aborted) throw createCancelledError();
          if (!isBidderNumberCollision(err)) throw err;
          const existing = extractResourceItems(await client.get(`/events/${eventId}/bidders?per_page=500`));
          const maxExisting = maxRegularBidderNumber(existing);
          const minPosted = bulkBidderRecords.reduce((min, b) => Math.min(min, Number(b.bidder_number) || 1), Infinity);
          const offset = maxExisting + 1 - minPosted;
          if (offset <= 0) throw err;
          progress.warn('bidders', `Bidder numbers collide with ${existing.length} pre-existing bidder(s) — renumbering bulk bidders to start at ${minPosted + offset} and retrying…`);
          shiftBulkBidderNumbers(bulkBidderRecords, offset);
          bulkResp = await bidderAdapter.createBulk(eventId, bulkBidderRecords, (done) => {
            tracker.set('bidders', done / totalBiddersTarget, 'Seeding bidders and items…');
          });
        }
        seeded = seeded.concat(extractResourceItems(bulkResp));
      }
      if (exactBidderRecords.length > EXACT_BULK_THRESHOLD) {
        let exactBulkResp;
        try {
          exactBulkResp = await bidderAdapter.createBulk(eventId, exactBidderRecords, (done) => {
            tracker.set('bidders', (bulkBidderRecords.length + done) / totalBiddersTarget, 'Seeding bidders and items…');
          });
        } catch (err) {
          if (isCancelledError(err) || signal?.aborted) throw createCancelledError();
          if (!isBidderNumberCollision(err)) throw err;
          const existing = extractResourceItems(await client.get(`/events/${eventId}/bidders?per_page=500`));
          const maxExisting = maxRegularBidderNumber(existing);
          const minPosted = exactBidderRecords.reduce((min, b) => Math.min(min, Number(b.bidder_number) || 1), Infinity);
          const offset = maxExisting + 1 - minPosted;
          if (offset <= 0) throw err;
          progress.warn('bidders', `Exact bidder numbers collide with ${existing.length} existing bidder(s) — renumbering to start at ${minPosted + offset} and retrying…`);
          shiftBulkBidderNumbers(exactBidderRecords, offset);
          exactBulkResp = await bidderAdapter.createBulk(eventId, exactBidderRecords, (done) => {
            tracker.set('bidders', (bulkBidderRecords.length + done) / totalBiddersTarget, 'Seeding bidders and items…');
          });
        }
        seeded = seeded.concat(extractResourceItems(exactBulkResp));
      } else {
        for (let index = 0; index < exactBidderRecords.length; index += 1) {
          throwIfCancelled(signal);
          const oneResp = await bidderAdapter.createOne(eventId, exactBidderRecords[index], index, exactBidderRecords.length);
          const record = extractCreatedRecord(oneResp);
          if (record) seeded.push(record);
          tracker.set('bidders', (bulkBidderRecords.length + index + 1) / totalBiddersTarget, 'Seeding bidders and items…');
        }
      }
      if (bulkBidderRecords.length === 0 && exactBidderRecords.length === 0) {
        progress.info('bidders', 'No bidders to create');
      }
      tracker.done('bidders');
      return seeded;
    };

    const seedItemsAndPostItemConfig = async () => {
      throwIfCancelled(signal);
      let seeded = [];
      if (bulkItemRecords.length > 0) {
        let bulkResp;
        try {
          bulkResp = await itemAdapter.createBulk(eventId, bulkItemRecords, (done) => {
            tracker.set('items', done / totalItemsTarget, 'Seeding bidders and items…');
          });
        } catch (err) {
          if (isCancelledError(err) || signal?.aborted) throw createCancelledError();
          if (!isItemNumberCollision(err)) throw err;
          // Pre-seeded items (browser-fallback-created events) occupy our
          // numbers — renumber past the highest existing one and retry once.
          const existing = extractResourceItems(await client.get(`/events/${eventId}/items?per_page=500`));
          const maxExisting = existing.reduce((max, item) => Math.max(max, Number(item.item_number) || 0), 0);
          const minPosted = bulkItemRecords.reduce((min, item) => Math.min(min, Number(item.item_number) || 1), Infinity);
          const offset = maxExisting + 1 - minPosted;
          if (offset <= 0) throw err; // collision isn't from pre-existing numbers — don't loop
          progress.warn('items', `Item numbers collide with ${existing.length} pre-existing item(s) — renumbering bulk items to start at ${minPosted + offset} and retrying…`);
          shiftBulkItemNumbers(recipe, offset);
          bulkResp = await itemAdapter.createBulk(eventId, bulkItemRecords, (done) => {
            tracker.set('items', done / totalItemsTarget, 'Seeding bidders and items…');
          });
        }
        seeded = seeded.concat(extractResourceItems(bulkResp));
      }
      const exactResults = [];
      if (exactItemRecords.length > EXACT_BULK_THRESHOLD) {
        let exactBulkResp;
        try {
          exactBulkResp = await itemAdapter.createBulk(eventId, exactItemRecords, (done) => {
            tracker.set('items', (bulkItemRecords.length + done) / totalItemsTarget, 'Seeding bidders and items…');
          });
        } catch (err) {
          if (isCancelledError(err) || signal?.aborted) throw createCancelledError();
          if (!isItemNumberCollision(err)) throw err;
          const existing = extractResourceItems(await client.get(`/events/${eventId}/items?per_page=500`));
          const maxExisting = existing.reduce((max, item) => Math.max(max, Number(item.item_number) || 0), 0);
          const minPosted = exactItemRecords.reduce((min, item) => Math.min(min, Number(item.item_number) || 1), Infinity);
          const offset = maxExisting + 1 - minPosted;
          if (offset <= 0) throw err;
          progress.warn('items', `Exact item numbers collide with ${existing.length} existing item(s) — renumbering to start at ${minPosted + offset} and retrying…`);
          shiftItemListNumbers(exactItemRecords, offset);
          shiftItemListNumbers(recipe.items.exactQuantityItems, offset);
          shiftItemListNumbers(recipe.items.exactDonationItems, offset);
          exactBulkResp = await itemAdapter.createBulk(eventId, exactItemRecords, (done) => {
            tracker.set('items', (bulkItemRecords.length + done) / totalItemsTarget, 'Seeding bidders and items…');
          });
        }
        const createdExactItems = extractResourceItems(exactBulkResp);
        createdExactItems.forEach((rec, i) => { exactResults[i] = rec; });
        seeded = seeded.concat(createdExactItems);
      } else {
        for (let index = 0; index < exactItemRecords.length; index += 1) {
          throwIfCancelled(signal);
          exactResults[index] = await itemAdapter.createOne(eventId, exactItemRecords[index], index, exactItemRecords.length);
          const record = extractCreatedRecord(exactResults[index]);
          if (record) seeded.push(record);
          tracker.set('items', (bulkItemRecords.length + index + 1) / totalItemsTarget, 'Seeding bidders and items…');
        }
      }
      if (bulkItemRecords.length === 0 && exactItemRecords.length === 0) {
        progress.info('items', 'No items to create');
      }
      tracker.done('items');

      // Map created items by their item_number for ticket-page quantity/donation
      // attachment. Runs right after items finish without waiting on bulk bidders.
      let createdItemsByNumber = new Map();
      if ((recipe.items.bulkQuantityItems?.length || 0) > 0 || (recipe.items.bulkDonationItems?.length || 0) > 0) {
        createdItemsByNumber = new Map(seeded.map((item) => [String(item.item_number || ''), item]));
      }
      const createdQuantityItems = buildCreatedQuantityItems(recipe, exactResults, createdItemsByNumber);
      const createdDonationItems = buildCreatedDonationItems(recipe, exactResults, createdItemsByNumber);
      const itemSelectionDrops = recipe.ticketPages?.itemSelectionDrops || [];
      for (const drop of itemSelectionDrops) {
        const kind = drop.field.replace('ItemBulkIndexes', ' (bulk)').replace('ItemExactIndexes', ' (exact)');
        progress.info('ticket-pages', `Ignored ${drop.indexes.length} stale ${kind} selection(s) on ${drop.formName}: ${drop.indexes.join(', ')} (no longer that item type).`);
      }
      const needsPostItemConfig = createdQuantityItems.length > 0 || createdDonationItems.length > 0 || hasTicketPageItemAttachments(recipe.ticketPages);
      if (needsPostItemConfig) {
        throwIfCancelled(signal);
        if (!config.api.adminEmail || !config.api.adminPassword) {
          progress.warn('ticket-pages', 'Skipping ticket-page item config because admin credentials are missing in Settings.');
        } else {
          tracker.set('postItem', 0.15, 'Configuring item tiers & ticket attachments…');
          progress.run('ticket-pages', 'Applying ticket-page item attachments and quantity tiers…');
          const httpResult = await MODEL.httpApplyPostItemConfig(config.api.proxyUrl, {
            runId,
            baseUrl: recipe.environment.baseUrl, organizationId: recipe.environment.organizationId,
            adminEmail: config.api.adminEmail, adminPassword: config.api.adminPassword,
            eventId, quantityItems: createdQuantityItems, donationItems: createdDonationItems, ticketPages: recipe.ticketPages,
          }, signal ? { signal } : undefined);
          const pci = httpResult?.postItemConfig || {};
          logSectionResult(progress, 'ticket-pages', 'HTTP post-item ticket-page item config', pci);
        }
      }
      tracker.done('postItem');
      return { createdItems: seeded, exactItemResults: exactResults };
    };

    const [createdBidders, { createdItems }] = await Promise.all([
      seedBidders(),
      seedItemsAndPostItemConfig(),
    ]);
    throwIfCancelled(signal);

    // 4. Post-create verification — confirm the backend acknowledged creating
    //    our SEEDED resources by counting the records the create endpoints
    //    returned. (We no longer re-fetch the full list, so event-default
    //    bidders/items are not re-counted here.)
    tracker.set('verify', 0.2, 'Verifying created resources…');
    progress.run('verify', 'Verifying created resources…');
    let verification;
    try {
      const seededBidderCount = countCollection(createdBidders);
      const seededItemCount = countCollection(createdItems);
      const expectedSeededBidderCount = recipe.bidders.count;
      const expectedSeededItemCount = recipe.items.count;
      const mismatches = [];
      if (seededBidderCount !== expectedSeededBidderCount) {
        mismatches.push(`expected ${expectedSeededBidderCount} seeded bidders, created ${seededBidderCount}`);
      }
      if (seededItemCount !== expectedSeededItemCount) {
        mismatches.push(`expected ${expectedSeededItemCount} seeded items, created ${seededItemCount}`);
      }
      if (mismatches.length) {
        throw new Error(`Verification mismatch: ${mismatches.join('; ')}`);
      }
      verification = {
        bidders: { seeded: expectedSeededBidderCount, created: seededBidderCount },
        items: { seeded: expectedSeededItemCount, created: seededItemCount },
      };
      progress.ok('verify', `Verified: ${seededBidderCount}/${expectedSeededBidderCount} seeded bidders, ${seededItemCount}/${expectedSeededItemCount} seeded items created in ${recipe.environment.id}`);
    } catch (err) {
      progress.error('verify', `Verification failed: ${err.message}`);
      verification = { error: err.message };
    }
    tracker.done('verify');

    let postCreateResult = null;
    if (recipe.postCreateActivity?.enabled) {
      throwIfCancelled(signal);
      if (!config.api.adminEmail || !config.api.adminPassword) {
        progress.warn('post-create', 'Skipping post-create activity because admin credentials are missing in Settings.');
      } else {
        openProgressStream();
        tracker.set('activityHttp', 0.05, 'Running post-create activity (tickets, bids, donations)…');
        progress.run('post-create', 'Applying post-create activity…');
        const httpResult = await MODEL.httpApplyPostCreateActivity(config.api.proxyUrl, {
          runId,
          baseUrl: recipe.environment.baseUrl,
          organizationId: recipe.environment.organizationId,
          browser: config.api.browser,
          adminEmail: config.api.adminEmail,
          adminPassword: config.api.adminPassword,
          eventId,
          eventSlug: recipe.event.slug,
          ticketPages: recipe.ticketPages,
          postCreateActivity: recipe.postCreateActivity,
          bidders: createdBidders,
          items: createdItems,
        }, signal ? { signal } : undefined);
        throwIfCancelled(signal);
        const httpPca = httpResult?.postCreateActivity || {};
        postCreateResult = {
          applied: Array.isArray(httpPca.applied) ? [...httpPca.applied] : [],
          skipped: Array.isArray(httpPca.skipped) ? [...httpPca.skipped] : [],
          warnings: Array.isArray(httpPca.warnings) ? [...httpPca.warnings] : [],
          ...(httpPca.timings ? { timings: httpPca.timings } : {}),
        };
        logSectionResult(progress, 'post-create', 'HTTP post-create activity', httpPca, { logSkipped: true });
        if (httpPca?.timings) {
          const t = httpPca.timings;
          const parts = [
            `total=${t.totalSec}s`,
            `tickets=${t.ticketsSec}s`,
            `bids=${t.bidsSec}s`,
            `donations=${t.donationsSec}s`,
            ...(t.butlerSec > 0 ? [`butler=${t.butlerSec}s`] : []),
            ...(t.ccHandoffSec != null ? [`ccHandoff=${t.ccHandoffSec}s`] : []),
            `bidderLogins=${t.bidderLogins ?? 0}`,
            ...(t.nonCardFallbackValidates > 0 ? [`fallbackValidates=${t.nonCardFallbackValidates}`] : []),
          ];
          progress.info('post-create', `HTTP timings: ${parts.join(' · ')}`);
        }
        liveLabels.activityHttp = '';
        tracker.done('activityHttp');

        const retryCc = httpPca?.browserRetryTicketPurchases;
        if (retryCc && retryCc.count > 0) {
          tracker.set('activityBrowser', 0.1, liveLabels.activityBrowser || `Running ${retryCc.count} credit-card checkout(s) in background browser…`);
          progress.info(
            'post-create',
            `Handing ${retryCc.count} credit-card ticket purchase(s) to browser checkout${retryCc.requiresInteractiveRecaptcha ? ' (hidden unless reCAPTCHA appears)' : ''}…`,
          );
          const scopedRecipe = {
            ...recipe,
            postCreateActivity: {
              ...recipe.postCreateActivity,
              enabled: true,
              ticketPurchases: {
                ...(recipe.postCreateActivity?.ticketPurchases || {}),
                enabled: true,
                purchaseCount: retryCc.count,
                donationPurchaseCount: retryCc.donationCount || 0,
                addDonation: (retryCc.donationCount || 0) > 0,
                donationAmount: retryCc.donationAmount ?? recipe.postCreateActivity?.ticketPurchases?.donationAmount ?? 0,
                paymentMethod: 'credit_card',
                paymentMix: {
                  credit_card: retryCc.count,
                  check: 0,
                  cash: 0,
                  invoice: 0,
                },
              },
              auctionActivity: { enabled: false },
              donationActivity: { enabled: false },
              butlerCheckouts: { enabled: false },
            },
          };
          const browserPcaRes = await new BrowserPostCreateActivityAdapter(progress).apply(
            config,
            scopedRecipe,
            eventId,
            [],
            [],
            {
              runId,
              skipAdminLogin: true,
              skipDirectStripe: true,
              publicTicketUrl: retryCc.publicUrl || '',
              headed: Boolean(retryCc.requiresInteractiveRecaptcha),
              requiresInteractiveRecaptcha: Boolean(retryCc.requiresInteractiveRecaptcha),
              purchaseOrdinals: retryCc.ordinals || null,
              ...(retryCc.handoffId ? { handoffId: retryCc.handoffId } : {}),
            },
            { signal },
          );
          const bpca = browserPcaRes; // adapter already unwraps .postCreateActivity
          if (bpca && postCreateResult) {
            postCreateResult = {
              ...postCreateResult,
              applied: [...(postCreateResult.applied || []), ...(Array.isArray(bpca.applied) ? bpca.applied : [])],
              skipped: [...(postCreateResult.skipped || []), ...(Array.isArray(bpca.skipped) ? bpca.skipped : [])],
              warnings: [...(postCreateResult.warnings || []), ...(Array.isArray(bpca.warnings) ? bpca.warnings : [])],
            };
          }
        }
        tracker.done('activityBrowser');
      }
    }

    throwIfCancelled(signal);
    progress.info('defaults', 'Landing page and customer-facing pages use ClickBid defaults.');
    tracker.finish('Event ready');
    progress.ok('done', `Event ready: ${recipe.environment.id}/${recipe.event.slug}`);

    return {
      eventId,
      event: eventResponse,
      verification,
      ...(postCreateResult ? { postCreateActivity: postCreateResult } : {}),
      adminUrl: eventCreation.adminUrl || MODEL.buildAdminEventUrl(recipe.environment.baseUrl, recipe.event.slug),
      publicUrl: eventCreation.publicUrl || MODEL.buildPublicEventUrl(recipe.environment.baseUrl, recipe.event.slug),
    };
    } finally {
      closeProgressStream();
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Patch / top-up an existing non-prod ClickBid event with opted-in sections only.
   * @param {object} config       full mkEvent config (config.api has credentials)
   * @param {object} targetEvent  { id, slug, name }
   * @param {object} recipe       output of EventModel.buildRecipe(config)
   * @param {object} sections     { basics, auctionSettings, bidders, items, ticketPages, postCreateActivity }
   * @param {object} callbacks    { onLog, onProgress, signal, runId }
   */
  async function patchEvent(config, targetEvent, recipe, sections = {}, callbacks = {}) {
    const eventId = String(targetEvent?.id || '').trim();
    const initialSlug = String(targetEvent?.slug || '').trim();
    if (!eventId || !initialSlug) {
      throw new Error('Select an existing target event (ID and keyword) before applying a patch.');
    }

    const selected = {
      basics: Boolean(sections.basics),
      auctionSettings: Boolean(sections.auctionSettings),
      bidders: Boolean(sections.bidders),
      items: Boolean(sections.items),
      ticketPages: Boolean(sections.ticketPages),
      postCreateActivity: Boolean(sections.postCreateActivity),
    };
    const sectionsApplied = Object.entries(selected).filter(([, on]) => on).map(([k]) => k);
    if (sectionsApplied.length === 0) {
      throw new Error('Select at least one section to apply in the patch.');
    }

    const signal = callbacks?.signal || null;
    const runId = callbacks?.runId || `patch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const progress = new ProgressReporter(callbacks);
    const client = new ClickBidApiClient({
      apiBaseUrl: recipe.environment.apiBaseUrl,
      orgToken: config.api.orgToken,
      proxyUrl: config.api.proxyUrl,
      signal,
    });

    const bulkBidderRecords = selected.bidders ? (recipe.bidders.bulk?.records || []) : [];
    const exactBidderRecords = selected.bidders ? (recipe.bidders.exact?.records || []) : [];
    const bulkItemRecords = selected.items ? (recipe.items.bulk?.records || []) : [];
    const exactItemRecords = selected.items ? (recipe.items.exact?.records || []) : [];
    const hasSetupWork = selected.auctionSettings || selected.ticketPages;
    const hasPostItemWork = selected.items && (
      (recipe.items.bulkQuantityItems?.length || 0) > 0
      || (recipe.items.exactQuantityItems?.length || 0) > 0
      || (selected.ticketPages && hasTicketPageItemAttachments(recipe.ticketPages))
    );
    const hasCcPurchases = Boolean(
      selected.postCreateActivity
      && recipe.postCreateActivity?.ticketPurchases?.enabled !== false
      && (Number(recipe.postCreateActivity?.ticketPurchases?.paymentMix?.credit_card) || 0) > 0,
    );

    const tracker = new WeightedProgress(progress, {
      init: 4,
      basics: selected.basics ? 12 : 0,
      setup: hasSetupWork ? 22 : 0,
      bidders: selected.bidders ? 18 : 0,
      items: selected.items ? 18 : 0,
      postItem: hasPostItemWork ? 8 : 0,
      activityHttp: selected.postCreateActivity ? 22 : 0,
      activityBrowser: hasCcPurchases ? 18 : 0,
    });

    const liveLabels = { activityHttp: '', activityBrowser: '' };
    let eventSource = null;
    const openProgressStream = () => {
      if (eventSource || typeof EventSource !== 'function' || !config.api.proxyUrl || typeof MODEL.proxyToolUrl !== 'function') return;
      try {
        const url = MODEL.proxyToolUrl(config.api.proxyUrl, `/fallback/events?runId=${encodeURIComponent(runId)}`);
        eventSource = new EventSource(url);
        eventSource.onmessage = (msg) => {
          try {
            const evt = JSON.parse(msg.data || '{}');
            if (evt.phase === 'activityHttp' || evt.phase === 'activityBrowser') {
              if (evt.label) liveLabels[evt.phase] = evt.label;
              const combined = [liveLabels.activityHttp, liveLabels.activityBrowser].filter(Boolean).join(' · ');
              tracker.set(evt.phase, evt.ratio, combined || evt.label);
            }
          } catch (_) { /* ignore malformed SSE payload */ }
        };
      } catch (_) { eventSource = null; }
    };
    const closeProgressStream = () => {
      if (eventSource) {
        try { eventSource.close(); } catch (_) { /* ignore */ }
        eventSource = null;
      }
    };
    const onAbort = () => {
      closeProgressStream();
      if (typeof MODEL.cancelFallbackRun === 'function') {
        MODEL.cancelFallbackRun(config.api.proxyUrl, runId);
      }
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        throw createCancelledError();
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const with2FARecovery = async (fn, phase, retryLabel) => {
      try {
        return await fn();
      } catch (err) {
        if (isCancelledError(err) || signal?.aborted) throw createCancelledError();
        if (!err?.requires2FA) throw err;
        progress.info('event', `Admin login requires 2FA; opening ${config.api.browser} so you can enter the code (window closes automatically once verified)…`);
        tracker.set(phase, 0.25, 'Waiting for 2FA verification…');
        await MODEL.browserFallbackCaptureSession(config.api.proxyUrl, {
          runId,
          baseUrl: recipe.environment.baseUrl,
          organizationId: recipe.environment.organizationId,
          browser: config.api.browser,
          adminEmail: config.api.adminEmail,
          adminPassword: config.api.adminPassword,
          headed: true,
        }, signal ? { signal } : undefined);
        throwIfCancelled(signal);
        progress.info('event', `2FA verified — ${retryLabel}`);
        tracker.set(phase, 0.5, retryLabel);
        return fn();
      }
    };

    try {
      let activeSlug = initialSlug;
      progress.info('init', `Patching event #${eventId} (${targetEvent.name || activeSlug}) in ${recipe.environment.id}`);
      progress.info('init', `Selected sections: ${sectionsApplied.join(', ')}`);
      tracker.done('init', 'Applying patch…');

      let basicsResult = null;
      if (selected.basics) {
        throwIfCancelled(signal);
        tracker.set('basics', 0.2, 'Updating event basics…');
        progress.run('event', `Updating basics for event #${eventId}…`);
        const patchBody = {};
        if (recipe.event.name) patchBody.event_name = recipe.event.name;
        if (recipe.event.startDate) patchBody.auction_start = recipe.event.startDate;
        if (recipe.event.endDate) patchBody.event_closing = recipe.event.endDate;
        if (recipe.event.onCallDate) patchBody.on_call = recipe.event.onCallDate;
        if (recipe.event.timezone) patchBody.timezone = recipe.event.timezone;
        if (recipe.event.contactFirstName) patchBody.first_name = recipe.event.contactFirstName;
        if (recipe.event.contactLastName) patchBody.last_name = recipe.event.contactLastName;
        if (recipe.event.slug && recipe.event.slug.toLowerCase() !== activeSlug.toLowerCase()) {
          patchBody.slug = recipe.event.slug;
        }
        basicsResult = await client.patch(`/events/${eventId}`, patchBody);
        if (patchBody.slug) {
          activeSlug = basicsResult?.slug || basicsResult?.data?.slug || patchBody.slug;
        }
        progress.ok('event', `Updated event #${eventId} basics (keyword=${activeSlug})`);
        tracker.done('basics');
      }

      let setupResult = null;
      if (hasSetupWork) {
        throwIfCancelled(signal);
        if (!config.api.adminEmail || !config.api.adminPassword) {
          throw new Error('Admin login email and password in Settings are required to patch auction settings or ticket pages.');
        }
        tracker.set('setup', 0.15, 'Applying event setup…');
        progress.run('settings', `Applying ${[selected.auctionSettings && 'auction settings', selected.ticketPages && 'ticket pages'].filter(Boolean).join(' & ')}…`);
        const setupPayload = {
          runId,
          baseUrl: recipe.environment.baseUrl,
          organizationId: recipe.environment.organizationId,
          adminEmail: config.api.adminEmail,
          adminPassword: config.api.adminPassword,
          eventId,
          eventSlug: activeSlug,
          auctionSettings: selected.auctionSettings ? { ...recipe.auctionSettings, enabled: true } : { enabled: false },
          ticketPages: selected.ticketPages ? { ...recipe.ticketPages, enabled: true } : { enabled: false },
        };
        setupResult = await with2FARecovery(
          () => MODEL.httpApplyEventSetup(config.api.proxyUrl, setupPayload, signal ? { signal } : undefined),
          'setup',
          'continuing event setup over HTTP…',
        );
        if (selected.auctionSettings) {
          logSectionResult(progress, 'settings', 'HTTP auction settings patch', setupResult?.auctionSettings, { logSkipped: true });
        }
        if (selected.ticketPages) {
          logSectionResult(progress, 'ticket-pages', 'HTTP ticket pages patch', setupResult?.ticketPages, { logSkipped: true });
        }
        tracker.done('setup');
      }

      const bidderAdapter = new BidderAdapter(client, progress);
      const itemAdapter = new ItemAdapter(client, progress);
      const totalBiddersTarget = Math.max(1, bulkBidderRecords.length + exactBidderRecords.length);
      const totalItemsTarget = Math.max(1, bulkItemRecords.length + exactItemRecords.length);

      const seedPatchBidders = async () => {
        if (!selected.bidders) return [];
        throwIfCancelled(signal);
        let seeded = [];
        if (bulkBidderRecords.length > 0) {
          let bulkResp;
          try {
            bulkResp = await bidderAdapter.createBulk(eventId, bulkBidderRecords, (done) => {
              tracker.set('bidders', done / totalBiddersTarget, 'Adding bidders…');
            });
          } catch (err) {
            if (isCancelledError(err) || signal?.aborted) throw createCancelledError();
            if (!isBidderNumberCollision(err)) throw err;
            const existing = extractResourceItems(await client.get(`/events/${eventId}/bidders?per_page=500`));
            const maxExisting = maxRegularBidderNumber(existing);
            const minPosted = bulkBidderRecords.reduce((min, b) => Math.min(min, Number(b.bidder_number) || 1), Infinity);
            const offset = maxExisting + 1 - minPosted;
            if (offset <= 0) throw err;
            progress.warn('bidders', `Bidder numbers collide with ${existing.length} existing bidder(s) — renumbering to start at ${minPosted + offset} and retrying…`);
            shiftBulkBidderNumbers(bulkBidderRecords, offset);
            bulkResp = await bidderAdapter.createBulk(eventId, bulkBidderRecords, (done) => {
              tracker.set('bidders', done / totalBiddersTarget, 'Adding bidders…');
            });
          }
          seeded = seeded.concat(extractResourceItems(bulkResp));
        }
        if (exactBidderRecords.length > EXACT_BULK_THRESHOLD) {
          let exactBulkResp;
          try {
            exactBulkResp = await bidderAdapter.createBulk(eventId, exactBidderRecords, (done) => {
              tracker.set('bidders', (bulkBidderRecords.length + done) / totalBiddersTarget, 'Adding bidders…');
            });
          } catch (err) {
            if (isCancelledError(err) || signal?.aborted) throw createCancelledError();
            if (!isBidderNumberCollision(err)) throw err;
            const existing = extractResourceItems(await client.get(`/events/${eventId}/bidders?per_page=500`));
            const maxExisting = maxRegularBidderNumber(existing);
            const minPosted = exactBidderRecords.reduce((min, b) => Math.min(min, Number(b.bidder_number) || 1), Infinity);
            const offset = maxExisting + 1 - minPosted;
            if (offset <= 0) throw err;
            progress.warn('bidders', `Exact bidder numbers collide with ${existing.length} existing bidder(s) — renumbering to start at ${minPosted + offset} and retrying…`);
            shiftBulkBidderNumbers(exactBidderRecords, offset);
            exactBulkResp = await bidderAdapter.createBulk(eventId, exactBidderRecords, (done) => {
              tracker.set('bidders', (bulkBidderRecords.length + done) / totalBiddersTarget, 'Adding bidders…');
            });
          }
          seeded = seeded.concat(extractResourceItems(exactBulkResp));
        } else {
          for (let index = 0; index < exactBidderRecords.length; index += 1) {
            throwIfCancelled(signal);
            const oneResp = await bidderAdapter.createOne(eventId, exactBidderRecords[index], index, exactBidderRecords.length);
            const record = extractCreatedRecord(oneResp);
            if (record) seeded.push(record);
            tracker.set('bidders', (bulkBidderRecords.length + index + 1) / totalBiddersTarget, 'Adding bidders…');
          }
        }
        if (bulkBidderRecords.length === 0 && exactBidderRecords.length === 0) {
          progress.info('bidders', 'No bidders configured to add');
        }
        tracker.done('bidders');
        return seeded;
      };

      const seedPatchItems = async () => {
        if (!selected.items) return [];
        throwIfCancelled(signal);
        let seeded = [];
        if (bulkItemRecords.length > 0) {
          let bulkResp;
          try {
            bulkResp = await itemAdapter.createBulk(eventId, bulkItemRecords, (done) => {
              tracker.set('items', done / totalItemsTarget, 'Adding items…');
            });
          } catch (err) {
            if (isCancelledError(err) || signal?.aborted) throw createCancelledError();
            if (!isItemNumberCollision(err)) throw err;
            const existing = extractResourceItems(await client.get(`/events/${eventId}/items?per_page=500`));
            const maxExisting = existing.reduce((max, item) => Math.max(max, Number(item.item_number) || 0), 0);
            const minPosted = bulkItemRecords.reduce((min, item) => Math.min(min, Number(item.item_number) || 1), Infinity);
            const offset = maxExisting + 1 - minPosted;
            if (offset <= 0) throw err;
            progress.warn('items', `Item numbers collide with ${existing.length} existing item(s) — renumbering to start at ${minPosted + offset} and retrying…`);
            shiftBulkItemNumbers(recipe, offset);
            bulkResp = await itemAdapter.createBulk(eventId, bulkItemRecords, (done) => {
              tracker.set('items', done / totalItemsTarget, 'Adding items…');
            });
          }
          seeded = seeded.concat(extractResourceItems(bulkResp));
        }
        const exactResults = [];
        if (exactItemRecords.length > EXACT_BULK_THRESHOLD) {
          let exactBulkResp;
          try {
            exactBulkResp = await itemAdapter.createBulk(eventId, exactItemRecords, (done) => {
              tracker.set('items', (bulkItemRecords.length + done) / totalItemsTarget, 'Adding items…');
            });
          } catch (err) {
            if (isCancelledError(err) || signal?.aborted) throw createCancelledError();
            if (!isItemNumberCollision(err)) throw err;
            const existing = extractResourceItems(await client.get(`/events/${eventId}/items?per_page=500`));
            const maxExisting = existing.reduce((max, item) => Math.max(max, Number(item.item_number) || 0), 0);
            const minPosted = exactItemRecords.reduce((min, item) => Math.min(min, Number(item.item_number) || 1), Infinity);
            const offset = maxExisting + 1 - minPosted;
            if (offset <= 0) throw err;
            progress.warn('items', `Exact item numbers collide with ${existing.length} existing item(s) — renumbering to start at ${minPosted + offset} and retrying…`);
            shiftItemListNumbers(exactItemRecords, offset);
            shiftItemListNumbers(recipe.items.exactQuantityItems, offset);
            shiftItemListNumbers(recipe.items.exactDonationItems, offset);
            exactBulkResp = await itemAdapter.createBulk(eventId, exactItemRecords, (done) => {
              tracker.set('items', (bulkItemRecords.length + done) / totalItemsTarget, 'Adding items…');
            });
          }
          const createdExactItems = extractResourceItems(exactBulkResp);
          createdExactItems.forEach((rec, i) => { exactResults[i] = rec; });
          seeded = seeded.concat(createdExactItems);
        } else {
          for (let index = 0; index < exactItemRecords.length; index += 1) {
            throwIfCancelled(signal);
            exactResults[index] = await itemAdapter.createOne(eventId, exactItemRecords[index], index, exactItemRecords.length);
            const record = extractCreatedRecord(exactResults[index]);
            if (record) seeded.push(record);
            tracker.set('items', (bulkItemRecords.length + index + 1) / totalItemsTarget, 'Adding items…');
          }
        }
        if (bulkItemRecords.length === 0 && exactItemRecords.length === 0) {
          progress.info('items', 'No items configured to add');
        }
        tracker.done('items');

        if (hasPostItemWork) {
          let createdItemsByNumber = new Map();
          if ((recipe.items.bulkQuantityItems?.length || 0) > 0 || (recipe.items.bulkDonationItems?.length || 0) > 0) {
            createdItemsByNumber = new Map(seeded.map((item) => [String(item.item_number || ''), item]));
          }
          const createdQuantityItems = buildCreatedQuantityItems(recipe, exactResults, createdItemsByNumber);
          const createdDonationItems = buildCreatedDonationItems(recipe, exactResults, createdItemsByNumber);
          const needsPostItem = createdQuantityItems.length > 0
            || (selected.ticketPages && (createdDonationItems.length > 0 || hasTicketPageItemAttachments(recipe.ticketPages)));
          if (needsPostItem) {
            if (!config.api.adminEmail || !config.api.adminPassword) {
              progress.warn('ticket-pages', 'Skipping post-item config because admin credentials are missing in Settings.');
            } else {
              tracker.set('postItem', 0.2, 'Configuring quantity tiers & ticket attachments…');
              progress.run('ticket-pages', 'Applying quantity tiers and ticket-page item attachments…');
              const httpResult = await with2FARecovery(
                () => MODEL.httpApplyPostItemConfig(config.api.proxyUrl, {
                  runId,
                  baseUrl: recipe.environment.baseUrl,
                  organizationId: recipe.environment.organizationId,
                  adminEmail: config.api.adminEmail,
                  adminPassword: config.api.adminPassword,
                  eventId,
                  quantityItems: createdQuantityItems,
                  donationItems: createdDonationItems,
                  ticketPages: selected.ticketPages ? recipe.ticketPages : { enabled: false, pages: [] },
                }, signal ? { signal } : undefined),
                'postItem',
                'continuing post-item config over HTTP…',
              );
              logSectionResult(progress, 'ticket-pages', 'HTTP post-item config', httpResult?.postItemConfig || {});
            }
          }
          tracker.done('postItem');
        }
        return seeded;
      };

      const [createdBidders, createdItems] = await Promise.all([
        seedPatchBidders(),
        seedPatchItems(),
      ]);
      throwIfCancelled(signal);

      let postCreateResult = null;
      if (selected.postCreateActivity) {
        if (!config.api.adminEmail || !config.api.adminPassword) {
          throw new Error('Admin login email and password in Settings are required to run post-create activity.');
        }
        let activityBidders = createdBidders;
        let activityItems = createdItems;
        if (activityBidders.length === 0) {
          progress.info('post-create', `Loading existing bidders for event #${eventId}…`);
          activityBidders = extractResourceItems(await client.get(`/events/${eventId}/bidders?per_page=500`));
        }
        if (activityItems.length === 0) {
          progress.info('post-create', `Loading existing items for event #${eventId}…`);
          activityItems = extractResourceItems(await client.get(`/events/${eventId}/items?per_page=500`));
        }
        throwIfCancelled(signal);
        openProgressStream();
        tracker.set('activityHttp', 0.05, 'Running event activity (tickets, bids, donations)…');
        progress.run('post-create', 'Applying event activity…');
        const effectiveActivity = { ...recipe.postCreateActivity, enabled: true };
        const httpResult = await with2FARecovery(
          () => MODEL.httpApplyPostCreateActivity(config.api.proxyUrl, {
            runId,
            baseUrl: recipe.environment.baseUrl,
            organizationId: recipe.environment.organizationId,
            browser: config.api.browser,
            adminEmail: config.api.adminEmail,
            adminPassword: config.api.adminPassword,
            eventId,
            eventSlug: activeSlug,
            ticketPages: recipe.ticketPages,
            postCreateActivity: effectiveActivity,
            bidders: activityBidders,
            items: activityItems,
          }, signal ? { signal } : undefined),
          'activityHttp',
          'continuing event activity over HTTP…',
        );
        throwIfCancelled(signal);
        const httpPca = httpResult?.postCreateActivity || {};
        postCreateResult = httpPca;
        logSectionResult(progress, 'post-create', 'HTTP event activity', httpPca, { logSkipped: true });
        liveLabels.activityHttp = '';
        tracker.done('activityHttp');

        const retryCc = httpPca?.browserRetryTicketPurchases;
        if (retryCc && retryCc.count > 0) {
          tracker.set('activityBrowser', 0.1, liveLabels.activityBrowser || `Running ${retryCc.count} credit-card checkout(s) in background browser…`);
          progress.info('post-create', `Handing ${retryCc.count} credit-card ticket purchase(s) to browser checkout…`);
          const scopedRecipe = {
            ...recipe,
            event: { ...recipe.event, slug: activeSlug },
            postCreateActivity: {
              ...effectiveActivity,
              ticketPurchases: {
                ...(effectiveActivity.ticketPurchases || {}),
                enabled: true,
                purchaseCount: retryCc.count,
                donationPurchaseCount: retryCc.donationCount || 0,
                addDonation: (retryCc.donationCount || 0) > 0,
                donationAmount: retryCc.donationAmount ?? effectiveActivity.ticketPurchases?.donationAmount ?? 0,
                paymentMethod: 'credit_card',
                paymentMix: { credit_card: retryCc.count, check: 0, cash: 0, invoice: 0 },
              },
              auctionActivity: { enabled: false },
              donationActivity: { enabled: false },
              butlerCheckouts: { enabled: false },
            },
          };
          const browserPcaRes = await new BrowserPostCreateActivityAdapter(progress).apply(
            config,
            scopedRecipe,
            eventId,
            [],
            [],
            {
              runId,
              skipAdminLogin: true,
              skipDirectStripe: true,
              publicTicketUrl: retryCc.publicUrl || '',
              headed: Boolean(retryCc.requiresInteractiveRecaptcha),
              requiresInteractiveRecaptcha: Boolean(retryCc.requiresInteractiveRecaptcha),
              purchaseOrdinals: retryCc.ordinals || null,
              ...(retryCc.handoffId ? { handoffId: retryCc.handoffId } : {}),
            },
            { signal },
          );
          const bpca = browserPcaRes; // adapter already unwraps .postCreateActivity
          if (bpca && postCreateResult) {
            postCreateResult = {
              ...postCreateResult,
              applied: [...(postCreateResult.applied || []), ...(Array.isArray(bpca.applied) ? bpca.applied : [])],
              skipped: [...(postCreateResult.skipped || []), ...(Array.isArray(bpca.skipped) ? bpca.skipped : [])],
              warnings: [...(postCreateResult.warnings || []), ...(Array.isArray(bpca.warnings) ? bpca.warnings : [])],
            };
          }
        }
        tracker.done('activityBrowser');
      }

      throwIfCancelled(signal);
      tracker.finish('Patch applied');
      progress.ok('done', `Patch applied to event #${eventId} (${recipe.environment.id}/${activeSlug})`);

      return {
        mode: 'patch',
        eventId,
        eventSlug: activeSlug,
        sectionsApplied,
        basics: basicsResult,
        auctionSettings: setupResult?.auctionSettings || null,
        ticketPages: setupResult?.ticketPages || null,
        biddersAdded: createdBidders.length,
        itemsAdded: createdItems.length,
        postCreateActivity: postCreateResult,
        adminUrl: MODEL.buildAdminEventUrl(recipe.environment.baseUrl, activeSlug),
        publicUrl: setupResult?.publicUrl || MODEL.buildPublicEventUrl(recipe.environment.baseUrl, activeSlug),
      };
    } finally {
      closeProgressStream();
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  return {
    ClickBidApiClient,
    ProgressReporter,
    EventAdapter,
    BidderAdapter,
    ItemAdapter,
    BrowserFallbackAdapter,
    createEvent,
    patchEvent,
    getHostedEventRouteStatus,
    setHostedEventRouteStatus,
  };
});
