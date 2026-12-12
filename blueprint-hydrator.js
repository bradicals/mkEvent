// Blueprint Hydrator — deterministically converts a Zero-PII EventBlueprint (v1)
// into a standard mkEvent config using synthetic Faker-style data (and Stripe test
// cards on non-prod targets). Works in both browser (window.BlueprintHydrator)
// and Node (module.exports).

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.BlueprintHydrator = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  const BLUEPRINT_TYPE = 'mkEvent.EventBlueprint';
  const BLUEPRINT_SCHEMA_VERSION = 1;

  let _cachedFaker = null;
  function getFaker() {
    if (_cachedFaker) return _cachedFaker;
    if (typeof globalThis !== 'undefined' && globalThis.__mkEventFaker) {
      _cachedFaker = globalThis.__mkEventFaker;
      return _cachedFaker;
    }
    if (typeof require === 'function') {
      _cachedFaker = require('@faker-js/faker/locale/en_US').faker;
      return _cachedFaker;
    }
    throw new Error('@faker-js/faker/locale/en_US is not available.');
  }

  function sanitizeEmailToken(str, fallback = 'guest') {
    return String(str || '').toLowerCase().replace(/[^a-z0-9]/g, '') || fallback;
  }
  const TICKET_NAMES = ['General Admission', 'VIP Admission', 'Early Bird Ticket', 'Patron Pass', 'Table Guest'];
  const SPONSOR_NAMES = ['Gold Sponsor', 'Silver Sponsor', 'Platinum Sponsor', 'Event Benefactor', 'Table Host'];
  const UNDERWRITING_NAMES = ['Dessert Sponsor', 'Entertainment Underwriter', 'Reception Sponsor', 'Decor Underwriter'];
  const SELECTION_NAMES = ['Chicken', 'Vegetarian', 'Salmon', 'Beef Tenderloin', 'Vegan'];
  const QUESTION_TEXTS = [
    'Dietary restrictions or allergies',
    'Seating preference',
    'Company or household name',
    'Guest t-shirt size',
    'Recognition preference',
  ];
  const OPTION_LABELS = ['Option A', 'Option B', 'Option C', 'Option D', 'Option E'];
  const SILENT_TITLES = [
    'Weekend Getaway Package', 'Wine Tasting Experience', 'Gourmet Dinner for Two',
    'Spa Day Package', 'Artisan Gift Basket', 'Private Cooking Class', 'Golf Foursome',
    'Concert Tickets', 'Museum Family Pass', 'Brewery Tour', 'Portrait Session', 'Coffee Roaster Bundle',
  ];
  const LIVE_TITLES = [
    'VIP Napa Valley Trip', 'Private Chef Dinner for 8', 'Courtside Sports Package',
    'Coastal Villa 4-Night Stay', 'Backstage Concert Experience', 'Luxury Yacht Sunset Cruise',
  ];
  const DONATION_TITLES = ['Fund-a-Need Appeal', 'Scholarship Fund', 'Community Impact Gift', 'Youth Program Support'];
  const QUANTITY_TITLES = ['Raffle Ticket Bundle', 'Heads or Tails Entry', 'Wine Pull Bottle', 'Commemorative Tote'];

  // Small deterministic mulberry32 PRNG so seeded hydrations are reproducible.
  function createRng(seed = 20261209) {
    let a = (Number(seed) >>> 0) || 20261209;
    return () => {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function pick(list, rng, index) {
    if (!Array.isArray(list) || !list.length) return '';
    if (typeof index === 'number') return list[index % list.length];
    return list[Math.floor(rng() * list.length)];
  }

  function isEventBlueprint(value) {
    return Boolean(
      value
      && typeof value === 'object'
      && !Array.isArray(value)
      && value.blueprintType === BLUEPRINT_TYPE
      && Number(value.schemaVersion) === BLUEPRINT_SCHEMA_VERSION,
    );
  }

  function addDays(dateOnly, days) {
    const base = Date.parse(`${dateOnly}T00:00:00Z`);
    if (!Number.isFinite(base)) return dateOnly;
    const next = new Date(base + (Math.round(Number(days) || 0) * 86400000));
    const y = next.getUTCFullYear();
    const m = String(next.getUTCMonth() + 1).padStart(2, '0');
    const d = String(next.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function fakePhoneForRegion(region, rng, usedPhones = null) {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const mid = String(200 + Math.floor(rng() * 700));
      const tail = String(1000 + Math.floor(rng() * 8999));
      const candidate = region === 'CA'
        ? `416555${tail}`
        : region === 'INTL'
          ? `+44207946${tail}`
          : `555${mid}${tail}`;
      const key = candidate.replace(/\D/g, '');
      if (!usedPhones || !usedPhones.has(key)) {
        if (usedPhones) usedPhones.add(key);
        return candidate;
      }
    }
    const fallbackTail = String(1000 + ((usedPhones?.size || 0) % 9000)).padStart(4, '0');
    const fallback = region === 'CA' ? `416556${fallbackTail}` : `555999${fallbackTail}`;
    if (usedPhones) usedPhones.add(fallback.replace(/\D/g, ''));
    return fallback;
  }

  function scaleCountsCapped(countsObj, maxTotal) {
    const entries = Object.entries(countsObj || {}).map(([k, v]) => [k, Math.max(0, Math.round(Number(v) || 0))]);
    const total = entries.reduce((sum, [, n]) => sum + n, 0);
    if (total <= maxTotal || total === 0) return Object.fromEntries(entries);
    const ratio = maxTotal / total;
    const scaled = {};
    let running = 0;
    for (const [k, n] of entries) {
      const s = n > 0 ? Math.max(1, Math.floor(n * ratio)) : 0;
      scaled[k] = s;
      running += s;
    }
    // Trim excess if floor+max(1) nudged slightly over maxTotal
    for (const [k] of entries.sort((a, b) => b[1] - a[1])) {
      while (running > maxTotal && scaled[k] > 1) {
        scaled[k] -= 1;
        running -= 1;
      }
    }
    return scaled;
  }

  function hydrateBidders(blueprint, rng, startNumFallback = 100) {
    const cohorts = Array.isArray(blueprint?.bidders?.cohorts) ? blueprint.bidders.cohorts : [];
    const totalCount = Math.max(0, Math.round(Number(blueprint?.bidders?.summary?.totalCount) || cohorts.reduce((s, c) => s + (Number(c?.count) || 0), 0)));
    // Keep startNum >= 100 so cloned bidders never collide with ClickBid's pre-seeded demo bidder #90.
    const startNum = Math.max(100, Math.round(Number(blueprint?.bidders?.summary?.startNumber) || startNumFallback));

    if (totalCount === 0) {
      return {
        activeTab: 'bulk',
        bulk: {
          count: 0,
          startNum,
          useFaker: true,
          firstNamePrefix: 'QA',
          lastNamePrefix: 'Bidder',
          emailPrefix: 'qa-bidder',
          emailDomain: 'sink.sendgrid.net',
          acceptTexts: true,
          addPhones: true,
        },
        exact: { records: [] },
      };
    }

    // If cohorts have heterogeneous email/phone/acceptTexts/region traits and fit
    // cleanly in exact mode (<= 200), synthesize exact cohort-faithful fake records.
    const hasHeterogeneousTraits = cohorts.length > 1
      || cohorts.some((c) => !c.hasEmail || !c.hasPhone || c.phoneRegion === 'CA' || c.phoneRegion === 'INTL');

    if (hasHeterogeneousTraits && totalCount <= 200) {
      const records = [];
      const usedPhones = new Set();
      let nextNum = startNum;
      const faker = getFaker();
      for (const cohort of cohorts) {
        const count = Math.max(0, Math.round(Number(cohort?.count) || 0));
        for (let i = 0; i < count; i += 1) {
          const first = faker.person.firstName();
          const last = faker.person.lastName();
          const num = nextNum;
          nextNum += 1;
          records.push({
            bidder_number: num,
            first_name: first,
            last_name: last,
            email: cohort.hasEmail ? `${sanitizeEmailToken(first, 'bidder')}.${sanitizeEmailToken(last, 'guest')}.${num}@sink.sendgrid.net` : '',
            phone: cohort.hasPhone ? fakePhoneForRegion(cohort.phoneRegion || 'US', rng, usedPhones) : '',
            accept_texts: Boolean(cohort.acceptTexts),
          });
        }
      }
      return {
        activeTab: 'exact',
        bulk: {
          count: 0,
          startNum,
          useFaker: true,
          firstNamePrefix: 'QA',
          lastNamePrefix: 'Bidder',
          emailPrefix: 'qa-bidder',
          emailDomain: 'sink.sendgrid.net',
          acceptTexts: cohorts.some((c) => c.acceptTexts),
          addPhones: cohorts.some((c) => c.hasPhone),
        },
        exact: { records },
      };
    }

    const majorityPhones = cohorts.reduce((s, c) => s + (c.hasPhone ? c.count : 0), 0) >= totalCount / 2;
    const majorityTexts = cohorts.reduce((s, c) => s + (c.acceptTexts ? c.count : 0), 0) >= totalCount / 2;
    return {
      activeTab: 'bulk',
      bulk: {
        count: totalCount,
        startNum,
        useFaker: true,
        firstNamePrefix: 'QA',
        lastNamePrefix: 'Bidder',
        emailPrefix: 'qa-bidder',
        emailDomain: 'sink.sendgrid.net',
        acceptTexts: majorityTexts,
        addPhones: majorityPhones,
      },
      exact: { records: [] },
    };
  }

  function hydrateItems(blueprint, rng) {
    const shapes = Array.isArray(blueprint?.items?.shapes) ? blueprint.items.shapes : [];
    const rawStartNum = Math.max(1, Math.round(Number(blueprint?.items?.summary?.startNumber) || 1));
    // ClickBid pre-seeds 8 stock items (100-107) on every brand-new event;
    // start cloned items at 108+ if the source started in 100-107 to avoid 422 retries.
    const startNum = (rawStartNum >= 100 && rawStartNum <= 107) ? 108 : rawStartNum;
    const supportedTypes = new Set(['silent', 'live', 'donation', 'quantity']);
    const supportedShapes = shapes.filter((s) => supportedTypes.has(s?.type));
    const totalSupported = supportedShapes.reduce((sum, s) => sum + Math.max(0, Math.round(Number(s?.count) || 0)), 0);

    const counts = { silent: 0, live: 0, donation: 0, quantity: 0 };
    let sampleStartingBid = 25;
    let sampleIncrement = 5;
    let sampleFmv = 100;
    let sampleReserve = 0;
    let sampleQty = 25;
    let sampleTiers = [];

    for (const s of supportedShapes) {
      const c = Math.max(0, Math.round(Number(s.count) || 0));
      counts[s.type] += c;
      if ((s.type === 'silent' || s.type === 'live') && s.startingBidMin > 0) sampleStartingBid = s.startingBidMin;
      if ((s.type === 'silent' || s.type === 'live') && s.bidIncrementMin > 0) sampleIncrement = s.bidIncrementMin;
      if (s.fmvMax > 0) sampleFmv = Math.round((s.fmvMin + s.fmvMax) / 2);
      if (s.reserveMax > 0) sampleReserve = s.reserveMax;
      if (s.type === 'quantity' && s.qtyMax > 0) sampleQty = s.qtyMax;
      if (s.type === 'quantity' && Array.isArray(s.quantityTiers) && s.quantityTiers.length && !sampleTiers.length) {
        sampleTiers = s.quantityTiers;
      }
    }

    const useExact = supportedShapes.length > 1 && totalSupported > 0 && totalSupported <= 80;
    if (useExact) {
      const records = [];
      let nextNum = startNum;
      const typeCounters = { silent: 0, live: 0, donation: 0, quantity: 0 };
      const titlePool = {
        silent: SILENT_TITLES,
        live: LIVE_TITLES,
        donation: DONATION_TITLES,
        quantity: QUANTITY_TITLES,
      };
      for (const s of supportedShapes) {
        const count = Math.max(0, Math.round(Number(s.count) || 0));
        for (let i = 0; i < count; i += 1) {
          const tIdx = typeCounters[s.type];
          typeCounters[s.type] += 1;
          const baseTitle = pick(titlePool[s.type], rng, tIdx);
          const suffix = tIdx >= titlePool[s.type].length ? ` #${tIdx + 1}` : '';
          const startingBid = s.type === 'donation' || s.type === 'quantity'
            ? 0
            : Math.round(s.startingBidMin + rng() * Math.max(0, (s.startingBidMax || s.startingBidMin) - s.startingBidMin));
          const increment = s.type === 'donation' || s.type === 'quantity'
            ? 0
            : Math.max(1, Math.round(s.bidIncrementMin || 5));
          const fmv = Math.round(s.fmvMin + rng() * Math.max(0, (s.fmvMax || s.fmvMin) - s.fmvMin));
          records.push({
            item_number: nextNum,
            item_name: `${baseTitle}${suffix}`,
            type: s.type,
            status_id: [1, 3, 6].includes(Number(s.statusId)) ? Number(s.statusId) : 1,
            starting_bid: startingBid,
            bid_increment: increment,
            fair_market_value: fmv,
            reserve_amount: s.hasReserveCount > i ? Math.round(s.reserveMax || 0) : 0,
            qty: s.type === 'quantity' ? Math.max(1, Number(s.qtyMax) || 25) : 0,
            quantity_tiers: s.type === 'quantity' && Array.isArray(s.quantityTiers) ? s.quantityTiers : [],
          });
          nextNum += 1;
        }
      }
      return {
        activeTab: 'exact',
        bulk: {
          silentCount: 0,
          liveCount: 0,
          donationCount: 0,
          quantityCount: 0,
          startNum,
          useFaker: true,
          namePrefix: 'QA Item',
          startingBid: sampleStartingBid,
          bidIncrement: sampleIncrement,
          fairMarketValue: sampleFmv,
          reserveAmount: sampleReserve,
          statusId: 1,
          quantityItemQty: sampleQty,
          quantityItemTiers: sampleTiers,
        },
        exact: { records },
      };
    }

    return {
      activeTab: 'bulk',
      bulk: {
        silentCount: counts.silent,
        liveCount: counts.live,
        donationCount: counts.donation,
        quantityCount: counts.quantity,
        startNum,
        useFaker: true,
        namePrefix: 'QA Item',
        startingBid: sampleStartingBid,
        bidIncrement: sampleIncrement,
        fairMarketValue: sampleFmv,
        reserveAmount: sampleReserve,
        statusId: 1,
        quantityItemQty: sampleQty,
        quantityItemTiers: sampleTiers,
      },
      exact: { records: [] },
    };
  }

  function hydrateQuestions(questionShapes, rng) {
    return (Array.isArray(questionShapes) ? questionShapes : []).map((q, idx) => {
      const isDropdown = q?.type === 'dropdown';
      const optCount = isDropdown ? Math.max(2, Math.min(6, Number(q?.optionCount) || 3)) : 0;
      return {
        question: pick(QUESTION_TEXTS, rng, idx),
        type: isDropdown ? 'dropdown' : 'text',
        showOn: q?.showOn === 'guest' ? 'guest' : 'ticket',
        required: Boolean(q?.required),
        isActive: q?.isActive !== false,
        answers: isDropdown ? Array.from({ length: optCount }, (_, i) => pick(OPTION_LABELS, rng, i)) : [],
      };
    });
  }

  function hydrateTicketPages(blueprint, rng, items) {
    const bpPages = Array.isArray(blueprint?.ticketPages) ? blueprint.ticketPages : [];
    if (bpPages.length === 0) {
      return { enabled: false, preset: 'off', useFaker: false, pages: [] };
    }
    // First cloned donation item, as the positional index event-model expects (bulk order: silent, live, donation, quantity).
    const exactDonationIndex = items?.activeTab === 'exact'
      ? (items.exact?.records || []).findIndex((r) => r.type === 'donation')
      : -1;
    const bulkDonationIndex = items?.activeTab === 'bulk' && Number(items.bulk?.donationCount) > 0
      ? (Number(items.bulk.silentCount) || 0) + (Number(items.bulk.liveCount) || 0)
      : -1;

    const pages = bpPages.slice(0, 10).map((page, pageIdx) => {
      const formName = pageIdx === 0 ? 'tix' : `tix${pageIdx + 1}`;
      const displayName = pageIdx === 0 ? 'Event Tickets' : `Event Tickets ${pageIdx + 1}`;
      const individualTickets = (Array.isArray(page.individualTickets) && page.individualTickets.length
        ? page.individualTickets
        : [{ price: 100, fairMarketValue: 0, ticketsPerPurchase: 1, availability: 100, visible: true, questionShapes: [] }]
      ).map((t, idx) => ({
        name: `${pick(TICKET_NAMES, rng, idx)}${idx >= TICKET_NAMES.length ? ` ${idx + 1}` : ''}`,
        price: Math.max(0, Number(t.price) || 0),
        fairMarketValue: Math.max(0, Number(t.fairMarketValue) || 0),
        ticketsPerPurchase: Math.max(1, Number(t.ticketsPerPurchase) || 1),
        availability: Math.max(1, Number(t.availability) || 100),
        visible: t.visible !== false,
        customQuestions: hydrateQuestions(t.questionShapes, rng),
      }));

      const sponsors = (Array.isArray(page.sponsors) ? page.sponsors : []).map((s, idx) => ({
        title: `${pick(SPONSOR_NAMES, rng, idx)}${idx >= SPONSOR_NAMES.length ? ` ${idx + 1}` : ''}`,
        price: Math.max(0, Number(s.price) || 0),
        fairMarketValue: Math.max(0, Number(s.fairMarketValue) || 0),
        ticketsPerPurchase: Math.max(1, Number(s.ticketsPerPurchase) || 8),
        availability: Math.max(1, Number(s.availability) || 10),
        visible: s.visible !== false,
        customQuestions: hydrateQuestions(s.questionShapes, rng),
      }));

      const underwriting = (Array.isArray(page.underwriting) ? page.underwriting : []).map((u, idx) => ({
        title: `${pick(UNDERWRITING_NAMES, rng, idx)}${idx >= UNDERWRITING_NAMES.length ? ` ${idx + 1}` : ''}`,
        price: Math.max(0, Number(u.price) || 0),
        fairMarketValue: Math.max(0, Number(u.fairMarketValue) || 0),
        availability: Math.max(1, Number(u.availability) || 10),
        visible: u.visible !== false,
        customQuestions: hydrateQuestions(u.questionShapes, rng),
      }));

      const selections = (Array.isArray(page.selections) ? page.selections : []).map((sel, idx) => ({
        name: `${pick(SELECTION_NAMES, rng, idx)}${idx >= SELECTION_NAMES.length ? ` ${idx + 1}` : ''}`,
        description: sel.hasDescription ? 'Prepared fresh for event guests.' : '',
        quantity: 100,
        visible: true,
        showOnType: sel.showOnType || 'ticket-form',
        showOnIndex: 0,
      }));

      return {
        formName,
        displayName,
        settings: {
          creditCard: page.settings?.creditCard !== false,
          sendInvoice: Boolean(page.settings?.sendInvoice),
          cash: Boolean(page.settings?.cash),
          check: Boolean(page.settings?.check),
          allowGuestUpdates: page.settings?.allowGuestUpdates !== false,
          showQrCode: page.settings?.showQrCode !== false,
        },
        individualTickets,
        sponsors,
        underwriting,
        selections,
        quantityItemBulkIndexes: [],
        quantityItemExactIndexes: [],
        donationItemBulkIndexes: page.hasDonationSection && bulkDonationIndex >= 0 ? [bulkDonationIndex] : [],
        donationItemExactIndexes: page.hasDonationSection && exactDonationIndex >= 0 ? [exactDonationIndex] : [],
        pageCustomQuestions: [],
      };
    });

    return {
      enabled: true,
      preset: 'custom',
      useFaker: true,
      pages,
    };
  }

  function hydratePostCreateActivity(blueprint, ticketPagesEnabled) {
    const act = blueprint?.activityShape;
    if (!act || typeof act !== 'object') {
      return { enabled: false };
    }
    const rawMix = act.ticketPurchases?.paymentMix || {};
    const scaledMix = ticketPagesEnabled
      ? scaleCountsCapped({
        credit_card: rawMix.credit_card || 0,
        check: rawMix.check || 0,
        cash: rawMix.cash || 0,
        invoice: rawMix.invoice || 0,
      }, 20)
      : { credit_card: 0, check: 0, cash: 0, invoice: 0 };
    const purchaseTotal = scaledMix.credit_card + scaledMix.check + scaledMix.cash + scaledMix.invoice;

    const totalBids = Math.min(25, Math.max(0, Number(act.auctionActivity?.totalBids) || 0));
    const maxBids = Math.min(totalBids, Math.max(0, Number(act.auctionActivity?.maxBidCount) || 0));
    const fastBids = Math.max(0, totalBids - maxBids);

    const totalDonations = Math.min(15, Math.max(0, Number(act.donationActivity?.totalDonations) || 0));
    const anonRate = totalDonations > 0 && act.donationActivity?.totalDonations > 0
      ? Math.round((Number(act.donationActivity.anonymousCount || 0) / Number(act.donationActivity.totalDonations)) * 100)
      : 20;

    const anyEnabled = purchaseTotal > 0 || totalBids > 0 || totalDonations > 0;
    return {
      enabled: anyEnabled,
      useFaker: true,
      ticketPurchases: {
        enabled: purchaseTotal > 0,
        pageIndex: 0,
        targetMode: 'mixed',
        targetType: 'individual-ticket',
        targetIndex: 0,
        purchaseCount: purchaseTotal,
        quantity: 1,
        addDonation: (act.ticketPurchases?.withDonationCount || 0) > 0 && scaledMix.credit_card > 0,
        donationPurchaseCount: Math.min(scaledMix.credit_card, Math.max(0, Number(act.ticketPurchases?.withDonationCount) || 0)),
        donationAmount: 50,
        paymentMethod: scaledMix.credit_card > 0 ? 'credit_card' : 'check',
        paymentMix: scaledMix,
      },
      auctionActivity: {
        enabled: totalBids > 0,
        bidCount: fastBids,
        maxBidCount: maxBids,
        includeSilent: (act.auctionActivity?.silentBidCount || 0) > 0 || (act.auctionActivity?.liveBidCount || 0) === 0,
        includeLive: (act.auctionActivity?.liveBidCount || 0) > 0,
      },
      donationActivity: {
        enabled: totalDonations > 0,
        donationCount: totalDonations,
        amountMin: Math.max(5, Math.round(Number(act.donationActivity?.amountMin) || 25)),
        amountMax: Math.max(25, Math.round(Number(act.donationActivity?.amountMax) || 250)),
        anonymousRate: Math.max(0, Math.min(100, anonRate)),
      },
      butlerCheckouts: {
        enabled: false,
        perType: {},
      },
    };
  }

  /**
   * Hydrate a Zero-PII EventBlueprint (v1) into a standard mkEvent UI config.
   * All personal info, event names, item titles, ticket names, and questions are
   * freshly synthesized — zero real source strings ever enter the config.
   */
  function hydrateBlueprintToConfig(currentConfig, blueprint, options = {}) {
    if (!isEventBlueprint(blueprint)) {
      throw new Error('Invalid EventBlueprint: expected blueprintType "mkEvent.EventBlueprint" with schemaVersion 1.');
    }
    const MODEL = options.model || (typeof window !== 'undefined' ? window : globalThis).EventModel;
    const rng = createRng(options.seed ?? Date.now());
    const today = options.todayDateOnly || (MODEL?.todayDateOnly ? MODEL.todayDateOnly() : new Date().toISOString().slice(0, 10));

    const rawBaseName = String(options.name || '').trim() || (MODEL?.randomEventName ? MODEL.randomEventName() : 'Cloned QA Gala');
    const finalName = rawBaseName;
    const finalSlug = String(options.slug || '').trim()
      ? (MODEL?.slugifyForClickBid ? MODEL.slugifyForClickBid(options.slug) : String(options.slug).toLowerCase().replace(/[^a-z0-9]/g, ''))
      : (MODEL?.slugifyForClickBid ? MODEL.slugifyForClickBid(finalName) : finalName.toLowerCase().replace(/[^a-z0-9]/g, ''));

    const ev = blueprint.eventShape || {};
    const durationDays = Math.max(0, Math.round(Number(ev.durationDays) || 0));
    const onCallOffset = Math.max(0, Math.round(Number(ev.onCallOffsetDays) || durationDays));
    const startDate = today;
    const endDate = addDays(startDate, durationDays);
    const onCallDate = addDays(startDate, onCallOffset);

    const faker = getFaker();
    if (options.seed !== undefined && options.seed !== null) {
      faker.seed(Number(options.seed) || 20261209);
    }
    const contactFirst = faker.person.firstName();
    const contactLast = faker.person.lastName();
    const basics = {
      ...(currentConfig?.basics || {}),
      name: finalName,
      slug: finalSlug,
      startDate,
      endDate,
      onCallDate,
      timezone: ev.timezone || currentConfig?.basics?.timezone || 'America/New_York',
      contactFirstName: contactFirst,
      contactLastName: contactLast,
      contactEmail: `${sanitizeEmailToken(contactFirst, 'qa')}.${sanitizeEmailToken(contactLast, 'contact')}@sink.sendgrid.net`,
      // Always provide a valid synthetic phone — API v4 EventResource omits phone,
      // and mkEvent requires contactPhone on Event Basics before Create is enabled.
      contactPhone: fakePhoneForRegion('US', rng),
    };

    const bidders = hydrateBidders(blueprint, rng, Number(blueprint?.auctionSettings?.startingBidderNumber) || 100);
    const items = hydrateItems(blueprint, rng);
    const ticketPages = hydrateTicketPages(blueprint, rng, items);
    const postCreateActivity = hydratePostCreateActivity(blueprint, ticketPages.enabled);

    // When cloning a past/closed/invisible source event with post-create activity enabled,
    // BidApp rejects bids/donations on non-Active items (status_id 3=Closed, 6=Invisible).
    // Promote cloned silent/live/donation items to Active (1) if none are Active yet.
    if (postCreateActivity.enabled && items.activeTab === 'exact' && Array.isArray(items.exact?.records)) {
      if (postCreateActivity.auctionActivity?.enabled) {
        const eligibleAuction = items.exact.records.filter((r) => (
          (postCreateActivity.auctionActivity.includeSilent !== false && r.type === 'silent')
          || (postCreateActivity.auctionActivity.includeLive && r.type === 'live')
        ));
        if (eligibleAuction.length > 0 && !eligibleAuction.some((r) => Number(r.status_id) === 1)) {
          for (const rec of eligibleAuction) rec.status_id = 1;
        }
      }
      if (postCreateActivity.donationActivity?.enabled) {
        const eligibleDonations = items.exact.records.filter((r) => r.type === 'donation');
        if (eligibleDonations.length > 0 && !eligibleDonations.some((r) => Number(r.status_id) === 1)) {
          for (const rec of eligibleDonations) rec.status_id = 1;
        }
      }
    }

    const bpAs = blueprint.auctionSettings;
    const baseAs = { ...(currentConfig?.auctionSettings || {}) };
    const auctionSettings = bpAs
      ? {
        ...baseAs,
        enabled: true,
        useExistingMerchantAccount: bpAs.hasMerchantAccount !== false,
        maxBidding: bpAs.maxBidding !== null && bpAs.maxBidding !== undefined ? Boolean(bpAs.maxBidding) : baseAs.maxBidding,
        allowBidderRegistration: bpAs.allowBidderRegistration !== null && bpAs.allowBidderRegistration !== undefined ? Boolean(bpAs.allowBidderRegistration) : baseAs.allowBidderRegistration,
        enableTextToRegister: bpAs.enableTextToRegister !== null && bpAs.enableTextToRegister !== undefined ? Boolean(bpAs.enableTextToRegister) : baseAs.enableTextToRegister,
        requireAddress: bpAs.requireAddress !== null && bpAs.requireAddress !== undefined ? Boolean(bpAs.requireAddress) : baseAs.requireAddress,
        requireCreditCard: bpAs.requireCreditCard !== null && bpAs.requireCreditCard !== undefined ? Boolean(bpAs.requireCreditCard) : baseAs.requireCreditCard,
        syncStartingBidderNumber: !bpAs.startingBidderNumber,
        startingBidderNumber: bpAs.startingBidderNumber || '',
        adminFeePercent: bpAs.adminFeePercent || '',
        allowAdminFeeOptOut: bpAs.allowAdminFeeOptOut !== null && bpAs.allowAdminFeeOptOut !== undefined ? Boolean(bpAs.allowAdminFeeOptOut) : baseAs.allowAdminFeeOptOut,
        adminFeeDescription: bpAs.hasAdminFeeDescription ? 'Processing Fee' : '',
        enableCrypto: bpAs.enableCrypto !== null && bpAs.enableCrypto !== undefined ? Boolean(bpAs.enableCrypto) : baseAs.enableCrypto,
        enableLink: bpAs.enableLink !== null && bpAs.enableLink !== undefined ? Boolean(bpAs.enableLink) : baseAs.enableLink,
        customPaymentTypes: Array.isArray(bpAs.customPaymentTypes) && bpAs.customPaymentTypes.length
          ? bpAs.customPaymentTypes
          : Array.from({ length: Math.min(5, Math.max(0, Number(bpAs.customPaymentTypeCount) || 0)) }, (_, i) => `Custom Pay ${i + 1}`),
        mobileCheckout: typeof bpAs.mobileCheckout === 'boolean' ? bpAs.mobileCheckout : null,
        chargeQuantityImmediately: typeof bpAs.chargeQuantityImmediately === 'boolean' ? bpAs.chargeQuantityImmediately : null,
        autoAssignBidderNumber: typeof bpAs.autoAssignBidderNumber === 'boolean' ? bpAs.autoAssignBidderNumber : null,
        requireBidderNumberAtCheckin: typeof bpAs.requireBidderNumberAtCheckin === 'boolean' ? bpAs.requireBidderNumberAtCheckin : null,
        salesTaxPercent: bpAs.salesTaxPercent || '',
        taxCalculationId: bpAs.taxCalculationId || '',
        showFmvPreview: typeof bpAs.showFmvPreview === 'boolean' ? bpAs.showFmvPreview : null,
        showFmvBrowse: typeof bpAs.showFmvBrowse === 'boolean' ? bpAs.showFmvBrowse : null,
        showFmvReceipt: typeof bpAs.showFmvReceipt === 'boolean' ? bpAs.showFmvReceipt : null,
      }
      : baseAs;

    const merged = {
      ...(currentConfig || {}),
      basics,
      bidders,
      items,
      auctionSettings,
      ticketPages,
      postCreateActivity,
    };

    const finalConfig = MODEL?.raiseTicketAvailabilityForPurchases
      ? MODEL.raiseTicketAvailabilityForPurchases(merged)
      : merged;

    return {
      config: finalConfig,
      coverage: blueprint.coverage || { captured: [], notCaptured: [] },
      summary: {
        name: finalName,
        slug: finalSlug,
        bidderCount: bidders.activeTab === 'exact' ? bidders.exact.records.length : bidders.bulk.count,
        itemCount: items.activeTab === 'exact'
          ? items.exact.records.length
          : (items.bulk.silentCount + items.bulk.liveCount + items.bulk.donationCount + items.bulk.quantityCount),
        ticketPageCount: ticketPages.enabled ? ticketPages.pages.length : 0,
        hasActivity: Boolean(postCreateActivity.enabled),
      },
    };
  }

  return {
    BLUEPRINT_TYPE,
    BLUEPRINT_SCHEMA_VERSION,
    isEventBlueprint,
    hydrateBlueprintToConfig,
  };
});
