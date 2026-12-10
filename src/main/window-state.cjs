// src/main/window-state.cjs
// Persists Electron BrowserWindow size, position, and maximized state safely
// across restarts while guaranteeing the window always opens on-screen.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_WIDTH = 1480;
const DEFAULT_HEIGHT = 980;
const MIN_WIDTH = 760;
const MIN_HEIGHT = 560;

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function normalizeWorkArea(display) {
  const wa = display?.workArea || display?.workAreaSize || display || {};
  return {
    x: isFiniteNum(wa.x) ? wa.x : 0,
    y: isFiniteNum(wa.y) ? wa.y : 0,
    width: Math.max(MIN_WIDTH, isFiniteNum(wa.width) ? wa.width : DEFAULT_WIDTH),
    height: Math.max(MIN_HEIGHT, isFiniteNum(wa.height) ? wa.height : DEFAULT_HEIGHT),
  };
}

function isRectVisibleOnDisplay(rect, workArea) {
  const overlapX = Math.min(rect.x + rect.width, workArea.x + workArea.width) - Math.max(rect.x, workArea.x);
  const overlapY = Math.min(rect.y + rect.height, workArea.y + workArea.height) - Math.max(rect.y, workArea.y);
  // Require at least 120x80 visible and the titlebar top edge inside the display.
  return overlapX >= 120 && overlapY >= 80 && rect.y >= workArea.y && rect.y < workArea.y + workArea.height - 40;
}

function resolveWindowBounds(saved, displays = [], opts = {}) {
  const minW = opts.minWidth || MIN_WIDTH;
  const minH = opts.minHeight || MIN_HEIGHT;
  const defW = opts.defaultWidth || DEFAULT_WIDTH;
  const defH = opts.defaultHeight || DEFAULT_HEIGHT;

  const areas = (Array.isArray(displays) && displays.length ? displays : [{}]).map(normalizeWorkArea);
  const primary = areas[0];

  const rawWidth = isFiniteNum(saved?.width) ? Math.round(saved.width) : defW;
  const rawHeight = isFiniteNum(saved?.height) ? Math.round(saved.height) : defH;

  let targetArea = primary;
  let x;
  let y;

  if (isFiniteNum(saved?.x) && isFiniteNum(saved?.y)) {
    const candidate = { x: Math.round(saved.x), y: Math.round(saved.y), width: Math.max(minW, rawWidth), height: Math.max(minH, rawHeight) };
    const matched = areas.find((area) => isRectVisibleOnDisplay(candidate, area));
    if (matched) {
      targetArea = matched;
      x = candidate.x;
      y = candidate.y;
    }
  }

  const width = Math.max(minW, Math.min(rawWidth, targetArea.width));
  const height = Math.max(minH, Math.min(rawHeight, targetArea.height));

  if (x !== undefined && y !== undefined) {
    // Clamp slightly if the display shrunk since last launch.
    x = Math.max(targetArea.x, Math.min(x, targetArea.x + targetArea.width - Math.min(width, 200)));
    y = Math.max(targetArea.y, Math.min(y, targetArea.y + targetArea.height - Math.min(height, 120)));
  }

  return {
    width,
    height,
    ...(x !== undefined && y !== undefined ? { x, y } : {}),
    maximized: Boolean(saved?.maximized),
  };
}

function loadWindowState(filePath) {
  if (!filePath) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) {
    return null;
  }
}

function saveWindowState(filePath, state) {
  if (!filePath || !state || typeof state !== 'object') return false;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const clean = {
      width: Math.round(Number(state.width) || DEFAULT_WIDTH),
      height: Math.round(Number(state.height) || DEFAULT_HEIGHT),
      ...(isFiniteNum(state.x) && isFiniteNum(state.y) ? { x: Math.round(state.x), y: Math.round(state.y) } : {}),
      maximized: Boolean(state.maximized),
    };
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(clean, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = {
  DEFAULT_WIDTH,
  DEFAULT_HEIGHT,
  MIN_WIDTH,
  MIN_HEIGHT,
  resolveWindowBounds,
  loadWindowState,
  saveWindowState,
};
