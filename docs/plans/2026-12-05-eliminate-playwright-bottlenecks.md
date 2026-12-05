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

- [ ] Depends on: `PR-1`.
- [ ] Files edited: `src/main/admin-http.cjs`, `src/main/admin-http.test.js`, `src/main/proxy-server.cjs`, `src/main/proxy-server.test.cjs`, `src/main/proxy-manager.cjs`, `event-model.js`, `event-model.test.js`, `creation-engine.js`, `creation-engine.test.js`.
- [ ] One change built: add `POST /fallback/post-create-activity-http` backed by `src/main/admin-http.cjs` to run bidder impersonation (per-bidder cookie jar), auction bids (concurrent across distinct items, sequential per item), donation activity (concurrent), butler checkouts (HTTP HTML scrape plus AJAX POST), and non-donation ticket purchases (with per-org cached Stripe publishable key). Route `creation-engine.js` to try HTTP first and fall back to `BrowserPostCreateActivityAdapter` only for unsupported slices or errors.
- [ ] Result you see: bids, donations, butler checkouts, and non-donation ticket purchases run in-process with zero Chromium spawns.
- [ ] Unit verification: `npm test` passes with fake-`fetch` unit tests for bidder impersonation cookie jars, per-item bid serialization with cross-item parallelism, butler checkout HTML parsing, Stripe publishable key caching, and fallback routing on HTTP error.
- [ ] Live verification: run a stocked recipe with `donationPurchaseCount: 0` plus auction bids, donations, and butler checkouts on `triage` or `stage`. Confirm proxy log shows zero `browser_fallback_exit` records for `post-create-activity` and all bids, donations, ticket orders, and butler checkouts appear in ClickBid admin.
- [ ] Perf verification: metric is Phase 5 wall-clock seconds on a stocked recipe with `donationPurchaseCount: 0`. Probe is the `PR-0` timer. Fail if Phase 5 stays above 30 seconds or shows less than a 5x speedup over the `PR-0` baseline for those steps.

---

## PR-3 Donation-bearing Direct Stripe ticket purchases over HTTP

- [ ] Depends on: `PR-0`, `PR-2`.
- [ ] Files edited: `src/main/admin-http.cjs`, `src/main/admin-http.test.js`, `browser-fallback.cjs`, `browser-fallback.test.js`.
- [ ] One change built: apply the donation payload format captured in `PR-0` to Direct Stripe ticket purchase requests in `src/main/admin-http.cjs` (and `performDirectStripeTicketPurchase` in `browser-fallback.cjs`) so credit-card purchases with donations run over HTTP instead of launching browser checkout tabs.
- [ ] Result you see: `stocked-recipe.json` with `donationPurchaseCount: 8` completes all 18 ticket purchases with zero Chromium checkout contexts.
- [ ] Unit verification: `npm test` passes with tests asserting the exact donation fields and updated `total` in `/validate`, `/create-payment`, and store POST bodies.
- [ ] Live verification: run `stocked-recipe.json` (`donationPurchaseCount: 8`, `donationAmount: 50`) on `triage` or `stage`. Confirm ClickBid admin shows 8 credit-card ticket orders each carrying a $50 donation, with zero `browser-ui` fallback entries in the run log.
- [ ] Perf verification: metric is Phase 5 wall-clock seconds on unmodified `stocked-recipe.json`. Probe is the `PR-0` timer. Fail if Phase 5 exceeds 35 seconds.

---

## PR-4 Pure HTTP auction settings and ticket page creation

- [ ] Depends on: `PR-0`, `PR-1`.
- [ ] Files edited: `src/main/admin-http.cjs`, `src/main/admin-http.test.js`, `src/main/proxy-server.cjs`, `src/main/proxy-server.test.cjs`, `src/main/proxy-manager.cjs`, `creation-engine.js`, `creation-engine.test.js`.
- [ ] One change built: implement `httpApplyAuctionSettings` and `httpApplyTicketPages` in `src/main/admin-http.cjs` using the exact endpoints captured in `PR-0`, parallelize independent settings and multi-page ticket clones (`pageCount > 1`) with bounded concurrency, and remove the `auctionSettings.enabled || ticketPages.enabled` bypass in `tryHttpCreate` (`creation-engine.js:366`).
- [ ] Result you see: Phase 1 (event creation, auction settings, and 1 to 30 ticket pages) runs completely over HTTP without launching Playwright.
- [ ] Unit verification: `npm test` passes with fake-`fetch` tests for every auction setting field, custom payment types, Stripe onboarding assignment, ticket page creation and rename, individual/sponsor/underwriting records, custom questions, selections, and `tryHttpCreate` invocation when settings and ticket pages are enabled.
- [ ] Live verification: create two events on `triage` or `stage`: one full `stocked-recipe.json` event and one multi-page event with `pageCount: 5`. Confirm every auction setting toggle, custom payment type, ticket record, custom question, and selection matches the recipe in ClickBid admin with zero Playwright launches.
- [ ] Perf verification: metric is Phase 1 wall-clock seconds on `stocked-recipe.json` and total end-to-end run time. Probe is the `PR-0` timer. Fail if total end-to-end stocked run exceeds 60 seconds or if a 5-page event exceeds 90 seconds.

---

## PR-5 Delete retired browser paths and verify final numbers

- [ ] Depends on: `PR-2`, `PR-3`, `PR-4`.
- [ ] Files edited: `browser-fallback.cjs`, `browser-fallback.test.js`, `creation-engine.js`, `src/main/proxy-manager.cjs`, `README.md`.
- [ ] One change built: delete retired browser automation helpers that are fully superseded and proven live, keep only a thin 2FA-login or emergency fallback if still required for `cboca.io`, and update `README.md` to document the HTTP-first architecture. Requires operator sign-off before removing the fallback safety net.
- [ ] Result you see: `browser-fallback.cjs` shrinks substantially, maintenance surface drops, and normal runs on `stage`, `triage`, `dev*`, and `canada` (after initial 2FA cookie capture) launch zero Playwright processes.
- [ ] Unit verification: `npm test` passes with zero skipped or broken tests after deletions.
- [ ] Live verification: run a full `stocked-recipe.json` creation end to end on `stage` and `triage`, plus a 2FA-session run on `canada` (`cboca.io`). Confirm every seeded entity and zero Playwright spawns in proxy logs (excluding first-time 2FA login on `canada`).
- [ ] Perf verification: metric is end-to-end wall-clock seconds and peak RSS memory across 3 consecutive runs of `stocked-recipe.json` compared against the `PR-0` trunk baseline, vetted with `benchmark-checklist`. Fail if median wall-clock time exceeds 60 seconds or peak RSS exceeds 300 MB.
