# Event Patching, Zero-PII Snapshotting & AI Triage (`mkEvent` + `going-twice`) — Design

Date: 2026-12-09  
Status: draft — open questions resolved 2026-12-09  
Related repo: `going-twice` (`bradicals/going-twice`, local plugin + MCP verification skill)

---

## Why

`mkEvent` now creates and seeds ClickBid test events quickly over direct HTTP (`src/main/admin-http.cjs`) with a Playwright fallback (`browser-fallback.cjs`). Today it only supports creating brand-new events from hand-built recipes.

Three natural next capabilities turn `mkEvent` from a one-way event generator into a complete QA troubleshooting and AI triage harness:

1. **Edit / patch existing non-prod events** — tweak settings or seed additional bidders, items, ticket pages, and activity onto an existing org event instead of recreating from scratch.
2. **Shape-only, zero-PII event snapshotting & cloning** — inspect an existing event's configuration and data *shape* (never copying real personal data or card details), emit an allowlisted `EventBlueprint`, and hydrate a clean synthetic replica in a non-prod test environment using `@faker-js/faker` and Stripe test cards.
3. **AI triage loop with `going-twice`** — hand a cloned test event + incoming bug report to `going-twice` so it can drive Playwright quickly, capture failing AJAX/console telemetry, cross-check the ClickBid codebase (local clone first, `ClickBid Code MCP` fallback) and `support.cbo.io`, toggle suspected settings to isolate the root cause, and return a verified report — eventually wrapped in a zero-CLI Electron Triage UI for QA teammates.

---

## Goals

- Allow QA to select and patch/top-up existing **non-production** events from `mkEvent`.
- Capture an existing event's settings and bidder/item/ticket **state & shape** into a strict, allowlist-only `EventBlueprint` JSON with **zero PII and zero real payment data**.
- Hydrate any `EventBlueprint` into a repeatable non-prod test event using `@faker-js/faker` and Stripe test cards.
- Decouple `mkEvent`'s core engine from Electron so it runs identically from both the desktop UI and a headless stdio MCP server (`mkevent-mcp`).
- Enable fast, low-turn Playwright triage in `going-twice` via a persistent browser session, batched `run_code` execution, and automatic console/network error capture.
- Provide a friendly, zero-terminal onboarding and re-login experience in Electron for QA teammates using their company ClickBid Claude account.

## Non-goals

- **No event creation, test cards, or writes on Production.** Production writes remain hard-blocked by `TRUSTED_CLICKBID_HOSTS` (`src/main/proxy-server.cjs`).
- **No full two-way CRUD sync** when editing existing events (deleting/renaming/merging items, tickets, or questions that already have live bids or purchases).
- **No Integrations cloning yet** (explicitly deferred as a later "final boss" feature).
- **No reading or reusing Claude Code's stored OAuth tokens directly** to call Anthropic APIs. All Claude execution goes through the official `claude` binary via ACP.

## Anti-goals

- An AI agent must **never** receive raw HTTP/HTML payloads from a source event during snapshotting, and raw snapshot responses must **never** be written to `mkEvent-proxy.log` or debug reports.
- Do **not** force QA teammates to install Node.js, run `npm`/`npx`, or interact with a terminal to use AI triage.
- Do **not** couple the `mkEvent` and `going-twice` repos together; they meet only at the `EventBlueprint` schema and MCP tool contract.
- Do **not** build the custom Electron chat UI before the headless MCP + `going-twice` triage loop is proven on real tickets.

---

## Architecture & Stack Decision

### Keep Electron as a thin shell over a headless Node core

`mkEvent`'s core (`event-model.js`, `creation-engine.js`, `src/main/admin-http.cjs`, `browser-fallback.cjs`) is already pure Node.js, and the UI (`src/renderer/`) is plain Vite + React.

| Option | Verdict | Why |
|---|---|---|
| **Headless Node core + existing Electron/Vite shell** | **Picked** | Reuses working `.exe`/`.dmg` packaging, bundled Playwright Chromium, `@faker-js/faker`, and OS keychain (`safeStorage`). Electron's main process natively spawns Node MCP servers, ACP CLIs, and Playwright without a bridge — and hides the CLI completely from QA. |
| Tauri (Rust + Vite/React) | Rejected | Still requires shipping a Node sidecar + Playwright Chromium (~150 MB) for `admin-http.cjs`, Playwright, MCP, and ACP, while adding Rust IPC maintenance. |
| Localhost web app only | Rejected for QA primary | Great for dev iteration (`npm run dev`), but forces QA teammates to install Node and launch terminal commands. |

