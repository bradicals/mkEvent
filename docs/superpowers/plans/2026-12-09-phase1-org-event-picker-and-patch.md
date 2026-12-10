# Phase 1: Non-Prod Org Event Picker & Event Patch / Top-Up — Implementation Plan

Date: 2026-12-09  
Parent spec: [2026-12-09-event-patch-snapshot-and-ai-triage-design.md](../specs/2026-12-09-event-patch-snapshot-and-ai-triage-design.md)  
Coverage reference: [2026-12-09-clickbid-event-coverage-matrix.md](../specs/2026-12-09-clickbid-event-coverage-matrix.md)

---

## Goal

Let QA select an existing **non-production** event in their ClickBid organization and apply **opt-in patches / additive seeding** (event basics, auction settings including Sales Tax & FMV visibility, additional bidders/items, new ticket pages, and post-create activity) without recreating the event or risking destructive two-way sync.

---

## Concrete Changes by File

### 1. Proxy & Admin HTTP Layer
- **`src/main/proxy-server.cjs`**
  - Add `'apply-event-setup-http': ['baseUrl', 'organizationId', 'adminEmail', 'adminPassword', 'eventId', 'eventSlug']` to `FALLBACK_REQUIRED`.
  - Existing `TRUSTED_CLICKBID_HOSTS` enforcement rejects Production (`cbo.io`) with HTTP 403 automatically.
- **`src/main/proxy-manager.cjs`**
  - Wire `'apply-event-setup-http'` in `makeRunHttpAdmin` → `adminHttp.httpApplyEventSetup(payload, { allowlist, sessionDir })`.
- **`src/main/admin-http.cjs`**
  - **Custom payment type deduplication:** In `httpApplyAuctionSettings`, parse existing `.custom-payment-type-row` entries with `scrapeCustomPaymentTypeRows(pageResp.body)` before POSTing; skip already-present names (case-insensitive) as `skipped: true, reason: 'already exists'` and populate `entry.customPaymentTypesByEvent` with both existing and newly created IDs.
  - **Expanded `auction_settings.php` fields:** Support optional application of high-value Phase 0 fields when explicitly set (leaving `null`/`undefined` untouched so existing recipes never change behavior):
    - `mobileCheckout` (`mobile_checkout`)
    - `chargeQuantityImmediately` (`quantity_charge_immediately`)
    - `autoAssignBidderNumber` (`auto_assign_bidder_number`)
    - `requireBidderNumberAtCheckin` (`require_bidder_number_at_checkin`)
    - `salesTaxPercent` (`state_sales_tax`)
    - `taxCalculationId` (`tax_calculation_id`)
    - `showFmvPreview` (`show_fmv_preview`), `showFmvBrowse` (`show_fmv_browse`), `showFmvReceipt` (`show_fmv_receipt`), `showFmvItem` (`show_fmv_item`)

### 2. Data Model & API Helpers (`event-model.js`)
- Add the new optional `auctionSettings` fields to `DEFAULT_CONFIG.auctionSettings` (defaulting to `null` / `''` so they only apply when explicitly configured) and `normalizeConfig` / `buildRecipe`.
- Add read & fallback helpers:
  - `listOrganizationEvents(api, { perPage = 100, page = 1 } = {})` → `GET /organizations/{orgId}/events` returning normalized `{ id, slug, name, startDate, endDate, onCallDate, timezone, status, isArchived }[]`.
  - `fetchEventDetail(api, eventId)` → `GET /events/{eventId}` returning normalized event basics + config summary.
  - `httpApplyEventSetup(proxyUrl, payload, opts)` → `POST /fallback/apply-event-setup-http`.

