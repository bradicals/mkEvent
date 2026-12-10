// CreateRunner — real API-backed ClickBid V4 flow for the QA event creator.
// Streams logs from CreationEngine.createEvent() and surfaces the actual result.

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import CreationEngine from '../shared/creation-engine.js';
import EventModel from '../shared/event-model.js';
import DebugReport from '../shared/debug-report.js';

function formatElapsed(seconds) {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function RunModal({
  mode = 'create',
  targetEvent = null,
  patchSections = null,
  config,
  recipe,
  onClose,
  onCreated,
  onCreateAnother,
}) {
  const isPatch = mode === 'patch';
  const [lines, setLines] = useState([]);
  const [progress, setProgress] = useState(0);
  const [phaseLabel, setPhaseLabel] = useState('Starting…');
  const [elapsedSec, setElapsedSec] = useState(0);
  const [status, setStatus] = useState('running');
  const [cancelling, setCancelling] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [copyState, setCopyState] = useState('idle');
  const [copiedField, setCopiedField] = useState('');
  const [reportState, setReportState] = useState('idle');
  const bodyRef = useRef(null);
  const hasStartedRef = useRef(false);
  const activeRef = useRef(true);
  const abortControllerRef = useRef(null);
  const onCreatedRef = useRef(onCreated);
  onCreatedRef.current = onCreated;

  const appendLine = useCallback((entry) => {
    setLines(prev => [
      ...prev,
      { ...entry, ts: new Date().toLocaleTimeString([], { hour12: false }) },
    ]);
  }, []);

  useEffect(() => {
    // Re-arm on every (re)mount so a StrictMode unmount/remount cycle doesn't
    // leave the surviving run() permanently flagged inactive.
    activeRef.current = true;
    if (hasStartedRef.current) return undefined;
    hasStartedRef.current = true;

    const controller = new AbortController();
    abortControllerRef.current = controller;

    const run = async () => {
      setStatus('running');
      setCancelling(false);
      setProgress(0);
      setPhaseLabel('Starting…');
      setElapsedSec(0);
      setResult(null);
      setError('');
      setCopyState('idle');
      setCopiedField('');
      setReportState('idle');
      setLines([]);

      try {
        const callbacks = {
          signal: controller.signal,
          onLog(entry) {
            if (!activeRef.current) return;
            appendLine(entry);
          },
          onProgress(percent, phase) {
            if (!activeRef.current) return;
            setProgress(percent);
            if (phase) setPhaseLabel(phase);
          },
        };
        const created = isPatch
          ? await CreationEngine.patchEvent(config, targetEvent, recipe, patchSections, callbacks)
          : await CreationEngine.createEvent(config, recipe, callbacks);

        if (!activeRef.current) return;
        setResult(created);
        setError('');
        setStatus('success');
        setProgress(100);
        setPhaseLabel(isPatch ? 'Patch applied' : 'Event ready');
        if (!isPatch) {
          onCreatedRef.current?.({
            env: recipe.environment.id,
            eventName: recipe.event.name || 'Untitled event',
            slug: recipe.event.slug,
            eventId: created?.eventId || '',
            adminUrl: created?.adminUrl || '',
            publicUrl: created?.publicUrl || '',
            bidderCount: recipe.bidders.count,
            itemCount: recipe.items.count,
          });
        }
      } catch (runError) {
        if (!activeRef.current) return;
        const wasCancelled = Boolean(
          controller.signal.aborted
          || runError?.cancelled
          || runError?.name === 'AbortError'
          || runError?.code === 'run_cancelled',
        );
        if (wasCancelled) {
          appendLine({ kind: 'warn', tag: 'cancelled', msg: 'Run cancelled by user.' });
          setError('Run cancelled by user.');
          setStatus('cancelled');
          setCancelling(false);
          setPhaseLabel('Cancelled');
          return;
        }
        const message = runError?.message || (isPatch ? 'Unknown patch error' : 'Unknown creation error');
        appendLine({ kind: 'error', tag: 'fatal', msg: message });
        setError(message);
        setStatus('error');
        setPhaseLabel(isPatch ? 'Patch failed' : 'Creation failed');
      }
    };

    run();
    return () => { activeRef.current = false; };
  }, [appendLine, config, isPatch, patchSections, recipe, targetEvent]);

  useEffect(() => {
    if (status !== 'running') return undefined;
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [status]);

  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
  }, [lines, result, error]);

  const isRunning = status === 'running';
  const isSuccess = status === 'success';
  const isCancelled = status === 'cancelled';
  const isError = status === 'error';

  useEffect(() => {
    if (isRunning) return undefined;
    const onKeyDown = (event) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [isRunning, onClose]);

  const isKeywordConflict = isError && /keyword .* already in use/i.test(error);
  const effectiveSlug = result?.eventSlug || (isPatch ? targetEvent?.slug : recipe.event.slug) || recipe.event.slug;
  const effectiveName = (isPatch ? (patchSections?.basics ? recipe.event.name : targetEvent?.name) : recipe.event.name) || 'Untitled event';
  const title = isPatch
    ? (isSuccess ? 'Patch applied' : isCancelled ? 'Patch cancelled' : isError ? 'Patch failed' : 'Patching event…')
    : (isSuccess
      ? 'Event created'
      : isCancelled
        ? 'Event creation cancelled'
        : isKeywordConflict
          ? 'Event keyword already in use'
          : isError
            ? 'Event creation failed'
            : 'Creating event…');
  const verificationError = result?.verification?.error || '';

  const footerText = isSuccess
    ? `${result?.eventId || 'event created'} · ${result?.publicUrl || recipe.environment.baseUrl}`
    : isCancelled
      ? `Cancelled in ${recipe.environment.id}`
      : isError
        ? `Failed in ${recipe.environment.id}: ${error}`
        : `${phaseLabel} (${progress}%)`;

  const handleCancelRun = () => {
    if (!isRunning || cancelling) return;
    setCancelling(true);
    setPhaseLabel('Cancelling…');
    appendLine({ kind: 'warn', tag: 'cancel', msg: 'Cancelling in-flight requests and background browser…' });
    abortControllerRef.current?.abort();
  };

  const handleClose = () => {
    if (isRunning && !window.confirm('Event creation is still in progress. Close this modal anyway? (Use "Cancel run" to stop it completely.)')) {
      return;
    }
    onClose();
  };

  const copyFieldValue = async (key, text) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(String(text));
      setCopiedField(key);
      window.setTimeout(() => setCopiedField((curr) => (curr === key ? '' : curr)), 1600);
    } catch (_) { /* ignore */ }
  };

  const copyPayload = useMemo(() => {
    if (isPatch) {
      return [
        `Mode: Patch`,
        `Environment: ${recipe.environment.id}`,
        `Event name: ${effectiveName}`,
        `Event keyword: ${effectiveSlug}`,
        `Event ID: ${result?.eventId || targetEvent?.id || '(unknown)'}`,
        `Sections applied: ${(result?.sectionsApplied || []).join(', ') || 'none'}`,
        `Bidders added: ${result?.biddersAdded ?? 0}`,
        `Items added: ${result?.itemsAdded ?? 0}`,
        `Admin URL: ${result?.adminUrl || '(unavailable)'}`,
        `Public URL: ${result?.publicUrl || '(unavailable)'}`,
      ].join('\n');
    }
    const verificationSummary = verificationError
      ? `Verification: FAILED — ${verificationError}`
      : 'Verification: OK';

    return [
      `Environment: ${recipe.environment.id}`,
      `Event name: ${recipe.event.name || 'Untitled event'}`,
      `Event keyword: ${recipe.event.slug}`,
      `Event ID: ${result?.eventId || '(not created)'}`,
      `Admin URL: ${result?.adminUrl || '(unavailable)'}`,
      `Public URL: ${result?.publicUrl || '(unavailable)'}`,
      `Bidders: ${recipe.bidders.count}`,
      `Items: ${recipe.items.count}`,
      verificationSummary,
    ].join('\n');
  }, [effectiveName, effectiveSlug, isPatch, recipe, result, targetEvent, verificationError]);

  const copySummary = async () => {
    try {
      if (!navigator?.clipboard?.writeText) throw new Error('Clipboard API unavailable');
      await navigator.clipboard.writeText(copyPayload);
      setCopyState('copied');
    } catch (copyError) {
      setCopyState('failed');
      window.alert(`Could not copy summary: ${copyError.message}`);
    }
  };

  const copyDebugReport = async () => {
    let proxyLog = null;
    try {
      const url = EventModel.proxyToolUrl(config.api.proxyUrl, '/debug/logs?lines=500');
      const resp = await fetch(url, { method: 'GET' });
      if (resp.ok) {
        proxyLog = await resp.json();
      } else {
        proxyLog = { error: `proxy returned ${resp.status}` };
      }
    } catch (fetchError) {
      proxyLog = { error: fetchError?.message || 'proxy unreachable' };
    }

    const report = DebugReport.buildDebugReport({
      appVersion: typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '',
      generatedAt: new Date().toISOString(),
      recipe,
      result,
      error,
      lines,
      proxyLog,
    });

    try {
      if (!navigator?.clipboard?.writeText) throw new Error('Clipboard API unavailable');
      await navigator.clipboard.writeText(report);
      setReportState('copied');
    } catch (copyError) {
      setReportState('failed');
      window.alert(`Could not copy debug report: ${copyError.message}`);
    }
  };

  const lastRunIndex = useMemo(() => {
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (lines[i].kind === 'run') return i;
    }
    return -1;
  }, [lines]);

  const renderIcon = (kind, index) => {
    if (kind === 'ok') return <i className="fa-solid fa-check"></i>;
    if (kind === 'run') {
      return isRunning && index === lastRunIndex
        ? <i className="fa-solid fa-circle-notch fa-spin"></i>
        : <i className="fa-solid fa-circle-dot"></i>;
    }
    if (kind === 'warn') return <i className="fa-solid fa-triangle-exclamation"></i>;
    if (kind === 'error') return <i className="fa-solid fa-circle-exclamation"></i>;
    return <i className="fa-solid fa-circle-info"></i>;
  };

  const statusIcon = isSuccess
    ? <i className="fa-solid fa-circle-check run-head-ico is-ok"></i>
    : isCancelled
      ? <i className="fa-solid fa-ban run-head-ico is-warn"></i>
      : isError
        ? <i className="fa-solid fa-circle-exclamation run-head-ico is-error"></i>
        : <i className="fa-solid fa-circle-notch fa-spin run-head-ico is-run"></i>;

  return (
    <div className="run-overlay">
      <div className="run-modal" role="dialog" aria-label={isPatch ? 'Patching event' : 'Creating event'}>
        <div className="run-head">
          {statusIcon}
          <div className="title">{title}</div>
          <div className="sub">{recipe.environment.id} · org {recipe.environment.organizationId} · {formatElapsed(elapsedSec)}</div>
        </div>
        <div className="run-progress-wrap">
          <div className="run-progress-meta">
            <span className="run-progress-phase">{phaseLabel}</span>
            <span className="run-progress-pct">{progress}%</span>
          </div>
          <div
            className={`run-progress ${isRunning ? 'is-running' : ''} ${isError ? 'is-error' : ''} ${isCancelled ? 'is-cancelled' : ''} ${isSuccess ? 'is-success' : ''}`}
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progress}
          >
            <div className="bar" style={{ width: `${progress}%` }}></div>
          </div>
        </div>
        <div className="run-body" ref={bodyRef}>
          {lines.map((l, i) => (
            <div key={`${l.ts}-${l.tag}-${i}`} className={`run-line ${l.kind}`}>
              <span className="ts">{l.ts}</span>
              <span className="ico">{renderIcon(l.kind, i)}</span>
              <span className="msg"><span className="tag">{l.tag}</span>{l.msg}</span>
            </div>
          ))}

          {(isSuccess || isError || isCancelled) && (
            <div className={`run-result ${isError ? 'is-error' : ''} ${isCancelled ? 'is-cancelled' : ''}`}>
              <div className="run-result-head">
                <div className="run-result-title">{isSuccess ? (isPatch ? 'Patched event summary' : 'Created event summary') : 'Run outcome'}</div>
                <div className="run-result-sub">
                  {isCancelled
                    ? (isPatch ? 'Patch was stopped. Any already-applied changes remain on the target event.' : 'Creation was stopped. Any partially created event resources remain in ClickBid.')
                    : isKeywordConflict
                      ? `The keyword "${recipe.event.slug}" is already taken in this ClickBid environment. Close this modal, change the Event keyword in Event Details, and run Create again.`
                      : isError
                        ? 'The modal stayed open so QA can review the failure.'
                        : 'Use these exact values for QA verification and handoff.'}
                </div>
              </div>
              <div className="run-result-grid">
                <div className="run-result-card">
                  <label>Status</label>
                  <div>{isCancelled ? 'Cancelled' : isError ? 'Failed' : isPatch ? 'Patch applied' : verificationError ? 'Created with verification warning' : 'Created and verified'}</div>
                </div>
                <div className="run-result-card">
                  <label>Environment</label>
                  <div>{recipe.environment.id}</div>
                </div>
                <div className="run-result-card">
                  <label>Keyword</label>
                  <div>{effectiveSlug}</div>
                </div>
                <div className="run-result-card">
                  <div className="run-card-head">
                    <label>Event ID</label>
                    {result?.eventId && (
                      <button type="button" className="run-copy-chip" onClick={() => copyFieldValue('id', result.eventId)} title="Copy Event ID">
                        <i className={`fa-solid ${copiedField === 'id' ? 'fa-check' : 'fa-copy'}`}></i>
                        {copiedField === 'id' ? 'Copied' : 'Copy'}
                      </button>
                    )}
                  </div>
                  <div>{result?.eventId || 'Unavailable'}</div>
                </div>
                <div className="run-result-card run-result-card-wide">
                  <div className="run-card-head">
                    <label>Admin URL</label>
                    {result?.adminUrl && (
                      <div className="run-card-actions">
                        <a className="run-copy-chip" href={result.adminUrl} target="_blank" rel="noreferrer" title="Open Admin URL">
                          <i className="fa-solid fa-arrow-up-right-from-square"></i> Open
                        </a>
                        <button type="button" className="run-copy-chip" onClick={() => copyFieldValue('admin', result.adminUrl)} title="Copy Admin URL">
                          <i className={`fa-solid ${copiedField === 'admin' ? 'fa-check' : 'fa-copy'}`}></i>
                          {copiedField === 'admin' ? 'Copied' : 'Copy'}
                        </button>
                      </div>
                    )}
                  </div>
                  <div>{result?.adminUrl || 'Unavailable'}</div>
                </div>
                <div className="run-result-card run-result-card-wide">
                  <div className="run-card-head">
                    <label>Public URL</label>
                    {result?.publicUrl && (
                      <div className="run-card-actions">
                        <a className="run-copy-chip" href={result.publicUrl} target="_blank" rel="noreferrer" title="Open Public URL">
                          <i className="fa-solid fa-arrow-up-right-from-square"></i> Open
                        </a>
                        <button type="button" className="run-copy-chip" onClick={() => copyFieldValue('public', result.publicUrl)} title="Copy Public URL">
                          <i className={`fa-solid ${copiedField === 'public' ? 'fa-check' : 'fa-copy'}`}></i>
                          {copiedField === 'public' ? 'Copied' : 'Copy'}
                        </button>
                      </div>
                    )}
                  </div>
                  <div>{result?.publicUrl || 'Unavailable'}</div>
                </div>
                <div className="run-result-card">
                  <label>{isPatch ? 'Bidders added' : 'Bidders'}</label>
                  <div>{isPatch ? (result?.biddersAdded ?? 0) : recipe.bidders.count}</div>
                </div>
                <div className="run-result-card">
                  <label>{isPatch ? 'Items added' : 'Items'}</label>
                  <div>{isPatch ? (result?.itemsAdded ?? 0) : recipe.items.count}</div>
                </div>
                <div className="run-result-card run-result-card-wide">
                  <label>{isPatch ? 'Sections applied' : 'Verification'}</label>
                  <div>
                    {isPatch
                      ? (isCancelled ? 'Stopped before completion.' : isError ? error : (result?.sectionsApplied || []).join(', ') || 'None')
                      : (isCancelled ? 'Stopped before completion.' : isError ? error : verificationError || 'Counts verified by the creation engine.')}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
        <div className="run-foot">
          <div className="left">{footerText}</div>
          {isRunning ? (
            <>
              <button className="btn btn-danger-outline" onClick={handleCancelRun} disabled={cancelling} title="Abort in-flight requests and stop background browser checkout">
                <i className={`fa-solid ${cancelling ? 'fa-spinner fa-spin' : 'fa-stop'}`}></i> {cancelling ? 'Cancelling…' : 'Cancel run'}
              </button>
              <button className="btn btn-outline" onClick={handleClose}>Hide</button>
              <button className="btn btn-outline" onClick={copyDebugReport} title="Copy a full debug report (UI log + proxy log) to send for troubleshooting">
                <i className="fa-solid fa-bug"></i> {reportState === 'copied' ? 'Copied' : 'Copy debug report'}
              </button>
            </>
          ) : (
            <>
              <button className="btn btn-outline" onClick={onClose}>Close</button>
              <button className="btn btn-outline" onClick={copyDebugReport} title="Copy a full debug report (UI log + proxy log) to send for troubleshooting">
                <i className="fa-solid fa-bug"></i> {reportState === 'copied' ? 'Copied' : 'Copy debug report'}
              </button>
              {isSuccess && !isPatch && onCreateAnother && (
                <button className="btn btn-lime" onClick={onCreateAnother} title="Close and roll a fresh random event name and keyword">
                  <i className="fa-solid fa-dice"></i> Create another
                </button>
              )}
              <button className="btn btn-primary" onClick={copySummary} disabled={!isSuccess} title={isSuccess ? 'Copy created event summary' : 'Copy is only available after a successful create'}>
                <i className="fa-regular fa-copy"></i> {copyState === 'copied' ? 'Copied' : 'Copy summary'}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
