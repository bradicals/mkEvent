// Main app — QA event creator settings-only layout.

import React, { useEffect, useMemo, useRef, useState } from 'react';
import EVENT_MODEL from '../shared/event-model.js';
import BLUEPRINT_HYDRATOR from '../shared/blueprint-hydrator.js';
import clickbidMarkUrl from '../../assets/clickbid-mark.png';
import {
  AuctionSettingsBody,
  BasicsBody,
  BiddersBody,
  EnvironmentBody,
  ItemsBody,
  PostCreateActivityBody,
  SettingsBody,
  Switch,
  TicketPagesBody,
} from './sections.jsx';
import { RunModal } from './create-runner.jsx';
import STOCKED_RECIPE from './stocked-recipe.json';
// Side-effect import: wizard.js sets globalThis.WIZARD for the browser bundle
// (see wizard.js for why a plain `import * as WIZARD`/default import doesn't work here).
import './wizard.js';
const WIZARD = globalThis.WIZARD;

function cloneDefaultConfig() {
  return JSON.parse(JSON.stringify(EVENT_MODEL.DEFAULT_CONFIG));
}

function settingsKey() {
  return EVENT_MODEL.LOCAL_SETTINGS_KEY_PREFIX;
}

function legacySettingsKey(env) {
  return `mkEvent.localSettings.v2.${env || 'stage'}`;
}

// Encrypted settings store (issue #10): in Electron, connection settings
// (tokens + admin credentials) are stored via safeStorage instead of plaintext
// localStorage. Plain-browser dev (no preload) or an OS without encryption
// support falls back to the old localStorage behavior.
const SECURE = window.mkEventDesktop?.secureSettings;
const SECURE_ON = Boolean(SECURE?.isAvailable?.());

// When the encrypted store exists but couldn't be decrypted (transient DPAPI
// hiccup), block all saves for this session — otherwise the auto-save effect
// would overwrite the still-valid file with defaults (issue #15).
let secureLoadFailed = false;

function loadSecureSettings() {
  const result = SECURE.load();
  if (result && !result.ok) {
    secureLoadFailed = true;
    console.warn('mkEvent secure settings could not be decrypted; saving is disabled this session to protect the stored copy.');
  }
  return result?.json ?? null;
}

function readPlaintextSettings(env) {
  return window.localStorage?.getItem(settingsKey())
    || window.localStorage?.getItem(legacySettingsKey(env))
    || window.localStorage?.getItem('mkEvent.localSettings.v1');
}

function purgePlaintextSettings() {
  try {
    const doomed = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i);
      if (key && key.startsWith('mkEvent.localSettings')) doomed.push(key);
    }
    doomed.forEach((key) => window.localStorage.removeItem(key));
  } catch (_) { /* ignore */ }
}

function loadInitialConfig() {
  const defaults = cloneDefaultConfig();
  try {
    let saved = SECURE_ON ? loadSecureSettings() : null;
    if (!saved && !secureLoadFailed) {
      saved = readPlaintextSettings(defaults.api.env);
      if (saved && SECURE_ON) {
        // One-time migration: move plaintext settings into the encrypted
        // store; only delete the plaintext copies once the save is confirmed.
        if (SECURE.save(saved) === true) purgePlaintextSettings();
      }
    }
    return saved ? EVENT_MODEL.importLocalSettings(defaults, JSON.parse(saved)) : defaults;
  } catch (error) {
    console.warn('Could not load mkEvent local settings:', error);
    return defaults;
  }
}

function saveLocalSettings(cfg) {
  try {
    if (SECURE_ON && secureLoadFailed) return;
    const json = JSON.stringify(EVENT_MODEL.exportLocalSettings(cfg));
    if (SECURE_ON) SECURE.save(json);
    else window.localStorage?.setItem(settingsKey(), json);
  } catch (error) {
    console.warn('Could not save mkEvent local settings:', error);
  }
}

