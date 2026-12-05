# Eliminate Playwright bottlenecks in mkEvent

## What changes

Replace Playwright browser automation on the event creation hot path with direct HTTP requests in `src/main/admin-http.cjs`. Keep `browser-fallback.cjs` as a safety fallback until every phase proves live parity on non-production ClickBid hosts, then delete the dead browser code.

A full stocked event run (`src/renderer/stocked-recipe.json`) currently spawns up to three Chromium processes, runs donation credit-card purchases through four browser checkout tabs, opens one Chromium context per impersonated bidder, and runs auction settings, ticket pages, and quantity tiers serially. Moving those phases to in-process HTTP with bounded concurrency removes Chromium startup, DOM waits, and redundant logins from normal runs.

## Landing order and dependency graph

Landing order: `PR-0`, `PR-1`, `PR-2`, `PR-3`, `PR-4`, `PR-5`.

```text
trunk (canada/headed-2fa-login @ 3a4735c)
├── PR-0 (baseline timings + live endpoint capture probe) [independent]
└── PR-1 (AdminSessionPool + parallel bidders/items + parallel tiers + lazy faker + 2FA-scoped headed flag) [independent]
    ├── PR-2 (HTTP post-create: bids, donations, butler checkouts, non-donation ticket purchases) [waits for PR-1]
    │   └── PR-3 (HTTP donation-bearing Direct Stripe ticket purchases) [waits for PR-0, PR-2]
    └── PR-4 (HTTP auction settings + HTTP ticket pages + ungate tryHttpCreate) [waits for PR-0, PR-1]
        └── PR-5 (delete retired browser paths + final baseline comparison) [waits for PR-2, PR-3, PR-4]
```

File ownership by PR:

- `PR-0`: scratch probe script only (no production code edits).
- `PR-1`: `src/main/admin-http.cjs`, `src/main/admin-http.test.js`, `creation-engine.js`, `creation-engine.test.js`, `browser-fallback.cjs`, `src/main/proxy-manager.cjs`.
- `PR-2`: `src/main/admin-http.cjs`, `src/main/admin-http.test.js`, `src/main/proxy-server.cjs`, `src/main/proxy-server.test.cjs`, `src/main/proxy-manager.cjs`, `event-model.js`, `event-model.test.js`, `creation-engine.js`, `creation-engine.test.js`.
- `PR-3`: `src/main/admin-http.cjs`, `src/main/admin-http.test.js`, `browser-fallback.cjs`, `browser-fallback.test.js`.
- `PR-4`: `src/main/admin-http.cjs`, `src/main/admin-http.test.js`, `src/main/proxy-server.cjs`, `src/main/proxy-server.test.cjs`, `src/main/proxy-manager.cjs`, `creation-engine.js`, `creation-engine.test.js`.
- `PR-5`: `browser-fallback.cjs`, `browser-fallback.test.js`, `creation-engine.js`, `src/main/proxy-manager.cjs`, `README.md`.

## Endpoint audit summary

Already hardcoded in `browser-fallback.cjs` and ready for HTTP without discovery:

- Admin login, org select, event switch, and Butler CSRF (`src/main/admin-http.cjs`).
- Event creation: `POST /ajax/admin/organization/events.php` (`action=create-event`).
- Stripe merchant check and assign: `POST /ajax/v3/stripe_onboarding.php`.
- Custom payment types: `POST /app/public/admin/{slug}/custom-payment-types`.
- Ticket custom questions: `POST /ajax/admin/custom-questions.php` (`save-custom-question`, `save-pick-list-option`).
- Ticket selections: `POST /ajax/admin/modify-tickets.php` (`save-meal-choice`).
- Quantity tiers and ticket page item sync (`src/main/admin-http.cjs`).
- Bidder impersonation, bids, and donations: `POST /ajax/admin/manage-bidders.php` (`log_in_as_bidder`), `POST /app/public/bidapp/{slug}/login-as-bidder`, `POST /app/public/bidapp/{slug}/auction/bids/{itemId}`, `POST /app/public/bidapp/{slug}/donate/{itemId}`.
- Butler checkouts: `GET /admin/auction_settings.php?expand=payments`, `POST /ajax/butler/event-utilities.php` (`get-bidder-by-id`), `POST /butler/checkout.php`, `POST /ajax/butler/checkout.php`.
- Non-donation ticket purchases and Direct Stripe: `POST /app/public/bidapp/{slug}/tickets/{formName}/validate`, `GET /app/public/api/stripe/v3/organizations/{orgId}/key`, `POST /app/public/api/stripe/v3/organizations/{orgId}/events/{eventId}/create-payment`, Stripe v1 `payment_methods` and `payment_intents/{id}/confirm`, `POST /app/public/bidapp/{slug}/tickets/{formName}`.

