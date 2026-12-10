'use strict';

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { app } = require('electron');
const { startProxyServer, closeServer } = require('./proxy-server.cjs');
const adminHttp = require('./admin-http.cjs');
const snapshotEngine = require('./snapshot-engine.cjs');

let server = null;
let proxyState = { started: false, command: 'node-inproc', pid: null, reason: '' };

// Live browser-fallback child processes. Each is a separate mkEvent.exe running
// as Node (ELECTRON_RUN_AS_NODE) that drives Playwright Chromium. If any of
// these are alive when an auto-update installs, the NSIS installer sees a running
// mkEvent.exe and reports "mkEvent cannot be closed", so they must be force-killed
// (whole tree, including the Chromium grandchildren) on shutdown.
const childProcesses = new Set();
// Speculative browser CC checkout jobs launched as soon as HTTP post-create
// discovers a reCAPTCHA gate, so Chrome runs in parallel with HTTP bids/donations/butler.
const pendingHandoffs = new Map();
// Active run trackers keyed by client-supplied runId for SSE progress & cancellation.
const activeRuns = new Map();

function createRunCancelledError() {
  const err = new Error('Run cancelled by user');
  err.name = 'AbortError';
  err.code = 'run_cancelled';
  err.cancelled = true;
  return err;
}

function getOrCreateRun(runId) {
  const key = String(runId || '').trim();
  if (!key) return null;
  let entry = activeRuns.get(key);
  if (!entry) {
    entry = {
      id: key,
      controller: new AbortController(),
      children: new Set(),
      handoffIds: new Set(),
      listeners: new Set(),
      lastEvents: new Map(),
      cancelled: false,
      cleanupTimer: null,
    };
    activeRuns.set(key, entry);
  }
  if (entry.cleanupTimer) {
    clearTimeout(entry.cleanupTimer);
    entry.cleanupTimer = null;
  }
  // Auto-expire run tracking 20 minutes after last touch so idle entries never leak.
  entry.cleanupTimer = setTimeout(() => { activeRuns.delete(key); }, 20 * 60 * 1000);
  if (typeof entry.cleanupTimer.unref === 'function') entry.cleanupTimer.unref();
  return entry;
}

function emitRunProgress(runId, evt) {
  const entry = getOrCreateRun(runId);
  if (!entry || !evt || typeof evt !== 'object') return;
  if (evt.phase) entry.lastEvents.set(String(evt.phase), evt);
  for (const listener of entry.listeners) {
    try { listener(evt); } catch (_) { /* listener errors must not disrupt run */ }
  }
}

function subscribeRunProgress(runId, listener) {
  const entry = getOrCreateRun(runId);
  if (!entry || typeof listener !== 'function') return () => {};
  entry.listeners.add(listener);
  for (const evt of entry.lastEvents.values()) {
    try { listener(evt); } catch (_) { /* ignore */ }
  }
  return () => {
    entry.listeners.delete(listener);
  };
}

function cancelRun(runId) {
  const key = String(runId || '').trim();
  if (!key) return false;
  const entry = getOrCreateRun(key);
  if (!entry) return false;
  entry.cancelled = true;
  if (!entry.controller.signal.aborted) {
    entry.controller.abort(createRunCancelledError());
  }
  for (const child of entry.children) {
    killProcessTree(child.pid);
  }
  entry.children.clear();
  for (const handoffId of entry.handoffIds) {
    const handoff = pendingHandoffs.get(handoffId);
    if (handoff?.orphanTimer) clearTimeout(handoff.orphanTimer);
    pendingHandoffs.delete(handoffId);
  }
  entry.handoffIds.clear();
  emitRunProgress(key, { phase: 'cancelled', cancelled: true, label: 'Run cancelled' });
  return true;
}

