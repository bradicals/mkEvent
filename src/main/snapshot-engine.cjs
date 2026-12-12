// src/main/snapshot-engine.cjs
// Deterministic, strictly read-only (GET-only), allowlist-only ClickBid event
// snapshotter. Extracts structural configuration and presence/shape metadata
// into an EventBlueprint (v1) with ZERO customer PII or payment secrets.
'use strict';

const adminHttp = require('./admin-http.cjs');

const BLUEPRINT_TYPE = 'mkEvent.EventBlueprint';
const BLUEPRINT_SCHEMA_VERSION = 1;

// Side-effecting GET paths that must NEVER be fetched during a read-only snapshot.
// Verified on clickbid4 master@5391aef33: GET /admin/livestream_settings.php
// auto-provisions an AWS IVS stage and broadcaster link.
const BLOCKED_READ_PATHS = [
  /\/admin\/livestream_settings\.php/i,
];

// ClickBid reserves 474747 (Floor), 585858 (Placeholder), and 90 (pre-seeded Demo Bidder).
const RESERVED_HOUSE_BIDDER_NUMBERS = new Set([90, 474747, 585858]);

const ITEM_TYPE_BY_ID = Object.freeze({
  10: 'silent',
  20: 'live',
  30: 'donation',
  40: 'quantity',
  50: 'blind',
  60: 'credit',
  70: 'info',
});

// Safe business payment type labels (short, non-PII, no email/URL/long digits).
const SAFE_CUSTOM_PAYMENT_LABEL_RE = /^[A-Za-z][A-Za-z0-9 /&+-]{2,29}$/;

function assertReadOnlyGet(urlStr, method = 'GET') {
  if (String(method || 'GET').toUpperCase() !== 'GET') {
    throw new Error(`Snapshot client is strictly read-only; refused ${method} ${urlStr}`);
  }
  let parsed;
  try { parsed = new URL(urlStr); } catch (_) {
    throw new Error(`Invalid snapshot URL: ${urlStr}`);
  }
  for (const blocked of BLOCKED_READ_PATHS) {
    if (blocked.test(parsed.pathname)) {
      throw new Error(`Refusing side-effecting GET path during snapshot: ${parsed.pathname}`);
    }
  }
  return parsed;
}

function parseDateOnly(value) {
  const m = String(value || '').trim().match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : '';
}