Unknowns settled by `PR-0` on `dev2` (verified from live traffic and bundle inspection):

1. **Donation-bearing ticket checkout payload (`ticket-page-BHSzxv53.js`, functions `Et` and `Jt`).** A donation is one extra entry in `requestData.purchases`: `{ name, type: "donation", id, current: String(donationAmount), questions: [] }` taken from the server-rendered `<input class="donation-amount" data-name="..." data-type="donation" data-id="...">`, with `donationAmount` added to `requestData.total` and `create-payment`'s `amount`.
2. **Auction settings endpoints (`auction-settings-D6gtqpaU.js` and `pr0-dev2-capture.jsonl`).**
   - `POST /ajax/v3/post_user_config.php` saves the serialized `#auction-settings-form` (`max_bidding`, `show_register`, `enable_ttr`, `mobile_checkin_start`, `require_address`, `require_cc`, `start_bidder_number`, `cc_fees`, `cc_fee_optout`, `cc_fee_description`) in one request (127 to 143 ms measured).
   - `POST /ajax/admin/landing-page-settings.php` (`action=update_register&field=show_register&value=<0|1>`) syncs registration.
   - `POST /ajax/admin/auction-settings.php` (`action=save-field&field=enable_crypto|enable_link&value=<0|1>`) saves `.change-save` selects.
   - `POST /ajax/v3/stripe_onboarding.php` (`check_existing_account`, `assign_existing_account`) assigns the merchant account.
3. **Ticket page creation and records (`manage_tickets.php` and `pr0-dev2-capture.jsonl`).**
   - `POST /admin/data/post_manage_tickets.php` creates a blank ticket form and 302-redirects to `/admin/modify_tickets.php?form_name=<name>`.
   - `POST /ajax/v3/post_ticket_form.php` saves the serialized ticket form (`form_name`, `form_title`, `no_link`, `credit_card`, `send_invoice`, `cash`, `check_book`, `show_qr_code`) in one request (176 to 292 ms measured).
   - `POST /ajax/post_individual_ticket.php`, `POST /ajax/post_sponsor_ticket.php`, and `POST /ajax/post_underwriting_ticket.php` create each ticket record directly (163 to 196 ms measured) and return `ticket[0].id`.
4. **Raw public ticket HTML (`GET /app/public/bidapp/freshiefresh/tickets/tix`, 200 OK in 717 ms, 155 KB).** `#stripe-payment-form` (`data-organization-id`, `data-event-id`), `.counter` (`data-type`, `data-id`, `data-price`, `data-quantity`, `data-name`, `data-selections`), `.custom-questions`, and `input.donation-amount` (`data-type="donation"`, `data-id`, `data-name`) are all server-rendered in the initial HTTP HTML response. No browser is needed to build the ticket form snapshot.

---

## PR-0 Baseline measurement and live endpoint capture

- [x] Depends on: nothing (branches from `canada/headed-2fa-login`).
- [x] Files edited: none in production source. Throwaway probe scripts ran from the scratch directory.
- [x] One change built: ran `stocked-recipe.json` against `dev2` (`eventId=5702`, `pr0xasda57`), inspected `manage_tickets.php` and `auction-settings-D6gtqpaU.js`, and inspected `https://cbodev2.com/app/public/bidapp/freshiefresh/tickets/tix` plus `ticket-page-BHSzxv53.js`.
- [x] Result you see: all four endpoint unknowns settled with concrete request shapes and bundle evidence.
- [x] Unit verification: not applicable (throwaway probe only).
- [x] Live verification: Phases 1 through 3b verified on `dev2` (`75/75` bidders, `80/80` items, `61/61` post-item config). Unknowns #1 and #4 settled read-only on `freshiefresh`.
- [ ] Perf verification: Phases 1 through 3b measured (`42.30 s` Phase 1, `4.18 s` Phase 2, `2.75 s` Phase 3, `8.70 s` Phase 3b, `58.36 s` total). Phase 5 baseline on `dev2` was inconclusive (`18.26 s`, `0` applied, `44` warnings from `dev2` HTTP 500 on `tickets/tix` and HTTP 404 on `manage-bidders.php`).

---

## PR-1 Shared admin session pool and zero-unknown concurrency wins

