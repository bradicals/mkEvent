const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
  scrubSnippet,
  detectClickBidJsonError,
  attachTelemetrySidecar,
} = require('./telemetry-sidecar.cjs');

test('scrubSnippet redacts emails, bearer tokens, and card-like digit sequences', () => {
  const out = scrubSnippet('Error for user@example.org with Bearer abc.def.ghi and card 4242 4242 4242 4242');
  assert.equal(out.includes('user@example.org'), false);
  assert.equal(out.includes('abc.def.ghi'), false);
  assert.equal(out.includes('4242 4242 4242 4242'), false);
});

test('detectClickBidJsonError detects HTTP-200 ClickBid AJAX JSON failure envelopes', () => {
  assert.ok(detectClickBidJsonError('{"success":false,"message":"Invalid tax rate"}'));
  assert.ok(detectClickBidJsonError('{"status":"error","error":"Bidder not found"}'));
  assert.ok(detectClickBidJsonError('{"resultCode":"004","message":"Declined"}'));
  assert.equal(detectClickBidJsonError('{"success":true,"resultCode":"001"}'), null);
  assert.equal(detectClickBidJsonError('<html>ok</html>'), null);
});

test('attachTelemetrySidecar captures 4xx/5xx, HTTP-200 AJAX errors, and console/page errors in a bounded ring buffer', async () => {
  const page = new EventEmitter();
  page.url = () => 'https://cbodev2.com/admin/auction_settings.php';

  const sidecar = attachTelemetrySidecar(page, { maxEntries: 5 });
  assert.equal(attachTelemetrySidecar(page), sidecar, 'idempotent attach');

  page.emit('console', { type: () => 'log', text: () => 'ignored info' });
  page.emit('console', { type: () => 'error', text: () => 'TypeError: Cannot read properties of null for bob@real.org' });
  page.emit('pageerror', new Error('Uncaught ReferenceError: foo'));

  page.emit('response', {
    status: () => 500,
    url: () => 'https://cbodev2.com/ajax/v3/post_user_config.php?secret=1',
    request: () => ({ method: () => 'POST' }),
    headers: () => ({ 'content-type': 'application/json' }),
    text: async () => '{"message":"SQLSTATE[23000] integrity violation"}',
  });

  page.emit('response', {
    status: () => 200,
    url: () => 'https://cbodev2.com/ajax/admin/manage-items.php',
    request: () => ({ method: () => 'POST' }),
    headers: () => ({ 'content-type': 'application/json' }),
    text: async () => '{"success":false,"message":"Item number already exists"}',
  });

  // Allow async response listeners to settle
  await new Promise((r) => setImmediate(r));

  const snap = sidecar.snapshot({ clear: true });
  assert.equal(snap.url, 'https://cbodev2.com/admin/auction_settings.php');
  assert.equal(snap.consoleErrors.length, 2);
  assert.equal(snap.consoleErrors[0].text.includes('bob@real.org'), false);
  assert.equal(snap.failedRequests.length, 2);
  assert.equal(snap.failedRequests[0].status, 500);
  assert.equal(snap.failedRequests[0].path, '/ajax/v3/post_user_config.php?…');
  assert.equal(snap.failedRequests[1].ajaxError, true);
  assert.match(snap.failedRequests[1].snippet, /Item number already exists/);

  const afterClear = sidecar.snapshot();
  assert.equal(afterClear.failedRequests.length, 0);
  assert.equal(afterClear.consoleErrors.length, 0);

  sidecar.detach();
  assert.equal(page.__mkEventTelemetry, undefined);
});
