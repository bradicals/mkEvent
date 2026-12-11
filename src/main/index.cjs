const { app, BrowserWindow, Menu, dialog, screen, ipcMain, safeStorage, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { startProxy, stopProxy, getProxyState } = require('./proxy-manager.cjs');
const { resolveWindowBounds, loadWindowState, saveWindowState } = require('./window-state.cjs');

// Encrypted settings store (issue #10): the renderer's connection settings
// (org/event tokens, admin credentials) are encrypted with the OS user's
// credentials via safeStorage and kept out of plaintext localStorage.
// Sync IPC because the renderer loads settings synchronously at first paint;
// the file is tiny. ponytail: sendSync load, async refactor if it ever blocks.
function secureSettingsFile() {
  return path.join(app.getPath('userData'), 'secure-settings.bin');
}

ipcMain.on('secure-settings:available', (event) => {
  event.returnValue = safeStorage.isEncryptionAvailable();
});

// Returns { ok, json }. ok:false means the file exists but couldn't be read or
// decrypted (transient DPAPI/keychain failure, corrupt file) — the renderer must
// NOT save over it, or a hiccup at launch wipes every stored token (issue #15).
ipcMain.on('secure-settings:load', (event) => {
  const file = secureSettingsFile();
  if (!fs.existsSync(file)) {
    event.returnValue = { ok: true, json: null };
    return;
  }
  try {
    event.returnValue = { ok: true, json: safeStorage.decryptString(fs.readFileSync(file)) };
  } catch (err) {
    console.warn('secure-settings load failed:', err.message);
    event.returnValue = { ok: false, json: null };
  }
});

ipcMain.on('secure-settings:save', (event, json) => {
  try {
    // Write-then-rename so a crash mid-write can't leave truncated ciphertext.
    const file = secureSettingsFile();
    fs.writeFileSync(`${file}.tmp`, safeStorage.encryptString(String(json)));
    fs.renameSync(`${file}.tmp`, file);
    event.returnValue = true;
  } catch (err) {
    console.warn('secure-settings save failed:', err.message);
    event.returnValue = false;
  }
});

// Custom titlebar (frameless window): the renderer draws its own
// minimize/maximize/close buttons and drives them over IPC.

function themeFile() {
  return path.join(app.getPath('userData'), 'theme.txt');
}

function windowStateFile() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function readSavedTheme() {
  try {
    const value = fs.readFileSync(themeFile(), 'utf8').trim();
    return value === 'dark' ? 'dark' : 'light';
  } catch (_) {
    return 'light';
  }
}

ipcMain.on('window:set-theme', (_event, theme) => {
  try {
    const clean = theme === 'dark' ? 'dark' : 'light';
    fs.writeFileSync(themeFile(), clean, 'utf8');
  } catch (_) { /* best-effort persistence */ }
});

ipcMain.on('window:minimize', (event) => BrowserWindow.fromWebContents(event.sender)?.minimize());
ipcMain.on('window:maximize-toggle', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;
  if (win.isMaximized()) win.unmaximize();
  else win.maximize();
});
ipcMain.on('window:close', (event) => BrowserWindow.fromWebContents(event.sender)?.close());

const isDev = Boolean(process.env.MKEVENT_RENDERER_URL);
const isSmokeCheck = process.argv.includes('--smoke-check');
const isExportMcpProfiles = process.argv.includes('--export-mcp-profiles');

function smokeResultPath() {
  const arg = process.argv.find((a) => a.startsWith('--smoke-result='));
  return arg ? arg.slice('--smoke-result='.length) : null;
}

function getRendererEntry() {
  if (process.env.MKEVENT_RENDERER_URL) return process.env.MKEVENT_RENDERER_URL;
  return `file://${path.join(__dirname, '..', '..', 'dist', 'index.html')}`;
}