function buildScopedCreditCardBrowserPayload(httpPayload, retryCc) {
  const pca = httpPayload.postCreateActivity || {};
  const tp = pca.ticketPurchases || {};
  return {
    action: 'post-create-activity',
    ...(httpPayload.runId ? { runId: httpPayload.runId } : {}),
    baseUrl: httpPayload.baseUrl,
    organizationId: httpPayload.organizationId,
    browser: httpPayload.browser || 'chromium',
    adminEmail: httpPayload.adminEmail,
    adminPassword: httpPayload.adminPassword,
    eventId: httpPayload.eventId,
    eventSlug: httpPayload.eventSlug,
    ticketPages: httpPayload.ticketPages,
    postCreateActivity: {
      ...pca,
      enabled: true,
      ticketPurchases: {
        ...tp,
        enabled: true,
        purchaseCount: retryCc.count,
        donationPurchaseCount: retryCc.donationCount || 0,
        addDonation: (retryCc.donationCount || 0) > 0,
        donationAmount: retryCc.donationAmount ?? tp.donationAmount ?? 0,
        paymentMethod: 'credit_card',
        paymentMix: { credit_card: retryCc.count, check: 0, cash: 0, invoice: 0 },
      },
      auctionActivity: { enabled: false },
      donationActivity: { enabled: false },
      butlerCheckouts: { enabled: false },
    },
    bidders: [],
    items: [],
    skipAdminLogin: true,
    skipDirectStripe: true,
    publicTicketUrl: retryCc.publicUrl || '',
    headed: Boolean(retryCc.requiresInteractiveRecaptcha),
    requiresInteractiveRecaptcha: Boolean(retryCc.requiresInteractiveRecaptcha),
    purchaseOrdinals: retryCc.ordinals || null,
  };
}

function killProcessTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      // /T kills the whole tree (Chromium children), /F forces it.
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      // Negative pid = the whole process group (Chromium grandchildren too).
      // Children are spawned detached below so each leads its own group.
      process.kill(-pid, 'SIGKILL');
    }
  } catch (_) { /* process already gone */ }
}

function killChildProcesses() {
  for (const entry of activeRuns.values()) {
    if (entry.cleanupTimer) clearTimeout(entry.cleanupTimer);
    if (!entry.controller.signal.aborted) entry.controller.abort(createRunCancelledError());
  }
  activeRuns.clear();
  for (const entry of pendingHandoffs.values()) {
    if (entry.orphanTimer) clearTimeout(entry.orphanTimer);
  }
  pendingHandoffs.clear();
  for (const child of childProcesses) {
    killProcessTree(child.pid);
  }
  childProcesses.clear();
}

// Mirror of proxy-server.py _browser_fallback_timeout_seconds, in milliseconds.
function browserFallbackTimeoutMs(payload) {
  const action = String(payload.action || '');
  if (action === 'post-create-activity') {
    const a = payload.postCreateActivity || {};
    const tp = a.ticketPurchases || {};
    const au = a.auctionActivity || {};
    const dn = a.donationActivity || {};
    const tpc = (tp.enabled !== false) ? Math.max(0, Number(tp.purchaseCount) || 0) : 0;
    const bc = au.enabled ? Math.max(0, Number(au.bidCount) || 0) : 0;
    const mbc = au.enabled ? Math.max(0, Number(au.maxBidCount) || 0) : 0;
    const ddc = dn.enabled ? Math.max(0, Number(dn.donationCount) || 0) : 0;
    const t = 180 + (tpc * 35) + ((bc + mbc) * 6) + (ddc * 6);
    return Math.max(300, Math.min(1200, t)) * 1000;
  }
  if (action === 'capture-session') {
    return 360 * 1000;
  }
  // Headed 2FA login gives the user up to 5 min to enter the code; leave headroom after login.
  return (payload.headed === true ? 420 : 300) * 1000;
}