- [x] Depends on: nothing (independent of `PR-0`).
- [x] Files edited: `src/main/admin-http.cjs`, `src/main/admin-http.test.js`, `creation-engine.js`, `creation-engine.test.js`, `browser-fallback.cjs`, `src/main/proxy-manager.cjs`.
- [x] One change built:
  1. Added in-process `AdminSessionPool` in `src/main/admin-http.cjs` keyed by `baseUrl`, `organizationId`, and `adminEmail` with TTL, Playwright `admin-session-<host>.json` cookie import, redundant `event.php` switch skipping, and one-shot re-login on bounce.
  2. Ran bulk and exact bidder creation concurrently with bulk and exact item creation via `Promise.all` in `creation-engine.js`.
  3. Ran quantity item tier saves with bounded concurrency of 4 in `httpApplyPostItemConfig`.
  4. Made `CHECKOUT_PERSON_POOL` lazy in `browser-fallback.cjs`.
  5. Scoped `MKEVENT_HEADED=1` in `src/main/proxy-manager.cjs` to `cboca.io` (or explicit env override).
- [x] Result you see: bidders and items run in parallel, quantity tiers run 2.63x faster at concurrency 4, HTTP admin calls reuse one session pool, and non-2FA hosts run headless.
- [x] Unit verification: `npm test` passed 181 of 181 tests in 3.81 seconds (down from 6.75 seconds before lazy Faker pool).
- [x] Live verification: ran Phases 2, 3, and 3b on `dev2` event `5702` (`75/75` bidders, `80/80` items, `61/61` post-item config, `0` warnings).
- [x] Perf verification: combined Phases 2, 3, and 3b dropped from 15.62 s (`PR-0`) to 10.41 s cold (`-5.22 s`, 33.4% faster). Limiter probe measured 3.67 s cold login overhead vs 0.36 s warm `AdminSessionPool` (estimated ~7.6 s / 51% faster once Phase 1 shares the pool in `PR-4`).

---

## PR-2 Pure HTTP post-create activity for bids, donations, butler checkouts, and non-donation tickets

- [x] Depends on: `PR-1`.
- [x] Files edited: `src/main/admin-http.cjs`, `src/main/admin-http.test.js`, `src/main/proxy-server.cjs`, `src/main/proxy-server.test.cjs`, `src/main/proxy-manager.cjs`, `event-model.js`, `creation-engine.js`, `creation-engine.test.js`.
- [x] One change built: added `POST /fallback/post-create-activity-http` backed by `httpApplyPostCreateActivity` in `src/main/admin-http.cjs` (HTML scrapers for public ticket pages, custom payment types, and butler checkout rows; cached per-org Stripe publishable key; per-bidder HTTP cookie jars; cross-item parallel and per-item sequential bids; concurrent donations; HTTP butler checkouts) and wired HTTP-first routing with browser fallback in `creation-engine.js`.
- [x] Result you see: bids, donations, butler checkouts, and ticket purchases run in-process without Playwright launches.
- [x] Unit verification: `npm test` passed 200 of 200 tests in 3.68 seconds (including dual Laravel/legacy `login-as-bidder`, split CC reCAPTCHA handoff, concurrent Phase 5 sections, non-essential resource blocking, and reusable browser checkout worker pool).
- [x] Live verification: after adding dual Laravel/legacy `login-as-bidder` (`c8f6e91`) and fixing encrypted `XSRF-TOKEN` vs `X-CSRF-TOKEN` (`6bd2f61`), ran full end-to-end creation on `dev2` (`5706` `e2ehttp9674m`, `copyFromEvent=5677&copyLandingPage=true`, non-card ticket mix) with `0` browser launches and `0` warnings (`75/75` bidders, `80/80` items, `11` auction settings, `12` ticket page ops, `61/61` tiers, `47/47` post-create activities: `18` tickets, `23` bids/max bids, `3` donations, `3` Butler checkouts).
- [x] Perf verification: full end-to-end on `dev2` (`5706`) measured `68.72 s` total and `140.2 MB` peak RSS (`44.92 s` Phase 5 serial); after parallelizing Phase 5 with stateless per-purchase guest requesters and winner-first Butler checkout queue, Phase 5 dropped to `41.14 s` on `5707` even with 6 sold-out sponsor retries. Credit-card Direct Stripe remains gated by ClickBid's `recaptcha:create_payment` (`Stripe guard - 7922 (#2403)`), now handled via split browser CC handoff.

---

## PR-3 Donation-bearing Direct Stripe ticket purchases over HTTP

