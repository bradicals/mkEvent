# Automatic reCAPTCHA solving for credit-card ticket checkouts — Design

Date: 2026-12-05
Branch: not yet created
Status: approved by Brad 2026-12-05; implemented and run against cbodev2 the same day. The
live runs changed the approach: see "After the live runs" below, which overrides the sections
above it where they disagree.

## Why

ClickBid's `recaptcha:create_payment` guard (Stripe guard, 7922 / #2403) blocks mkEvent's
credit-card ticket purchases in the test environments. Today mkEvent detects the block over
HTTP (`isRecaptchaChallenge`, `src/main/admin-http.cjs`), hands the remaining card purchases
to a headed browser at concurrency 1, and `completeTicketCheckout` (`browser-fallback.cjs`)
waits up to 120 s for a person to tick the box and click Submit.

Brad wants that human step automated, because these are test environments only.

## Goals

- When the reCAPTCHA appears during a browser card checkout, mkEvent ticks the box and, if an
  image grid opens, picks the cells itself.
- If solving fails or isn't possible, behaviour is exactly what it is today: the headed window
  stays open and waits for a person.

## Non-goals

- No change to the HTTP path, to concurrency (stays 1), or to headed mode (stays headed).
- No settings UI for the API key. It comes from the `TYPESAFE_API_KEY` environment variable.
- No solving of anything other than Google reCAPTCHA v2 image grids (no audio, no text captchas).
- No use against anything except the ClickBid environments mkEvent already targets.

## Anti-goals

- A solver failure must never fail a purchase that a person could still complete by hand.
- No new runtime dependency and no Electron upgrade for this.

## Approaches considered

1. **Turn the guard off server-side in dev2/triage.** Cheapest: no mkEvent code, card purchases
   go back to HTTP at full concurrency. Not pursued here; Brad chose to build the solver. Still
   the better outcome if it becomes available.
2. **Embed the existing "Are you human" Python solver (Z.ai GLM-4.6V).** Rejected: it drives a
   Python Playwright page and cannot share mkEvent's Node Playwright page, so every install
   would need Python and its dependencies; each grid takes several seconds of generative
   output that is then parsed with regexes.
3. **Claude, using Claude Code's stored login.** Rejected: that login is not permitted for use
   by other apps, and only exists on machines with Claude Code installed.
4. **Jev (TypeSafe) through `@typesafe-ai/sdk`.** Rejected: the SDK declares Node 22 or newer
   and mkEvent's bundled Electron 31.7.7 runs Node 20.18. It did load and complete a call
   there in a test, but that is unsupported, and it adds a dependency plus an `asarUnpack`
   entry.
5. **Jev through built-in `fetch`. Picked (Brad, 2026-12-05).** One HTTP request per grid, no
   dependency, no packaging change, independent of the Node version. Verified under mkEvent's
   real runtime (Electron 31.7.7 as Node 20.18): HTTP 200 in 259 ms.

Within approach 5, two ways of asking were measured on the two saved sample grids
(8 grid/target combinations, 63 scored cells, answer key labelled by eye):

| Way of asking | Cells right | Time per grid | Input tokens |
|---|---|---|---|
| Whole grid image, one yes/no question per cell | 59 / 63 | ~120 ms | ~1,150 |
| Nine upscaled tile crops, one question per crop | 58 / 63 | ~830 ms | ~4,360 |

Whole-grid is picked: at least as accurate, about seven times faster, and no cropping code.

## Design

All new code lives in `browser-fallback.cjs`, next to `completeTicketCheckout`, following that
file's existing structure. Estimated size: about 120 lines plus tests.

### When it runs

Inside `completeTicketCheckout`, only when `interactiveRecaptcha` is true (the flag that is
already set when the HTTP path reported the guard). After the confirm click and before the
existing `page.waitForURL(/confirmation/, …)`:

1. If `TYPESAFE_API_KEY` is not set, log one line to stderr and skip to the existing wait.
2. Otherwise run the solver (below). Whatever it returns, continue to the existing wait, with
   its existing 120 s timeout. A solved captcha makes that wait resolve; an unsolved one leaves
   the window open for a person, as today.

The solver catches its own errors, logs them to stderr with the `[fallback]` prefix, and never
throws into the purchase.