function loadPresetLibrary() {
  try {
    const raw = window.localStorage?.getItem(EVENT_MODEL.LOCAL_PRESET_LIBRARY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    const presets = Array.isArray(parsed?.presets) ? parsed.presets : [];
    return presets
      .filter((preset) => preset && preset.id && preset.name && preset.data)
      .map((preset) => ({
        id: String(preset.id),
        name: String(preset.name),
        data: preset.data,
      }));
  } catch (error) {
    console.warn('Could not load mkEvent presets:', error);
    return [];
  }
}

function savePresetLibrary(presets) {
  try {
    window.localStorage?.setItem(EVENT_MODEL.LOCAL_PRESET_LIBRARY_KEY, JSON.stringify({
      version: EVENT_MODEL.LOCAL_PRESET_VERSION,
      presets,
    }));
  } catch (error) {
    console.warn('Could not save mkEvent presets:', error);
  }
}

const RECENT_EVENTS_STORAGE_KEY = 'mkEvent.recentEvents.v1';
const MAX_RECENT_EVENTS = 20;

function loadRecentEvents() {
  try {
    const raw = window.localStorage?.getItem(RECENT_EVENTS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.slice(0, MAX_RECENT_EVENTS) : [];
  } catch (_) {
    return [];
  }
}

function saveRecentEvents(items) {
  try {
    window.localStorage?.setItem(RECENT_EVENTS_STORAGE_KEY, JSON.stringify((items || []).slice(0, MAX_RECENT_EVENTS)));
  } catch (_) { /* ignore */ }
}

function useConfig() {
  const [cfg, setCfgRaw] = useState(() => EVENT_MODEL.raiseTicketAvailabilityForPurchases(loadInitialConfig()));
  // Every config change passes through here, so a ticket or sponsorship limit that the seeded
  // purchases would exceed is raised in the form straight away. raiseTicketLimits: false is for
  // an Availability field mid-typing, where a raise would move the number under the cursor; that
  // field raises when it loses focus instead.
  const setCfg = (update, { raiseTicketLimits = true } = {}) => setCfgRaw((current) => {
    let next = typeof update === 'function' ? update(current) : update;
    if (next.items !== current.items && typeof EVENT_MODEL.pruneTicketPagesForItems === 'function') {
      const pruned = EVENT_MODEL.pruneTicketPagesForItems(next.ticketPages, next.items);
      if (pruned.drops.length > 0) {
        next = { ...next, ticketPages: pruned.ticketPages };
      }
    }
    if (!raiseTicketLimits) return next;
    // Only re-normalize ticket limits when ticket pages or activity actually changed (not on every unrelated keystroke).
    if (next.ticketPages === current.ticketPages && next.postCreateActivity === current.postCreateActivity) {
      return next;
    }
    return EVENT_MODEL.raiseTicketAvailabilityForPurchases(next);
  });

  // Debounce saves so typing in Settings/API fields doesn't trigger synchronous
  // IPC + DPAPI encryption + disk rename on every single keystroke.
  const latestCfgRef = useRef(cfg);
  latestCfgRef.current = cfg;
  const saveTimerRef = useRef(null);
  const flushSave = (targetCfg) => {
    if (saveTimerRef.current) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    saveLocalSettings(targetCfg || latestCfgRef.current);
  };
  useEffect(() => {
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      saveLocalSettings(latestCfgRef.current);
    }, 250);
    return () => {
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    };
  }, [cfg.api]);
  useEffect(() => {
    const onBeforeUnload = () => flushSave(latestCfgRef.current);
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  const switchEnv = (newEnv) => {
    setCfg(current => {
      flushSave(current);
      const nextBase = {
        ...current,
        api: {
          ...current.api,
          ...EVENT_MODEL.environmentPatch(newEnv),
        },
      };
      try {
        // Same rule as loadInitialConfig: after a decrypt failure the encrypted
        // store stays authoritative — don't fall back to plaintext.
        const saved = (SECURE_ON ? loadSecureSettings() : null)
          || (secureLoadFailed ? null : readPlaintextSettings(newEnv));
        if (saved) {
          return EVENT_MODEL.importLocalSettings(nextBase, JSON.parse(saved));
        }
      } catch (_) { /* ignore parse errors */ }
      return EVENT_MODEL.importLocalSettings(nextBase, EVENT_MODEL.exportLocalSettings(current));
    });
  };

  const saveApiProfile = () => setCfg(current => EVENT_MODEL.saveApiProfile(current));
  const loadApiProfile = (profileId) => setCfg(current => EVENT_MODEL.applyApiProfile(current, profileId));
  const deleteApiProfile = (profileId) => setCfg(current => EVENT_MODEL.deleteApiProfile(current, profileId));

  const setSection = (key) => (patch, options) => setCfg(c => ({ ...c, [key]: { ...c[key], ...patch } }), options);
  return [cfg, setSection, setCfg, switchEnv, saveApiProfile, loadApiProfile, deleteApiProfile];
}

function TitleBar() {
  const controls = window.mkEventDesktop?.windowControls;
  const [maximized, setMaximized] = useState(false);
  useEffect(() => controls?.onMaximizedChange?.(setMaximized), []);
  if (!controls) return null; // plain-browser dev has native chrome already

  return (
    <div className="titlebar">
      <div className="titlebar-title">mkEvent</div>
      <div className="titlebar-controls">
        <button type="button" className="titlebar-btn" onClick={() => controls.minimize()} aria-label="Minimize">
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <line x1="1" y1="5" x2="9" y2="5" stroke="currentColor" strokeWidth="1.1" />
          </svg>
        </button>
        <button type="button" className="titlebar-btn" onClick={() => controls.maximizeToggle()} aria-label={maximized ? 'Restore' : 'Maximize'}>
          {maximized ? (
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <rect x="1.5" y="3" width="5.5" height="5.5" fill="none" stroke="currentColor" strokeWidth="1.1" />
              <path d="M3 3V1.5h5.5V7H7" fill="none" stroke="currentColor" strokeWidth="1.1" />
            </svg>
          ) : (
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <rect x="1.5" y="1.5" width="7" height="7" fill="none" stroke="currentColor" strokeWidth="1.1" />
            </svg>
          )}
        </button>
        <button type="button" className="titlebar-btn titlebar-close" onClick={() => controls.close()} aria-label="Close">
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <line x1="1.5" y1="1.5" x2="8.5" y2="8.5" stroke="currentColor" strokeWidth="1.2" />
            <line x1="8.5" y1="1.5" x2="1.5" y2="8.5" stroke="currentColor" strokeWidth="1.2" />
          </svg>
        </button>
      </div>
    </div>
  );
}

function hostLabelFromUrl(baseUrl) {
  try {
    return new URL(String(baseUrl || '')).hostname || 'cbo.bid';
  } catch (_) {
    return 'cbo.bid';
  }
}

function AppTop({ cfg, orgName, mode, onSwitchMode, recentCount, onOpenHistory, onOpenSettings }) {
  const apiConnected = Boolean(cfg.api.orgToken && cfg.api.organizationId);
  const orgBadge = orgName ? `${orgName} (#${cfg.api.organizationId})` : `org ${cfg.api.organizationId}`;
  return (
    <div className="app-top">
      <div className="app-top-logo">
        <img src={clickbidMarkUrl} alt="ClickBid" />
        <span className="divider"></span>
        <span className="product">mkEvent <span>· QA event creator · v{__APP_VERSION__}</span></span>
      </div>
      <div className="mode-switch" role="group" aria-label="Workspace mode">
        <button
          type="button"
          className={`mode-switch-btn ${mode === 'create' ? 'is-active' : ''}`}
          onClick={() => onSwitchMode('create')}
        >
          <i className="fa-solid fa-plus" /> Create
        </button>
        <button
          type="button"
          className={`mode-switch-btn ${mode === 'patch' ? 'is-active' : ''}`}
          onClick={() => onSwitchMode('patch')}
        >
          <i className="fa-solid fa-wrench" /> Edit / Patch
        </button>
      </div>
      <div className="app-top-right">
        <button
          type="button"
          className={`api-pill ${apiConnected ? 'connected' : ''}`}
          onClick={onOpenSettings}
          title="Open connection settings (Ctrl+,)"
        >
          <span className="dot"></span>
          {apiConnected ? `${cfg.api.env} · ${orgBadge}` : 'API settings needed'}
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-sm history-trigger"
          onClick={onOpenHistory}
          title="Recent created events"
          aria-label="Recent created events"
        >
          <i className="fa-solid fa-clock-rotate-left"></i>
          {recentCount > 0 && <span className="history-badge">{recentCount}</span>}
        </button>
        {/* Docs button hidden until documentation is ready */}
        <button type="button" className="btn btn-ghost btn-sm" onClick={onOpenSettings} title="Settings (Ctrl+,)" aria-label="Settings"><i className="fa-solid fa-gear"></i></button>
      </div>
    </div>
  );
}

function PresetPicker({ presets, selectedPresetId, onSelectPreset }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);
  const selected = (presets || []).find((preset) => preset.id === selectedPresetId);
  const label = selected?.name || 'Load saved preset…';

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event) => {
      if (!rootRef.current?.contains(event.target)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [open]);

  return (
    <div className="preset-picker" ref={rootRef}>
      <button type="button" className={`preset-picker-trigger ${open ? 'is-open' : ''}`} onClick={() => setOpen((current) => !current)}>
        <span>{label}</span>
        <i className="fa-solid fa-chevron-down"></i>
      </button>
      {open && (
        <div className="preset-picker-menu">
          <button
            type="button"
            className={`preset-picker-item ${!selectedPresetId ? 'is-active' : ''}`}
            onClick={() => {
              onSelectPreset('');
              setOpen(false);
            }}
          >
            Current unsaved config
          </button>
          {(presets || []).map((preset) => (
            <button
              key={preset.id}
              type="button"
              className={`preset-picker-item ${selectedPresetId === preset.id ? 'is-active' : ''}`}
              onClick={() => {
                onSelectPreset(preset.id);
                setOpen(false);
              }}
            >
              {preset.name}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function PresetNameModal({ initialName, onSave, onCancel }) {
  const [name, setName] = useState(initialName || '');
  const inputRef = useRef(null);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, []);

  useEffect(() => {
    const onKeyDown = (event) => { if (event.key === 'Escape') onCancel(); };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onCancel]);

  const trimmed = name.trim();
  const submit = (event) => {
    event.preventDefault();
    if (!trimmed) return;
    onSave(trimmed);
  };

  return (
    <div className="preset-modal-overlay" onMouseDown={onCancel}>
      <form className="preset-modal" role="dialog" aria-label="Save preset" onMouseDown={(event) => event.stopPropagation()} onSubmit={submit}>
        <div className="preset-modal-head">
          <h2><i className="fa-regular fa-bookmark"></i> Save preset</h2>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel} aria-label="Close"><i className="fa-solid fa-xmark"></i></button>
        </div>
        <div className="preset-modal-body">
          <div className="field">
            <label htmlFor="preset-name-input">Preset name</label>
            <input
              id="preset-name-input"
              ref={inputRef}
              type="text"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="e.g. QA Preset"
            />
            <div className="help">Saving with an existing name overwrites that preset.</div>
          </div>
        </div>
        <div className="preset-modal-foot">
          <button type="button" className="btn btn-outline" onClick={onCancel}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={!trimmed}>Save preset</button>
        </div>
      </form>
    </div>
  );
}

function BlueprintModal({ blueprint, sourceEvent, onClose, onCloneIntoCreator, onExportJson }) {
  const [cloneName, setCloneName] = useState(() => EVENT_MODEL.randomEventName());
  const [cloneSlug, setCloneSlug] = useState(() => '');
  const [slugTouched, setSlugTouched] = useState(false);
  const [copied, setCopied] = useState(false);

  const effectiveSlug = slugTouched
    ? EVENT_MODEL.slugifyForClickBid(cloneSlug)
    : EVENT_MODEL.slugifyForClickBid(cloneName);

  const rollRandomName = () => {
    const next = EVENT_MODEL.randomEventName();
    setCloneName(next);
    setSlugTouched(false);
    setCloneSlug('');
  };

  useEffect(() => {
    const onKeyDown = (event) => { if (event.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const jsonText = useMemo(() => JSON.stringify(blueprint, null, 2), [blueprint]);
  const copyJson = async () => {
    try {
      await navigator.clipboard.writeText(jsonText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch (_) { /* ignore */ }
  };

  const captured = blueprint?.coverage?.captured || [];
  const notCaptured = blueprint?.coverage?.notCaptured || [];
  const bidderCount = blueprint?.bidders?.summary?.totalCount || 0;
  const cohortCount = blueprint?.bidders?.cohorts?.length || 0;
  const itemCount = blueprint?.items?.summary?.totalCount || 0;
  const shapeCount = blueprint?.items?.shapes?.length || 0;
  const ticketPageCount = blueprint?.ticketPages?.length || 0;
  const tableCount = blueprint?.tableSeating?.tableCount || 0;

  return (
    <div className="preset-modal-overlay" onMouseDown={onClose}>
      <div className="preset-modal blueprint-modal" role="dialog" aria-label="Zero-PII Event Blueprint" onMouseDown={(e) => e.stopPropagation()}>
        <div className="preset-modal-head">
          <h2>
            <i className="fa-solid fa-shield-halved" style={{ color: 'var(--ok-fg)' }} /> Zero-PII Event Blueprint
          </h2>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close">
            <i className="fa-solid fa-xmark" />
          </button>
        </div>
        <div className="preset-modal-body blueprint-modal-body">
          <div className="blueprint-banner">
            <i className="fa-solid fa-circle-check" />
            <div>
              <strong>Zero-PII Verified</strong> — Captured shape only from <code>{blueprint?.source?.environment}</code>
              {sourceEvent?.id ? ` (#${sourceEvent.id})` : ''}. No real names, emails, phones, addresses, item copy, or card data were copied.
            </div>
          </div>

          <div className="blueprint-stats">
            <div className="blueprint-stat">
              <label>Bidders</label>
              <strong>{bidderCount}</strong>
              <small>{cohortCount} state cohort{cohortCount === 1 ? '' : 's'}</small>
            </div>
            <div className="blueprint-stat">
              <label>Items</label>
              <strong>{itemCount}</strong>
              <small>{shapeCount} structural shape{shapeCount === 1 ? '' : 's'}</small>
            </div>
            <div className="blueprint-stat">
              <label>Ticket pages</label>
              <strong>{ticketPageCount}</strong>
              <small>{blueprint?.auctionSettings ? 'Auction settings captured' : 'Settings need admin creds'}</small>
            </div>
            <div className="blueprint-stat">
              <label>Tables / Activity</label>
              <strong>{tableCount} tbl · {blueprint?.activityShape?.auctionActivity?.totalBids || 0} bids</strong>
              <small>{blueprint?.activityShape?.ticketPurchases?.total || 0} reg · {blueprint?.activityShape?.donationActivity?.totalDonations || 0} don</small>
            </div>
          </div>

          <div className="blueprint-coverage">
            <div>
              <span className="blueprint-cov-label">Captured:</span>
              {captured.map((k) => <span key={k} className="patch-pill is-on">{k}</span>)}
            </div>
            {notCaptured.length > 0 && (
              <div>
                <span className="blueprint-cov-label">Not captured:</span>
                {notCaptured.map((k) => <span key={k} className="patch-pill">{k}</span>)}
              </div>
            )}
          </div>

          <div className="form-grid" style={{ gap: 10 }}>
            <div className="field">
              <label>New event name <span className="req">*</span></label>
              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  type="text"
                  value={cloneName}
                  onChange={(e) => setCloneName(e.target.value)}
                  placeholder="Enter new event name"
                />
                <button type="button" className="btn btn-outline btn-sm" onClick={rollRandomName} title="Roll random event name">
                  <i className="fa-solid fa-dice" />
                </button>
              </div>
            </div>
            <div className="field">
              <label>New keyword (slug) <span className="req">*</span></label>
              <input
                type="text"
                value={slugTouched ? cloneSlug : effectiveSlug}
                onChange={(e) => { setSlugTouched(true); setCloneSlug(e.target.value); }}
                placeholder="neweventkeyword"
              />
            </div>
          </div>

          <details className="blueprint-json-details">
            <summary>Inspect sanitized EventBlueprint JSON ({jsonText.length.toLocaleString()} chars)</summary>
            <pre className="blueprint-json-pre">{jsonText}</pre>
          </details>
        </div>
        <div className="preset-modal-foot">
          <button type="button" className="btn btn-outline" onClick={copyJson}>
            <i className={`fa-solid ${copied ? 'fa-check' : 'fa-copy'}`} /> {copied ? 'Copied JSON' : 'Copy JSON'}
          </button>
          <button type="button" className="btn btn-outline" onClick={onExportJson}>
            <i className="fa-solid fa-file-export" /> Export JSON
          </button>
          <div className="grow" />
          <button
            type="button"
            className="btn btn-lime"
            disabled={!cloneName.trim() || !effectiveSlug}
            onClick={() => onCloneIntoCreator({ name: cloneName.trim(), slug: effectiveSlug })}
          >
            <i className="fa-solid fa-clone" /> Clone into Creator
          </button>
        </div>
      </div>
    </div>
  );
}

function StepRail({ cfg, mode, targetEvent, patchSections, slugCheck, step, onJump }) {
  const isPatch = mode === 'patch';
  const ready = isPatch
    ? (Boolean(cfg.api?.organizationId && cfg.api?.orgToken && targetEvent?.id) ? 1 : 0) + WIZARD.selectedPatchCount(patchSections)
    : WIZARD.readyCount(cfg, slugCheck);
  const totalCount = isPatch ? WIZARD.PATCH_SECTIONS.length + 1 : WIZARD.STEPS.length;
  const pct = isPatch
    ? (WIZARD.canPatchEvent(cfg, targetEvent, patchSections) ? 100 : (targetEvent?.id ? 50 : 10))
    : (ready / WIZARD.STEPS.length) * 100;
  return (
    <aside className="wiz-rail">
      <div className="wiz-rail-head">
        <div className="wiz-eyebrow">{isPatch ? 'Patch scope' : 'Progress'}</div>
        <div className="wiz-progress" role="progressbar" aria-valuemin={0} aria-valuemax={totalCount} aria-valuenow={ready}>
          <div className={`bar ${(isPatch ? WIZARD.canPatchEvent(cfg, targetEvent, patchSections) : ready === WIZARD.STEPS.length) ? 'is-complete' : ''}`} style={{ width: `${pct}%` }} />
        </div>
        <div className="wiz-progress-label">
          {isPatch
            ? `${targetEvent?.id ? `#${targetEvent.id}` : 'Pick event'} · ${WIZARD.selectedPatchCount(patchSections)} section${WIZARD.selectedPatchCount(patchSections) === 1 ? '' : 's'} selected`
            : `${ready} of ${WIZARD.STEPS.length} steps ready`}
        </div>
      </div>
      <nav className="wiz-rail-items">
        {WIZARD.STEPS.map((s, i) => {
          const active = i === step;
          const patchKey = WIZARD.STEP_TO_PATCH_SECTION[s.id];
          const includedInPatch = isPatch && patchKey && Boolean(patchSections?.[patchKey]);
          const complete = isPatch
            ? !active && (s.id === 'connect' ? Boolean(cfg.api?.organizationId && cfg.api?.orgToken && targetEvent?.id) : includedInPatch)
            : !active && WIZARD.stepReady(cfg, s.id, slugCheck);
          const label = isPatch && s.id === 'review' ? 'Review & patch' : s.title;
          return (
            <button
              key={s.id}
              type="button"
              className={`wiz-rail-item ${active ? 'is-active' : ''} ${complete ? 'is-complete' : ''}`}
              onClick={() => onJump(i)}
            >
              <span className="circle">{complete ? <i className="fa-solid fa-check" /> : s.num}</span>
              <span className="label">{label}</span>
              {includedInPatch && <span className="patch-dot" title="Included in patch" />}
            </button>
          );
        })}
      </nav>
    </aside>
  );
}

function StepCard({ step, mode, children }) {
  const isPatch = mode === 'patch';
  const title = isPatch && step.id === 'review' ? 'Review & apply patch' : step.title;
  const subtitle = isPatch && step.id === 'connect'
    ? 'Select a non-prod environment, organization, and existing target event to patch.'
    : isPatch && step.id === 'review'
      ? 'Confirm which sections will be applied to the target event.'
      : step.subtitle;
  return (
    <div className="wiz-main">
      <div className="wiz-head">
        <div className="wiz-step-eyebrow">Step {step.num} of {WIZARD.STEPS.length}</div>
        <h1 className="wiz-title">{title}</h1>
        <p className="wiz-sub">{subtitle}</p>
      </div>
      <div className="wiz-card">{children}</div>
    </div>
  );
}

function WizardFooter({ step, mode, canSubmit, onBack, onNext, onSkip, onSubmit }) {
  const isFirst = step === 0;
  const isReview = step === WIZARD.STEPS.length - 1;
  const isPatch = mode === 'patch';
  return (
    <div className="wiz-foot">
      <button className="btn btn-outline" disabled={isFirst} onClick={onBack}>
        <i className="fa-solid fa-arrow-left" /> Back
      </button>
      <div className="grow" />
      {!isReview && <button className="btn btn-ghost" onClick={onSkip}>Skip to review</button>}
      {isReview ? (
        <button className="btn btn-lime btn-lg" disabled={!canSubmit} onClick={onSubmit}
          title={canSubmit
            ? (isPatch ? 'Apply patch to target event' : 'Create event')
            : (isPatch ? 'Select a target event and at least one patch section first.' : 'Complete Connect and Event basics first.')}>
          <i className={`fa-solid ${isPatch ? 'fa-wrench' : 'fa-rocket'}`} /> {isPatch ? 'Apply patch' : 'Create event'}
        </button>
      ) : (
        <button className="btn btn-primary" onClick={onNext}>Continue <i className="fa-solid fa-arrow-right" /></button>
      )}
    </div>
  );
}

function OrgEventPicker({
  cfg,
  orgName,
  orgEvents,
  showArchived,
  onToggleShowArchived,
  targetEvent,
  onRefresh,
  onSelectEvent,
  onSnapshotEvent,
  onArchiveEvent,
  onDeleteEvent,
  eventActionState,
  loadingDetail,
}) {
  const [query, setQuery] = useState('');
  const canLoad = Boolean(cfg.api.organizationId && cfg.api.orgToken);
  const busyAction = Boolean(eventActionState?.busy);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (orgEvents.items || []).filter((evt) => {
      if (!showArchived && evt.isArchived) return false;
      if (!q) return true;
      return String(evt.name || '').toLowerCase().includes(q)
        || String(evt.slug || '').toLowerCase().includes(q)
        || String(evt.id || '').includes(q);
    });
  }, [orgEvents.items, query, showArchived]);

  const adminUrl = targetEvent?.slug ? EVENT_MODEL.buildAdminEventUrl(cfg.api.baseUrl, targetEvent.slug) : '';
  const publicUrl = targetEvent?.slug ? EVENT_MODEL.buildPublicEventUrl(cfg.api.baseUrl, targetEvent.slug) : '';
  const orgHeading = orgName
    ? `${orgName} (#${cfg.api.organizationId || '—'})`
    : `org ${cfg.api.organizationId || '—'}`;
  const activeCount = (orgEvents.items || []).filter((e) => !e.isArchived).length;
  const archivedCount = (orgEvents.items || []).filter((e) => e.isArchived).length;

  return (
    <div className="event-picker">
      <div className="event-picker-head">
        <div className="event-picker-title">
          <i className="fa-solid fa-magnifying-glass" />
          Target Event ({cfg.api.env} · {orgHeading})
          {!orgEvents.loading && orgEvents.loadedKey && (
            <span className="patch-pill">
              {activeCount} active{showArchived ? ` · ${archivedCount} archived` : ''}
            </span>
          )}
        </div>
        <div className="event-picker-controls">
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--muted)' }}>
            <input type="checkbox" checked={showArchived} onChange={(e) => onToggleShowArchived?.(e.target.checked)} />
            Show archived
          </label>
          <button type="button" className="btn btn-outline btn-sm" disabled={!canLoad || orgEvents.loading} onClick={onRefresh}>
            <i className={`fa-solid ${orgEvents.loading ? 'fa-spinner fa-spin' : 'fa-rotate'}`} /> {orgEvents.loading ? 'Loading…' : 'Refresh events'}
          </button>
        </div>
      </div>

      {targetEvent?.id && (
        <div className="event-picker-selected-bar">
          <div>
            <strong>Selected:</strong> {targetEvent.name || targetEvent.slug} (<code>{targetEvent.slug}</code> · #{targetEvent.id})
            {targetEvent.isArchived && <span style={{ marginLeft: 6 }}>(archived)</span>}
            {loadingDetail && <span style={{ marginLeft: 8 }}><i className="fa-solid fa-spinner fa-spin" /> Loading details…</span>}
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {adminUrl && (
              <a className="btn btn-outline btn-sm" href={adminUrl} target="_blank" rel="noreferrer">
                <i className="fa-solid fa-arrow-up-right-from-square" /> Admin
              </a>
            )}
            {publicUrl && (
              <a className="btn btn-outline btn-sm" href={publicUrl} target="_blank" rel="noreferrer">
                <i className="fa-solid fa-globe" /> Public
              </a>
            )}
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busyAction}
              onClick={() => onSnapshotEvent?.(targetEvent)}
              title="Read-only Zero-PII snapshot of this event's settings and data shape"
            >
              <i className={`fa-solid ${eventActionState?.busy === 'snapshot' ? 'fa-spinner fa-spin' : 'fa-camera'}`} /> Snapshot (Zero-PII)
            </button>
            {!targetEvent.isArchived && (
              <button
                type="button"
                className="btn btn-outline btn-sm"
                disabled={busyAction}
                onClick={() => onArchiveEvent?.(targetEvent)}
                title="Archive this event in ClickBid to free an active event slot"
              >
                <i className={`fa-solid ${eventActionState?.busy === 'archive' ? 'fa-spinner fa-spin' : 'fa-box-archive'}`} /> Archive
              </button>
            )}
            <button
              type="button"
              className="btn btn-danger-outline btn-sm"
              disabled={busyAction}
              onClick={() => onDeleteEvent?.(targetEvent)}
              title="Permanently delete this event (blocked by ClickBid if it has bids)"
            >
              <i className={`fa-solid ${eventActionState?.busy === 'delete' ? 'fa-spinner fa-spin' : 'fa-trash-can'}`} /> Delete
            </button>
          </div>
        </div>
      )}

      {eventActionState?.message && (
        <div className="help" style={{ color: eventActionState.kind === 'error' ? 'var(--err-fg)' : 'var(--ok-fg)', fontWeight: 600 }}>
          {eventActionState.message}
        </div>
      )}

      <input
        type="text"
        className="event-picker-search"
        placeholder="Filter org events by name, keyword, or ID…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        disabled={!canLoad}
      />

      {!canLoad ? (
        <div className="help">Configure organization ID and org token below (or in Settings) to browse existing non-prod events.</div>
      ) : orgEvents.error ? (
        <div className="help" style={{ color: 'var(--err-fg)' }}>{orgEvents.error}</div>
      ) : orgEvents.loading && filtered.length === 0 ? (
        <div className="help"><i className="fa-solid fa-spinner fa-spin" /> Fetching events from {cfg.api.env}…</div>
      ) : filtered.length === 0 ? (
        <div className="help">No matching events found in org {cfg.api.organizationId}.</div>
      ) : (
        <div className="event-picker-list">
          {filtered.map((evt) => {
            const isSelected = targetEvent?.id === evt.id;
            return (
              <button
                key={evt.id}
                type="button"
                className={`event-picker-item ${isSelected ? 'is-selected' : ''}`}
                onClick={() => onSelectEvent(evt)}
              >
                <div className="event-picker-item-main">
                  <strong>{evt.name || evt.slug}</strong>
                  <div className="event-picker-item-meta">
                    <code>{evt.slug}</code>
                    <span>ID {evt.id}</span>
                    {evt.startDate && <span>{evt.startDate}{evt.endDate ? ` → ${evt.endDate}` : ''}</span>}
                    {evt.isArchived && <span>(archived)</span>}
                  </div>
                </div>
                {isSelected && <i className="fa-solid fa-circle-check" style={{ color: 'var(--ok-fg)' }} />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function cloneData(value) {
  return JSON.parse(JSON.stringify(value));
}

function ConnectStep({
  cfg,
  orgName,
  mode,
  set,
  switchEnv,
  onLoadProfile,
  onOpenSettings,
  onQuickStart,
  activeQuickStart,
  onTest,
  testState,
  testError,
  orgEvents,
  showArchivedEvents,
  onToggleShowArchivedEvents,
  targetEvent,
  onRefreshOrgEvents,
  onSelectTargetEvent,
  onSnapshotTargetEvent,
  onArchiveTargetEvent,
  onDeleteTargetEvent,
  eventActionState,
  loadingEventDetail,
}) {
  const testLabel = { idle: 'Test connection', testing: 'Testing…', ok: 'Connected', fail: 'Failed' }[testState] || 'Test connection';
  const canTest = Boolean(cfg.api.organizationId && cfg.api.orgToken) && testState !== 'testing';
  const activePreset = WIZARD.QUICK_START.find((p) => p.id === activeQuickStart);
  return (
    <>
      {mode !== 'patch' && (
        <div className="quick-start">
          <div className="quick-start-eyebrow">Quick start — prefill a recipe</div>
          <div className="quick-start-chips">
            {WIZARD.QUICK_START.map((p) => (
              <button key={p.id} type="button" className={`quick-chip ${activeQuickStart === p.id ? 'is-active' : ''}`} onClick={() => onQuickStart(p)}>
                <span className="qc-icon"><i className={`fa-solid ${p.icon}`} /></span>
                <span className="qc-text"><strong>{p.name}</strong><small>{p.blurb}</small></span>
              </button>
            ))}
          </div>
          {activePreset && (
            <div className="quick-start-note">
              <i className="fa-solid fa-circle-check" /> Applied <strong>{activePreset.name}</strong> — {activePreset.id === 'stocked'
                ? 'bidders, items, auction settings, ticket pages, and post-create activity are prefilled. Review the steps to tweak.'
                : 'bidder and item counts are prefilled. Review or tweak them on the Bidders and Items steps.'}
            </div>
          )}
        </div>
      )}
      <EnvironmentBody
        data={cfg.api}
        set={set('api')}
        onSwitchEnv={switchEnv}
        onLoadProfile={onLoadProfile}
        orgName={orgName}
        onOpenSettings={onOpenSettings}
      />
      {mode === 'patch' && (
        <OrgEventPicker
          cfg={cfg}
          orgName={orgName}
          orgEvents={orgEvents}
          showArchived={showArchivedEvents}
          onToggleShowArchived={onToggleShowArchivedEvents}
          targetEvent={targetEvent}
          onRefresh={onRefreshOrgEvents}
          onSelectEvent={onSelectTargetEvent}
          onSnapshotEvent={onSnapshotTargetEvent}
          onArchiveEvent={onArchiveTargetEvent}
          onDeleteEvent={onDeleteTargetEvent}
          eventActionState={eventActionState}
          loadingDetail={loadingEventDetail}
        />
      )}
      <div className="test-panel">
        <span className={`test-dot ${testState}`} />
        <div className="test-text">
          <strong>Connection</strong>
          <small>{testState === 'ok' ? 'API responded successfully.' : testState === 'fail' ? (testError || 'Could not reach the API.') : (mode === 'patch' ? 'Verify the org token before patching an event.' : 'Verify the org token before creating an event.')}</small>
        </div>
        <button className="btn btn-outline" disabled={!canTest} onClick={onTest}>
          {testState === 'testing' ? <i className="fa-solid fa-spinner fa-spin" /> : <i className="fa-solid fa-plug-circle-check" />} {testLabel}
        </button>
      </div>
    </>
  );
}

function summarizeAuctionSettingsRow(asCfg) {
  if (!asCfg || asCfg.enabled === false) return 'Off';
  const parts = [];
  if (asCfg.useExistingMerchantAccount) parts.push('Merchant account');
  if (asCfg.maxBidding) parts.push('Max bidding');
  const customTypes = Array.isArray(asCfg.customPaymentTypes) ? asCfg.customPaymentTypes.filter(Boolean) : [];
  if (customTypes.length) parts.push(`${customTypes.length} custom payment type${customTypes.length === 1 ? '' : 's'}`);
  return parts.length ? parts.join(' · ') : 'Enabled (ClickBid defaults)';
}

function summarizePostCreateRow(pca) {
  if (!pca || !pca.enabled) return 'Off';
  const parts = [];
  const tp = pca.ticketPurchases;
  if (tp && tp.enabled !== false && (Number(tp.purchaseCount) || 0) > 0) {
    const cc = Number(tp.paymentMix?.credit_card) || 0;
    parts.push(`${tp.purchaseCount} ticket${tp.purchaseCount === 1 ? '' : 's'}${cc > 0 ? ` (${cc} CC)` : ''}`);
  }
  const au = pca.auctionActivity;
  if (au?.enabled) {
    const totalBids = (Number(au.bidCount) || 0) + (Number(au.maxBidCount) || 0);
    if (totalBids > 0) parts.push(`${totalBids} bid${totalBids === 1 ? '' : 's'}`);
  }
  const dn = pca.donationActivity;
  if (dn?.enabled && (Number(dn.donationCount) || 0) > 0) {
    parts.push(`${dn.donationCount} donation${dn.donationCount === 1 ? '' : 's'}`);
  }
  const bc = pca.butlerCheckouts;
  if (bc?.enabled) {
    const totalButler = Object.values(bc.perType || {}).reduce((sum, n) => sum + Math.max(0, Number(n) || 0), 0);
    if (totalButler > 0) parts.push(`${totalButler} Butler checkout${totalButler === 1 ? '' : 's'}`);
  }
  return parts.length ? parts.join(' · ') : 'Enabled (no activity counts)';
}

function ReviewStep({ summary, cfg, orgName, mode, targetEvent, patchSections, onTogglePatchSection, onJumpStep }) {
  const isPatch = mode === 'patch';
  const hostLabel = hostLabelFromUrl(cfg.api.baseUrl);
  const effectiveSlug = isPatch ? (patchSections?.basics ? cfg.basics.slug : targetEvent?.slug) : cfg.basics.slug;
  const effectiveName = isPatch ? (patchSections?.basics ? cfg.basics.name : targetEvent?.name) : summary.eventName;
  const slugPreview = `${hostLabel}/${effectiveSlug || '—'}`;
  const stepIndexById = (id) => WIZARD.STEPS.findIndex((s) => s.id === id);
  const envSafe = Object.hasOwn(EVENT_MODEL.ENVIRONMENTS, cfg.api.env);

  if (isPatch) {
    const patchRows = [
      ['basics', 'basics', 'fa-signature', 'Event basics', `${cfg.basics.name || '—'} · ${cfg.basics.startDate || 'no dates'}`],
      ['auction', 'auctionSettings', 'fa-sliders', 'Auction settings', summarizeAuctionSettingsRow({ ...cfg.auctionSettings, enabled: true })],
      ['bidders', 'bidders', 'fa-users', 'Add bidders', `+${summary.bidderCount} bidder${summary.bidderCount === 1 ? '' : 's'}`],
      ['items', 'items', 'fa-gavel', 'Add items', `+${summary.itemCount} (${summary.itemBreakdown.silent}S · ${summary.itemBreakdown.live}L · ${summary.itemBreakdown.donation}D · ${summary.itemBreakdown.quantity}Q)`],
      ['tickets', 'ticketPages', 'fa-ticket', 'Add ticket pages', `${summary.ticketPages.pageCount || cfg.ticketPages?.pages?.length || 0} page(s)`],
      ['activity', 'postCreateActivity', 'fa-bolt', 'Run event activity', summarizePostCreateRow({ ...cfg.postCreateActivity, enabled: true })],
    ];
    return (
      <div className="review">
        <div className="review-hero">
          <div className="review-hero-mark"><i className="fa-solid fa-wrench" /></div>
          <div className="review-hero-text">
            <strong>{targetEvent?.id ? `${effectiveName || targetEvent.slug} (#${targetEvent.id})` : 'No target event selected'}</strong>
            <span>{targetEvent?.id ? slugPreview : 'Select an existing event on Step 1 (Connect).'}</span>
          </div>
          <span className={`review-env ${envSafe ? 'ok' : 'warn'}`}>{cfg.api.env}</span>
        </div>
        <div className="review-rows">
          {patchRows.map(([stepId, sectionKey, icon, label, value]) => {
            const on = Boolean(patchSections?.[sectionKey]);
            const targetIdx = stepIndexById(stepId);
            return (
              <div className="review-row" key={sectionKey}>
                <span className="rr-icon"><i className={`fa-solid ${icon}`} /></span>
                <span className="rr-label">{label}</span>
                <span className="rr-value" style={{ opacity: on ? 1 : 0.5 }}>{on ? value : 'Skipped'}</span>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  <button
                    type="button"
                    className={`patch-pill ${on ? 'is-on' : ''}`}
                    onClick={() => onTogglePatchSection?.(sectionKey)}
                    title={on ? `Exclude ${label}` : `Include ${label}`}
                  >
                    {on ? 'Apply' : 'Skip'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => targetIdx >= 0 && onJumpStep?.(targetIdx)}
                  >
                    Edit <i className="fa-solid fa-chevron-right" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  const rows = [
    ['connect', 'fa-server', 'Environment', `${cfg.api.env} · ${orgName ? `${orgName} (#${cfg.api.organizationId || '—'})` : `org ${cfg.api.organizationId || '—'}`}`],
    ['basics', 'fa-signature', 'Event', summary.eventName || 'Untitled event'],
    ['basics', 'fa-link', 'Keyword', slugPreview],
    ['basics', 'fa-calendar', 'Schedule', cfg.basics.startDate ? `${cfg.basics.startDate} ${cfg.basics.startTime || ''}`.trim() : 'Dates not set'],
    ['basics', 'fa-address-card', 'Contact', `${cfg.basics.contactFirstName || ''} ${cfg.basics.contactLastName || ''}`.trim() || '—'],
    ['bidders', 'fa-users', 'Bidders', `${summary.bidderCount}`],
    ['items', 'fa-gavel', 'Items', `${summary.itemCount} (${summary.itemBreakdown.silent}S · ${summary.itemBreakdown.live}L · ${summary.itemBreakdown.donation}D · ${summary.itemBreakdown.quantity}Q)`],
    ['auction', 'fa-sliders', 'Auction settings', summarizeAuctionSettingsRow(cfg.auctionSettings)],
    ['tickets', 'fa-ticket', 'Ticket pages', summary.ticketPages.enabled ? `${summary.ticketPages.pageCount} page${summary.ticketPages.pageCount === 1 ? '' : 's'}` : 'Off'],
    ['activity', 'fa-bolt', 'Post-create activity', summarizePostCreateRow(cfg.postCreateActivity)],
  ];
  return (
    <div className="review">
      <div className="review-hero">
        <div className="review-hero-mark"><i className="fa-solid fa-rocket" /></div>
        <div className="review-hero-text">
          <strong>{summary.eventName || 'Untitled event'}</strong>
          <span>{slugPreview}</span>
        </div>
        <span className={`review-env ${envSafe ? 'ok' : 'warn'}`}>{cfg.api.env}</span>
      </div>
      <div className="review-rows">
        {rows.map(([stepId, icon, label, value]) => {
          const targetIdx = stepIndexById(stepId);
          return (
            <button
              type="button"
              className="review-row is-clickable"
              key={label}
              onClick={() => targetIdx >= 0 && onJumpStep?.(targetIdx)}
              title={`Edit ${label.toLowerCase()}`}
            >
              <span className="rr-icon"><i className={`fa-solid ${icon}`} /></span>
              <span className="rr-label">{label}</span>
              <span className="rr-value">{value}</span>
              <span className="rr-edit">Edit <i className="fa-solid fa-chevron-right" /></span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function normalizeRecentAdminUrl(item) {
  const raw = String(item?.adminUrl || '').trim();
  const slug = String(item?.slug || '').trim();
  if (!raw || !slug) return raw;
  try {
    const parsed = new URL(raw);
    // Upgrade legacy /events/<slug> links (which ClickBid 301s to the ticket page)
    // to the real Event Admin route so History opens straight into Event Admin.
    if (parsed.pathname === `/events/${slug}`) {
      return EVENT_MODEL.buildAdminEventUrl(parsed.origin, slug);
    }
  } catch (_) { /* keep raw */ }
  return raw;
}

function RecentEventsDrawer({ items, onClose, onClear }) {
  const [copiedKey, setCopiedKey] = useState('');

  const copyValue = async (key, text) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((curr) => (curr === key ? '' : curr)), 1600);
    } catch (_) { /* clipboard blocked */ }
  };

  const formatWhen = (iso) => {
    try {
      return new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    } catch (_) {
      return '';
    }
  };

  return (
    <>
      <div className="settings-backdrop" onClick={onClose} />
      <aside className="settings-aside" role="dialog" aria-label="Recent created events">
        <div className="settings-aside-head">
          <h2>Recent events</h2>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {items.length > 0 && (
              <button type="button" className="btn btn-danger-ghost btn-sm" onClick={onClear}>
                <i className="fa-regular fa-trash-can" /> Clear
              </button>
            )}
            <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close recent events">
              <i className="fa-solid fa-xmark" />
            </button>
          </div>
        </div>
        <div className="settings-aside-body">
          {items.length === 0 ? (
            <div className="item-empty">
              <i className="fa-solid fa-clock-rotate-left" />
              No events created yet on this machine. Created events will appear here for quick copy and launch.
            </div>
          ) : (
            <div className="recent-list">
              {items.map((item) => {
                const resolvedAdminUrl = normalizeRecentAdminUrl(item);
                return (
                <div className="recent-card" key={item.id}>
                  <div className="recent-card-head">
                    <div className="recent-card-title">
                      <strong>{item.eventName || item.slug}</strong>
                      <span className="recent-card-meta">
                        <code>{item.slug}</code>
                        {item.eventId ? ` · ID ${item.eventId}` : ''}
                      </span>
                    </div>
                    <span className="recent-env-pill">{item.env}</span>
                  </div>
                  <div className="recent-card-sub">
                    <span>{item.bidderCount || 0} bidders · {item.itemCount || 0} items</span>
                    <span>{formatWhen(item.createdAt)}</span>
                  </div>
                  <div className="recent-card-actions">
                    {resolvedAdminUrl && (
                      <>
                        <a className="btn btn-outline btn-sm" href={resolvedAdminUrl} target="_blank" rel="noreferrer">
                          <i className="fa-solid fa-arrow-up-right-from-square" /> Admin
                        </a>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => copyValue(`${item.id}:admin`, resolvedAdminUrl)}
                        >
                          <i className={`fa-solid ${copiedKey === `${item.id}:admin` ? 'fa-check' : 'fa-copy'}`} />
                          {copiedKey === `${item.id}:admin` ? 'Copied' : 'Copy admin'}
                        </button>
                      </>
                    )}
                    {item.publicUrl && (
                      <>
                        <a className="btn btn-outline btn-sm" href={item.publicUrl} target="_blank" rel="noreferrer">
                          <i className="fa-solid fa-globe" /> Public
                        </a>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => copyValue(`${item.id}:public`, item.publicUrl)}
                        >
                          <i className={`fa-solid ${copiedKey === `${item.id}:public` ? 'fa-check' : 'fa-copy'}`} />
                          {copiedKey === `${item.id}:public` ? 'Copied' : 'Copy public'}
                        </button>
                      </>
                    )}
                  </div>
                </div>
                );
              })}
            </div>
          )}
        </div>
      </aside>
    </>
  );
}

function App() {
  const [cfg, set, setCfg, switchEnv, saveApiProfile, loadApiProfile, deleteApiProfile] = useConfig();
  const [mode, setMode] = useState('create');
  const [targetEvent, setTargetEvent] = useState(null);
  const [orgEvents, setOrgEvents] = useState({ loading: false, error: '', items: [], loadedKey: '' });
  const [showArchivedEvents, setShowArchivedEvents] = useState(false);
  const [detectedOrgName, setDetectedOrgName] = useState('');
  const [eventActionState, setEventActionState] = useState({ busy: '', kind: '', message: '' });
  const [snapshotModal, setSnapshotModal] = useState(null);
  const [loadingEventDetail, setLoadingEventDetail] = useState(false);
  const [patchSections, setPatchSections] = useState(() => ({ ...WIZARD.DEFAULT_PATCH_SECTIONS }));
  const [savedPresets, setSavedPresets] = useState(loadPresetLibrary);
  const [selectedPresetId, setSelectedPresetId] = useState('');
  const [presetNameDraft, setPresetNameDraft] = useState(null);
  const [runRequest, setRunRequest] = useState(null);
  const [testState, setTestState] = useState('idle');
  const [testError, setTestError] = useState('');
  const [slugCheck, setSlugCheck] = useState({ state: 'idle', slug: '', message: '' });
  const [step, setStep] = useState(0);
  const currentStep = WIZARD.STEPS[step];
  const goto = (n) => setStep(Math.max(0, Math.min(WIZARD.STEPS.length - 1, n)));
  const [showSettings, setShowSettings] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [recentEvents, setRecentEvents] = useState(loadRecentEvents);
  const [quickStartId, setQuickStartId] = useState('');
  const closeSettings = () => setShowSettings(false);
  const closeHistory = () => setShowHistory(false);
  const recordCreatedEvent = (entry) => {
    if (!entry) return;
    setRecentEvents((current) => {
      const next = [
        {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          createdAt: new Date().toISOString(),
          ...entry,
        },
        ...current,
      ].slice(0, MAX_RECENT_EVENTS);
      saveRecentEvents(next);
      return next;
    });
  };
  const clearRecentEvents = () => {
    setRecentEvents([]);
    saveRecentEvents([]);
  };
  // First-run guide: shown until an org token exists or the user dismisses it.
  const [guideDismissed, setGuideDismissed] = useState(() => {
    try { return window.localStorage?.getItem('mkEvent.onboarding.firstRunGuideDismissed') === '1'; }
    catch (_) { return true; }
  });
  const dismissGuide = () => {
    setGuideDismissed(true);
    try { window.localStorage?.setItem('mkEvent.onboarding.firstRunGuideDismissed', '1'); } catch (_) { /* ignore */ }
  };
  const [theme, setTheme] = useState(() => {
    let initial = 'light';
    try { initial = window.localStorage?.getItem('mkEvent.onboarding.theme') || 'light'; }
    catch (_) { initial = 'light'; }
    // Apply during render so the saved theme is on the DOM before first paint (no light flash).
    document.documentElement.setAttribute('data-theme', initial);
    return initial;
  });
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try { window.localStorage?.setItem('mkEvent.onboarding.theme', theme); } catch (_) { /* ignore */ }
    try { window.mkEventDesktop?.windowControls?.setTheme?.(theme); } catch (_) { /* ignore */ }
  }, [theme]);
  useEffect(() => { setTestState('idle'); setTestError(''); },
    [cfg.api.env, cfg.api.organizationId, cfg.api.orgToken, cfg.api.baseUrl]);
  useEffect(() => { setSlugCheck({ state: 'idle', slug: '', message: '' }); },
    [cfg.api.env, cfg.api.organizationId, cfg.api.orgToken, cfg.api.baseUrl, cfg.basics.slug]);
  useEffect(() => {
    setTargetEvent(null);
    setDetectedOrgName('');
    setEventActionState({ busy: '', kind: '', message: '' });
    setOrgEvents({ loading: false, error: '', items: [], loadedKey: '' });
  }, [cfg.api.env, cfg.api.organizationId, cfg.api.orgToken, cfg.api.baseUrl]);
  useEffect(() => savePresetLibrary(savedPresets), [savedPresets]);

  const orgName = String(
    detectedOrgName
    || orgEvents.items.find((evt) => evt.organizationName)?.organizationName
    || cfg.api.profileLabel
    || '',
  ).trim();

  const orgEventsKey = `${cfg.api.env}|${cfg.api.organizationId}|${cfg.api.baseUrl}|${showArchivedEvents ? 'all' : 'active'}`;
  const loadOrgEvents = async (includeArchivedOverride) => {
    if (!cfg.api.organizationId || !cfg.api.orgToken) return;
    const includeArchived = typeof includeArchivedOverride === 'boolean' ? includeArchivedOverride : showArchivedEvents;
    const key = `${cfg.api.env}|${cfg.api.organizationId}|${cfg.api.baseUrl}|${includeArchived ? 'all' : 'active'}`;
    setOrgEvents((cur) => ({ ...cur, loading: true, error: '' }));
    try {
      const { events } = await EVENT_MODEL.listOrganizationEvents(cfg.api, { perPage: 500, includeArchived });
      const foundOrgName = events.find((evt) => evt.organizationName)?.organizationName || '';
      if (foundOrgName) setDetectedOrgName(foundOrgName);
      setOrgEvents({ loading: false, error: '', items: events, loadedKey: key });
    } catch (err) {
      setOrgEvents((cur) => ({ ...cur, loading: false, error: err?.message || 'Could not load organization events.', loadedKey: key }));
    }
  };

  useEffect(() => {
    if (mode !== 'patch') return undefined;
    if (!cfg.api.organizationId || !cfg.api.orgToken) return undefined;
    if (orgEvents.loadedKey === orgEventsKey || orgEvents.loading) return undefined;
    const timer = window.setTimeout(() => { loadOrgEvents(); }, 400);
    return () => window.clearTimeout(timer);
  }, [mode, orgEventsKey, cfg.api.orgToken]);

  const handleSnapshotTargetEvent = async (evt) => {
    if (!evt?.id) return;
    if (!cfg.api.organizationId || !cfg.api.orgToken) {
      setEventActionState({ busy: '', kind: 'error', message: 'Organization ID and org token are required to snapshot an event.' });
      return;
    }
    const payload = {
      env: cfg.api.env,
      baseUrl: cfg.api.baseUrl,
      apiBaseUrl: cfg.api.apiBaseUrl || EVENT_MODEL.apiBaseUrlFrom(cfg.api.baseUrl),
      organizationId: cfg.api.organizationId,
      orgToken: cfg.api.orgToken,
      eventId: evt.id,
      eventSlug: evt.slug,
      ...(cfg.api.adminEmail && cfg.api.adminPassword
        ? { adminEmail: cfg.api.adminEmail, adminPassword: cfg.api.adminPassword }
        : {}),
    };
    setEventActionState({ busy: 'snapshot', kind: 'info', message: `Snapshotting shape of #${evt.id} (${evt.slug}) — read-only, zero PII…` });
    try {
      let res;
      try {
        res = await EVENT_MODEL.httpSnapshotEvent(cfg.api.proxyUrl, payload);
      } catch (err) {
        if (!err?.requires2FA || !cfg.api.adminEmail || !cfg.api.adminPassword) throw err;
        setEventActionState({ busy: 'snapshot', kind: 'info', message: `Admin login requires 2FA — opening ${cfg.api.browser} to verify…` });
        await EVENT_MODEL.browserFallbackCaptureSession(cfg.api.proxyUrl, {
          baseUrl: cfg.api.baseUrl,
          organizationId: cfg.api.organizationId,
          browser: cfg.api.browser,
          adminEmail: cfg.api.adminEmail,
          adminPassword: cfg.api.adminPassword,
          headed: true,
        });
        res = await EVENT_MODEL.httpSnapshotEvent(cfg.api.proxyUrl, payload);
      }
      setEventActionState({ busy: '', kind: 'ok', message: `Zero-PII blueprint captured (${res.blueprint?.coverage?.captured?.length || 0} sections).` });
      setSnapshotModal({ blueprint: res.blueprint, sourceEvent: evt });
    } catch (err) {
      setEventActionState({ busy: '', kind: 'error', message: err?.message || 'Could not snapshot event.' });
    }
  };

  const handleCloneBlueprintIntoCreator = ({ name = '', slug = '' } = {}) => {
    if (!snapshotModal?.blueprint) return;
    const hydrated = BLUEPRINT_HYDRATOR.hydrateBlueprintToConfig(cfg, snapshotModal.blueprint, {
      name,
      slug,
      model: EVENT_MODEL,
    });
    setCfg(hydrated.config);
    setSlugCheck({ state: 'idle', slug: '', message: '' });
    setSnapshotModal(null);
    setMode('create');
    setStep(WIZARD.STEPS.findIndex((s) => s.id === 'review'));
  };

  const handleExportBlueprintJson = () => {
    if (!snapshotModal?.blueprint) return;
    const bp = snapshotModal.blueprint;
    const blob = new Blob([JSON.stringify(bp, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${bp.source?.environment || 'event'}-${snapshotModal.sourceEvent?.id || 'snapshot'}.blueprint.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const runOrgEventAction = async (kind, evt) => {
    if (!evt?.id) return;
    if (!cfg.api.adminEmail || !cfg.api.adminPassword) {
      setEventActionState({ busy: '', kind: 'error', message: 'Enter admin email and password in Settings to archive or delete events.' });
      return;
    }
    const label = `${evt.name || evt.slug} (${evt.slug} · #${evt.id})`;
    const promptText = kind === 'delete'
      ? `Permanently delete "${label}" in ${cfg.api.env}?\n\nClickBid will block deletion if the event has bids.`
      : `Archive "${label}" in ${cfg.api.env}?\n\nIt will move out of active events to free an event slot.`;
    if (!window.confirm(promptText)) return;

    const actionFn = kind === 'delete' ? EVENT_MODEL.httpDeleteEvent : EVENT_MODEL.httpArchiveEvent;
    const payload = {
      baseUrl: cfg.api.baseUrl,
      organizationId: cfg.api.organizationId,
      adminEmail: cfg.api.adminEmail,
      adminPassword: cfg.api.adminPassword,
      eventId: evt.id,
    };

    setEventActionState({ busy: kind, kind: 'info', message: `${kind === 'delete' ? 'Deleting' : 'Archiving'} ${evt.slug}…` });
    try {
      let res;
      try {
        res = await actionFn(cfg.api.proxyUrl, payload);
      } catch (err) {
        if (!err?.requires2FA) throw err;
        setEventActionState({ busy: kind, kind: 'info', message: `Admin login requires 2FA — opening ${cfg.api.browser} to verify…` });
        await EVENT_MODEL.browserFallbackCaptureSession(cfg.api.proxyUrl, {
          baseUrl: cfg.api.baseUrl,
          organizationId: cfg.api.organizationId,
          browser: cfg.api.browser,
          adminEmail: cfg.api.adminEmail,
          adminPassword: cfg.api.adminPassword,
          headed: true,
        });
        res = await actionFn(cfg.api.proxyUrl, payload);
      }
      setTargetEvent(null);
      setEventActionState({ busy: '', kind: 'ok', message: res?.message || `Event ${evt.slug} ${kind === 'delete' ? 'deleted' : 'archived'}.` });
      await loadOrgEvents();
    } catch (err) {
      setEventActionState({ busy: '', kind: 'error', message: err?.message || `Could not ${kind} event.` });
    }
  };

  const handleSelectTargetEvent = async (evt) => {
    setTargetEvent(evt);
    if (!evt?.id) return;
    set('basics')({
      ...(evt.name ? { name: evt.name } : {}),
      ...(evt.slug ? { slug: evt.slug } : {}),
      ...(evt.startDate ? { startDate: evt.startDate } : {}),
      ...(evt.endDate ? { endDate: evt.endDate } : {}),
      ...(evt.onCallDate ? { onCallDate: evt.onCallDate } : {}),
      ...(evt.timezone ? { timezone: evt.timezone } : {}),
    });
    setLoadingEventDetail(true);
    try {
      const detail = await EVENT_MODEL.fetchEventDetail(cfg.api, evt.id);
      setTargetEvent(detail);
      set('basics')({
        ...(detail.name ? { name: detail.name } : {}),
        ...(detail.slug ? { slug: detail.slug } : {}),
        ...(detail.startDate ? { startDate: detail.startDate } : {}),
        ...(detail.endDate ? { endDate: detail.endDate } : {}),
        ...(detail.onCallDate ? { onCallDate: detail.onCallDate } : {}),
        ...(detail.timezone ? { timezone: detail.timezone } : {}),
        ...(detail.contactFirstName ? { contactFirstName: detail.contactFirstName } : {}),
        ...(detail.contactLastName ? { contactLastName: detail.contactLastName } : {}),
      });
    } catch (_) {
      // Keep the list-level summary if single-event detail fails
    } finally {
      setLoadingEventDetail(false);
    }
  };

  const togglePatchSection = (sectionKey) => {
    setPatchSections((cur) => ({ ...cur, [sectionKey]: !cur[sectionKey] }));
  };

  useEffect(() => {
    const onKeyDown = (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === ',' && !runRequest) {
        event.preventDefault();
        setShowHistory(false);
        setShowSettings((open) => !open);
        return;
      }
      if (event.key === 'Escape') {
        if (showSettings) closeSettings();
        else if (showHistory) closeHistory();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [showSettings, showHistory, runRequest]);

  // Lock background scroll while a drawer or modal is open.
  const overlayOpen = showSettings || showHistory || Boolean(runRequest) || Boolean(snapshotModal) || presetNameDraft !== null;
  useEffect(() => {
    if (!overlayOpen) return undefined;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = previousOverflow; };
  }, [overlayOpen]);
  const importInputRef = useRef(null);
  // Only build the full recipe (which can generate 500+ bidders/items) when
  // viewing the Review step or actually launching a creation run.
  const isReviewStep = currentStep.id === 'review';
  const summary = useMemo(
    () => (isReviewStep ? EVENT_MODEL.summarizeRecipe(EVENT_MODEL.buildRecipe(cfg)) : null),
    [cfg, isReviewStep],
  );

  const openRunModal = () => {
    const builtRecipe = EVENT_MODEL.buildRecipe(cfg);
    setRunRequest({
      mode,
      targetEvent: mode === 'patch' ? cloneData(targetEvent) : null,
      patchSections: mode === 'patch' ? { ...patchSections } : null,
      config: cloneData(cfg),
      recipe: cloneData(builtRecipe),
    });
  };

  const handleCreateAnother = () => {
    const freshName = EVENT_MODEL.randomEventName();
    const freshSlug = EVENT_MODEL.slugifyForClickBid(freshName);
    setRunRequest(null);
    setSlugCheck({ state: 'idle', slug: '', message: '' });
    set('basics')({ name: freshName, slug: freshSlug });
  };

  const exportRecipe = () => {
    const exportData = EVENT_MODEL.exportRecipeConfig(cfg);
    const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${exportData.event.slug || 'mkEvent-recipe'}.recipe.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const importRecipe = (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const imported = JSON.parse(String(reader.result || '{}'));
        if (BLUEPRINT_HYDRATOR.isEventBlueprint(imported)) {
          setCfg((current) => BLUEPRINT_HYDRATOR.hydrateBlueprintToConfig(current, imported, { model: EVENT_MODEL }).config);
          setMode('create');
          setStep(WIZARD.STEPS.findIndex((s) => s.id === 'review'));
        } else {
          setCfg(current => EVENT_MODEL.importRecipeConfig(current, imported));
        }
      } catch (error) {
        window.alert(`Could not import recipe or blueprint JSON: ${error.message}`);
      } finally {
        event.target.value = '';
      }
    };
    reader.readAsText(file);
  };

  const savePreset = () => {
    const suggestedName = savedPresets.find((preset) => preset.id === selectedPresetId)?.name || cfg.basics.name || 'QA Preset';
    setPresetNameDraft(suggestedName);
  };

  const confirmSavePreset = (rawName) => {
    if (!rawName || !String(rawName).trim()) return;
    const trimmedName = String(rawName).trim();
    const presetData = EVENT_MODEL.exportPresetConfig(cfg, trimmedName);
    const nextId = selectedPresetId && savedPresets.some((preset) => preset.id === selectedPresetId)
      ? selectedPresetId
      : `preset-${Date.now()}`;
    setSavedPresets((current) => {
      const existingIndex = current.findIndex((preset) => preset.id === nextId || preset.name === trimmedName);
      const nextPreset = { id: existingIndex >= 0 ? current[existingIndex].id : nextId, name: trimmedName, data: presetData };
      const next = [...current];
      if (existingIndex >= 0) next[existingIndex] = nextPreset;
      else next.push(nextPreset);
      return next.sort((left, right) => left.name.localeCompare(right.name));
    });
    setSelectedPresetId(nextId);
    setPresetNameDraft(null);
  };

  const loadPreset = (presetId) => {
    setSelectedPresetId(presetId);
    if (!presetId) return;
    const preset = savedPresets.find((entry) => entry.id === presetId);
    if (!preset) return;
    setCfg((current) => EVENT_MODEL.importPresetConfig(current, preset.data));
  };

  const deletePreset = () => {
    if (!selectedPresetId) return;
    setSavedPresets((current) => current.filter((preset) => preset.id !== selectedPresetId));
    setSelectedPresetId('');
  };

  const checkSlugAvailability = async (slugOverride) => {
    const rawSlug = typeof slugOverride === 'string' ? slugOverride : cfg.basics.slug;
    const normalizedSlug = EVENT_MODEL.slugifyForClickBid(rawSlug);
    if (!normalizedSlug) {
      setSlugCheck({ state: 'idle', slug: '', message: '' });
      return null;
    }

    const localErrors = EVENT_MODEL.validateSlug(normalizedSlug);
    if (localErrors.length > 0) {
      const next = { state: 'invalid', slug: normalizedSlug, message: localErrors.join(' ') };
      setSlugCheck(next);
      return next;
    }

    if (!cfg.api.organizationId || !cfg.api.orgToken) {
      const next = { state: 'info', slug: normalizedSlug, message: 'Enter organization ID and org token to check keyword availability.' };
      setSlugCheck(next);
      return next;
    }

    setSlugCheck({ state: 'checking', slug: normalizedSlug, message: 'Checking…' });
    try {
      const result = await EVENT_MODEL.validateEventSlugAvailability(cfg.api, normalizedSlug);
      const next = result.isValid
        ? { state: 'ok', slug: normalizedSlug, message: 'Keyword is available.' }
        : { state: 'taken', slug: normalizedSlug, message: result.reason || 'Keyword is already in use.' };
      setSlugCheck(next);
      return next;
    } catch (error) {
      const next = { state: 'error', slug: normalizedSlug, message: error.message || 'Could not verify keyword availability.' };
      setSlugCheck(next);
      return next;
    }
  };

  const testConnection = async () => {
    if (!cfg.api.orgToken || !cfg.api.organizationId) return;
    setTestState('testing');
    setTestError('');
    const targetUrl = `${cfg.api.apiBaseUrl || EVENT_MODEL.apiBaseUrlFrom(cfg.api.baseUrl)}/organizations/${cfg.api.organizationId}/events?per_page=1`;
    try {
      const result = await EVENT_MODEL.apiProxyCall(cfg.api.proxyUrl, targetUrl, 'GET', {
        'Authorization': `Bearer ${cfg.api.orgToken}`,
        'Accept': 'application/json',
      });
      if (result.status >= 200 && result.status < 300) {
        setTestState('ok');
        try {
          const parsed = JSON.parse(result.body || '{}');
          const first = Array.isArray(parsed) ? parsed[0] : (Array.isArray(parsed?.data) ? parsed.data[0] : null);
          const foundName = String(first?.organization_name || '').trim();
          if (foundName) setDetectedOrgName(foundName);
        } catch (_) { /* ignore */ }
      } else {
        setTestState('fail');
        let body = '';
        try { body = JSON.parse(result.body); } catch (_) { body = result.body; }
        const msg = body?.message || body?.error || `HTTP ${result.status}`;
        setTestError(String(msg).slice(0, 200));
      }
    } catch (error) {
      setTestState('fail');
      setTestError(error.message || 'Proxy unreachable');
    }
  };

  const renderPatchOptIn = (stepId, label) => {
    if (mode !== 'patch') return null;
    const sectionKey = WIZARD.STEP_TO_PATCH_SECTION[stepId];
    if (!sectionKey) return null;
    const included = Boolean(patchSections[sectionKey]);
    return (
      <div className={`patch-optin-banner ${included ? 'is-included' : ''}`}>
        <div>
          <strong>Include {label} in patch</strong>
          <small>{included ? 'This section will be applied when you run the patch.' : 'Skipped by default — turn on to include these changes in the patch.'}</small>
        </div>
        <Switch on={included} onClick={() => togglePatchSection(sectionKey)} />
      </div>
    );
  };

  const renderStepBody = () => {
    switch (currentStep.id) {
      case 'connect':
        return (
          <ConnectStep
            cfg={cfg}
            orgName={orgName}
            mode={mode}
            set={set}
            switchEnv={switchEnv}
            onLoadProfile={loadApiProfile}
            onOpenSettings={() => { setShowHistory(false); setShowSettings(true); }}
            onQuickStart={(preset) => {
              if (preset.id === 'stocked') setCfg((current) => EVENT_MODEL.importRecipeConfig(current, STOCKED_RECIPE));
              else WIZARD.applyQuickStart(setCfg, preset);
              setQuickStartId(preset.id);
            }}
            activeQuickStart={quickStartId}
            onTest={testConnection}
            testState={testState}
            testError={testError}
            orgEvents={orgEvents}
            showArchivedEvents={showArchivedEvents}
            onToggleShowArchivedEvents={(checked) => setShowArchivedEvents(checked)}
            targetEvent={targetEvent}
            onRefreshOrgEvents={() => loadOrgEvents()}
            onSelectTargetEvent={handleSelectTargetEvent}
            onSnapshotTargetEvent={handleSnapshotTargetEvent}
            onArchiveTargetEvent={(evt) => runOrgEventAction('archive', evt)}
            onDeleteTargetEvent={(evt) => runOrgEventAction('delete', evt)}
            eventActionState={eventActionState}
            loadingEventDetail={loadingEventDetail}
          />
        );
      case 'basics':
        return (
          <>
            {renderPatchOptIn('basics', 'Event basics')}
            <BasicsBody data={cfg.basics} baseUrl={cfg.api.baseUrl} set={set('basics')} slugCheck={slugCheck} onCheckSlug={checkSlugAvailability} />
          </>
        );
      case 'bidders':
        return (
          <>
            {renderPatchOptIn('bidders', 'Add bidders')}
            <BiddersBody data={cfg.bidders} set={set('bidders')} />
          </>
        );
      case 'items':
        return (
          <>
            {renderPatchOptIn('items', 'Add items')}
            <ItemsBody data={cfg.items} set={set('items')} />
          </>
        );
      case 'auction':
        return (
          <>
            {renderPatchOptIn('auction', 'Auction settings')}
            <AuctionSettingsBody data={cfg.auctionSettings} bidders={cfg.bidders} set={set('auctionSettings')} />
          </>
        );
      case 'tickets':
        return (
          <>
            {renderPatchOptIn('tickets', 'Add ticket pages')}
            <TicketPagesBody data={cfg.ticketPages} items={cfg.items} set={set('ticketPages')} basics={cfg.basics} api={cfg.api} />
          </>
        );
      case 'activity':
        return (
          <>
            {renderPatchOptIn('activity', 'Run event activity')}
            <PostCreateActivityBody data={cfg.postCreateActivity} ticketPages={cfg.ticketPages} auctionSettings={cfg.auctionSettings} set={set('postCreateActivity')} />
          </>
        );
      case 'review':
        return (
          <ReviewStep
            summary={summary}
            cfg={cfg}
            orgName={orgName}
            mode={mode}
            targetEvent={targetEvent}
            patchSections={patchSections}
            onTogglePatchSection={togglePatchSection}
            onJumpStep={goto}
          />
        );
      default:
        return null;
    }
  };

  const canSubmit = mode === 'patch'
    ? WIZARD.canPatchEvent(cfg, targetEvent, patchSections)
    : WIZARD.canCreateEvent(cfg, slugCheck);

  return (
    <>
      <TitleBar />
      <AppTop
        cfg={cfg}
        orgName={orgName}
        mode={mode}
        onSwitchMode={(nextMode) => { setMode(nextMode); setStep(0); }}
        recentCount={recentEvents.length}
        onOpenHistory={() => { setShowSettings(false); setShowHistory(true); }}
        onOpenSettings={() => { setShowHistory(false); setShowSettings(true); }}
      />
      {!guideDismissed && !cfg.api.orgToken && !showSettings && (
        <div className="coach-mark" role="note" aria-label="First-time setup">
          <span className="coach-arrow" />
          <div className="coach-title"><i className="fa-solid fa-wand-magic-sparkles" /> First-time setup</div>
          <ol>
            <li>Raise your org&apos;s event cap first — creation fails once it&apos;s hit: <span className="coach-path">Organization page → Admin → Organization Settings → <strong>Max # of Active Events</strong></span></li>
            <li>Create and copy an org token: <span className="coach-path">API Settings → Create Token → For: <strong>Organization</strong></span></li>
            <li>Paste it in mkEvent&apos;s <strong>Settings</strong> (the gear above).</li>
          </ol>
          <div className="coach-actions">
            <button className="btn btn-primary btn-sm" onClick={() => setShowSettings(true)}>Open Settings</button>
            <button className="btn btn-ghost btn-sm" onClick={dismissGuide}>Dismiss</button>
          </div>
        </div>
      )}
      <div className="wizard">
        <StepRail cfg={cfg} mode={mode} targetEvent={targetEvent} patchSections={patchSections} slugCheck={slugCheck} step={step} onJump={goto} />
        <StepCard step={currentStep} mode={mode}>
          {renderStepBody()}
          <WizardFooter
            step={step}
            mode={mode}
            canSubmit={canSubmit}
            onBack={() => goto(step - 1)}
            onNext={() => goto(step + 1)}
            onSkip={() => goto(WIZARD.STEPS.length - 1)}
            onSubmit={openRunModal}
          />
        </StepCard>
      </div>
      <input ref={importInputRef} type="file" accept="application/json,.json" onChange={importRecipe} style={{ display: 'none' }} />
      {presetNameDraft !== null && (
        <PresetNameModal initialName={presetNameDraft} onSave={confirmSavePreset} onCancel={() => setPresetNameDraft(null)} />
      )}
      {snapshotModal && (
        <BlueprintModal
          blueprint={snapshotModal.blueprint}
          sourceEvent={snapshotModal.sourceEvent}
          onClose={() => setSnapshotModal(null)}
          onCloneIntoCreator={handleCloneBlueprintIntoCreator}
          onExportJson={handleExportBlueprintJson}
        />
      )}
      {runRequest && (
        <RunModal
          mode={runRequest.mode}
          targetEvent={runRequest.targetEvent}
          patchSections={runRequest.patchSections}
          config={runRequest.config}
          recipe={runRequest.recipe}
          onClose={() => setRunRequest(null)}
          onCreated={recordCreatedEvent}
          onCreateAnother={handleCreateAnother}
        />
      )}
      {showHistory && (
        <RecentEventsDrawer items={recentEvents} onClose={closeHistory} onClear={clearRecentEvents} />
      )}
      {showSettings && (
        <>
          <div className="settings-backdrop" onClick={closeSettings} />
          <aside className="settings-aside" role="dialog" aria-label="Settings">
            <div className="settings-aside-head">
              <h2>Settings</h2>
              <button className="btn btn-ghost btn-sm" onClick={closeSettings} aria-label="Close settings"><i className="fa-solid fa-xmark" /></button>
            </div>
            <div className="settings-aside-body">
              <section className="drawer-section">
                <h3 className="drawer-h">Appearance</h3>
                <div className="theme-toggle" role="group" aria-label="Theme">
                  <button type="button" className={theme === 'light' ? 'is-active' : ''} onClick={() => setTheme('light')}>
                    <i className="fa-solid fa-sun" /> Light
                  </button>
                  <button type="button" className={theme === 'dark' ? 'is-active' : ''} onClick={() => setTheme('dark')}>
                    <i className="fa-solid fa-moon" /> Dark
                  </button>
                </div>
              </section>

              <section className="drawer-section">
                <h3 className="drawer-h">Presets &amp; recipes</h3>
                <div className="drawer-presets">
                  <PresetPicker presets={savedPresets} selectedPresetId={selectedPresetId} onSelectPreset={loadPreset} />
                  <div className="drawer-preset-actions">
                    <button className="btn btn-outline btn-sm" onClick={savePreset}><i className="fa-regular fa-bookmark" /> Save preset</button>
                    <button className="btn btn-outline btn-sm" disabled={!selectedPresetId} onClick={deletePreset}><i className="fa-regular fa-trash-can" /> Delete</button>
                    <button className="btn btn-outline btn-sm" onClick={() => importInputRef.current?.click()}><i className="fa-solid fa-file-import" /> Import recipe</button>
                    <button className="btn btn-outline btn-sm" onClick={exportRecipe}><i className="fa-regular fa-floppy-disk" /> Export recipe</button>
                  </div>
                </div>
              </section>

              <section className="drawer-section">
                <div className="drawer-h-row">
                  <h3 className="drawer-h">Connection</h3>
                  {guideDismissed && !(cfg.api.orgToken && cfg.api.selectedProfileId) && (
                    <button
                      className="btn btn-ghost btn-sm"
                      onClick={() => {
                        setGuideDismissed(false);
                        try { window.localStorage?.removeItem('mkEvent.onboarding.firstRunGuideDismissed'); } catch (_) { /* ignore */ }
                      }}
                    >
                      <i className="fa-solid fa-wand-magic-sparkles" /> Show setup guide
                    </button>
                  )}
                </div>
                <SettingsBody data={cfg.api} set={set('api')} onSwitchEnv={switchEnv} onTestConnection={testConnection} testState={testState} testError={testError} onSaveProfile={saveApiProfile} onLoadProfile={loadApiProfile} onDeleteProfile={deleteApiProfile} guide={!guideDismissed && !(cfg.api.orgToken && cfg.api.selectedProfileId)} />
              </section>
            </div>
          </aside>
        </>
      )}
    </>
  );
}

export default App;