### 3. Patch Orchestrator (`creation-engine.js`)
- Add `ClickBidApiClient.patch(path, body)` (`PATCH` via `/proxy`).
- Add **bulk bidder collision offset** (`isBidderNumberCollision` + `shiftBulkBidderNumbers` + `GET /events/{eventId}/bidders?per_page=500` max-number lookup) mirroring the existing item collision retry so additive bidder seeding never collides on populated events.
- Add **`CreationEngine.patchEvent(config, targetEvent, recipe, sections, callbacks)`**:
  - `targetEvent`: `{ id, slug, name }`
  - `sections`: `{ basics, auctionSettings, bidders, items, ticketPages, postCreateActivity }` (opt-in booleans — only selected sections execute).
  - Pipeline:
    1. **`basics`** → `PATCH /events/{eventId}` (`event_name`, `auction_start`, `event_closing`, `on_call`, `timezone`, `first_name`, `last_name`; only include `slug` if changed).
    2. **`auctionSettings` / `ticketPages`** → `httpApplyEventSetup` (with 2FA `browserFallbackCaptureSession` recovery identical to `createEvent`).
    3. **`bidders`** → `BidderAdapter.createBulk` (with auto-offset retry) + `createOne`.
    4. **`items`** → `ItemAdapter.createBulk` (with auto-offset retry) + `createOne` + `httpApplyPostItemConfig` (for newly added quantity tiers / ticket-page attachments).
    5. **`postCreateActivity`** → if no bidders/items were added in this run, fetch existing event bidders & items (`GET /events/{eventId}/bidders?per_page=500`, `GET /events/{eventId}/items?per_page=500`) so bids, donations, and Butler checkouts work directly on an existing event; then run `/fallback/post-create-activity-http` + browser CC handoff when reCAPTCHA-gated.
  - Full `WeightedProgress`, SSE live progress, and `AbortSignal` cancellation parity with `createEvent`.

### 4. UI (`src/renderer/`)
- **`src/renderer/wizard.js`**
  - Add pure helpers for patch mode (`PATCH_SECTIONS`, `canPatchEvent(cfg, targetEvent, patchSections)`).
- **`src/renderer/App.jsx` & `src/renderer/sections.jsx` & `src/renderer/app.css`**
  - Add a clean **Mode toggle** (`Create event` | `Edit / Patch`) in the top bar.
  - Add an **Org Event Picker** card in Patch mode (loads org events via `listOrganizationEvents`, search/filter by name/slug/ID, refresh button, quick Admin/Public links, loads selected event basics via `fetchEventDetail`).
  - Add per-section **opt-in checkboxes** (defaulting to unchecked in Patch mode so nothing mutates accidentally) + a clear **Patch Review** summary showing exactly which sections will apply vs. skip.
  - Add the new **Sales Tax, FMV visibility, and Checkout/Registration** controls to `AuctionSettingsBody`.
- **`src/renderer/create-runner.jsx`**
  - Extend `RunModal` to accept `mode = 'create' | 'patch'`, `targetEvent`, and `patchSections`, dispatching to `CreationEngine.patchEvent` when `mode === 'patch'` with appropriate headings/summary copy.

---

## Verification Plan

1. **Automated unit tests (`npm test`):**
   - `src/main/proxy-server.test.cjs`: `/fallback/apply-event-setup-http` validation, dispatch, and 403 rejection on non-allowlisted hosts.
   - `src/main/admin-http.test.js`: custom payment type deduplication + new `auction_settings.php` fields (tax, FMV, checkout/registration toggles).
   - `event-model.test.js`: new `auctionSettings` defaults/normalization + `listOrganizationEvents` & `fetchEventDetail`.
   - `creation-engine.test.js`: `patchEvent` section opt-in, bulk bidder collision auto-offset, activity-only fetch of existing bidders/items, 2FA recovery, and cancellation.
   - `src/renderer/wizard.test.js`: `canPatchEvent` readiness checks.
2. **Build verification:** `npm run build` succeeds cleanly with zero Vite/React errors.
3. **Manual live smoke test (non-prod `stage` or `dev2`):**
   - Switch to **Edit / Patch**, pick an existing test event, flip 2 auction settings (including a tax or FMV toggle), add 5 bidders + 3 items, confirm existing settings/items stay intact and custom payment types are not duplicated.
