(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.DebugReport = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  const MAX_PROXY_LINE_CHARS = 3000;
  const MAX_PROXY_SECTION_CHARS = 45000;

  function compactProxyLine(line) {
    const text = String(line || '');
    if (text.length <= MAX_PROXY_LINE_CHARS) return text;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const key of ['bidders', 'items', 'quantityItems', 'donationItems']) {
          if (Array.isArray(parsed[key])) {
            parsed[`${key}Count`] = parsed[key].length;
            delete parsed[key];
          }
        }
        const compacted = JSON.stringify(parsed);
        if (compacted.length <= MAX_PROXY_LINE_CHARS) return compacted;
        return `${compacted.slice(0, MAX_PROXY_LINE_CHARS)}… [+${compacted.length - MAX_PROXY_LINE_CHARS} chars]`;
      }
    } catch (_) { /* fall through to plain slice */ }
    return `${text.slice(0, MAX_PROXY_LINE_CHARS)}… [+${text.length - MAX_PROXY_LINE_CHARS} chars]`;
  }

  function compactProxyLines(rawLines) {
    const kept = [];
    let totalChars = 0;
    for (let i = rawLines.length - 1; i >= 0; i -= 1) {
      const line = compactProxyLine(rawLines[i]);
      if (kept.length > 0 && totalChars + line.length + 1 > MAX_PROXY_SECTION_CHARS) break;
      kept.push(line);
      totalChars += line.length + 1;
    }
    kept.reverse();
    return kept;
  }

  function buildDebugReport({ appVersion, generatedAt, recipe, result, error, lines, proxyLog }) {
    const failed = Boolean(error);
    const env = recipe?.environment || {};
    const event = recipe?.event || {};
    const verificationError = result?.verification?.error || '';

    const isPatch = result?.mode === 'patch';
    const header = [
      'mkEvent debug report',
      `Generated: ${generatedAt || '(unknown)'}`,
      `App version: ${appVersion || '(unknown)'}`,
      `Environment: ${env.id || '(unknown)'} (${env.baseUrl || 'n/a'})`,
      `Status: ${failed ? 'failed' : 'success'}`,
      `Event: ${event.name || 'Untitled event'} / keyword ${result?.eventSlug || event.slug || '(none)'} / id ${result?.eventId || '—'}`,
      `Admin URL: ${result?.adminUrl || '(unavailable)'}`,
      `Public URL: ${result?.publicUrl || '(unavailable)'}`,
      isPatch
        ? `Mode: patch (${(result?.sectionsApplied || []).join(', ') || 'none'})   Bidders added: ${result?.biddersAdded ?? 0}   Items added: ${result?.itemsAdded ?? 0}`
        : `Bidders: ${recipe?.bidders?.count ?? '?'}   Items: ${recipe?.items?.count ?? '?'}`,
    ];
    if (failed) header.push(`Error: ${error}`);
    header.push(`Verification: ${verificationError ? `FAILED — ${verificationError}` : 'OK'}`);

    const transcriptLines = Array.isArray(lines) ? lines : [];
    const transcript = [
      '',
      `=== UI transcript (${transcriptLines.length} lines) ===`,
      ...transcriptLines.map(l => `${l.ts || '--:--:--'} [${l.kind || 'info'}/${l.tag || ''}] ${l.msg || ''}`),
    ];

    let proxySection;
    if (proxyLog && Array.isArray(proxyLog.lines) && proxyLog.lines.length) {
      const compacted = compactProxyLines(proxyLog.lines);
      const omitted = proxyLog.lines.length - compacted.length;
      const suffix = omitted > 0 ? `, ${omitted} older omitted` : '';
      proxySection = [
        '',
        `=== Proxy log (last ${compacted.length}${suffix}) ===`,
        ...compacted,
      ];
    } else if (proxyLog && Array.isArray(proxyLog.lines)) {
      proxySection = ['', '=== Proxy log: empty (no entries yet) ==='];
    } else {
      const reason = (proxyLog && proxyLog.error) || 'proxy unreachable';
      proxySection = ['', `=== Proxy log: UNAVAILABLE (${reason}) ===`];
    }

    return [...header, ...transcript, ...proxySection].join('\n');
  }

  return { buildDebugReport };
});