function createWindow() {
  const preloadPath = path.join(__dirname, '..', 'preload', 'index.cjs');

  // Restore last saved window bounds (clamped to currently connected displays so
  // the window never opens off-screen or larger than a small display).
  const statePath = windowStateFile();
  const displays = [screen.getPrimaryDisplay(), ...screen.getAllDisplays().filter((d) => d.id !== screen.getPrimaryDisplay().id)];
  const bounds = resolveWindowBounds(loadWindowState(statePath), displays);

  const savedTheme = readSavedTheme();
  const window = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    ...(bounds.x !== undefined && bounds.y !== undefined ? { x: bounds.x, y: bounds.y } : {}),
    show: false,
    frame: false,
    minWidth: 760,
    minHeight: 560,
    resizable: true,
    backgroundColor: savedTheme === 'dark' ? '#0c2137' : '#f6f8fb',
    title: 'mkEvent',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  // Persist size, position, and maximized state across restarts.
  let saveBoundsTimer = null;
  const persistWindowState = () => {
    if (window.isDestroyed()) return;
    const normal = window.getNormalBounds();
    saveWindowState(statePath, {
      width: normal.width,
      height: normal.height,
      x: normal.x,
      y: normal.y,
      maximized: window.isMaximized(),
    });
  };
  const schedulePersistWindowState = () => {
    if (saveBoundsTimer) clearTimeout(saveBoundsTimer);
    saveBoundsTimer = setTimeout(() => {
      saveBoundsTimer = null;
      persistWindowState();
    }, 250);
    if (typeof saveBoundsTimer.unref === 'function') saveBoundsTimer.unref();
  };
  window.on('resize', schedulePersistWindowState);
  window.on('move', schedulePersistWindowState);
  window.on('close', () => {
    if (saveBoundsTimer) {
      clearTimeout(saveBoundsTimer);
      saveBoundsTimer = null;
    }
    persistWindowState();
  });

  // Reveal only once the first frame is painted so dark mode never flashes white.
  let shown = false;
  const revealWindow = () => {
    if (shown || window.isDestroyed()) return;
    shown = true;
    if (bounds.maximized) window.maximize();
    window.show();
  };
  window.once('ready-to-show', revealWindow);
  const showFallbackTimer = setTimeout(revealWindow, 2000);
  if (typeof showFallbackTimer.unref === 'function') showFallbackTimer.unref();

  window.loadURL(getRendererEntry());

  // Open external HTTP(S) links (Admin/Public event URLs) in the system browser
  // rather than spawning a bare Electron child window.
  window.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        shell.openExternal(url).catch(() => {});
      }
    } catch (_) { /* ignore invalid URLs */ }
    return { action: 'deny' };
  });

  window.on('maximize', () => {
    window.webContents.send('window:maximized', true);
    schedulePersistWindowState();
  });
  window.on('unmaximize', () => {
    window.webContents.send('window:maximized', false);
    schedulePersistWindowState();
  });

  // Menu.setApplicationMenu(null) also removes the default accelerators, so
  // re-register the dev ones we actually use.
  if (isDev) {
    window.webContents.on('before-input-event', (_event, input) => {
      if (input.type !== 'keyDown') return;
      const key = String(input.key || '').toLowerCase();
      if (key === 'f12' || (input.control && input.shift && key === 'i')) window.webContents.toggleDevTools();
      else if (input.control && !input.shift && key === 'r') window.webContents.reload();
    });
  }

  // Standard right-click context menu (edit actions + inspect in dev).
  window.webContents.on('context-menu', (_event, params) => {
    const template = [];
    if (params.isEditable || params.selectionText) {
      template.push(
        { role: 'cut', enabled: params.editFlags.canCut },
        { role: 'copy', enabled: params.editFlags.canCopy },
        { role: 'paste', enabled: params.editFlags.canPaste },
        { type: 'separator' },
        { role: 'selectAll', enabled: params.editFlags.canSelectAll },
      );
    }
    if (isDev) {
      if (template.length) template.push({ type: 'separator' });
      template.push({ label: 'Inspect element', click: () => window.webContents.inspectElement(params.x, params.y) });
    }
    if (template.length) Menu.buildFromTemplate(template).popup({ window });
  });

  if (isDev) {
    window.webContents.openDevTools({ mode: 'detach' });
  }

  return window;
}

