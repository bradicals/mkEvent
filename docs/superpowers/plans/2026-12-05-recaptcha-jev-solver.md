# reCAPTCHA Jev Solver Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When ClickBid's reCAPTCHA appears during a browser credit-card ticket checkout, mkEvent solves it with Jev instead of waiting for a person, and falls back to the existing human wait on any failure.

**Architecture:** Two pure helpers build the Jev request and turn its answers into tile numbers. One `fetch` wrapper calls Jev. One Playwright loop drives Google's checkbox and challenge iframes. `completeTicketCheckout` calls the loop before its existing `waitForURL`, and ignores the loop's outcome.

**Tech Stack:** Node 20 (Electron 31.7.7 as Node), CommonJS, Playwright, built-in `fetch`, `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-05-recaptcha-jev-solver-design.md`

## Global Constraints

- All new code goes in `browser-fallback.cjs`; tests in `browser-fallback.test.js`.
- No new dependency, no `package.json` change, no Electron upgrade.
- Endpoint `https://api.typesafe.ai/v1/systemone`; header `TypeSafe-Danger-Zone-Images: true`; model `jev-preview`.
- Key comes only from `process.env.TYPESAFE_API_KEY`.
- Pick threshold `0.5`; at most `5` rounds.
- The solver never throws into a purchase. Every failure ends in the existing 120 s wait.
- Concurrency, headed mode, and the HTTP path are not changed.
- stderr lines use the existing `[fallback] ` prefix.
- Do not commit; Brad commits when he asks for it.

## Review Focus

1. Jev answers 200 but a cell's answer is missing or has no numeric `noul`: that cell is not picked, nothing throws. (Task 1 test)
2. Tile count is neither 9 nor 16 (grid still loading, or an unknown layout): the solver stops rather than guessing. (Task 1 test: request builder returns `null`; Task 2 honours it)
3. The target word contains a backtick or quote: the request is still valid and the backtick cannot form a state reference. (Task 1 test)
4. The Jev request hangs: it is aborted after 15 s so the solver cannot block the purchase indefinitely. (Task 2 test)
5. Jev picks no tiles: the solver still presses Verify (correct for "none left" on replacing grids) instead of looping. (Task 2, live check)

---

### Task 1: Pure helpers

**Files:**
- Modify: `browser-fallback.cjs` (new section directly above `completeTicketCheckout`; add both names to `module.exports`)
- Test: `browser-fallback.test.js`

**Interfaces:**
- Produces: `buildRecaptchaGridRequest(target: string, tileCount: number, imageBase64: string): object | null`
- Produces: `pickRecaptchaTiles(answers: object, tileCount: number, threshold?: number): number[]` (1-based tile numbers, ascending; default threshold `0.5`)

- [ ] **Step 1: Write the failing tests**

```js
test('buildRecaptchaGridRequest builds one Noul per tile over a single grid image', () => {
  const req = fallback.buildRecaptchaGridRequest('buses', 9, 'QUJD');
  assert.equal(req.model, 'jev-preview');
  const ref = req.state.grid;
  assert.deepEqual(req.assets[ref], { type: 'image', format: 'jpg', data_base64: 'QUJD' });
  assert.deepEqual(Object.keys(req.questions), ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9']);
  assert.equal(req.questions.c5.type, 'noul');
  assert.match(req.questions.c5.instructions, /3x3 grid of 9 separate photos/);
  assert.match(req.questions.c5.instructions, /photo 5 \(row 2, column 2\) show buses, even partially\?/);
});

test('buildRecaptchaGridRequest describes 16 tiles as one photo cut into a 4x4 grid', () => {
  const req = fallback.buildRecaptchaGridRequest('a motorcycle', 16, 'QUJD');
  assert.equal(Object.keys(req.questions).length, 16);
  assert.match(req.questions.c16.instructions, /one photo cut into a 4x4 grid of 16 tiles/);
  assert.match(req.questions.c16.instructions, /tile 16 \(row 4, column 4\)/);
});

test('buildRecaptchaGridRequest refuses unknown layouts and neutralises backticks in the target', () => {
  assert.equal(fallback.buildRecaptchaGridRequest('cars', 12, 'QUJD'), null);
  assert.equal(fallback.buildRecaptchaGridRequest('cars', 0, 'QUJD'), null);
  assert.equal(fallback.buildRecaptchaGridRequest('', 9, 'QUJD'), null);
  const req = fallback.buildRecaptchaGridRequest('a `grid` "car"', 9, 'QUJD');
  assert.ok(!req.questions.c1.instructions.includes('`grid` "car"'));
  assert.equal((req.questions.c1.instructions.match(/`/g) || []).length, 2); // only the one `grid` reference
  JSON.parse(JSON.stringify(req));
});