### System boundary

```
┌─────────────────────────────────────────────────────────────────────────┐
│                         Frontends / Consumers                           │
│   1. Electron Desktop App (Vite/React: Create, Patch, Snapshot, Triage) │
│   2. Claude Code / Codex / Antigravity + going-twice (via stdio MCP)    │
└───────────────────┬─────────────────────────────────┬───────────────────┘
                    │ Electron IPC / Local Proxy      │ stdio JSON-RPC (MCP)
                    ▼                                 ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                   Headless mkEvent Core (pure Node.js)                  │
│  event-model.js · creation-engine.js · admin-http.cjs                   │
│  + patch-engine.cjs · snapshot-engine.cjs · blueprint-hydrator.js       │
└───────────────────┬─────────────────────────────────┬───────────────────┘
                    │ Writes: NON-PROD ONLY           │ Reads: Allowlist-only
                    ▼                                 ▼
         ClickBid Non-Prod Envs             Deterministic Zero-PII
     (stage, triage, dev–dev4, canada)       EventBlueprint JSON (v1)
```

---

## Security & Zero-PII Boundary

Snapshotting enforces privacy **structurally at extraction time** rather than by best-effort post-hoc redaction:

1. **Deterministic extractor only:** `snapshot-engine.cjs` runs as plain local code inside `mkEvent`. No LLM inspects raw source API responses or admin HTML.
2. **Allowlist projection:** Every field emitted into `EventBlueprint` must be explicitly allowlisted in the schema. Unrecognized fields are dropped on the floor.
3. **Zero raw response logging:** Snapshot HTTP responses are parsed in memory and discarded — never written to `mkEvent-proxy.log`, debug reports, or disk caches.
4. **Presence & shape metadata (no real strings):**
   - **Event identity:** Event name, slug, and contact name/email/phone are never copied. Only structural flags (e.g., `hasContactPhone: true`, `timezone`, relative `startOffsetDays` / `durationDays`) are kept.
   - **Bidders:** Zero names, emails, phones, addresses, notes, company names, or card info. Reduced to anonymized state cohorts (`count`, `hasEmail`, `hasPhone`, `phoneRegion`, `hasAddress`, `hasCardOnFile`, `isCheckedIn`, `optedOutAdminFee`).
   - **Items:** Zero titles, descriptions, donor names, notes, or image URLs (descriptions frequently contain real donor emails/addresses). Reduced to item type (`silent` / `live` / `donation` / `quantity`), numeric pricing/increment/quantity tiers, status/tax/shipping flags, and safe shape traits (`hasDescription`, `descriptionShape: { lengthBucket, hasHtml, hasSpecialChars }`, `hasImage`, `hasDonor`, `hasBids`).
   - **Ticket pages & custom questions:** Keep pricing, seat counts, availability, payment toggles, `Show On` targets, and custom question `type`/`required`/`active`/`placement`. Synthesize names/labels via Faker.
   - **Cards & transactions:** Never inspect or retain real card numbers, last4, Stripe customer IDs, or payment intents. Only capture `hasCardOnFile: true` or purchase counts by payment method type (`card` | `cash` | `check` | `custom`), which always hydrate with Stripe test cards on the non-prod target.
5. **Hard write allowlist:** `TRUSTED_CLICKBID_HOSTS` in `src/main/proxy-server.cjs` continues to reject any write to `cbo.io` (Production).
6. **Password rule preserved:** Follow `going-twice`'s `browser.md` rule — never expose admin passwords or login-page snapshots to the agent.

---

## Phased Plan

### Phase 0 — ClickBid Event Feature Coverage Audit (Code + KB Sweep) — **Complete**

**Goal:** Build an accurate inventory of every ClickBid event configuration area — what `mkEvent` already models vs. what is still unmapped — before locking down `EventBlueprint` v1.