// Retry a few times with backoff: the common bind failure is a previous
// mkEvent.exe still releasing port 9999 during an update/relaunch (issue #16).
async function startProxyWithRetry() {
  let proxy = await startProxy();
  for (let attempt = 0; attempt < 3 && !proxy.started; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    proxy = await startProxy();
  }
  return proxy;
}

async function boot() {
  if (isExportMcpProfiles) {
    try {
      const file = secureSettingsFile();
      if (!fs.existsSync(file)) {
        process.stderr.write(`No encrypted settings file found at ${file}\n`);
        app.exit(1);
        return;
      }
      if (!safeStorage.isEncryptionAvailable()) {
        process.stderr.write('OS safeStorage encryption is unavailable.\n');
        app.exit(1);
        return;
      }
      const rawJson = safeStorage.decryptString(fs.readFileSync(file));
      const saved = JSON.parse(rawJson);
      const {
        defaultConfigPath,
        buildMcpProfilesFromLocalSettings,
        writeMcpProfilesFile,
      } = require('../mcp/mcp-config.cjs');
      const data = buildMcpProfilesFromLocalSettings(saved);
      const maskedSummary = writeMcpProfilesFile(defaultConfigPath(), data);
      process.stdout.write(`${JSON.stringify(maskedSummary, null, 2)}\n`);
      app.exit(0);
    } catch (err) {
      process.stderr.write(`Failed to export MCP profiles: ${err?.message || err}\n`);
      app.exit(1);
    }
    return;
  }

  Menu.setApplicationMenu(null);
  if (app.isPackaged) {
    process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(process.resourcesPath, 'ms-playwright');
  }

  let proxy = await startProxyWithRetry();

  if (isSmokeCheck) {
    const { runSmokeCheck } = require('./smoke-check.cjs');
    const result = await runSmokeCheck({ resultPath: smokeResultPath() });
    await stopProxy();
    app.exit(result.ok ? 0 : 1);
    return;
  }

  // A dead proxy means every renderer request fails for the whole session, so
  // never continue into a zombie app — the user retries (after freeing the
  // port) or quits.
  while (!proxy.started) {
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      title: 'mkEvent proxy',
      message: 'mkEvent could not start its local proxy.',
      detail: `${proxy.reason || ''}\n\nPort 9999 may be held by another mkEvent (or dev) process. Close it, then choose Retry.`.trim(),
      buttons: ['Retry', 'Quit'],
      defaultId: 0,
      cancelId: 1,
    });
    if (response !== 0) {
      app.exit(1);
      return;
    }
    proxy = await startProxyWithRetry();
  }

  const window = createWindow();

  // Auto-update only in packaged builds (dev has no app-update.yml feed).
  // Pass teardown so the updater can fully shut the proxy and any fallback
  // child processes down BEFORE the installer runs — otherwise NSIS finds a
  // running mkEvent.exe and reports "mkEvent cannot be closed".
  if (app.isPackaged) {
    require('./updater.cjs').initAutoUpdater(() => window, teardown);
  }
}

// Run teardown (stop proxy, kill fallback children) exactly once, memoizing the
// promise so concurrent quit paths share a single shutdown.
let teardownPromise = null;
function teardown() {
  if (!teardownPromise) teardownPromise = stopProxy().catch(() => {});
  return teardownPromise;
}

app.whenReady().then(boot);

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// Electron does NOT await async before-quit listeners, so awaiting teardown
// inline would let the process exit (or the installer start) mid-shutdown.
// Cancel the first quit, finish teardown, then quit for real — the second
// before-quit sees teardown already running and lets the quit proceed.
app.on('before-quit', (event) => {
  if (teardownPromise) return;
  event.preventDefault();
  teardown().finally(() => app.quit());
});

app.on('web-contents-created', (_event, contents) => {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
});

module.exports = {
  createWindow,
  getProxyState,
};
