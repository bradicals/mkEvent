// src/mcp/telemetry-sidecar.cjs
// Passive Playwright telemetry collector for ClickBid triage.
// Captures console errors, uncaught pageerrors, HTTP 4xx/5xx responses, and
// ClickBid HTTP-200 AJAX JSON error payloads into a bounded ring buffer while
// redacting sensitive values (emails, long card/phone digits, bearer tokens).
'use strict';

const CLICKBID_AJAX_PATH_RE = /\/(?:ajax|api|butler|app\/public\/(?:admin|api|bidapp))\//i;
const SENSITIVE_TEXT_RE = /(?:Bearer\s+[A-Za-z0-9._-]+|\b(?:\d[ -]?){12,18}\d\b|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;

function scrubSnippet(text, maxLen = 280) {
  const clean = String(text || '')
    .replace(/\s+/g, ' ')
    .replace(SENSITIVE_TEXT_RE, '[REDACTED]')
    .trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}

function safePathFromUrl(urlStr) {
  try {
    const u = new URL(String(urlStr || ''));
    return `${u.pathname}${u.search ? '?…' : ''}`;
  } catch (_) {
    return String(urlStr || '').slice(0, 120);
  }
}

function detectClickBidJsonError(bodyText) {
  const raw = String(bodyText || '').trim();
  if (!raw || (raw[0] !== '{' && raw[0] !== '[')) return null;
  let json;
  try { json = JSON.parse(raw); } catch (_) { return null; }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;

  if (json.success === false || json.ok === false) {
    return scrubSnippet(json.message || json.error || JSON.stringify(json));
  }
  if (String(json.status || '').toLowerCase() === 'error') {
    return scrubSnippet(json.message || json.error || JSON.stringify(json));
  }
  if (typeof json.error === 'string' && json.error.trim()) {
    return scrubSnippet(json.error);
  }
  if (json.resultCode && String(json.resultCode) !== '001' && String(json.resultCode).toLowerCase() !== 'ok') {
    return scrubSnippet(json.message || json.resultMessage || `resultCode=${json.resultCode}`);
  }
  return null;
}

function pushRing(arr, item, maxEntries) {
  arr.push(item);
  while (arr.length > maxEntries) arr.shift();
}

function attachTelemetrySidecar(page, { maxEntries = 30 } = {}) {
  if (!page || typeof page.on !== 'function') {
    throw new Error('attachTelemetrySidecar requires a Playwright Page-like EventEmitter.');
  }
  if (page.__mkEventTelemetry) return page.__mkEventTelemetry;

  const failedRequests = [];
  const consoleErrors = [];

  const onConsole = (msg) => {
    try {
      const type = typeof msg?.type === 'function' ? msg.type() : String(msg?.type || '');
      if (type !== 'error') return;
      const text = typeof msg?.text === 'function' ? msg.text() : String(msg?.text || '');
      pushRing(consoleErrors, {
        ts: new Date().toISOString(),
        type,
        text: scrubSnippet(text),
      }, maxEntries);
    } catch (_) { /* ignore telemetry observer errors */ }
  };

  const onPageError = (err) => {
    pushRing(consoleErrors, {
      ts: new Date().toISOString(),
      type: 'pageerror',
      text: scrubSnippet(err?.message || String(err)),
    }, maxEntries);
  };

  const onResponse = async (response) => {
    try {
      const status = Number(typeof response?.status === 'function' ? response.status() : response?.status) || 0;
      const url = typeof response?.url === 'function' ? response.url() : String(response?.url || '');
      const req = typeof response?.request === 'function' ? response.request() : response?.request;
      const method = String(typeof req?.method === 'function' ? req.method() : (req?.method || 'GET')).toUpperCase();
      const pathname = safePathFromUrl(url);

      if (status >= 400) {
        let snippet = '';
        try {
          const text = typeof response?.text === 'function' ? await response.text() : '';
          snippet = scrubSnippet(text);
        } catch (_) { /* body unavailable on redirects/aborts */ }
        pushRing(failedRequests, {
          ts: new Date().toISOString(),
          method,
          path: pathname,
          status,
          snippet,
        }, maxEntries);
        return;
      }

      if (status >= 200 && status < 300 && CLICKBID_AJAX_PATH_RE.test(pathname)) {
        const headers = typeof response?.headers === 'function' ? (response.headers() || {}) : (response?.headers || {});
        const ct = String(headers['content-type'] || headers['Content-Type'] || '').toLowerCase();
        if (ct.includes('json') || ct.includes('text/plain') || !ct) {
          let text = '';
          try {
            text = typeof response?.text === 'function' ? await response.text() : '';
          } catch (_) { return; }
          const ajaxErr = detectClickBidJsonError(text);
          if (ajaxErr) {
            pushRing(failedRequests, {
              ts: new Date().toISOString(),
              method,
              path: pathname,
              status,
              ajaxError: true,
              snippet: ajaxErr,
            }, maxEntries);
          }
        }
      }
    } catch (_) { /* never throw inside response listener */ }
  };

  page.on('console', onConsole);
  page.on('pageerror', onPageError);
  page.on('response', onResponse);

  const handle = {
    snapshot({ clear = false } = {}) {
      const url = typeof page.url === 'function' ? page.url() : '';
      const out = {
        url,
        failedRequests: failedRequests.slice(),
        consoleErrors: consoleErrors.slice(),
      };
      if (clear) {
        failedRequests.length = 0;
        consoleErrors.length = 0;
      }
      return out;
    },
    clear() {
      failedRequests.length = 0;
      consoleErrors.length = 0;
    },
    detach() {
      if (typeof page.off === 'function') {
        page.off('console', onConsole);
        page.off('pageerror', onPageError);
        page.off('response', onResponse);
      } else if (typeof page.removeListener === 'function') {
        page.removeListener('console', onConsole);
        page.removeListener('pageerror', onPageError);
        page.removeListener('response', onResponse);
      }
      delete page.__mkEventTelemetry;
    },
  };

  page.__mkEventTelemetry = handle;
  return handle;
}

module.exports = {
  scrubSnippet,
  detectClickBidJsonError,
  attachTelemetrySidecar,
};