- **Completed 2026-12-09** via read-only sweep of `mkEvent` v1.2.0, `clickbid4` (`master@5391aef33`), `going-twice` feature docs (36), and `support.cbo.io` KB sitemap (186 slugs).
- **Output:** Checked-in **Event Coverage Matrix** at [2026-12-09-clickbid-event-coverage-matrix.md](./2026-12-09-clickbid-event-coverage-matrix.md) (`Mapped` · `Partial` · `Planned (Blueprint)` · `Low / Optional` · `Deferred` — with **Integrations** explicitly deferred, `GET /admin/livestream_settings.php` flagged as side-effecting and excluded from read-only snapshotting, and newly discovered API v4 read/write endpoints documented).

### Phase 1 — Event Patch / Top-Up in `mkEvent` (Non-Prod Only)

**Goal:** Select an existing event in a non-prod org and apply targeted settings patches and additive seeding.

#### Scope
- **Org Event Picker:**
  - Add a proxy/API route wrapping `GET /organizations/{org}/events` (with pagination/search/status filter) so users can browse active events in the selected non-prod org.
  - Display event name, slug, ID, dates, and quick links (Admin / Public).
- **Patch Engine (`src/main/patch-engine.cjs` + proxy route `/fallback/patch-event-http`):**
  - Accepts `{ baseUrl, organizationId, eventId, eventSlug, patch }` where `patch` contains only the sections the user opted into:
    - `eventSetup` → `httpApplyEventSetup`
    - `auctionSettings` → `httpApplyAuctionSettings` (already diffs against scraped form state and skips unchanged fields)
    - `addBidders` → additive bulk POST via API v4 (`creation-engine.js`)
    - `addItems` → additive bulk POST via API v4 (auto-offsetting `item_number` above existing max to avoid collisions) + `httpApplyPostItemConfig`
    - `addTicketPages` → `httpApplyTicketPages`
    - `postCreateActivity` → `httpApplyPostCreateActivity`
  - Returns a structured diff summary (`applied`, `skipped`, `warnings`) matching existing creation logs.
- **UI (`src/renderer/`):**
  - Mode toggle or tab: **Create Event** vs. **Edit / Patch Event**.
  - In Patch mode, only checked/modified sections are sent; untouched sections are explicitly skipped.

#### Verification
- Unit tests (`patch-engine.test.js`) verifying section opt-in, item-number offsetting, and rejection of disallowed/prod hosts.
- Live test on `dev2`/`stage`: pick an existing test event, flip 2 auction settings, add 5 bidders + 3 items, confirm prior items/settings remain intact.

---

### Phase 2 — Shape-Only `EventBlueprint` Snapshotter + Faker Hydrator

**Goal:** Snapshot an existing event's configuration and data shape with zero PII, save/share it as JSON, and clone it into a fresh synthetic test event.

#### `EventBlueprint` Schema (v1)

```json
{
  "schemaVersion": 1,
  "capturedAt": "2026-12-09T20:00:00Z",
  "source": {
    "environment": "stage",
    "readOnly": true
  },
  "coverage": {
    "captured": ["eventBasics", "auctionSettings", "bidders", "items", "ticketPages"],
    "notCaptured": ["customCss", "pageLevelCustomQuestions", "historicalTransactions"]
  },
  "eventShape": {
    "timezone": "America/New_York",
    "startOffsetDays": 0,
    "durationDays": 3,
    "hasContactPhone": true
  },
  "auctionSettings": {
    "maxBidding": true,
    "allowBidderRegistration": true,
    "enableTextToRegister": false,
    "requireAddress": false,
    "requireCreditCard": true,
    "allowAdminFeeOptOut": true,
    "adminFeePercent": "3.5",
    "enableCrypto": false,
    "enableLink": true,
    "customPaymentTypeCount": 1
  },
  "bidderCohorts": [
    {
      "count": 12,
      "hasEmail": true,
      "hasPhone": true,
      "phoneRegion": "US",
      "hasAddress": false,
      "hasCardOnFile": true,
      "isCheckedIn": true,
      "optedOutAdminFee": false
    },
    {
      "count": 4,
      "hasEmail": false,
      "hasPhone": true,
      "phoneRegion": "CA",
      "hasAddress": true,
      "hasCardOnFile": false,
      "isCheckedIn": false,
      "optedOutAdminFee": false
    }
  ],
  "itemShapes": [
    {
      "type": "silent",
      "count": 10,
      "priceMin": 50,
      "priceMax": 500,
      "increment": 25,
      "hasBuyNow": true,
      "hasDescription": true,
      "descriptionShape": { "lengthBucket": "medium", "hasHtml": false, "hasSpecialChars": true },
      "hasImage": true,
      "hasDonor": true,
      "hasBids": true
    }
  ],
  "ticketPages": [
    {
      "paymentToggles": { "allowCheck": true, "allowCash": false },
      "tickets": [{ "price": 100, "seats": 1, "availability": 50, "questionShapes": [{ "type": "text", "required": true, "active": true, "placement": "guest" }] }],
      "sponsors": [{ "price": 1000, "seats": 8, "availability": 10, "questionShapes": [] }],
      "underwriting": [{ "price": 250, "availability": 20, "questionShapes": [] }],
      "selections": [{ "showOn": "tickets", "hasDescription": true }]
    }
  ],
  "activityShape": {
    "ticketPurchases": { "card": 3, "cash": 1, "check": 0, "custom": 1 },
    "hasAuctionBids": true,
    "hasDonations": true,
    "hasButlerCheckouts": true
  }
}
```

