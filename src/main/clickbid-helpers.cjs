// Shared pure helpers used by both src/main/admin-http.cjs (Electron main)
// and browser-fallback.cjs (unpacked Playwright subprocess).
'use strict';

const crypto = require('node:crypto');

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

function toDateOnly(dateStr) {
  return String(dateStr || '').trim().split(/[ T]/)[0] || '';
}

function safeDecodeUriComponent(value) {
  if (!value) return '';
  try { return decodeURIComponent(String(value)); } catch (_) { return String(value); }
}

function adminSessionFileName(host, adminEmail) {
  const email = String(adminEmail || '').trim().toLowerCase();
  if (!email) return `admin-session-${host}.json`;
  const hash = crypto.createHash('sha256').update(email).digest('hex').slice(0, 12);
  return `admin-session-${host}-${hash}.json`;
}

function scrapeCsrfMeta(html) {
  const text = String(html || '');
  const m = text.match(/<meta[^>]+name=["']csrf-token["'][^>]+content=["']([^"']+)["']/i)
    || text.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']csrf-token["']/i);
  return m ? m[1] : '';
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

function adminEventUrl(baseUrl, eventSlug) {
  const slug = String(eventSlug || '').trim();
  const cleanBase = String(baseUrl || '').replace(/\/$/, '');
  if (!slug || !cleanBase) return '';
  return `${cleanBase}/admin/welcome.php?slug=${encodeURIComponent(slug)}&destroy=1`;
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

function extractCreatedTicketId(saveResult) {
  if (!saveResult) return null;
  let parsed = saveResult;
  if (typeof saveResult === 'string') {
    try { parsed = JSON.parse(saveResult); } catch (_) { return null; }
  }
  const ticket = Array.isArray(parsed?.ticket) ? parsed.ticket[0] : parsed?.ticket;
  return ticket?.id ? String(ticket.id) : null;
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

let lazyFaker = null;
const checkoutPersonCache = new Map();
const usedCheckoutNames = new Set();
const CHECKOUT_SEED_BASE = crypto.randomInt(10000, 9000000);

function getFaker() {
  if (!lazyFaker) {
    // Load only the US English locale instead of the root barrel (~300ms vs ~6s).
    lazyFaker = require('@faker-js/faker/locale/en_US').faker;
  }
  return lazyFaker;
}

function buildCheckoutPerson(index) {
  const normalizedIndex = Math.max(0, Number(index) || 0);
  const cached = checkoutPersonCache.get(normalizedIndex);
  if (cached) return { ...cached };

  const faker = getFaker();
  faker.seed(CHECKOUT_SEED_BASE + normalizedIndex);
  let firstName = faker.person.firstName();
  let lastName = faker.person.lastName();
  let fullName = `${firstName} ${lastName}`;
  if (usedCheckoutNames.has(fullName)) {
    const middleInitial = String.fromCharCode(65 + (normalizedIndex % 26));
    firstName = `${firstName} ${middleInitial}.`;
    fullName = `${firstName} ${lastName}`;
  }
  if (usedCheckoutNames.has(fullName)) {
    firstName = `${firstName} ${normalizedIndex}`;
    fullName = `${firstName} ${lastName}`;
  }
  usedCheckoutNames.add(fullName);

  const address = faker.location.streetAddress();
  const localPart = `${firstName}.${lastName}.${normalizedIndex}`
    .replace(/[^a-zA-Z0-9.]/g, '')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+|\.+$/g, '')
    .toLowerCase();
  const person = {
    firstName,
    lastName,
    // Use SendGrid's official sink domain so ClickBid's SendGrid /validate-email
    // accepts it while outbound test emails are safely discarded without bouncing.
    email: `${localPart}@sink.sendgrid.net`,
    phone: faker.helpers.replaceSymbols('555#######'),
    address,
    city: faker.location.city(),
    state: faker.location.state(),
    postalCode: faker.location.zipCode('#####'),
  };
  checkoutPersonCache.set(normalizedIndex, person);
  return { ...person };
}

function purchaseTypeForTarget(targetType) {
  if (targetType === 'sponsor-ticket') return 'sponsor';
  if (targetType === 'underwriting-ticket') return 'underwriting';
  return 'individual';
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

  const baseResult = {
    pageConfig,
    formName: pageConfig.formName || 'tix',
    targetMode,
    candidates,
  };

  if (targetMode === 'mixed') {
    if (candidates.length === 0) {
      return {
        ...baseResult,
        targetType: 'individual-ticket',
        targetIndex: 0,
        targetConfig: null,
        targetLabel: 'Ticket',
        guestsPerUnit: 0,
        warning: `No purchasable ticket or sponsor options were configured on ${baseResult.formName}.`,
      };
    }
    const first = candidates[0];
    return {
      ...baseResult,
      targetType: first.targetType,
      targetIndex: first.targetIndex,
      targetConfig: first.targetConfig,
      targetLabel: first.targetLabel,
      guestsPerUnit: first.guestsPerUnit,
      warning: null,
    };
  }

  const targetType = purchase.targetType === 'sponsor-ticket' ? 'sponsor-ticket' : 'individual-ticket';
  const targetIndex = Math.max(0, Number(purchase.targetIndex) || 0);
  const targetPool = targetType === 'sponsor-ticket' ? pageConfig.sponsors : pageConfig.individualTickets;
  const targetConfig = targetPool[targetIndex] || targetPool[0] || null;

  if (!targetConfig) {
    return {
      ...baseResult,
      targetType,
      targetIndex,
      targetConfig: null,
      targetLabel: targetType === 'sponsor-ticket' ? 'Sponsor' : 'Ticket',
      guestsPerUnit: 0,
      warning: `No ${targetType === 'sponsor-ticket' ? 'sponsor levels' : 'individual tickets'} were configured on ${baseResult.formName}.`,
    };
  }

  return {
    ...baseResult,
    targetType,
    targetIndex,
    targetConfig,
    targetLabel: targetType === 'sponsor-ticket'
      ? (targetConfig.title || 'Sponsor')
      : (targetConfig.name || 'Ticket'),
    guestsPerUnit: Math.max(0, Number(targetConfig.ticketsPerPurchase) || 0),
    warning: null,
  };
}

function resolvePostCreatePurchaseTargetForOrdinal(resolvedTarget, purchaseOrdinal = 0, { requirePaid = false } = {}) {
  const candidates = Array.isArray(resolvedTarget?.candidates) ? resolvedTarget.candidates : [];
  if (resolvedTarget?.targetMode !== 'mixed' || candidates.length === 0) {
    return resolvedTarget;
  }
  const paidCandidates = requirePaid
    ? candidates.filter((c) => Number(c?.targetConfig?.price) > 0)
    : candidates;
  const pool = paidCandidates.length > 0 ? paidCandidates : candidates;
  const candidate = pool[purchaseOrdinal % pool.length] || pool[0];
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

function resolveTicketPurchasePaymentSupport(pageConfig) {
  const settings = pageConfig?.settings || {};
  return {
    check: settings.check !== false,
    cash: Boolean(settings.cash),
    invoice: settings.sendInvoice !== false,
    credit_card: settings.creditCard !== false,
  };
}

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

function buildBidderDisplayName(bidder) {
  const first = String(bidder?.first_name || bidder?.firstName || '').trim();
  const last = String(bidder?.last_name || bidder?.lastName || '').trim();
  return [first, last].filter(Boolean).join(' ') || `Bidder ${bidder?.bidder_number || bidder?.id || ''}`.trim();
}

function filterPostCreateAuctionItems(items, activity) {
  const source = Array.isArray(items) ? items : [];
  const typeMatched = source.filter((item) => (
    (activity?.includeSilent !== false && Number(item?.item_type_id) === ITEM_TYPE_IDS.silent)
    || (activity?.includeLive !== false && Number(item?.item_type_id) === ITEM_TYPE_IDS.live)
  ));
  const activeOnly = typeMatched.filter((item) => item?.status_id == null || Number(item.status_id) === 1);
  return activeOnly.length > 0 ? activeOnly : typeMatched;
}

function filterPostCreateDonationItems(items) {
  const typeMatched = (Array.isArray(items) ? items : [])
    .filter((item) => Number(item?.item_type_id) === ITEM_TYPE_IDS.donation);
  const activeOnly = typeMatched.filter((item) => item?.status_id == null || Number(item.status_id) === 1);
  return activeOnly.length > 0 ? activeOnly : typeMatched;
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

module.exports = {
  PAYMENT_METHOD_IDS,
  ITEM_TYPE_IDS,
  toDateOnly,
  safeDecodeUriComponent,
  adminSessionFileName,
  scrapeCsrfMeta,
  cloneJson,
  mapWithConcurrency,
  withRetry,
  buildTicketPagePlans,
  adminEventUrl,
  ticketPagePublicUrl,
  extractCreatedTicketId,
  resolveSelectionSelectable,
  buildCheckoutPerson,
  purchaseTypeForTarget,
  buildTicketPurchaseSeedData,
  buildTicketPurchaseRequestData,
  resolvePostCreatePurchaseTarget,
  resolvePostCreatePurchaseTargetForOrdinal,
  buildTicketPurchaseExecutionPlan,
  assignDonationFlags,
  resolveTicketPurchasePaymentSupport,
  buildButlerCheckoutPlan,
  buildButlerCheckoutPostData,
  buildBidderDisplayName,
  filterPostCreateAuctionItems,
  filterPostCreateDonationItems,
  pickRandom,
  pickRandomSubset,
  randomIntInclusive,
  buildAuctionActivityPools,
  chooseBidderForAuctionItem,
  buildTicketPageItemAttachmentPlans,
};