- [x] Depends on: `PR-0`, `PR-2`.
- [x] Files edited: `src/main/admin-http.cjs`, `src/main/admin-http.test.js`, `browser-fallback.cjs`.
- [x] One change built: added optional `donationOption` to `buildTicketPurchaseRequestData` (appending `{ ...dataset, current: String(amount), questions }` to `purchases[]` and adding `amount` to `total`) and wired it into both `httpApplyPostCreateActivity` (`admin-http.cjs`) and `performDirectStripeTicketPurchase` (`browser-fallback.cjs`).
- [x] Result you see: credit-card ticket purchases with donations serialize the exact ClickBid `purchases[]` donation payload and `total` over HTTP without launching browser checkout contexts.
- [x] Unit verification: `npm test` passed 191 of 191 tests in 3.81 seconds, asserting exact `validate`, `create-payment`, and `store` donation payloads and totals.
- [ ] Live verification: ran against `https://cbodev2.com/app/public/bidapp/freshiefresh/tickets/tix` (`eventId=5677`) with `0` browser launches. `POST /tickets/tix/validate` accepted both the `$100` ticket and `$150` ticket-plus-donation payloads, then `POST /create-payment` returned HTTP 400 due to a reCAPTCHA gate on `dev2`. Blocked until reCAPTCHA is disabled server-side in the test environment.
- [ ] Perf verification: pending non-CAPTCHA test environment run.

---

## PR-4 Pure HTTP auction settings and ticket page creation

- [x] Depends on: `PR-0`, `PR-1`.
- [x] Files edited: `src/main/admin-http.cjs`, `src/main/admin-http.test.js`, `creation-engine.js`, `creation-engine.test.js`.
- [x] One change built: implemented `scrapeFormValues`, `httpApplyAuctionSettings`, and `httpApplyTicketPages` in `src/main/admin-http.cjs` (including `Referer` on `v3/post_ticket_form.php`, Laravel CSRF capture from org events for `custom-payment-types`, and bounded concurrency `4` for ticket records), bundled them into `httpCreateEvent`, and removed the `auctionSettings.enabled || ticketPages.enabled` bypass in `tryHttpCreate` (`creation-engine.js`).
- [x] Result you see: Phase 1 (event creation, auction settings, and ticket pages) runs over pure HTTP without launching Playwright and leaves `AdminSessionPool` warm for Phase 3b.
- [x] Unit verification: `npm test` passed 185 of 185 tests in 3.67 seconds.
- [x] Live verification: ran on `dev2` event `5703` (`pr4xatkzfm`) with `runBrowserFallback` disabled. Auction settings (`8` applied, `5` skipped, `0` warnings, including custom payment types), ticket pages (`13` applied, `5` skipped, `0` warnings, including rename to `gala`), parallel bidders and items (`75/75`, `80/80`), and warm post-item config (`61/61`, `0` warnings) all succeeded with `0` Playwright launches.
- [x] Perf verification: Phases 1 through 3b measured `20.28 s` total (`1.90 s` login, `6.38 s` to `7.39 s` auction settings, `3.34 s` to `3.73 s` ticket pages, `4.98 s` parallel seed, `2.67 s` warm post-item config) vs `58.36 s` in `PR-0` (`2.88x` faster, `0` browser launches). Note: `dev2` `events.php` still returned HTTP 500 server-side after creating `5703`.

---

## PR-5 Delete retired browser paths and verify final numbers

- [ ] Depends on: `PR-2`, `PR-3`, `PR-4`.
- [ ] Files edited: `browser-fallback.cjs`, `browser-fallback.test.js`, `creation-engine.js`, `src/main/proxy-manager.cjs`, `README.md`.
- [ ] One change built: delete retired browser automation helpers that are fully superseded and proven live, keep only a thin 2FA-login or emergency fallback if still required for `cboca.io`, and update `README.md` to document the HTTP-first architecture. Requires operator sign-off before removing the fallback safety net.
- [ ] Result you see: `browser-fallback.cjs` shrinks substantially, maintenance surface drops, and normal runs on `stage`, `triage`, `dev*`, and `canada` (after initial 2FA cookie capture) launch zero Playwright processes.
- [ ] Unit verification: `npm test` passes with zero skipped or broken tests after deletions.
- [ ] Live verification: run a full `stocked-recipe.json` creation end to end on `stage` and `triage`, plus a 2FA-session run on `canada` (`cboca.io`). Confirm every seeded entity and zero Playwright spawns in proxy logs (excluding first-time 2FA login on `canada`).
- [ ] Perf verification: metric is end-to-end wall-clock seconds and peak RSS memory across 3 consecutive runs of `stocked-recipe.json` compared against the `PR-0` trunk baseline, vetted with `benchmark-checklist`. Fail if median wall-clock time exceeds 60 seconds or peak RSS exceeds 300 MB.
