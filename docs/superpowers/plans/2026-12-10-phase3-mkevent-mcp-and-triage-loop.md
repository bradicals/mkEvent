# Phase 3 Implementation Plan: Headless `mkevent-mcp` & `going-twice` Triage Loop

Date: 2026-12-10  
Parent spec: [2026-12-09-event-patch-snapshot-and-ai-triage-design.md](../specs/2026-12-09-event-patch-snapshot-and-ai-triage-design.md)  
Branch: `feat/event-patch-and-snapshot`

## Goals

1. Expose `mkEvent`'s non-prod event engine as a zero-Electron, zero-new-dependency stdio MCP server (`src/mcp/mkevent-mcp.cjs`) usable from Claude Code, Antigravity, Codex, and future Phase 4 Electron ACP sessions.
2. Return compact **Triage Manifests** from `mkevent_create` (event URLs, `safeBidder`, sample bidders/items, ticket URLs, applied settings) so AI triage starts Turn 1 with full context.
3. Provide a passive ClickBid-aware Playwright telemetry sidecar (`src/mcp/telemetry-sidecar.cjs`) + batched `browser_run_code` workflow for fast, token-efficient repros.
4. Wire `allowMkEvent`, optional `mkevent` MCP registration, and the Triage workflow into `going-twice` (`roles.json`, `.mcp.json`, `browser.md`, `runbook.md`, `setup.md`), preserving strict non-prod isolation (`cbo.io` hard-blocked) and `local_code_read` → `ClickBid Code MCP` code-source hierarchy.

## Files

### `mkEvent`
- `src/mcp/mcp-config.cjs` + `src/mcp/mcp-config.test.js`: Non-prod credential profile loader (`~/.config/mkevent/mcp-profiles.json` + `MKEVENT_*` env vars), hard-blocking `prod`/`cbo.io`, masked `status` summary.
- `src/mcp/telemetry-sidecar.cjs` + `src/mcp/telemetry-sidecar.test.js`: Ring-buffer Playwright `console` / `pageerror` / 4xx-5xx + ClickBid HTTP-200 JSON error collector with redaction, plus inline `browser_run_code` snippet generator.
- `src/mcp/mkevent-mcp.cjs` + `src/mcp/mkevent-mcp.test.js`: Stdio JSON-RPC 2.0 MCP server (`mkevent_status`, `mkevent_list_events`, `mkevent_snapshot`, `mkevent_create`, `mkevent_patch`), ephemeral port-0 loopback `proxy-server.cjs` for 100% engine parity without port-9999 conflicts, plus `--self-test` mode.
- `package.json`: Add `"mcp"` script and include `src/mcp/**/*` (excluding `*.test.*`) in `build.files`.

### `going-twice` (`C:\Users\Bradley\Desktop\Misc. Projects\going-twice`)
- `.claude/skills/gt/roles.json`: Add `allowMkEvent: true` (`qa`, `dev`) and `allowMkEvent: false` (`am`).
- `.claude/skills/gt/scripts/docs-sync.mjs`: Add `allowMkEvent: true` to `FALLBACK_ROLES.roles.qa`.
- `.claude/skills/gt/browser.md`: Add **Passive Telemetry Sidecar** (`browser_run_code` install/drain), **Batched Piloting**, and disposable non-prod event creation via `mkevent_create` when `policy.allowMkEvent` is true.
- `.claude/skills/gt/runbook.md`: Add **Triage Mode** (repro from issue + `EventBlueprint` or non-prod event, local clone → `ClickBid Code MCP` + `kb_search`, optional `mkevent_patch` A/B confirmation, plain-English Triage Report).
- `.claude/skills/gt/setup.md`: Document optional `mkevent` MCP setup for QA/Dev.
- `.mcp.json`: Keep existing servers intact and document/register `mkevent` cleanly.

## Verification
- `npm test` in `mkEvent` (all existing 279 tests + new MCP config, telemetry sidecar, and stdio JSON-RPC integration tests).
- `node src/mcp/mkevent-mcp.cjs --self-test`.
- `npm run build` in `mkEvent`.
- `node local-tools-mcp.mjs --self-test` and `node docs-sync.mjs --self-test` in `going-twice`.
