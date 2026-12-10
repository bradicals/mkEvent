# Phase 2: Shape-Only Zero-PII `EventBlueprint` Snapshotter & Faker Hydrator — Plan

Date: 2026-12-09  
Parent spec: [2026-12-09-event-patch-snapshot-and-ai-triage-design.md](../specs/2026-12-09-event-patch-snapshot-and-ai-triage-design.md)  
Coverage matrix: [2026-12-09-clickbid-event-coverage-matrix.md](../specs/2026-12-09-clickbid-event-coverage-matrix.md)

---

## Non-Negotiable Safety Rules

1. **Strictly read-only (`GET`-only) snapshot client** — `snapshot-engine.cjs` rejects any non-GET request and hard-blocks side-effecting GET paths (`/admin/livestream_settings.php`).
2. **Allowlist-only projection** — raw API v4 JSON and admin HTML are projected onto `EventBlueprint` v1 in memory and immediately discarded (never written to `mkEvent-proxy.log`, debug reports, or disk).
3. **Zero-PII assertion pass (`assertBlueprintZeroPii`)** — walks every leaf of the output blueprint before returning and rejects any email, phone-like digit run, card-like sequence, URL, or unallowlisted string field.
4. **Synthetic hydration only** — `blueprint-hydrator.js` regenerates all names, slugs, contact info, bidder identities, item titles/descriptions, ticket labels, and custom questions with `@faker-js/faker` and maps card activity to Stripe test cards on non-prod targets.

---

## Modules

1. **`src/main/snapshot-engine.cjs`**
   - Pure projection helpers (`extractEventShape`, `extractBidderCohorts`, `extractItemShapes`, `extractLandingPageShape`, `extractTicketFormsShape`, `extractAuctionSettingsShape`, `extractTableSeatingShape`, `extractActivityShape`)
   - `assertBlueprintZeroPii(blueprint)` — strict post-extraction safety gate
   - `snapshotEvent(payload, opts)` — orchestrates GET-only API v4 reads + optional GET-only admin scrapes (reusing `admin-http.cjs` session/scrapers) and returns `{ ok: true, blueprint }`.
2. **`blueprint-hydrator.js` + `src/shared/blueprint-hydrator.js`**
   - `isEventBlueprint(obj)` — detects `blueprintType === 'mkEvent.EventBlueprint'` & `schemaVersion === 1`
   - `hydrateBlueprintToConfig(baseConfig, blueprint, opts)` — builds a full non-prod `mkEvent` config with synthetic Faker data + Stripe test cards.
3. **Proxy & Model (`src/main/proxy-server.cjs`, `src/main/proxy-manager.cjs`, `event-model.js`)**
   - Register `snapshot-event-http` route (`baseUrl`, `organizationId`, `orgToken`, `eventId`; admin creds optional for extra HTML scrapes).
   - Never log raw snapshot data in `proxy-server.cjs`.
   - Expose `EventModel.httpSnapshotEvent`.
4. **UI (`src/renderer/App.jsx`, `src/renderer/app.css`)**
   - Add **Snapshot (Zero-PII)** button on the selected event bar in Edit/Patch mode.
   - Add `BlueprintModal` showing Zero-PII status, `coverage.captured` / `coverage.notCaptured`, cohort/item/ticket/activity summary, JSON preview, **Clone into Creator**, and **Export Blueprint JSON**.
   - Auto-detect imported `EventBlueprint` JSON in `importRecipe` and hydrate cleanly.
5. **Tests (`src/main/snapshot-engine.test.js`, `blueprint-hydrator.test.js`, `src/main/proxy-server.test.cjs`)**
   - Sentinel PII leak tests (names, emails, phones, addresses, donor notes, card numbers, `tax_id`, `stripe_account_id`, image URLs) proving **zero sentinel substrings** survive into the blueprint.
   - Blocked-endpoint test confirming `/admin/livestream_settings.php` is refused.
   - Full round-trip test: `snapshot → assertZeroPii → hydrate → buildRecipe`.