function diffDays(fromDateOnly, toDateOnly) {
  if (!fromDateOnly || !toDateOnly) return 0;
  const a = Date.parse(`${fromDateOnly}T00:00:00Z`);
  const b = Date.parse(`${toDateOnly}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((b - a) / 86400000);
}

function toFiniteNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function toBoolFlag(value) {
  if (typeof value === 'boolean') return value;
  const s = String(value ?? '').trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' || s === 'on';
}

function classifyPhoneRegion(rawPhone, countryHint = '') {
  const country = String(countryHint || '').trim().toUpperCase();
  if (country === 'CA') return 'CA';
  if (country === 'US') return 'US';
  const raw = String(rawPhone || '').trim();
  const digits = raw.replace(/\D/g, '');
  if (!digits) return null;
  if (raw.startsWith('+') && !raw.startsWith('+1')) return 'INTL';
  if (digits.length === 10 || (digits.length === 11 && digits.startsWith('1'))) {
    // Canadian NPA check (partial common area codes if country missing; otherwise US default for NANP)
    const npa = digits.length === 11 ? digits.slice(1, 4) : digits.slice(0, 3);
    const CA_NPAS = new Set([
      '204', '226', '236', '249', '250', '289', '306', '343', '365', '367', '403', '416', '418',
      '431', '437', '438', '450', '506', '514', '519', '548', '579', '581', '587', '604', '613',
      '639', '647', '672', '705', '709', '778', '780', '782', '807', '819', '825', '867', '873',
      '902', '905',
    ]);
    return CA_NPAS.has(npa) ? 'CA' : 'US';
  }
  return 'INTL';
}

function classifyTextShape(value) {
  const text = String(value || '').trim();
  if (!text) return { present: false, lengthBucket: 'none', hasHtml: false, hasSpecialChars: false };
  const len = text.length;
  const lengthBucket = len < 60 ? 'short' : len <= 280 ? 'medium' : 'long';
  const hasHtml = /<[a-z][^>]*>/i.test(text);
  const hasSpecialChars = /['"&<>@#%$*]/.test(text);
  return { present: true, lengthBucket, hasHtml, hasSpecialChars };
}

function extractEventShape(rawEvent, nowDateOnly = new Date().toISOString().slice(0, 10)) {
  const item = rawEvent && typeof rawEvent === 'object' ? rawEvent : {};
  const cfg = item.event_config || item.eventConfig || {};
  const startDate = parseDateOnly(cfg.auction_start || item.auction_start || item.start_date);
  const endDate = parseDateOnly(cfg.event_closing || item.event_closing || item.end_date);
  const onCallDate = parseDateOnly(cfg.on_call || item.on_call);
  const tz = String(cfg.timezone || item.timezone || 'America/New_York').trim();
  const safeTimezone = /^[A-Za-z0-9_+-]+\/[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)?$/.test(tz)
    ? tz
    : 'America/New_York';

  return {
    timezone: safeTimezone,
    startOffsetDays: startDate ? diffDays(nowDateOnly, startDate) : 0,
    durationDays: startDate && endDate ? Math.max(0, diffDays(startDate, endDate)) : 0,
    onCallOffsetDays: startDate && onCallDate ? Math.max(0, diffDays(startDate, onCallDate)) : 0,
    status: item.status != null && Number.isFinite(Number(item.status)) ? Number(item.status) : null,
    isArchived: Boolean(item.is_archived || item.archived),
    hasContactFirstName: Boolean(String(item.first_name || cfg.first_name || '').trim()),
    hasContactLastName: Boolean(String(item.last_name || cfg.last_name || '').trim()),
    hasContactPhone: Boolean(String(item.phone || cfg.phone || '').trim()),
    hasContactEmail: Boolean(String(item.email || cfg.email || '').trim()),
  };
}

function extractBidderCohorts(rawBidders) {
  const list = Array.isArray(rawBidders) ? rawBidders : [];
  const cohorts = new Map();
  let totalCount = 0;
  let numberedCount = 0;
  let minNumber = Infinity;

  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const num = Number(raw.bidder_number);
    if (Number.isFinite(num) && RESERVED_HOUSE_BIDDER_NUMBERS.has(num)) continue;

    totalCount += 1;
    const hasNumber = Number.isFinite(num) && num > 0;
    if (hasNumber) {
      numberedCount += 1;
      if (num < minNumber) minNumber = num;
    }

    const emails = Array.isArray(raw.emails)
      ? raw.emails
      : Array.isArray(raw.emails?.data)
        ? raw.emails.data
        : (raw.email ? [{ email: raw.email }] : []);
    const phones = Array.isArray(raw.phones)
      ? raw.phones
      : Array.isArray(raw.phones?.data)
        ? raw.phones.data
        : (raw.phone ? [{ phone: raw.phone }] : []);
    const primaryPhone = phones.find((p) => p?.primary)?.phone || phones[0]?.phone || raw.phone || '';
    const hasEmail = emails.some((e) => Boolean(String(e?.email || e || '').trim()));
    const hasPhone = phones.some((p) => Boolean(String(p?.phone || p || '').trim()));
    const hasAddress = Boolean(
      String(raw.address || '').trim()
      || String(raw.city || '').trim()
      || String(raw.zip || '').trim(),
    );
    const phoneRegion = hasPhone ? classifyPhoneRegion(primaryPhone, raw.country) : null;
    const tags = Array.isArray(raw.tags) ? raw.tags : [];
    const hasCardTag = tags.some((t) => /has[\s_-]*cc|credit[\s_-]*card/i.test(String(t?.name || t || '')));
    const hasCardOnFile = Boolean(
      raw.has_cc
      || raw.has_card
      || raw.system_tag_has_cc
      || String(raw.cc_last_4 || '').trim()
      || String(raw.stripe_customer_id || '').trim()
      || hasCardTag,
    );
    const statusId = Number(raw.bidder_status_id);
    const isCheckedIn = statusId === 1 || statusId === 2 || Boolean(raw.checkin_time);
    const acceptTexts = toBoolFlag(raw.accept_texts);
    const overrideCcRequired = toBoolFlag(raw.override_cc_required);
    const hasTable = Boolean(raw.event_table_id || String(raw.table_name || '').trim());

    const key = [
      hasEmail ? 1 : 0,
      hasPhone ? 1 : 0,
      phoneRegion || 'none',
      hasAddress ? 1 : 0,
      hasCardOnFile ? 1 : 0,
      isCheckedIn ? 1 : 0,
      acceptTexts ? 1 : 0,
      overrideCcRequired ? 1 : 0,
      hasTable ? 1 : 0,
      hasNumber ? 1 : 0,
    ].join('|');

    const existing = cohorts.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      cohorts.set(key, {
        count: 1,
        hasEmail,
        hasPhone,
        phoneRegion,
        hasAddress,
        hasCardOnFile,
        isCheckedIn,
        acceptTexts,
        overrideCcRequired,
        hasTable,
        hasNumber,
      });
    }
  }

  const cohortList = [...cohorts.values()].sort((a, b) => b.count - a.count);
  return {
    summary: {
      totalCount,
      numberedCount,
      startNumber: Number.isFinite(minNumber) ? minNumber : 100,
    },
    cohorts: cohortList,
  };
}

function extractItemShapes(rawItems) {
  const list = Array.isArray(rawItems) ? rawItems : [];
  const buckets = new Map();
  let minItemNumber = Infinity;
  const categoryIds = new Set();

  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const typeId = Number(raw.item_type_id || raw.itemType?.id || 10);
    const type = ITEM_TYPE_BY_ID[typeId] || 'silent';
    const statusId = Number(raw.status_id || raw.status?.id || 1);
    const num = Number(raw.item_number);
    if (Number.isFinite(num) && num > 0 && num < minItemNumber) minItemNumber = num;
    if (raw.category_id || raw.category?.id) categoryIds.add(String(raw.category_id || raw.category?.id));

    const tiersRaw = Array.isArray(raw.item_quantities)
      ? raw.item_quantities
      : Array.isArray(raw.itemQuantities)
        ? raw.itemQuantities
        : Array.isArray(raw.quantity_tiers)
          ? raw.quantity_tiers
          : [];
    const quantityTiers = tiersRaw
      .map((t) => ({ quantity: Math.max(1, Math.round(toFiniteNumber(t?.quantity, 0))), price: Math.max(0, toFiniteNumber(t?.price, 0)) }))
      .filter((t) => t.quantity > 0 && t.price >= 0)
      .sort((a, b) => a.quantity - b.quantity);

    const tierSig = quantityTiers.map((t) => `${t.quantity}:${t.price}`).join(',');
    const taxable = toBoolFlag(raw.taxable);
    const itemTaxRate = toFiniteNumber(raw.item_tax_rate, 0);
    const limited = Number.isFinite(Number(raw.limited)) ? Number(raw.limited) : (raw.limited ? 1 : 0);
    const allowRecurring = toBoolFlag(raw.allow_recurring);
    const liveBiddable = toBoolFlag(raw.live_biddable);
    const descShape = classifyTextShape(raw.description);
    const hasImage = Array.isArray(raw.images) ? raw.images.length > 0 : Boolean(raw.image_url || raw.has_image);
    const hasDonor = Array.isArray(raw.donors) ? raw.donors.length > 0 : Boolean(raw.donor_id || raw.has_donor);
    const hasBuyNow = toFiniteNumber(raw.buy_now, 0) > 0;
    const hasReserve = toFiniteNumber(raw.reserve_amount, 0) > 0;
    const isPriceless = String(raw.fmv_display || '').trim().toLowerCase() === 'priceless';

    const key = [type, statusId, taxable ? 1 : 0, itemTaxRate, limited, allowRecurring ? 1 : 0, liveBiddable ? 1 : 0, tierSig].join('|');
    const startingBid = Math.max(0, toFiniteNumber(raw.starting_bid, 0));
    const bidIncrement = Math.max(0, toFiniteNumber(raw.minimum_bid ?? raw.bid_increment, 0));
    const fmv = Math.max(0, toFiniteNumber(raw.fmv ?? raw.fair_market_value, 0));
    const reserve = Math.max(0, toFiniteNumber(raw.reserve_amount, 0));
    const qty = Math.max(0, Math.round(toFiniteNumber(raw.qty, 0)));

    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        type,
        statusId,
        count: 0,
        startingBidMin: startingBid,
        startingBidMax: startingBid,
        bidIncrementMin: bidIncrement,
        bidIncrementMax: bidIncrement,
        fmvMin: fmv,
        fmvMax: fmv,
        reserveMax: reserve,
        hasBuyNowCount: 0,
        hasReserveCount: 0,
        pricelessCount: 0,
        taxable,
        itemTaxRate,
        limited,
        qtyMax: qty,
        quantityTiers,
        allowRecurring,
        liveBiddable,
        withDescriptionCount: 0,
        descriptionLengthBucket: descShape.lengthBucket,
        hasHtmlDescription: false,
        hasSpecialCharsDescription: false,
        withImageCount: 0,
        withDonorCount: 0,
      };
      buckets.set(key, bucket);
    }

    bucket.count += 1;
    bucket.startingBidMin = Math.min(bucket.startingBidMin, startingBid);
    bucket.startingBidMax = Math.max(bucket.startingBidMax, startingBid);
    bucket.bidIncrementMin = Math.min(bucket.bidIncrementMin, bidIncrement);
    bucket.bidIncrementMax = Math.max(bucket.bidIncrementMax, bidIncrement);
    bucket.fmvMin = Math.min(bucket.fmvMin, fmv);
    bucket.fmvMax = Math.max(bucket.fmvMax, fmv);
    bucket.reserveMax = Math.max(bucket.reserveMax, reserve);
    bucket.qtyMax = Math.max(bucket.qtyMax, qty);
    if (hasBuyNow) bucket.hasBuyNowCount += 1;
    if (hasReserve) bucket.hasReserveCount += 1;
    if (isPriceless) bucket.pricelessCount += 1;
    if (descShape.present) {
      bucket.withDescriptionCount += 1;
      if (descShape.lengthBucket === 'long' || (descShape.lengthBucket === 'medium' && bucket.descriptionLengthBucket === 'short')) {
        bucket.descriptionLengthBucket = descShape.lengthBucket;
      }
      if (descShape.hasHtml) bucket.hasHtmlDescription = true;
      if (descShape.hasSpecialChars) bucket.hasSpecialCharsDescription = true;
    }
    if (hasImage) bucket.withImageCount += 1;
    if (hasDonor) bucket.withDonorCount += 1;
  }

  return {
    summary: {
      totalCount: list.length,
      startNumber: Number.isFinite(minItemNumber) ? minItemNumber : 1,
      categoryCount: categoryIds.size,
    },
    shapes: [...buckets.values()].sort((a, b) => b.count - a.count),
  };
}

function extractAuctionSettingsShape(auctionSettingsHtml) {
  const scraped = adminHttp.scrapeFormValues(auctionSettingsHtml || '', 'auction-settings-form');
  const v = scraped.values || {};
  const hasField = (name) => Object.prototype.hasOwnProperty.call(v, name);
  const optBool = (name) => (hasField(name) ? toBoolFlag(v[name]) : null);

  const customRows = adminHttp.scrapeCustomPaymentTypeRows(auctionSettingsHtml || '');
  const safeCustomTypes = [];
  for (const row of customRows.values()) {
    const label = String(row?.name || '').trim();
    if (SAFE_CUSTOM_PAYMENT_LABEL_RE.test(label) && !/\d{4,}/.test(label)) {
      safeCustomTypes.push(label);
    }
  }

  const payMethodId = Number(v.pay_method_id || 0);
  const salesTaxNum = toFiniteNumber(v.state_sales_tax, 0);
  const taxCalcId = ['1', '2', '3'].includes(String(v.tax_calculation_id || '').trim())
    ? String(v.tax_calculation_id).trim()
    : '';
  const ccFeeNum = toFiniteNumber(v.cc_fees, 0);
  const startBidderNum = Number(v.start_bidder_number || 0);

  return {
    hasMerchantAccount: payMethodId > 0,
    maxBidding: optBool('max_bidding'),
    allowBidderRegistration: optBool('show_register'),
    enableTextToRegister: optBool('enable_ttr'),
    requireAddress: optBool('require_address'),
    requireCreditCard: optBool('require_cc'),
    startingBidderNumber: Number.isFinite(startBidderNum) && startBidderNum > 0 ? String(startBidderNum) : '',
    adminFeePercent: ccFeeNum > 0 ? String(ccFeeNum) : '',
    allowAdminFeeOptOut: optBool('cc_fee_optout'),
    hasAdminFeeDescription: Boolean(String(v.cc_fee_description || '').trim()),
    enableCrypto: optBool('enable-crypto'),
    enableLink: optBool('enable-link'),
    mobileCheckout: optBool('mobile_checkout'),
    chargeQuantityImmediately: optBool('quantity_charge_immediately'),
    autoAssignBidderNumber: optBool('auto_assign_bidder_number'),
    requireBidderNumberAtCheckin: optBool('require_bidder_number_at_checkin'),
    salesTaxPercent: salesTaxNum > 0 ? String(salesTaxNum) : '',
    taxCalculationId: taxCalcId,
    showFmvPreview: optBool('show_fmv_preview'),
    showFmvBrowse: optBool('show_fmv_browse'),
    showFmvReceipt: optBool('show_fmv_receipt'),
    defaultWelcomeText: optBool('default_welcome_text'),
    sendWinningText: optBool('send_winning_text'),
    customPaymentTypeCount: customRows.size,
    customPaymentTypes: safeCustomTypes,
  };
}

function sanitizeHexColor(value) {
  const s = String(value || '').trim();
  return /^#[0-9a-fA-F]{3,8}$/.test(s) ? s : '';
}

function extractLandingPageShape(rawBidappSettings) {
  const s = rawBidappSettings?.data || rawBidappSettings;
  if (!s || typeof s !== 'object') return null;
  const hero = String(s.hero || '').trim();
  const safeHero = /^[a-z0-9_-]{1,32}$/i.test(hero) ? hero : '';
  return {
    openEarly: toBoolFlag(s.open_early),
    showLogin: toBoolFlag(s.show_login),
    showTicketsLink: toBoolFlag(s.show_tickets_link),
    showAuctionLink: toBoolFlag(s.show_auction_link),
    showDonateLink: toBoolFlag(s.show_donate_link),
    showSponsorsLink: Number.isFinite(Number(s.show_sponsors_link)) ? Number(s.show_sponsors_link) : 0,
    showHeroButton: toBoolFlag(s.show_hero_button),
    showSocialMediaShare: toBoolFlag(s.show_social_media_share),
    showItemShareLink: toBoolFlag(s.show_item_share_link),
    showWatchItem: toBoolFlag(s.show_watch_item),
    hero: safeHero,
    brandColor: sanitizeHexColor(s.brand_color),
    brandSecondaryColor: sanitizeHexColor(s.brand_secondary_color),
    ticketFormCount: Array.isArray(s.ticket_forms || s.ticketForms) ? (s.ticket_forms || s.ticketForms).length : 0,
    hasHeroImage: Array.isArray(s.images) ? s.images.length > 0 : false,
  };
}

function extractTicketPagesShape(rawTicketForms, publicSnapshotsByForm = new Map()) {
  const list = Array.isArray(rawTicketForms) ? rawTicketForms : [];
  return list.map((tf, index) => {
    const formKey = String(tf?.form_name || tf?.slug || `page-${index + 1}`);
    const snap = publicSnapshotsByForm.get(formKey) || null;
    const meals = Array.isArray(tf?.meal_choices || tf?.mealChoices) ? (tf.meal_choices || tf.mealChoices) : [];

    const mapPublicTargets = (arr, isUnderwriting = false) => (Array.isArray(arr) ? arr : []).map((t) => {
      const ds = t?.dataset || {};
      const qList = Array.isArray(t?.questions) ? t.questions : [];
      return {
        price: Math.max(0, toFiniteNumber(ds.price, 0)),
        fairMarketValue: Math.max(0, toFiniteNumber(ds.fmv, 0)),
        ...(isUnderwriting ? {} : { ticketsPerPurchase: Math.max(1, Math.round(toFiniteNumber(ds.quantity ?? ds.tickets, 1))) }),
        availability: Math.max(0, Math.round(toFiniteNumber(ds.availability ?? ds.max, 100))),
        visible: true,
        questionShapes: qList.map((q) => ({
          type: q?.type === 'dropdown' || q?.type === 'pick_list' ? 'dropdown' : 'text',
          showOn: q?.showOn === 'guest' ? 'guest' : 'ticket',
          required: Boolean(q?.required),
          isActive: true,
          optionCount: Array.isArray(q?.options) ? q.options.length : 0,
        })),
      };
    });

    const selections = meals.map((m) => {
      const selType = String(m?.selectable_type || '').toLowerCase();
      const showOnType = selType.includes('individual')
        ? 'individual-ticket'
        : selType.includes('sponsor')
          ? 'sponsor-ticket'
          : 'ticket-form';
      return {
        showOnType,
        hasDescription: Boolean(String(m?.description || '').trim()),
      };
    });

    return {
      index,
      active: tf?.active !== undefined ? toBoolFlag(tf.active) : true,
      guestLimit: Math.max(0, Math.round(toFiniteNumber(tf?.guest_limit, 0))),
      guestToBidder: toBoolFlag(tf?.guest_to_bidder),
      settings: {
        creditCard: tf?.credit_card !== undefined ? toBoolFlag(tf.credit_card) : true,
        sendInvoice: toBoolFlag(tf?.send_invoice),
        cash: toBoolFlag(tf?.cash),
        check: toBoolFlag(tf?.check_book ?? tf?.check),
        allowGuestUpdates: tf?.no_link !== undefined ? !toBoolFlag(tf.no_link) : true,
        showQrCode: tf?.show_qr_code !== undefined ? toBoolFlag(tf.show_qr_code) : true,
        showFmvReceipt: toBoolFlag(tf?.show_fmv_receipt),
      },
      individualTickets: mapPublicTargets(snap?.targets?.individual),
      sponsors: mapPublicTargets(snap?.targets?.sponsor),
      underwriting: mapPublicTargets(snap?.targets?.underwriting, true),
      selections,
      hasDonationSection: Boolean(snap?.hasDonationSection),
    };
  });
}

function extractTableSeatingShape(tablesPayload, defaultCapacityPayload) {
  const tables = Array.isArray(tablesPayload?.event_tables)
    ? tablesPayload.event_tables
    : Array.isArray(tablesPayload)
      ? tablesPayload
      : [];
  const defaultCapacity = Math.max(0, Math.round(toFiniteNumber(
    defaultCapacityPayload?.default_capacity ?? defaultCapacityPayload?.table_seating_default_capacity ?? defaultCapacityPayload?.capacity,
    10,
  )));
  const shapeCounts = {};
  const capacities = [];
  for (const t of tables) {
    const rawShape = String(t?.table_shape || 'round').trim().toLowerCase();
    const safeShape = /^[a-z0-9_-]{1,20}$/.test(rawShape) ? rawShape : 'round';
    shapeCounts[safeShape] = (shapeCounts[safeShape] || 0) + 1;
    capacities.push(Math.max(1, Math.round(toFiniteNumber(t?.capacity, defaultCapacity || 10))));
  }
  return {
    activated: tables.length > 0 || Boolean(defaultCapacityPayload?.table_seating_activated),
    defaultCapacity: defaultCapacity || 10,
    tableCount: tables.length,
    capacities,
    shapeCounts,
  };
}

function extractActivityShape({ bids = [], checkouts = [], donations = [], registrations = [] } = {}) {
  const payMix = { credit_card: 0, check: 0, cash: 0, invoice: 0, other: 0 };
  let rsvpCount = 0;
  let refundedRegCount = 0;
  let withDonationCount = 0;
  for (const reg of Array.isArray(registrations) ? registrations : []) {
    const pt = Number(reg?.pay_type_id);
    if (pt === 1) payMix.credit_card += 1;
    else if (pt === 2) payMix.check += 1;
    else if (pt === 5) payMix.cash += 1;
    else if (pt === 8) payMix.invoice += 1;
    else payMix.other += 1;
    if (toBoolFlag(reg?.rsvp)) rsvpCount += 1;
    if (toFiniteNumber(reg?.refunded, 0) > 0) refundedRegCount += 1;
    if (toFiniteNumber(reg?.donation_amount, 0) > 0) withDonationCount += 1;
  }

  let silentBidCount = 0;
  let liveBidCount = 0;
  let donationBidCount = 0;
  let maxBidCount = 0;
  let buyNowCount = 0;
  for (const bid of Array.isArray(bids) ? bids : []) {
    const itemTypeId = Number(bid?.item?.item_type_id ?? bid?.item_type_id ?? 10);
    if (itemTypeId === 20) liveBidCount += 1;
    else if (itemTypeId === 10) silentBidCount += 1;
    else if (itemTypeId === 30) donationBidCount += 1;
    const bidType = Number(bid?.bid_type);
    if (bidType === 2) maxBidCount += 1;
    if (bidType === 3) buyNowCount += 1;
  }

  let anonymousCount = 0;
  let recurringCount = 0;
  let donationMin = Infinity;
  let donationMax = 0;
  const donationList = Array.isArray(donations) ? donations : [];
  for (const d of donationList) {
    const amt = Math.max(0, toFiniteNumber(d?.amount ?? d?.bid_amount, 0));
    if (amt > 0) {
      if (amt < donationMin) donationMin = amt;
      if (amt > donationMax) donationMax = amt;
    }
    if (toBoolFlag(d?.is_anonymous)) anonymousCount += 1;
    if (toFiniteNumber(d?.recurring_amount, 0) > 0 || d?.recurring_donation_id) recurringCount += 1;
  }
  const totalDonations = Math.max(donationList.length, donationBidCount);

  const checkoutPayTypes = {};
  let customCheckoutCount = 0;
  const checkoutList = Array.isArray(checkouts) ? checkouts : [];
  for (const co of checkoutList) {
    const pt = String(Number(co?.pay_type_id || 0));
    checkoutPayTypes[pt] = (checkoutPayTypes[pt] || 0) + 1;
    if (pt === '99') customCheckoutCount += 1;
  }

  return {
    ticketPurchases: {
      total: Array.isArray(registrations) ? registrations.length : 0,
      paymentMix: payMix,
      rsvpCount,
      refundedCount: refundedRegCount,
      withDonationCount,
    },
    auctionActivity: {
      // Exclude item_type_id=30 donation rows already counted in donationActivity
      // so donations are never double-counted as both bids and donations.
      totalBids: Math.max(0, (Array.isArray(bids) ? bids.length : 0) - donationBidCount),
      silentBidCount,
      liveBidCount,
      maxBidCount,
      buyNowCount,
    },
    donationActivity: {
      totalDonations,
      anonymousCount,
      recurringCount,
      amountMin: Number.isFinite(donationMin) ? donationMin : 0,
      amountMax: donationMax,
    },
    butlerCheckouts: {
      totalCheckouts: checkoutList.length,
      customCheckoutCount,
      byPayTypeId: checkoutPayTypes,
    },
  };
}

// Strict Zero-PII verification pass run on every EventBlueprint before return.
// Never includes the offending raw value in the thrown error message.
const ALLOWED_TOP_LEVEL_KEYS = new Set([
  'blueprintType',
  'schemaVersion',
  'capturedAt',
  'source',
  'coverage',
  'eventShape',
  'auctionSettings',
  'landingPage',
  'tableSeating',
  'bidders',
  'items',
  'ticketPages',
  'activityShape',
]);

const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const URL_PATTERN = /\bhttps?:\/\//i;
const PHONE_OR_CARD_DIGITS = /\d[\d\s().-]{6,}\d/;

function assertBlueprintZeroPii(blueprint) {
  if (!blueprint || typeof blueprint !== 'object' || Array.isArray(blueprint)) {
    throw new Error('Zero-PII guard failed: blueprint must be a plain object.');
  }
  for (const key of Object.keys(blueprint)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      throw new Error(`Zero-PII guard failed: unallowlisted top-level key "${key}".`);
    }
  }

  const walk = (node, fieldPath) => {
    if (node == null || typeof node === 'boolean' || typeof node === 'number') return;
    if (typeof node === 'string') {
      if (fieldPath === 'capturedAt') {
        if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(node)) {
          throw new Error(`Zero-PII guard failed: invalid timestamp at ${fieldPath}.`);
        }
        return;
      }
      if (EMAIL_PATTERN.test(node)) {
        throw new Error(`Zero-PII guard failed: email-like string detected at ${fieldPath}.`);
      }
      if (URL_PATTERN.test(node)) {
        throw new Error(`Zero-PII guard failed: URL detected at ${fieldPath}.`);
      }
      if (PHONE_OR_CARD_DIGITS.test(node)) {
        throw new Error(`Zero-PII guard failed: phone/card-like digit sequence detected at ${fieldPath}.`);
      }
      if (node.length > 64) {
        throw new Error(`Zero-PII guard failed: unexpected long string (${node.length} chars) at ${fieldPath}.`);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        walk(node[i], `${fieldPath}[${i}]`);
      }
      return;
    }
    if (typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        walk(v, fieldPath ? `${fieldPath}.${k}` : k);
      }
    }
  };

  walk(blueprint, '');
  return true;
}

function extractItemsArray(body) {
  if (Array.isArray(body)) return body;
  if (Array.isArray(body?.data)) return body.data;
  if (Array.isArray(body?.data?.data)) return body.data.data;
  return [];
}

async function fetchReadOnlyFollowRedirects({ fetchImpl, url, headers = {}, allowlist, allowSubdomains = false, timeoutMs = 30000, maxRedirects = 5 }) {
  let currentUrl = url;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    assertReadOnlyGet(currentUrl, 'GET');
    adminHttp.assertAllowed(currentUrl, allowlist, { allowSubdomains });
    const resp = await fetchImpl(currentUrl, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (resp.status === 301 || resp.status === 302 || resp.status === 303 || resp.status === 307 || resp.status === 308) {
      const loc = resp.headers?.get?.('location');
      if (loc) {
        currentUrl = new URL(loc, currentUrl).toString();
        continue;
      }
    }
    return { resp, url: currentUrl };
  }
  throw new Error(`Too many redirects during read-only snapshot GET ${url}`);
}

async function fetchApiV4Get({ fetchImpl, apiBaseUrl, path, orgToken, allowlist }) {
  const url = `${String(apiBaseUrl).replace(/\/$/, '')}${path}`;
  const { resp } = await fetchReadOnlyFollowRedirects({
    fetchImpl,
    url,
    headers: {
      Authorization: `Bearer ${orgToken}`,
      Accept: 'application/json',
    },
    allowlist,
    timeoutMs: 30000,
  });
  const text = await resp.text().catch(() => '');
  let json = {};
  try { json = JSON.parse(text || '{}'); } catch (_) { json = {}; }
  if (resp.status < 200 || resp.status >= 300) {
    const err = new Error(json?.message || json?.error || `HTTP ${resp.status}`);
    err.status = resp.status;
    throw err;
  }
  return json;
}

async function fetchPaginatedApiV4({ fetchImpl, apiBaseUrl, basePath, orgToken, allowlist, maxPages = 10 }) {
  const all = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const sep = basePath.includes('?') ? '&' : '?';
    const body = await fetchApiV4Get({
      fetchImpl,
      apiBaseUrl,
      path: `${basePath}${sep}per_page=500&page=${page}`,
      orgToken,
      allowlist,
    });
    const items = extractItemsArray(body);
    all.push(...items);
    const lastPage = Number(body?.meta?.last_page ?? body?.last_page ?? 1);
    if (items.length < 500 || page >= lastPage) break;
  }
  return all;
}

async function snapshotEvent(payload, { fetchImpl = fetch, allowlist, sessionPool, sessionDir } = {}) {
  const base = String(payload?.baseUrl || '').replace(/\/$/, '');
  const apiBaseUrl = String(payload?.apiBaseUrl || `${base}/api/v4`).replace(/\/$/, '');
  const eventId = String(payload?.eventId || '').trim();
  const orgToken = String(payload?.orgToken || '').trim();
  const hasAdminCreds = Boolean(payload?.adminEmail && payload?.adminPassword);
  const envId = String(payload?.env || 'stage').trim();

  if (!base || !eventId || (!orgToken && !hasAdminCreds)) {
    throw new Error('baseUrl, eventId, and either orgToken or admin credentials are required to snapshot an event.');
  }
  adminHttp.assertAllowed(base, allowlist);

  const captured = [];
  const notCaptured = [
    'integrations',
    'livestreamSettings',
    'customCss',
    'eventCustomQuestions',
    'ticketPromoCodes',
    'itemPackages',
  ];

  let activeApiToken = orgToken;
  let adminSession = null;

  const ensureAdminSession = async () => {
    if (adminSession) return adminSession;
    if (!hasAdminCreds) return null;
    adminSession = await adminHttp.adminLogin({
      fetchImpl,
      baseUrl: base,
      organizationId: payload.organizationId || '',
      adminEmail: payload.adminEmail,
      adminPassword: payload.adminPassword,
      allowlist,
      sessionDir,
    });
    return adminSession;
  };

  let eventResp;
  if (activeApiToken) {
    try {
      eventResp = await fetchApiV4Get({
        fetchImpl,
        apiBaseUrl,
        path: `/events/${encodeURIComponent(eventId)}`,
        orgToken: activeApiToken,
        allowlist,
      });
    } catch (err) {
      // Cross-org event: orgToken is scoped to a single org (returns 401/403/404).
      // Fall back to the logged-in super-admin's read-only `api_ua` token so QA
      // can snapshot & Zero-PII clone an event from ANY non-prod organization!
      if (![401, 403, 404].includes(Number(err?.status)) || !hasAdminCreds) {
        throw err;
      }
      eventResp = null;
    }
  }

  if (!eventResp) {
    const sess = await ensureAdminSession();
    let adminToken = sess?.adminApiToken || '';
    if (!adminToken && sess) {
      const selUrl = `${base}/admin/select-organization.php`;
      assertReadOnlyGet(selUrl, 'GET');
      const selResp = await sess.request('GET', selUrl);
      adminToken = adminHttp.scrapeHiddenToken(selResp.body);
    }
    if (!adminToken && sess) {
      const itemsUrl = `${base}/admin/manage_items.php?event_id=${encodeURIComponent(eventId)}`;
      assertReadOnlyGet(itemsUrl, 'GET');
      const itemsResp = await sess.request('GET', itemsUrl);
      adminToken = adminHttp.scrapeHiddenToken(itemsResp.body);
    }
    if (!adminToken) {
      throw new Error(`Event #${eventId} is not accessible with the configured org token, and no super-admin API token could be retrieved from the admin session.`);
    }
    activeApiToken = adminToken;
    eventResp = await fetchApiV4Get({
      fetchImpl,
      apiBaseUrl,
      path: `/events/${encodeURIComponent(eventId)}`,
      orgToken: activeApiToken,
      allowlist,
    });
  }

  const rawEvent = eventResp?.data && !Array.isArray(eventResp.data) ? eventResp.data : eventResp;
  const eventSlug = String(payload?.eventSlug || rawEvent?.slug || '').trim();
  const eventShape = extractEventShape(rawEvent);
  captured.push('eventShape');

  const safeFetch = async (fn, fallback) => {
    try { return { ok: true, data: await fn() }; }
    catch (_) { return { ok: false, data: fallback }; }
  };

  const [biddersRes, itemsRes, landingRes, ticketFormsRes, bidsRes, checkoutsRes, donationsRes] = await Promise.all([
    safeFetch(() => fetchPaginatedApiV4({ fetchImpl, apiBaseUrl, basePath: `/events/${encodeURIComponent(eventId)}/bidders?with=phones,emails,tags`, orgToken: activeApiToken, allowlist }), []),
    safeFetch(() => fetchPaginatedApiV4({ fetchImpl, apiBaseUrl, basePath: `/events/${encodeURIComponent(eventId)}/items?with=itemQuantities,category,tags,images,donors`, orgToken: activeApiToken, allowlist }), []),
    safeFetch(() => fetchApiV4Get({ fetchImpl, apiBaseUrl, path: `/events/${encodeURIComponent(eventId)}/bidapp-settings?with=ticketForms,images`, orgToken: activeApiToken, allowlist }), null),
    safeFetch(() => fetchPaginatedApiV4({ fetchImpl, apiBaseUrl, basePath: `/events/${encodeURIComponent(eventId)}/ticket-forms?with=meal_choices`, orgToken: activeApiToken, allowlist }), []),
    safeFetch(() => fetchPaginatedApiV4({ fetchImpl, apiBaseUrl, basePath: `/events/${encodeURIComponent(eventId)}/bids?with=item`, orgToken: activeApiToken, allowlist, maxPages: 4 }), []),
    safeFetch(() => fetchPaginatedApiV4({ fetchImpl, apiBaseUrl, basePath: `/events/${encodeURIComponent(eventId)}/checkouts`, orgToken: activeApiToken, allowlist, maxPages: 4 }), []),
    safeFetch(() => fetchPaginatedApiV4({ fetchImpl, apiBaseUrl, basePath: `/events/${encodeURIComponent(eventId)}/donations`, orgToken: activeApiToken, allowlist, maxPages: 4 }), []),
  ]);

  // ClickBid API v4 scopes ticket registrations under each ticket form:
  // GET /api/v4/events/{event}/ticket-forms/{ticketForm}/registrations
  let regsOk = false;
  const allRegistrations = [];
  if (ticketFormsRes.ok && ticketFormsRes.data.length > 0) {
    const regBatches = await Promise.all(
      ticketFormsRes.data
        .filter((tf) => tf?.id)
        .slice(0, 10)
        .map((tf) => safeFetch(
          () => fetchPaginatedApiV4({
            fetchImpl,
            apiBaseUrl,
            basePath: `/events/${encodeURIComponent(eventId)}/ticket-forms/${encodeURIComponent(tf.id)}/registrations`,
            orgToken: activeApiToken,
            allowlist,
            maxPages: 2,
          }),
          [],
        )),
    );
    for (const batch of regBatches) {
      if (batch.ok) {
        regsOk = true;
        allRegistrations.push(...batch.data);
      }
    }
  }
  const regsRes = { ok: regsOk, data: allRegistrations };

  const bidders = extractBidderCohorts(biddersRes.data);
  if (biddersRes.ok) captured.push('bidders');
  else notCaptured.push('bidders');

  const items = extractItemShapes(itemsRes.data);
  if (itemsRes.ok) captured.push('items');
  else notCaptured.push('items');

  const landingPage = landingRes.ok ? extractLandingPageShape(landingRes.data) : null;
  if (landingPage) captured.push('landingPage');
  else notCaptured.push('landingPage');

  const activityShape = extractActivityShape({
    bids: bidsRes.data,
    checkouts: checkoutsRes.data,
    donations: donationsRes.data,
    registrations: regsRes.data,
  });
  if (bidsRes.ok || checkoutsRes.ok || donationsRes.ok || regsRes.ok) captured.push('activityShape');
  else notCaptured.push('activityShape');

  // Optional GET-only public ticket page snapshots (for exact pricing/seat/question shapes)
  const publicSnapshotsByForm = new Map();
  if (eventSlug && ticketFormsRes.ok && ticketFormsRes.data.length > 0) {
    for (const tf of ticketFormsRes.data.slice(0, 10)) {
      const formName = String(tf?.form_name || '').trim();
      if (!formName) continue;
      const pubUrl = `${base}/app/public/bidapp/${encodeURIComponent(eventSlug)}/tickets/${encodeURIComponent(formName)}`;
      try {
        const { resp: r, url: finalPubUrl } = await fetchReadOnlyFollowRedirects({
          fetchImpl,
          url: pubUrl,
          allowlist,
          allowSubdomains: true,
          timeoutMs: 15000,
        });
        if (r.status >= 200 && r.status < 300) {
          const html = await r.text().catch(() => '');
          publicSnapshotsByForm.set(formName, adminHttp.scrapePublicTicketFormSnapshot(html, finalPubUrl));
        }
      } catch (_) { /* keep form-level metadata */ }
    }
  }

  const ticketPages = extractTicketPagesShape(ticketFormsRes.data, publicSnapshotsByForm);
  if (ticketFormsRes.ok) captured.push('ticketPages');
  else notCaptured.push('ticketPages');

  // Optional GET-only Admin scrapes (auction_settings.php + table-seating) when admin creds exist
  // and includeAdminSettings is not explicitly disabled.
  let auctionSettings = null;
  let tableSeating = null;
  if (hasAdminCreds && payload?.includeAdminSettings !== false) {
    try {
      const session = await ensureAdminSession();
      // Switch legacy PHP admin session cleanly using ?slug=<slug>&destroy=1
      // (config/admin_setup_read.php resets $_SESSION['admin']['slug'] only on destroy).
      const switchUrl = eventSlug
        ? `${base}/admin/welcome.php?slug=${encodeURIComponent(eventSlug)}&destroy=1`
        : `${base}/admin/welcome.php?event_id=${encodeURIComponent(eventId)}`;
      await session.request('GET', switchUrl);
      const auctionUrl = `${base}/admin/auction_settings.php?expand=payments`;
      assertReadOnlyGet(auctionUrl, 'GET');
      const auctionResp = await session.request('GET', auctionUrl);
      if (auctionResp.status >= 200 && auctionResp.status < 300) {
        auctionSettings = extractAuctionSettingsShape(auctionResp.body);
        captured.push('auctionSettings');
      } else {
        notCaptured.push('auctionSettings');
      }

      if (eventSlug) {
        try {
          const tablesUrl = `${base}/app/public/admin/${encodeURIComponent(eventSlug)}/table-seating/fetch-tables`;
          const capUrl = `${base}/app/public/admin/${encodeURIComponent(eventSlug)}/table-seating/get-default-capacity`;
          assertReadOnlyGet(tablesUrl, 'GET');
          assertReadOnlyGet(capUrl, 'GET');
          const [tResp, cResp] = await Promise.all([
            session.request('GET', tablesUrl, { headers: { Accept: 'application/json' } }),
            session.request('GET', capUrl, { headers: { Accept: 'application/json' } }),
          ]);
          if (tResp.status >= 200 && tResp.status < 300) {
            const tJson = JSON.parse(tResp.body || '{}');
            const cJson = cResp.status >= 200 && cResp.status < 300 ? JSON.parse(cResp.body || '{}') : {};
            tableSeating = extractTableSeatingShape(tJson, cJson);
            captured.push('tableSeating');
          } else {
            notCaptured.push('tableSeating');
          }
        } catch (_) {
          notCaptured.push('tableSeating');
        }
      }
    } catch (err) {
      if (err?.requires2FA) throw err;
      notCaptured.push('auctionSettings', 'tableSeating');
    }
  } else {
    notCaptured.push('auctionSettings', 'tableSeating');
  }

  const blueprint = {
    blueprintType: BLUEPRINT_TYPE,
    schemaVersion: BLUEPRINT_SCHEMA_VERSION,
    capturedAt: new Date().toISOString(),
    source: {
      environment: /^[a-z0-9_-]{1,20}$/i.test(envId) ? envId : 'unknown',
      readOnly: true,
    },
    coverage: {
      captured: [...new Set(captured)],
      notCaptured: [...new Set(notCaptured)],
    },
    eventShape,
    auctionSettings,
    landingPage,
    tableSeating,
    bidders,
    items,
    ticketPages,
    activityShape,
  };

  assertBlueprintZeroPii(blueprint);

  return {
    ok: true,
    blueprint,
  };
}

module.exports = {
  BLUEPRINT_TYPE,
  BLUEPRINT_SCHEMA_VERSION,
  assertReadOnlyGet,
  assertBlueprintZeroPii,
  classifyPhoneRegion,
  classifyTextShape,
  extractEventShape,
  extractBidderCohorts,
  extractItemShapes,
  extractAuctionSettingsShape,
  extractLandingPageShape,
  extractTicketPagesShape,
  extractTableSeatingShape,
  extractActivityShape,
  snapshotEvent,
};