function trimText(value, limit = 20000) {
  const text = String(value == null ? '' : value);
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}… [truncated ${text.length - limit} chars]`;
}

function resourceRoot() {
  // Packaged: resources/. Dev: project root (two levels up from src/main).
  return app.isPackaged ? process.resourcesPath : path.join(__dirname, '..', '..');
}

function browserFallbackScriptPath() {
  // browser-fallback.cjs is asarUnpack'd, so resolve it under app.asar.unpacked when packaged.
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'app.asar.unpacked', 'browser-fallback.cjs');
  }
  return path.join(__dirname, '..', '..', 'browser-fallback.cjs');
}

const HEADED_2FA_HOSTS = new Set(['cboca.io', 'cbodev.bid']);

function shouldLaunchHeaded(baseUrl, env = process.env, payload = null) {
  if (payload && payload.action === 'capture-session') return true;
  if (payload && payload.headed === true) return true;
  if (payload && payload.headed === false) return false;
  const explicit = env && env.MKEVENT_HEADED;
  if (explicit !== undefined && explicit !== '') {
    return explicit !== '0' && String(explicit).toLowerCase() !== 'false';
  }
  if (payload && payload.skipAdminLogin === true) return false;
  try {
    return HEADED_2FA_HOSTS.has(new URL(String(baseUrl || '')).hostname);
  } catch (_) {
    return false;
  }
}

function getLogDir() {
  try { return path.join(app.getPath('userData'), 'logs'); } catch (_) { return null; }
}

function getSessionDir() {
  try { return path.join(app.getPath('userData'), 'sessions'); } catch (_) { return null; }
}

// Run browser-fallback.cjs as a Node script using the Electron binary (ELECTRON_RUN_AS_NODE).
// `log` is the proxy file logger so browser_fallback_exit detail lands in the
// debug report (parity with proxy-server.py).
function makeRunBrowserFallback(log) {
  return async function runBrowserFallback(payload, allowlist) {
    const runEntry = payload.runId ? getOrCreateRun(payload.runId) : null;
    if (runEntry?.cancelled || runEntry?.controller?.signal?.aborted) {
      throw createRunCancelledError();
    }

    if (payload.action === 'post-create-activity' && payload.handoffId && pendingHandoffs.has(payload.handoffId)) {
      const entry = pendingHandoffs.get(payload.handoffId);
      pendingHandoffs.delete(payload.handoffId);
      if (entry.orphanTimer) clearTimeout(entry.orphanTimer);
      log('browser_fallback_handoff_claimed', { handoffId: payload.handoffId });
      return entry.promise;
    }

    const result = await new Promise((resolve, reject) => {
      const scriptPath = browserFallbackScriptPath();
      if (!fs.existsSync(scriptPath)) {
        reject(new Error(`Browser fallback script not found: ${scriptPath}`));
        return;
      }

      const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
      if (shouldLaunchHeaded(payload.baseUrl, process.env, payload)) env.MKEVENT_HEADED = '1';
      else delete env.MKEVENT_HEADED;
      // Give the fallback a real, writable place for failure screenshots
      // instead of its hardcoded default.
      const logDir = getLogDir();
      if (logDir) env.MKEVENT_LOG_DIR = logDir;
      const sessionDir = getSessionDir();
      if (sessionDir) env.MKEVENT_SESSION_DIR = sessionDir;
      if (app.isPackaged) {
        env.PLAYWRIGHT_BROWSERS_PATH = path.join(process.resourcesPath, 'ms-playwright');
      }

      const child = spawn(process.execPath, [scriptPath], {
        cwd: resourceRoot(),
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        // POSIX: own process group so killProcessTree(-pid) reaps Chromium too.
        detached: process.platform !== 'win32',
      });
      childProcesses.add(child);
      if (runEntry) runEntry.children.add(child);

      let stdout = '';
      let stderr = '';
      let stderrLineBuf = '';
      let settled = false;
      const finish = (fn, arg) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (runEntry && onAbort) {
            runEntry.controller.signal.removeEventListener('abort', onAbort);
          }
          fn(arg);
        }
      };

      const onAbort = () => {
        killProcessTree(child.pid);
        finish(reject, createRunCancelledError());
      };
      if (runEntry) {
        if (runEntry.controller.signal.aborted) {
          onAbort();
          return;
        }
        runEntry.controller.signal.addEventListener('abort', onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        killProcessTree(child.pid);
        const err = new Error('Browser fallback timed out');
        err.code = 'timeout';
        finish(reject, err);
      }, browserFallbackTimeoutMs(payload));

      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => {
        const chunk = String(d);
        stderr += chunk;
        if (!runEntry) return;
        stderrLineBuf += chunk;
        const lines = stderrLineBuf.split(/\r?\n/);
        stderrLineBuf = lines.pop() || '';
        for (const line of lines) {
          if (line.startsWith('[progress] ')) {
            try {
              const evt = JSON.parse(line.slice('[progress] '.length));
              emitRunProgress(runEntry.id, evt);
            } catch (_) { /* ignore malformed progress line */ }
          }
        }
      });
      child.on('error', (err) => {
        childProcesses.delete(child);
        if (runEntry) runEntry.children.delete(child);
        finish(reject, err);
      });
      child.on('close', (code) => {
        childProcesses.delete(child);
        if (runEntry) runEntry.children.delete(child);
        log('browser_fallback_exit', {
          action: payload.action,
          returncode: code,
          stdout: trimText(stdout),
          stderr: trimText(stderr),
        });
        if (runEntry?.cancelled || runEntry?.controller?.signal?.aborted) {
          finish(reject, createRunCancelledError());
          return;
        }
        if (code !== 0) { finish(reject, new Error((stderr || stdout || 'browser fallback failed').trim())); return; }
        try { finish(resolve, JSON.parse(stdout || '{}')); }
        catch (err) { finish(reject, new Error(`Browser fallback returned invalid JSON: ${err.message}`)); }
      });

      // A child that dies before reading stdin emits EPIPE here; without a
      // handler that's an uncaught exception that kills the main process.
      child.stdin.on('error', (err) => { log('browser_fallback_stdin_error', { action: payload.action, message: err.message }); });
      child.stdin.write(JSON.stringify(payload));
      child.stdin.end();
    });

    // After a 2FA browser create-event saves fresh session cookies, apply auction
    // settings and ticket pages over HTTP so Playwright never duplicates them.
    const needsHttpSetup = payload.action === 'create-event'
      && result?.ok
      && result?.eventId
      && result.auctionSettings == null
      && result.ticketPages == null
      && (payload.auctionSettings?.enabled !== false || payload.ticketPages?.enabled);
    if (needsHttpSetup) {
      const setup = await adminHttp.httpApplyEventSetup(
        {
          ...payload,
          eventId: result.eventId,
          eventSlug: result.eventSlug || payload.event?.slug || '',
        },
        { allowlist, sessionDir: getSessionDir() },
      );
      return {
        ...result,
        auctionSettings: setup.auctionSettings,
        ticketPages: setup.ticketPages,
        publicUrl: setup.publicUrl || result.publicUrl,
      };
    }

    return result;
  };
}

function makeRunHttpAdmin(runBrowserFallback, log) {
  return async function runHttpAdmin(action, payload, allowlist) {
    const sessionDir = getSessionDir();
    const runEntry = payload.runId ? getOrCreateRun(payload.runId) : null;
    const signal = runEntry?.controller?.signal || null;
    if (signal?.aborted) throw createRunCancelledError();
    if (action === 'create-event-http') return adminHttp.httpCreateEvent(payload, { allowlist, sessionDir });
    if (action === 'archive-event-http') return adminHttp.httpArchiveEvent(payload, { allowlist, sessionDir });
    if (action === 'delete-event-http') return adminHttp.httpDeleteEvent(payload, { allowlist, sessionDir });
    if (action === 'apply-event-setup-http') return adminHttp.httpApplyEventSetup(payload, { allowlist, sessionDir });
    if (action === 'snapshot-event-http') return snapshotEngine.snapshotEvent(payload, { allowlist, sessionDir });
    if (action === 'post-item-config-http') return adminHttp.httpApplyPostItemConfig(payload, { allowlist, sessionDir });
    if (action === 'post-create-activity-http') {
      let launchedHandoffId = null;
      const onDeferredCreditCards = (retryCc) => {
        if (!retryCc || !retryCc.count || typeof runBrowserFallback !== 'function' || signal?.aborted) return null;
        const handoffId = `cc-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
        const browserPayload = buildScopedCreditCardBrowserPayload(payload, retryCc);
        log('browser_fallback_handoff_early_start', { handoffId, count: retryCc.count });
        const promise = runBrowserFallback(browserPayload, allowlist);
        // Prevent unhandled rejection if HTTP fails before the renderer claims this handoff.
        promise.catch(() => {});
        const orphanTimer = setTimeout(() => { pendingHandoffs.delete(handoffId); }, 10 * 60 * 1000);
        if (typeof orphanTimer.unref === 'function') orphanTimer.unref();
        pendingHandoffs.set(handoffId, { promise, orphanTimer });
        if (runEntry) runEntry.handoffIds.add(handoffId);
        launchedHandoffId = handoffId;
        return handoffId;
      };
      const onProgress = runEntry ? (evt) => emitRunProgress(runEntry.id, evt) : undefined;
      try {
        return await adminHttp.httpApplyPostCreateActivity(payload, {
          allowlist,
          sessionDir,
          onDeferredCreditCards,
          onProgress,
          signal,
        });
      } catch (err) {
        if (launchedHandoffId && pendingHandoffs.has(launchedHandoffId)) {
          const entry = pendingHandoffs.get(launchedHandoffId);
          if (entry.orphanTimer) clearTimeout(entry.orphanTimer);
          pendingHandoffs.delete(launchedHandoffId);
        }
        throw err;
      }
    }
    throw new Error(`Unknown HTTP admin action: ${action}`);
  };
}