test('pickRecaptchaTiles returns tiles at or above the threshold and ignores malformed answers', () => {
  const answers = { c1: { noul: 0.99 }, c2: { noul: 0.5 }, c3: { noul: 0.49 }, c4: {}, c5: null, c7: { noul: 'high' }, c9: { noul: 0.9 } };
  assert.deepEqual(fallback.pickRecaptchaTiles(answers, 9), [1, 2, 9]);
  assert.deepEqual(fallback.pickRecaptchaTiles(answers, 9, 0.95), [1]);
  assert.deepEqual(fallback.pickRecaptchaTiles(undefined, 9), []);
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test --test-name-pattern="Recaptcha" browser-fallback.test.js`
Expected: 4 failures, `fallback.buildRecaptchaGridRequest is not a function` / `pickRecaptchaTiles is not a function`.

- [ ] **Step 3: Implement both helpers**

Constants: `RECAPTCHA_JEV_MODEL = 'jev-preview'`, `RECAPTCHA_PICK_THRESHOLD = 0.5`. The asset reference is the fixed string `recaptcha-grid-image`. Instruction wording, exactly:

- 9 tiles: `` `grid` is a 3x3 grid of 9 separate photos, numbered 1 to 9 left to right, top to bottom. Does photo N (row R, column C) show TARGET, even partially? ``
- 16 tiles: `` `grid` is one photo cut into a 4x4 grid of 16 tiles, numbered 1 to 16 left to right, top to bottom. Does tile N (row R, column C) show any part of TARGET? ``

TARGET is the trimmed target with backticks removed.

- [ ] **Step 4: Run to verify they pass**

Run: `node --test --test-name-pattern="Recaptcha" browser-fallback.test.js`
Expected: 4 passing.

### Task 2: Jev call, solver loop, and wiring

**Files:**
- Modify: `browser-fallback.cjs` (same section; `completeTicketCheckout`; `module.exports`)
- Test: `browser-fallback.test.js`

**Interfaces:**
- Consumes: `buildRecaptchaGridRequest`, `pickRecaptchaTiles` from Task 1.
- Produces: `askJevForRecaptchaTiles(target, tileCount, imageBuffer, { apiKey, fetchImpl = fetch, timeoutMs = 15000 }): Promise<number[] | null>`. `null` means unknown layout; throws on non-200 or network/timeout, with the status and first 300 chars of the body in the message.
- Produces: `solveRecaptcha(page, { apiKey = process.env.TYPESAFE_API_KEY, fetchImpl = fetch, maxRounds = 5 } = {}): Promise<boolean>`. Never throws. `true` only when the checkbox is checked or `[name="g-recaptcha-response"]` has a value.

- [ ] **Step 1: Write the failing tests**

```js
test('askJevForRecaptchaTiles posts the grid to Jev and returns the picked tiles', async () => {
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url, init };
    return { ok: true, status: 200, json: async () => ({ answers: { c2: { noul: 0.99 }, c4: { noul: 0.1 } } }) };
  };
  const tiles = await fallback.askJevForRecaptchaTiles('buses', 9, Buffer.from('ABC'), { apiKey: 'k', fetchImpl });
  assert.deepEqual(tiles, [2]);
  assert.equal(seen.url, 'https://api.typesafe.ai/v1/systemone');
  assert.equal(seen.init.method, 'POST');
  assert.equal(seen.init.headers.Authorization, 'Bearer k');
  assert.equal(seen.init.headers['TypeSafe-Danger-Zone-Images'], 'true');
  assert.equal(JSON.parse(seen.init.body).assets['recaptcha-grid-image'].data_base64, 'QUJD');
  assert.ok(seen.init.signal instanceof AbortSignal);
});