#### Modules
- **`src/main/snapshot-engine.cjs` (read-only by design up front):**
  - Built from day one on a dedicated **strictly GET-only / read-only** interface (tested on non-prod environments first, while keeping the architecture cleanly separated from any write path).
  - Uses API v4 (`GET` event, bidders, items) + `admin-http.cjs` HTML scrapers (`scrapeFormValues`, `scrapeCustomPaymentTypeRows`, `scrapePublicTicketFormSnapshot`, plus new read helpers for ticket page configs and newly audited areas from Phase 0).
  - Projects raw data strictly onto `EventBlueprint` v1, populates `coverage.captured` / `coverage.notCaptured`, and runs an explicit **zero-PII assertion pass** (rejects unexpected string fields or email/phone/card-like patterns before returning).
- **`blueprint-hydrator.js` (shared root module, shimmed in `src/shared/`):**
  - Deterministically hydrates an `EventBlueprint` (with an optional Faker seed for reproducibility) into a standard `mkEvent` recipe ready for `creation-engine.js`.
  - Event naming stays flexible: user can supply any name/slug (or optional prefix/suffix), with normal random name generation as the default.
  - Uses `@faker-js/faker` (`^8.4.1`, already installed and unpacked) to generate synthetic names, SendGrid sink emails, region-matched fake phones/addresses, descriptions matching `descriptionShape`, and maps `hasCardOnFile` / card purchases to Stripe test cards.
- **UI:**
  - "Snapshot Event" action on any org event → previews the sanitized JSON + `coverage` manifest → "Load into Creator" or "Export Blueprint JSON".

#### Verification
- Strict unit tests (`snapshot-engine.test.js`, `blueprint-hydrator.test.js`) feeding fixture payloads laced with realistic sentinel PII (names, emails, phones, addresses, donor notes, card numbers) and asserting **zero sentinel substrings** appear anywhere in the serialized `EventBlueprint`.
- Non-prod round-trip test on `stage`/`dev2`: `create → snapshot → hydrate → clone` and compare settings + counts.

---

### Phase 3 — Headless `mkevent-mcp` + Fast Triage Loop in `going-twice`

**Goal:** Prove the full automated repro & root-cause loop from existing CLIs (Claude Code / Codex / Antigravity) before building any custom Electron chat UI.

#### 1. Headless `mkevent-mcp` (`src/mcp/mkevent-mcp.cjs`)
Zero-Electron stdio MCP server wrapping the same Node engine and reading saved non-prod credentials from a local config/keychain helper.

| Tool | Purpose | Key Output |
|---|---|---|
| `mkevent_list_events` | List events in a non-prod org | `[{ id, slug, name, startDate, endDate }]` |
| `mkevent_snapshot` | Deterministic shape-only snapshot of an event | `EventBlueprint` JSON + `coverage` |
| `mkevent_create` | Create & seed a non-prod event from a recipe or `EventBlueprint` | **Triage Manifest** (`eventId`, `slug`, `adminUrl`, `publicUrl`, `safeBidder`, `cardBidder`, sample items, ticket page URLs, applied settings) |
| `mkevent_patch` | Apply settings toggles or additive seeding to an existing non-prod event | `{ applied, skipped, warnings }` (used for A/B root-cause isolation) |