### Solver loop

Selectors are Google's own, inside Google's iframes, taken from the working Python solver:

1. Find the checkbox iframe (`iframe[src*="recaptcha/api2/anchor"]` or the `enterprise`
   variant) and click `#recaptcha-anchor`.
2. If the checkbox is now checked (or `[name="g-recaptcha-response"]` has a value), it is
   solved. Go to step 7.
3. Find the challenge iframe (`iframe[src*="recaptcha/api2/bframe"]` or `enterprise`). Read
   the target word from the instruction's `strong` element. Count `.rc-imageselect-tile`
   elements: 9 means 3x3, 16 means 4x4.
4. Screenshot `.rc-imageselect-target` as JPEG and ask Jev (below).
5. Click every tile whose answer is at or above the threshold and that is not already
   selected.
6. If clicked tiles are being replaced with new images (`rc-imageselect-dynamic-selected`, or
   an image still fading in), wait briefly and go back to step 4. Otherwise click
   `#recaptcha-verify-button`. If the challenge reports an error
   (`.rc-imageselect-error-select-more`, `.rc-imageselect-incorrect-response`) or shows a new
   grid, go back to step 3.
7. Once solved, do whatever the page needs to finish the purchase. The current on-screen
   instruction to the human is "check the box and click Submit to finish", so this is expected
   to be one more click on `button.submit-payment`. To be confirmed in the live run.

Limits: at most 5 rounds of steps 3 to 6, then give up and leave it to the person.

### Jev request

One `fetch` per screenshot:

- `POST https://api.typesafe.ai/v1/systemone`
- Headers: `Authorization: Bearer <TYPESAFE_API_KEY>`, `Content-Type: application/json`,
  `TypeSafe-Danger-Zone-Images: true`
- Body: `model: "jev-preview"`, the screenshot as a base64 asset referenced from
  `state.grid`, and one Noul question per cell (`c1` … `c9` or `c16`):

  > `grid` is a 3x3 grid of 9 separate photos, numbered 1 to 9 left to right, top to bottom.
  > Does photo N (row R, column C) show {target}, even partially?

  For 16 tiles the wording says 4x4 and "one photo cut into 16 tiles".
- Each answer's `noul` is the probability of yes. Cells at or above **0.5** are picked.

The grid screenshot is about 390 px square, inside the API's 280 to 1568 px limits.

Only Google's challenge image and the target word are sent to TypeSafe. No ClickBid data is.

### Error handling

| Situation | Behaviour |
|---|---|
| No `TYPESAFE_API_KEY` | Skip solver, one stderr line, wait for a person as today |
| No reCAPTCHA iframe appears | Solver returns, existing wait proceeds |
| Jev returns non-200 or the request fails | Log status and first 300 chars of the body, stop solving |
| 5 rounds without a solve | Log it, stop solving |
| Google shows a block ("try again later") instead of a grid | Stop solving |

In every row the purchase then continues into the existing 120 s wait.

### Testing

- Unit tests in `browser-fallback.test.js` for the two pure helpers, which are exported for
  that purpose: building the Jev request body for 9 and 16 tiles, and turning answers into the
  list of tiles to click at the threshold.
- Live verification on dev2: seed credit-card ticket purchases, watch the headed window, and
  confirm the purchase reaches the Thank You page without touching it.

## Changes made during implementation

These came out of the code review and a mock-page check, after approval:

- **Solved means the checkbox is ticked, nothing else.** Step 2's
  `[name="g-recaptcha-response"]` check was dropped. The guard's name and its `v2SiteKey`
  reply suggest a score-based reCAPTCHA runs on the same page, and that keeps the field
  filled, which would report "solved" too early.
- **The score badge frame is skipped.** The checkbox iframe selector excludes
  `size=invisible`, which has no checkbox and made the first version wait 30 s on the wrong
  frame in the mock.
- **No fixed 10 s cost when there is no captcha.** The wait for the checkbox ends as soon as
  the page reaches the confirmation URL.
- **After Verify it polls for up to 5 s** instead of checking once at 2 s, and moves on early
  if Google shows a rejection line.
- **The API key is masked** in the solver's stderr line.

## After the live runs (2026-12-05)

