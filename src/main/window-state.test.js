const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveWindowBounds, loadWindowState, saveWindowState } = require('./window-state.cjs');

test('resolveWindowBounds falls back to clamped defaults when no saved state exists', () => {
  const bounds = resolveWindowBounds(null, [{ workArea: { x: 0, y: 0, width: 1280, height: 720 } }]);
  assert.equal(bounds.width, 1280);
  assert.equal(bounds.height, 720);
  assert.equal(bounds.x, undefined);
  assert.equal(bounds.y, undefined);
  assert.equal(bounds.maximized, false);
});

test('resolveWindowBounds restores saved size, position, and maximized flag on primary or secondary monitor', () => {
  const displays = [
    { workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
    { workArea: { x: 1920, y: 0, width: 2560, height: 1400 } },
  ];
  const bounds = resolveWindowBounds({ width: 1120, height: 840, x: 2100, y: 120, maximized: true }, displays);
  assert.deepEqual(bounds, { width: 1120, height: 840, x: 2100, y: 120, maximized: true });
});

test('resolveWindowBounds drops off-screen coordinates when a secondary monitor is disconnected', () => {
  const displays = [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }];
  const bounds = resolveWindowBounds({ width: 1100, height: 800, x: 2400, y: 100, maximized: false }, displays);
  assert.equal(bounds.width, 1100);
  assert.equal(bounds.height, 800);
  assert.equal(bounds.x, undefined);
  assert.equal(bounds.y, undefined);
});

test('saveWindowState and loadWindowState round-trip cleanly on disk', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mkevent-winstate-'));
  try {
    const file = path.join(tmpDir, 'window-state.json');
    assert.equal(loadWindowState(file), null);
    assert.equal(saveWindowState(file, { width: 1050, height: 790, x: 140, y: 90, maximized: false }), true);
    assert.deepEqual(loadWindowState(file), { width: 1050, height: 790, x: 140, y: 90, maximized: false });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
