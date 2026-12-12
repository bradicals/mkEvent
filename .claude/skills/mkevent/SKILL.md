---
name: mkevent
description: Create, edit/patch, Zero-PII snapshot & clone, list, and archive/delete non-prod ClickBid test events via the mkEvent MCP server. Use when someone wants a fresh ClickBid test event, wants to clone an event's shape without copying real PII, wants to flip auction settings or add bidders/items to a non-prod event, or runs `/mkevent setup`.
---

# mkEvent (`/mkevent`)

Non-prod ClickBid test event creator, patcher, and Zero-PII cloner.

## Non-Negotiable Safety Rules

1. **Non-prod ONLY:** Production (`cbo.io` / `prod`) is hard-blocked at the MCP layer. Never attempt to create, edit, seed, archive, or delete events on Production.
2. **Never ask for tokens or passwords in chat:** Never tell the user to paste an Org API token or ClickBid admin password into the conversation. Always call `mkevent_open_setup` so secrets are saved straight from their local browser to `~/.config/mkevent/mcp-profiles.json`.
3. **Zero-PII cloning:** `mkevent_snapshot` extracts structural shape and presence metadata only (never real bidder PII, donor notes, or live card numbers). Cloned non-prod events are hydrated with synthetic Faker data + Stripe test cards.
4. **Confirm before destructive actions:** Always confirm with the user (naming the environment, event ID, and keyword) before calling `mkevent_delete_event` (`confirmDelete: true`).

## 1. Setup (`/mkevent setup` or missing profiles)

1. Call `mkevent_status` first to see which non-prod org profiles are already configured (secrets are always masked).
2. If the user ran `/mkevent setup`, needs to add/update an org, or is missing credentials for their requested environment:
   - Call `mkevent_open_setup()`.
   - Tell them the local setup page opened in their browser (also share the `setupUrl` link just in case their browser didn't focus automatically) and ask them to click **Save & Connect**, then reply `done`.
   - Once they reply `done`, call `mkevent_status` to confirm the saved non-prod profiles and show a brief masked status table (`env`, `organizationId`, `label`, `token ✓`, `admin ✓`).

## 2. Common Workflows

### List events in a non-prod org
- Call `mkevent_list_events({ env, organizationId?, search?, includeArchived?, limit? })`.
- Present a concise table with Event ID, Name, Keyword, Dates, and clickable Admin/Public URLs.

### Create a new non-prod event
- Call `mkevent_create` with the user's requested parameters:
  - Use `ticketPreset: "full"` (or `"basic"`) for fast ticket page setup without constructing raw `pages[]`.
  - Use `biddersCount` / `itemsCount` for quick bulk seeding, or `auctionSettings` for toggles/tax/FMV/fees/custom payment types.
  - Blueprint clones automatically seed hydrated post-create activity (bids, donations, ticket purchases) unless the user asks to skip activity (`includeActivity: false`). For fresh events, pass `postCreateActivity` whenever the user asks for bids, donations, or ticket sales.
- **Long-running creates/clones (`status: "running"`):** If `mkevent_create` (or `mkevent_patch`) returns `{ status: "running", jobId, ... }`, it is still running cleanly in the background (large bidder counts or Chrome CC ticket checkouts can take 1–3 minutes). **Poll `mkevent_job_status({ jobId })` until it finishes — NEVER call `mkevent_create` a second time.**
- **ClickBid stock defaults:** ClickBid automatically pre-seeds 8 stock items (`100`–`107`) and 1 demo bidder (`#90`) on every new event, so a clone showing `clonedItems + 8` items or `bidders + 1` is completely normal (zero data leaked from the source event).
- Report the returned **Triage Manifest** cleanly: Event ID, Name, Keyword, clickable Admin URL, Public URL, Ticket URL(s), `safeBidder`, seeded counts, applied activity counts, and any warnings.

### Clone an existing non-prod event (Zero-PII)
1. Call `mkevent_snapshot({ env, eventId })` to capture a strictly read-only Zero-PII `EventBlueprint` (returns a short `blueprintId`).
2. Summarize what was captured (bidders/cohorts, items, ticket pages, auction settings, tables, and `notCaptured` items like integrations).
3. Call `mkevent_create({ env: targetEnv, blueprintId, name?, slug?, includeActivity? })` using the short **`blueprintId`** handle (never copy-paste the raw `blueprint` JSON).
4. If it returns `status: "running"`, poll `mkevent_job_status({ jobId })` until complete, then return the clone's Admin URL, Public URL, Ticket URL(s), `safeBidder`, and applied activity counts.

### Edit / Patch an existing non-prod event
- If the user did not name a specific event ID/keyword, call `mkevent_list_events` first and ask which event to edit (never guess and mutate a random event).
- Call `mkevent_patch({ env, eventId, eventSlug, sections, basics?, auctionSettings?, bidders?, items?, ticketPages?, postCreateActivity? })` with only the requested sections enabled.
- Report sections applied, bidders/items added, and any warnings.

### Archive or Delete a non-prod event
- **Archive (reversible):** Call `mkevent_archive_event({ env, eventId, eventSlug })`.
- **Delete (permanent, zero-bid events only):** Ask for explicit confirmation naming the event first, then call `mkevent_delete_event({ env, eventId, eventSlug, confirmDelete: true })`.

## 3. Working alongside Going Twice (`/gt`)

If the `going-twice` plugin is also installed, `going-twice` can call these same `mkevent_*` tools directly during live verification and triage. Keep event lifecycle commands here focused on fast, clean event setup and hand back the Triage Manifest URLs and IDs.