test('askJevForRecaptchaTiles reports HTTP failures, aborts a hung request, and skips unknown layouts', async () => {
  const bad = async () => ({ ok: false, status: 400, text: async () => 'x'.repeat(900) });
  await assert.rejects(
    fallback.askJevForRecaptchaTiles('buses', 9, Buffer.from('A'), { apiKey: 'k', fetchImpl: bad }),
    (err) => /HTTP 400/.test(err.message) && err.message.length < 400,
  );
  const hung = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason));
  });
  await assert.rejects(fallback.askJevForRecaptchaTiles('buses', 9, Buffer.from('A'), { apiKey: 'k', fetchImpl: hung, timeoutMs: 20 }));
  let called = false;
  const never = async () => { called = true; };
  assert.equal(await fallback.askJevForRecaptchaTiles('buses', 12, Buffer.from('A'), { apiKey: 'k', fetchImpl: never }), null);
  assert.equal(called, false);
});

test('solveRecaptcha never throws and reports false when there is no key or no reCAPTCHA', async () => {
  const exploding = { waitForSelector: async () => { throw new Error('boom'); }, evaluate: async () => { throw new Error('boom'); } };
  assert.equal(await fallback.solveRecaptcha(exploding, { apiKey: '' }), false);
  assert.equal(await fallback.solveRecaptcha(exploding, { apiKey: 'k' }), false);
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test --test-name-pattern="Recaptcha|Jev" browser-fallback.test.js`
Expected: the 3 new tests fail with `is not a function`; Task 1's 4 still pass.

- [ ] **Step 3: Implement `askJevForRecaptchaTiles`**

Uses `AbortSignal.timeout(timeoutMs)`. Error message format: `Jev request failed (HTTP ${status}): ${body.slice(0, 300)}`.

- [ ] **Step 4: Implement `solveRecaptcha`**

Follow the spec's "Solver loop" steps 1 to 6 with these selectors:

| Purpose | Selector |
|---|---|
| Checkbox iframe | `iframe[src*="recaptcha/api2/anchor"], iframe[src*="recaptcha/enterprise/anchor"]` |
| Checkbox | `#recaptcha-anchor` (solved when `aria-checked="true"`) |
| Challenge iframe | `iframe[src*="recaptcha/api2/bframe"], iframe[src*="recaptcha/enterprise/bframe"]` |
| Target word | first of `.rc-imageselect-desc-wrapper strong`, `.rc-imageselect-desc-no-canonical strong`, `.rc-imageselect-desc strong` |
| Tiles | `.rc-imageselect-tile` (already selected: class `rc-imageselect-tileselected`) |
| Grid to screenshot | `.rc-imageselect-target` as `{ type: 'jpeg', quality: 80 }` |
| Tiles being replaced | any tile with class `rc-imageselect-dynamic-selected` |
| Verify | `#recaptcha-verify-button` |

Rules the spec leaves open, decided here:
- With no `apiKey`: write `[fallback] TYPESAFE_API_KEY is not set; leaving reCAPTCHA to a person.` and return `false` without touching the page.
- Wait up to 10 s for the checkbox iframe; if it never appears, return `false` quietly (no captcha this time).
- Wait up to 5 s for the challenge iframe after ticking; if none and not solved, return `false`.
- One "round" is one Jev call. After clicking tiles, wait 1.5 s; if any tile is being replaced, start the next round without pressing Verify; otherwise press Verify (also when Jev picked no tiles), wait 2 s, then check solved.
- `askJevForRecaptchaTiles` returning `null` (unknown layout) ends the solver.
- The whole body is inside one `try`; the `catch` writes `[fallback] reCAPTCHA solver stopped: ${err.message}` and returns `false`.
- On each round write `[fallback] reCAPTCHA round ${n}: target "${target}", ${tileCount} tiles, picking [${tiles}]`.

- [ ] **Step 5: Wire into `completeTicketCheckout`**

Inside the existing `if (interactiveRecaptcha) { … }` block, after the existing stderr line: call `solveRecaptcha(page)`; when it returns `true`, click `button.submit-payment` if it is visible (spec step 7; ignore a failure of that click). Leave the `waitForURL` line and its timeouts exactly as they are.

- [ ] **Step 6: Run the full suite**

Run: `npm test`
Expected: all tests pass, 7 more than before this plan.

- [ ] **Step 7: Live verification on dev2 (needs Brad)**

Seed credit-card ticket purchases against dev2 from mkEvent with `TYPESAFE_API_KEY` set, watch the headed window and the `[fallback] reCAPTCHA round` lines, and record in the spec's "Not yet known" section: whether Google accepted the answers, where the checkbox rendered, and whether the extra Submit click was needed.