#### 2. Fast Browser Piloting & Telemetry
To avoid slow, token-heavy click-by-click snapshots on dense ClickBid pages:
- **Persistent live Playwright session** (never re-running a `.spec.js` from step 1 on failure; only export a `.spec.js` *after* repro if desired).
- **Batched `browser_run_code` execution** for known routes documented in `going-twice/features/*.md` — navigate, interact, wait on exact AJAX responses, and return compact JSON (1 LLM turn instead of 10). Drop to single-step inspection only on the failing screen.
- **Passive Telemetry Sidecar:** Attach `page.on('console')`, `page.on('pageerror')`, and `page.on('response')` (capturing 4xx/5xx responses and ClickBid AJAX JSON errors like `success: false` / non-`001` `resultCode`) into a bounded ring buffer. Every browser tool call automatically includes:
  ```json
  {
    "url": "...",
    "alerts": ["..."],
    "failedRequests": [{ "method": "POST", "path": "/ajax/v3/...", "status": 500, "snippet": "..." }],
    "consoleErrors": ["..."]
  }
  ```

#### 3. `going-twice` Integration
- **`roles.json`:** Add `allowMkEvent: true` for `qa` and `dev` roles (non-prod environments only), `allowMkEvent: false` for `am`.
- **`.mcp.json`:** Register `mkevent` as an optional local MCP server alongside `going-twice-local` and `playwright`.
- **`runbook.md` Triage Flow:**
  1. Receive `(issue description + EventBlueprint or non-prod event)` — Turn 1 receives the compact **Triage Packet** (issue + `mkEvent` Triage Manifest + `going-twice` feature index hit).
  2. Spin up or target the cloned non-prod event via `mkevent_create` / `mkevent_patch` (also upgrades normal `/gt` Step 4 verification to use disposable events instead of mutating shared test events).
  3. Drive the repro path in Playwright (batched `run_code` + automatic console/AJAX telemetry).
  4. When a failing endpoint or unexpected behavior surfaces, trace the exact ClickBid PHP/JS file using `going-twice`'s existing code hierarchy:
     - Resolve the environment's branch/SHA via **`ClickBid Code MCP`** (`list_commits` / `list_pull_requests`).
     - **If local clone is configured** (`my-clone.local.md`) and commit is available → read via `local_code_read`.
     - **Otherwise** (QA teammates with no local git checkout, or commit unavailable) → read directly via **`ClickBid Code MCP`** (`get_file_contents` at `ref`, `search_code`, `pull_request_read`).
     - Cross-check `support.cbo.io` via `kb_search`.
  5. Optionally call `mkevent_patch` to flip suspected settings on the cloned event and confirm the exact triggering condition.
  6. Output a plain-English Triage Report (repro verdict, triggering settings, evidence screenshots, failing endpoint + code root cause, KB alignment).

#### Verification
- Run 5–10 real past ClickBid tickets end-to-end from Claude Code using `going-twice` + `mkevent-mcp`; measure turn count, wall-clock time, and repro accuracy before starting Phase 4.

---

### Phase 4 — Zero-CLI Electron Triage Workspace (ACP + Live Browser)

**Goal:** Wrap the proven Phase 3 loop inside `mkEvent`'s Electron app so QA teammates never touch a terminal.

#### 1. Zero-Scary-CLI Onboarding & Re-Login
Extend `mkEvent`'s existing onboarding wizard (`src/renderer/wizard.js`) and Settings drawer with a **3-check Readiness Panel**:

1. **ClickBid Non-Prod Access** *(existing org token + admin creds)*.
2. **Company Claude Account:**
   - Startup check detects whether the `claude` CLI is installed (`PATH`, `~/.local/bin`, `%LOCALAPPDATA%`).
   - If missing, a single **"Install AI Engine"** button runs Anthropic's standalone native installer (`irm https://claude.ai/install.ps1 | iex` on Windows; `curl -fsSL https://claude.ai/install.sh | bash` on macOS) with a clean progress bar — no Node.js required.
   - Bundle `@agentclientprotocol/claude-agent-acp` inside `mkEvent` (`asarUnpack`). **Runtime note:** `@agentclientprotocol/claude-agent-acp` declares `engines.node >= 22`, while `mkEvent` currently ships Electron 31.7.7 (Node 20.18). Ahead of Phase 4, either bump Electron to **35+ (Node 22+)** or ship a standalone compiled ACP binary. Phases 0–3 are unaffected.
   - Auth status checked silently via `claude auth status` (JSON + exit code `0`/`1`).
   - **"Sign in with Claude"** button launches the browser OAuth flow for the user's company ClickBid Claude account, polls `claude auth status` until exit `0`, and updates the status pill to `Connected ✓`.
   - **Mid-session expiry:** If the ACP adapter returns an auth error (`AUTH_REQUIRED` / exited), the UI catches it, displays a 1-click **"Session expired — Sign in again"** banner, completes browser OAuth, restarts the ACP session, and lets the user retry the last prompt.
3. **ClickBid Code Access:**
   - Connects to `ClickBid Code MCP` (`https://clickbid-mcp.onrender.com/mcp`) via GitHub OAuth sign-in, with an optional folder picker for devs who want local `clickbid4` clone acceleration.

#### 2. Split-Pane Triage Workspace
- **Left pane (Agent Stream via ACP):**
  - Clean chat/triage input (paste ticket/issue + pick Blueprint or existing non-prod event).
  - Streaming assistant output + collapsible structured tool cards (`mkEvent`, `Playwright`, `ClickBid Code`, `KB`).
  - **Pause / Take Over** and **Retry** controls.
  - Because the client speaks standard ACP over stdio, swapping or adding Codex / Antigravity later requires only a provider entry, not a UI rewrite.
- **Right pane (Live Browser + Telemetry):**
  - Uses `mkEvent`'s already-bundled Playwright Chromium (avoiding fragile Electron `<webview>` automation) — either docked side-by-side or CDP-screencast (`Page.startScreencast`) with a 1-click **Pop out / Take control** button for 2FA and manual inspection.
  - Live **Console & Failed Requests** drawer showing the exact telemetry being streamed to the agent.

---

## Error Handling & Operational Guardrails

| Situation | Behavior |
|---|---|
| Target host is Production (`cbo.io`) on create/patch | Hard-rejected in proxy and engine before any HTTP call. |
| Snapshot sentinel/PII validator flags unexpected text | Abort snapshot export with diagnostic field path (never log the raw value). |
| Active-event cap hit during automated triage | Surface clear error + suggest archiving disposable `triage-*` events (add optional cleanup helper later). |
| `claude` binary missing or OAuth expired | Surface friendly Install / Reconnect CTA in Readiness Panel; never expose raw stack traces. |
| Local `clickbid4` clone missing or commit not fetched | Automatically fall back to `ClickBid Code MCP` and note source in report header. |
| Browser 2FA or unexpected modal during triage | Pause agent, hand focus to visible Chromium window, resume automatically once URL leaves login/2FA. |

---

## Resolved Decisions (2026-12-09)

1. **Event naming & cleanup:** No forced `triage-` prefix/suffix on cloned events; users can name cloned events freely (with optional prefix/suffix). Optional archive/cleanup helper can be added later if the active-event cap becomes a bottleneck.
2. **Read-only snapshotter up front:** Design `snapshot-engine.cjs` on a strictly read-only (GET-only) interface from day one, tested against non-prod environments first.
3. **Feature coverage audit before locking Blueprint v1:** Run Phase 0 (code sweep for exact schema/endpoints + KB sweep for feature grouping & priority) to produce an explicit **Mapped vs. Unmapped** Event Coverage Matrix. Defer **Integrations** as a later final-boss milestone.
4. **Node/Electron runtime for Phase 4 (checked):** `@agentclientprotocol/claude-agent-acp` requires `node >= 22`, whereas `mkEvent` currently runs Electron 31.7.7 (Node 20.18). Phases 0–3 work on the current runtime as-is; Phase 4 will plan an Electron bump to 35+ (Node 22+) or a standalone ACP binary.