// Trim the proxy log on startup if it grew past the soft cap so /debug/logs
// never has to read multi-megabyte historical logs into memory.
const PROXY_LOG_MAX_BYTES = 512 * 1024;
const PROXY_LOG_TARGET_BYTES = 200 * 1024;
const PROXY_LOG_KEEP_LINES = 300;

function trimLogFileIfOversized(logPath) {
  try {
    const stat = fs.statSync(logPath);
    if (stat.size <= PROXY_LOG_MAX_BYTES) return;
    const raw = fs.readFileSync(logPath, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    const kept = [];
    let bytes = 0;
    for (let i = lines.length - 1; i >= 0 && kept.length < PROXY_LOG_KEEP_LINES; i -= 1) {
      const lineBytes = Buffer.byteLength(lines[i], 'utf8') + 1;
      if (kept.length > 0 && bytes + lineBytes > PROXY_LOG_TARGET_BYTES) break;
      kept.push(lines[i]);
      bytes += lineBytes;
    }
    kept.reverse();
    const trimmed = kept.length ? kept.join('\n') + '\n' : '';
    fs.writeFileSync(`${logPath}.tmp`, trimmed, 'utf8');
    fs.renameSync(`${logPath}.tmp`, logPath);
  } catch (_) { /* best-effort rotation */ }
}

// Returns { logger, logPath } so /debug/logs can tail the same file the logger writes.
function makeFileLogger() {
  let logPath;
  try {
    const dir = app.getPath('userData');
    fs.mkdirSync(dir, { recursive: true });
    logPath = path.join(dir, 'mkEvent-proxy.log');
    trimLogFileIfOversized(logPath);
  } catch (_) {
    logPath = null;
  }
  const logger = (event, fields) => {
    if (!logPath) return;
    const record = JSON.stringify({ ts: new Date().toISOString(), event, ...(fields || {}) });
    try { fs.appendFileSync(logPath, record + '\n'); } catch (_) {}
  };
  return { logger, logPath };
}

async function startProxy() {
  if (server) return proxyState;
  try {
    const { logger, logPath } = makeFileLogger();
    const runBrowserFallback = makeRunBrowserFallback(logger);
    server = await startProxyServer({
      host: '127.0.0.1',
      port: 9999,
      runBrowserFallback,
      runHttpAdmin: makeRunHttpAdmin(runBrowserFallback, logger),
      subscribeRunProgress,
      cancelRun,
      logger,
      logPath,
    });
    proxyState = { started: true, command: 'node-inproc', pid: process.pid, reason: '' };
  } catch (err) {
    server = null;
    proxyState = { started: false, command: 'node-inproc', pid: null, reason: err.message };
  }
  return proxyState;
}

async function stopProxy() {
  // Always tear down fallback children first — they can be alive even when the
  // proxy server itself is already gone.
  killChildProcesses();
  if (!server) return;
  const current = server;
  server = null;
  await closeServer(current);
  proxyState = { started: false, command: 'node-inproc', pid: null, reason: 'stopped' };
}

function getProxyState() {
  return proxyState;
}

module.exports = { getProxyState, startProxy, stopProxy, shouldLaunchHeaded };