All on cbodev2, events `sapphirepavilionrevue` and `harboraffair`.

- **The captcha is now avoided more than solved.** Playwright's bundled Chromium tells the
  page it is automated (`navigator.webdriver` is true) and the guard challenged it every
  time. Installed Chrome started with `--disable-blink-features=AutomationControlled` was
  challenged once in about 45 checkouts; installed Chrome with the flag left on was
  challenged like the bundled browser. Captcha runs therefore launch installed Chrome
  (`launchCheckoutBrowser`) and fall back to the bundled browser, with a log line, if Chrome
  will not start. The solver is the backup for the rare challenge.
- **A flagged browser is re-challenged even after answers that look right.** Solving failed
  in 4 of 5 attempts in a flagged browser (two of them under the old round limit). The one
  challenge in unflagged Chrome, a 4x4 grid, was solved in one round.
- **Submit reopens the confirm dialog.** After a solve the code clicks Submit and then
  `.confirm-checkout`. Seen working end to end once.
- **The budget counts Verify presses.** Up to 5 Verify presses and 25 looks at the grid, so
  "click until none are left" grids no longer use the budget up on photo swaps.
- **The grid is read only once it stops changing.** Replacement photos fade in, so the solver
  screenshots every 300 ms until two in a row match (up to 6 s).
- **Every grid shown to Jev is kept** in the log folder as
  `recaptcha-<time>-roundNN-<target>-picked-<tiles>.jpg`.
- **Lost clicks.** A click sent right after a scroll, or right after a frame appears, can be
  delivered to the wrong frame. The Submit click was landing in Stripe's card frame on about
  half of headed checkouts, captcha or not, and the checkbox click missed once in five. Each
  is now clicked once more when the first click had no effect.

Still unknown after these runs:

- Why Submit sometimes stays disabled before the first click (2 of 10 purchases in one run
  from the app; not reproduced in 18 recorded purchases).
- Behaviour on any environment other than cbodev2.
- The child-process time budget below is unchanged.

## Decided by Brad

- Build the solver rather than wait for a server-side change.
- Use Jev rather than Z.ai or Claude.
- Call Jev with built-in `fetch`, not the SDK, and do not upgrade Electron for this.

## Claude's calls (correct any of these)

- Whole-grid screenshot rather than per-tile crops (spike result).
- Threshold 0.5 (the spike's cut-off; clear targets scored 0.89 or higher, clear misses mostly
  under 0.35).
- `jev-preview` as the model, since that is what the spike measured.
- Key from the `TYPESAFE_API_KEY` environment variable only. The fallback child process
  already inherits mkEvent's environment (`proxy-manager.cjs`).
- 5-round cap, copied from the Python solver.
- Solver failure is silent to the purchase and falls back to the human wait.

## Not yet known

Written before any live run. The first three items and the 4x4 item were answered on
2026-12-05; see "After the live runs".

- **Whether Google accepts it.** The spike measured Jev on saved images only. Google may give
  automated Chromium harder grids or a block regardless of correct answers. Only the live run
  answers this.
- **What ClickBid shows after the guard fires.** Where the checkbox renders and whether Submit
  must be clicked again have not been observed; step 7 is written from the existing stderr
  message.
- **Whether Submit reopens the confirm dialog.** The code clicks `button.submit-payment` once
  after solving and does not click `.confirm-checkout` again.
- **The child-process time budget.** `browserFallbackTimeoutMs` (`src/main/proxy-manager.cjs`)
  allows 35 s per ticket purchase. That was already shorter than the 120 s human wait; a
  solver that fails adds up to about 30 s per purchase before that wait starts.
- **4x4 grids.** No sample was available. The Box primitive (which located the hydrant and the
  bus correctly in the spike) is the fallback idea if per-cell questions do poorly there. Not
  part of this design.
- **Pass rate.** By the spike's key, 6 of 8 grid/target combinations were fully right, so some
  retries on fresh grids are expected.
- **Image features are labelled not production-ready by TypeSafe**, so request format and
  accuracy can change between releases.

## Left to the builder

- Exact wait durations between clicks and for tile replacement.
- Helper names and where exactly in `browser-fallback.cjs` they sit.
- Wording of stderr messages.
