// Chrome-Band Desktop Band UI Controller (Vanilla ES Module)
// Note: Never declare a top-level `chrome` identifier on WebView2!

import { esc, isScannerEntryBroken, formatTabCloseOutcome, formatWindowTitleTelemetry, renderLiveTabsView, renderInboxTreeView, renderBookmarkTreeView, renderSessionsView, renderScannerView } from './ui.js';
import { SemanticEngine, buildFolderBreadcrumb, deriveShortFolderName } from './semantic.js';
import { installZoomLock } from './zoom-lock.js';

const $ = (id) => document.getElementById(id);

const state = {
  view: 'live',
  search: '',
  scannerFilter: 'all',
  inboxFolderId: '__unsorted__',
  expandedInboxFolders: new Set(['__unsorted__']),
  hasInitializedInboxExpansion: false,
  bookmarkFolderId: null,
  expandedBookmarkFolders: new Set(),
  hasInitializedTreeExpansion: false,
  activeTag: null,
  settings: {
    pairingToken: '',
    bridgePort: 47821,
    theme: 'chromeband-light',
    hideOnClose: true,
    scannerMuted: false,
    privacy: {
      offlineNoBackgroundNetwork: false,
      thirdPartyFaviconLookup: false,
      backgroundHealthAudit: false,
    },
    quietHours: { enabled: false, start: '22:00', end: '08:00' },
    autoSweep: { enabled: false, hours: 24, skipPinned: true, skipAudible: true, folderId: null, allowlistText: '' },
    ai: { provider: 'online', autoFallback: true, summaryType: 'tldr', summaryLength: 'medium' },
    semantic: {
      enabled: false,
      autoFile: false,
      threshold: 88,
      model: 'Xenova/bge-small-en-v1.5',
      embeddingStats: { count: 0, bytes: 0 },
    },
    dock: {
      mode: 'normal',
      style: 'appbar',
      width: 380,
      appBarSupported: true,
    },
  },
  dbPath: '',
  soundsDir: '',
  customSounds: [],
  staleTabCount: 0,
  storageStats: null,
  chromeMemory: null,
  selectedLiveTabIds: new Set(),
  lastSelectedLiveTabId: null,
  live: { connected: false, tabs: [], windows: [], groups: [], duplicateCanonicalUrls: [] },
  inboxItems: [],
  bookmarkItems: [],
  inboxFolders: [],
  bookmarkFolders: [],
  tags: [],
  sessions: [],
  scannerEntries: [],
  pendingSyncCount: 0,
  failedSyncCount: 0,
  reviewSyncCount: 0,
  uncertainSyncCount: 0,
  unresolvedSyncCount: 0,
  syncQueueItems: [],
  bookmarkQuarantine: null,
  hasLegacyBookmarkArchive: { exists: false, items: 0, folders: 0 },
  scannerMetrics: { overdueCount: 0, maxLatenessMs: 0, activeScans: 0 },
};

// Built-in Web Audio chimes + portable custom ./data/sounds/*.wav|.mp3 playback (authenticated — R12)
function playScannerChime(kind = 'chime') {
  if (typeof kind === 'string' && kind.startsWith('file:')) {
    const filename = kind.slice(5);
    const port = state.settings.bridgePort || 47821;
    const tok = state.settings.pairingToken || '';
    const audio = new Audio(
      `http://127.0.0.1:${port}/sound?file=${encodeURIComponent(filename)}&token=${encodeURIComponent(tok)}`
    );
    audio.volume = 0.85;
    audio.play().catch(() => playScannerChime('chime'));
    return;
  }
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const playTone = (freq, start, dur, gainPeak = 0.14) => {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = kind === 'ping' ? 'sine' : 'triangle';
      osc.frequency.setValueAtTime(freq, now + start);
      g.gain.setValueAtTime(0.0001, now + start);
      g.gain.exponentialRampToValueAtTime(gainPeak, now + start + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, now + start + dur);
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start(now + start);
      osc.stop(now + start + dur + 0.02);
    };

    if (kind === 'ping') {
      playTone(880, 0, 0.25, 0.15);
    } else if (kind === 'bell') {
      playTone(659.25, 0, 0.18, 0.12);
      playTone(880, 0.12, 0.18, 0.13);
      playTone(1174.66, 0.24, 0.28, 0.14);
    } else {
      playTone(587.33, 0, 0.2, 0.12);
      playTone(880, 0.11, 0.28, 0.13);
    }
    setTimeout(() => ctx.close().catch(() => {}), 900);
  } catch {
    // ignore audio block
  }
}

function showToast(message, variant = 'success', { undoLabel = 'Undo', onUndo = null } = {}) {
  const stack = $('toastStack');
  const el = document.createElement('div');
  const cls = variant === 'error' ? 'alert-error' : variant === 'warning' ? 'alert-warning' : 'alert-success';
  el.className = `alert ${cls} py-1.5 px-3 text-xs shadow-md pointer-events-auto flex items-center gap-2`;
  const msgSpan = document.createElement('span');
  msgSpan.textContent = message;
  el.appendChild(msgSpan);
  if (typeof onUndo === 'function') {
    const undoBtn = document.createElement('button');
    undoBtn.type = 'button';
    undoBtn.className = 'btn btn-xs btn-ghost h-5 min-h-0 px-1.5 underline font-semibold';
    undoBtn.textContent = undoLabel;
    undoBtn.title = 'Undo this move';
    undoBtn.addEventListener('click', async () => {
      el.remove();
      try {
        await onUndo();
      } catch (err) {
        showToast(String(err?.message || err), 'error');
      }
    });
    el.appendChild(undoBtn);
  }
  stack.appendChild(el);
  setTimeout(() => el.remove(), typeof onUndo === 'function' ? 5500 : 2800);
}

const semanticEngine = new SemanticEngine({
  onStatusChange: () => {
    renderSemanticStatusUI();
  },
  onSuggestionsUpdated: () => {
    if (state.view === 'live' || state.view === 'inbox' || state.view === 'bookmarks') {
      renderContent();
    }
  },
  onSearchUpdated: (res) => {
    if (state.search.trim() && res.query === state.search.trim()) {
      renderContent();
    }
  },
  onAutoFile: async ({ item, folderId, folderName, scorePct }) => {
    await tiny.api.call('updateItem', { id: item.id, patch: { folderId } });
    await refreshBootstrap();
    showToast(`✨ Auto-filed "${item.title.slice(0, 32)}" → ${folderName} (${scorePct}%)`, 'success', {
      onUndo: async () => {
        await tiny.api.call('updateItem', { id: item.id, patch: { folderId: null } });
        await refreshBootstrap();
        showToast('Moved back to Unsorted');
      },
    });
  },
});

function renderSemanticStatusUI() {
  const badge = $('modalSemanticBadge');
  const summary = $('semanticIndexSummary');
  const bar = $('semanticProgressBar');
  const errEl = $('semanticErrorHint');
  const reindexBtn = $('semanticReindexBtn');
  const snap = semanticEngine.getStatusSnapshot();
  const total = snap.totalItems || (state.inboxItems.length + state.bookmarkItems.length);
  const indexed = snap.enabled ? snap.indexedCount : (state.settings.semantic?.embeddingStats?.count || 0);
  const bytes = snap.enabled ? snap.bytes : (state.settings.semantic?.embeddingStats?.bytes || 0);

  if (badge) {
    if (!snap.enabled || snap.status === 'disabled') {
      badge.textContent = 'Unloaded · 0 MB';
      badge.className = 'badge badge-xs badge-ghost';
    } else if (snap.status === 'loading') {
      badge.textContent = 'Loading ONNX…';
      badge.className = 'badge badge-xs badge-info';
    } else if (snap.status === 'indexing') {
      badge.textContent = `Indexing (${indexed}/${total})`;
      badge.className = 'badge badge-xs badge-warning';
    } else if (snap.status === 'ready') {
      badge.textContent = snap.device === 'webgpu' ? 'WebGPU Ready' : 'WASM Ready';
      badge.className = 'badge badge-xs badge-success';
    } else {
      badge.textContent = 'Error';
      badge.className = 'badge badge-xs badge-error';
    }
  }

  if (summary) {
    summary.textContent = `${indexed} / ${total} links indexed · ${formatBytes(bytes)} BLOBs`;
  }
  if (bar) {
    const pct = total > 0 ? Math.min(100, Math.round((indexed / total) * 100)) : 0;
    bar.value = pct;
  }
  if (reindexBtn) {
    reindexBtn.disabled = !snap.enabled || snap.status === 'loading' || snap.indexing;
  }
  if (errEl) {
    if (snap.lastError) {
      errEl.textContent = snap.lastError;
      errEl.classList.remove('hidden');
    } else {
      errEl.classList.add('hidden');
    }
  }

  // Offline flan-t5-small RAM status & 2-minute idle unload countdown
  const t5Status = $('modalOfflineT5Status');
  const unloadBtn = $('unloadOfflineT5Btn');
  if (t5Status) {
    if (snap.summarizerBusy) {
      t5Status.textContent = 'Offline T5: Running flan-t5-small…';
    } else if (snap.summarizerLoaded) {
      const m = Math.floor((snap.summarizerIdleLeft || 0) / 60);
      const s = String((snap.summarizerIdleLeft || 0) % 60).padStart(2, '0');
      t5Status.textContent = `Offline T5: Loaded · Auto-unloads in ${m}:${s}`;
    } else {
      t5Status.textContent = 'Offline T5: Packaged · Unloaded (0 MB RAM)';
    }
  }
  if (unloadBtn) {
    unloadBtn.disabled = !snap.summarizerLoaded || snap.summarizerBusy;
  }
}

function applyTheme(theme) {
  state.settings.theme = theme;
  document.documentElement.setAttribute('data-theme', theme);
}

function persistExpandedFolders(space) {
  const ids =
    space === 'bookmark'
      ? [...state.expandedBookmarkFolders]
      : [...state.expandedInboxFolders];
  if (space === 'bookmark') {
    state.settings.expandedBookmarkFolders = ids;
  } else {
    state.settings.expandedInboxFolders = ids;
  }
  tiny.api.call('setExpandedFolders', { space, folderIds: ids }).catch(() => {});
}

function expandInboxFolderWithAncestors(folderId, folders = state.inboxFolders) {
  if (!folderId) return;
  const byId = new Map((folders || []).map((f) => [f.id, f]));
  const seen = new Set();
  let curId = folderId;
  while (curId && !seen.has(curId)) {
    seen.add(curId);
    state.expandedInboxFolders.add(curId);
    curId = byId.get(curId)?.parent_id || null;
  }
  state.inboxFolderId = folderId;
  persistExpandedFolders('inbox');
}

function populateFolderSelect(selectEl, folders, selectedId = null, includeRootLabel = 'Unfiled / Root') {
  const options = [`<option value="">${esc(includeRootLabel)}</option>`];
  for (const f of folders || []) {
    const sel = f.id === selectedId ? 'selected' : '';
    options.push(`<option value="${esc(f.id)}" ${sel}>${esc(f.name)}</option>`);
  }
  selectEl.innerHTML = options.join('');
}

function renderHeaderAndCounts() {
  const liveCount = (state.live?.tabs || []).length;
  $('countLive').textContent = String(liveCount);
  $('countInbox').textContent = String(state.inboxItems.length);
  $('countBookmarks').textContent = String(state.bookmarkItems.length);
  $('countSessions').textContent = String(state.sessions.length);

  const unreadUpdates = state.scannerEntries.filter((e) => e.watch_status === 'updated').length;
  const scanBadge = $('countScanner');
  if (scanBadge) {
    scanBadge.textContent = String(unreadUpdates > 0 ? unreadUpdates : state.scannerEntries.length);
    scanBadge.className = `badge badge-xs px-1 ${unreadUpdates > 0 ? 'badge-success' : 'badge-ghost'}`;
  }

  const dot = $('bridgeDot');
  const label = $('bridgeStatusLabel');
  const modalBadge = $('modalBridgeBadge');
  const conflict = state.live?.profileConflict || null;

  if (state.live?.connected) {
    dot.className = 'inline-block w-2 h-2 rounded-full bg-success';
    label.textContent = `Chrome connected · ${liveCount} open tabs`;
    modalBadge.textContent = 'Connected';
    modalBadge.className = 'badge badge-xs badge-success';
  } else if (conflict) {
    dot.className = 'inline-block w-2 h-2 rounded-full bg-error';
    label.textContent = 'Profile conflict · Confirm switch below';
    modalBadge.textContent = 'Profile Conflict';
    modalBadge.className = 'badge badge-xs badge-error';
  } else {
    dot.className = 'inline-block w-2 h-2 rounded-full bg-warning';
    label.textContent = `Bridge :${state.settings.bridgePort} · Click to pair`;
    modalBadge.textContent = 'Disconnected';
    modalBadge.className = 'badge badge-xs badge-warning';
  }

  const topBanner = $('topProfileConflictBanner');
  if (topBanner) {
    const showBanner = !state.live?.connected && !!conflict;
    topBanner.classList.toggle('hidden', !showBanner);
    if (showBanner && $('topProfileConflictText')) {
      $('topProfileConflictText').textContent = `Different Chrome profile (${conflict.incomingProfileId}) tried to pair.`;
    }
  }

  $('footerSummary').textContent = `${state.inboxItems.length} stashed · ${state.bookmarkItems.length} bookmarks · port ${state.settings.bridgePort}`;
  const syncBadge = $('footerSyncBadge');
  const attentionSyncCount = (state.reviewSyncCount || 0) + (state.failedSyncCount || 0) + (state.uncertainSyncCount || 0);
  const hasConflict = !!state.live?.profileConflict || !!state.bookmarkQuarantine || attentionSyncCount > 0;
  if (hasConflict) {
    syncBadge.textContent = state.live?.profileConflict
      ? 'Profile conflict'
      : state.bookmarkQuarantine
        ? 'Sync paused'
        : state.reviewSyncCount > 0
          ? `${state.reviewSyncCount} sync review`
          : state.failedSyncCount > 0
            ? `${state.failedSyncCount} sync failed`
            : `${state.uncertainSyncCount} sync uncertain`;
    syncBadge.className = 'badge badge-error badge-xs cursor-pointer';
    syncBadge.title = 'Click to open Settings and inspect or resolve sync queue items';
    syncBadge.classList.remove('hidden');
  } else if (state.pendingSyncCount > 0) {
    syncBadge.textContent = `${state.pendingSyncCount} queued for Chrome`;
    syncBadge.className = 'badge badge-warning badge-xs cursor-pointer';
    syncBadge.title = 'Bookmark edits waiting for Chrome to reconnect — click to inspect in Settings';
    syncBadge.classList.remove('hidden');
  } else {
    syncBadge.classList.add('hidden');
  }

  for (const btn of $('navTabs').querySelectorAll('[data-view]')) {
    btn.classList.toggle('tab-active', btn.dataset.view === state.view);
  }

  renderDockControls();
}

function renderDockControls() {
  const dock = state.settings.dock || { mode: 'normal', style: 'appbar', width: 380 };
  const isLeft = dock.mode === 'appbar-left' || dock.mode === 'float-left';
  const isRight = dock.mode === 'appbar-right' || dock.mode === 'float-right';
  const styleLabel = dock.style === 'appbar' ? 'Windows AppBar' : 'Floating Edge-Snap';

  const leftBtn = $('dockLeftBtn');
  const rightBtn = $('dockRightBtn');
  if (leftBtn) {
    leftBtn.classList.toggle('btn-primary', isLeft);
    leftBtn.classList.toggle('btn-ghost', !isLeft);
    leftBtn.title = isLeft
      ? `Docked Left (${styleLabel}) — click to undock back to Normal Window`
      : `Dock to Left desktop column (${styleLabel})`;
  }
  if (rightBtn) {
    rightBtn.classList.toggle('btn-primary', isRight);
    rightBtn.classList.toggle('btn-ghost', !isRight);
    rightBtn.title = isRight
      ? `Docked Right (${styleLabel}) — click to undock back to Normal Window`
      : `Dock to Right desktop column (${styleLabel})`;
  }

  const statusBadge = $('modalDockStatus');
  if (statusBadge) {
    const modeNames = {
      normal: 'Normal',
      'appbar-left': 'AppBar Left',
      'appbar-right': 'AppBar Right',
      'float-left': 'Float Left',
      'float-right': 'Float Right',
    };
    statusBadge.textContent = modeNames[dock.mode] || 'Normal';
    statusBadge.className = `badge badge-xs ${dock.mode === 'normal' ? 'badge-ghost' : 'badge-primary'}`;
  }

  const mLeft = $('modalDockLeftBtn');
  const mNorm = $('modalDockNormalBtn');
  const mRight = $('modalDockRightBtn');
  if (mLeft && mNorm && mRight) {
    mLeft.classList.toggle('btn-primary', isLeft);
    mNorm.classList.toggle('btn-primary', dock.mode === 'normal');
    mRight.classList.toggle('btn-primary', isRight);
  }
  if ($('dockStyleSelect')) $('dockStyleSelect').value = dock.style || 'appbar';
  if ($('dockWidthRange')) $('dockWidthRange').value = String(dock.width || 380);
  if ($('dockWidthReadout')) $('dockWidthReadout').textContent = `${dock.width || 380}px`;
}

function pruneSelectedLiveTabs() {
  const openIds = new Set((state.live?.tabs || []).map((t) => t.id));
  for (const id of [...state.selectedLiveTabIds]) {
    if (!openIds.has(id)) state.selectedLiveTabIds.delete(id);
  }
  if (state.lastSelectedLiveTabId != null && !openIds.has(state.lastSelectedLiveTabId)) {
    state.lastSelectedLiveTabId = null;
  }
}

function getVisibleLiveTabs() {
  const all = state.live?.tabs || [];
  const q = (state.search || '').trim().toLowerCase();
  const hasSemQuery = semanticEngine.enabled && q && semanticEngine.lastSearch.query === (state.search || '').trim();
  const liveScores = hasSemQuery ? semanticEngine.lastSearch.liveScores : null;

  const filtered = all.filter((t) => {
    if (!q) return true;
    const kw =
      (t.title || '').toLowerCase().includes(q) ||
      (t.url || '').toLowerCase().includes(q) ||
      (t.domain || '').toLowerCase().includes(q) ||
      (t.groupTitle || '').toLowerCase().includes(q);
    return kw || (liveScores ? liveScores.has(t.id) : false);
  });

  if (q && liveScores && liveScores.size > 0) {
    filtered.sort((a, b) => (liveScores.get(b.id) || 0) - (liveScores.get(a.id) || 0));
  }

  // Match window grouping order in renderLiveTabsView
  const byWin = new Map();
  for (const t of filtered) {
    if (!byWin.has(t.windowId)) byWin.set(t.windowId, []);
    byWin.get(t.windowId).push(t);
  }
  const ordered = [];
  for (const winTabs of byWin.values()) ordered.push(...winTabs);
  return ordered;
}

function applyLiveSelectionToggle(tabId, { shiftKey = false, forceSelect = null } = {}) {
  if (!Number.isFinite(tabId)) return;
  const visible = getVisibleLiveTabs();
  const targetShouldSelect =
    forceSelect !== null ? !!forceSelect : !state.selectedLiveTabIds.has(tabId);

  if (shiftKey && state.lastSelectedLiveTabId != null) {
    const idxA = visible.findIndex((t) => t.id === state.lastSelectedLiveTabId);
    const idxB = visible.findIndex((t) => t.id === tabId);
    if (idxA !== -1 && idxB !== -1) {
      const [lo, hi] = idxA < idxB ? [idxA, idxB] : [idxB, idxA];
      for (let i = lo; i <= hi; i++) {
        if (targetShouldSelect) state.selectedLiveTabIds.add(visible[i].id);
        else state.selectedLiveTabIds.delete(visible[i].id);
      }
      state.lastSelectedLiveTabId = tabId;
      renderSubToolbar();
      renderContent();
      return;
    }
  }

  if (targetShouldSelect) state.selectedLiveTabIds.add(tabId);
  else state.selectedLiveTabIds.delete(tabId);
  state.lastSelectedLiveTabId = tabId;
  renderSubToolbar();
  renderContent();
}

async function runStashLiveTabsBatch(tabIds, { closeAfter = true, folderId = null } = {}) {
  const ids = [...new Set((tabIds || []).map(Number).filter(Number.isFinite))];
  if (ids.length === 0) return;
  const res = await tiny.api.call('stashLiveTabsBatch', {
    tabIds: ids,
    closeAfter: !!closeAfter,
    folderId,
  });
  for (const id of ids) state.selectedLiveTabIds.delete(id);
  if (folderId) expandInboxFolderWithAncestors(folderId);
  const fName = folderId ? buildFolderBreadcrumb(folderId, state.inboxFolders).path : 'Tab Inbox';
  const closeSuffix = formatTabCloseOutcome({
    closeRequested: !!closeAfter,
    requestedCount: res.processedTabCount ?? ids.length,
    closeResult: res.closeResult,
    closedCount: res.closedCount,
  });
  const dupNote = res.deduplicatedCount > 0 ? ` (${res.deduplicatedCount} duplicate merged)` : '';
  const verb = `Stashed ${res.stashedCount} unique link(s) to ${fName}${closeSuffix ? ` ${closeSuffix}` : ''}`;
  const extra = res.skippedNonStorable > 0 ? ` (${res.skippedNonStorable} non-storable skipped)` : '';
  showToast(verb + dupNote + extra);
  renderSubToolbar();
  renderContent();
  schedulePostActionRamRefresh();
}

function renderSubToolbar() {
  const bar = $('subToolbar');

  if (state.view === 'live') {
    if (!state.live?.connected) {
      bar.innerHTML = '';
      return;
    }
    const dupCount = (state.live.duplicateCanonicalUrls || []).length;
    const staleCount = state.staleTabCount || 0;
    const discardableCount = (state.live.tabs || []).filter((t) => !t.active && !t.pinned && !t.audible && !t.discarded).length;
    const visibleTabs = getVisibleLiveTabs();
    const selectedCount = state.selectedLiveTabIds.size;
    const allVisibleSelected = visibleTabs.length > 0 && visibleTabs.every((t) => state.selectedLiveTabIds.has(t.id));

    if (selectedCount > 0) {
      bar.innerHTML = `
        <button
          data-action="stash-selected-live-tabs"
          data-close-after="true"
          class="btn btn-xs btn-primary"
          title="Stash ${selectedCount} selected link(s) into Tab Inbox and close them in Chrome"
        >📥 Stash (${selectedCount})</button>
        <button
          data-action="open-pick-inbox-folder-batch"
          class="btn btn-xs btn-outline btn-primary"
          title="Choose an Inbox folder and stash all ${selectedCount} selected link(s) into it"
        >📁 Folder…</button>
        <button
          data-action="toggle-select-all-live"
          class="btn btn-xs btn-ghost"
          title="${allVisibleSelected ? 'Deselect all visible open tabs' : `Select all ${visibleTabs.length} visible open tabs`}"
        >${allVisibleSelected ? 'Deselect All' : 'Select All'}</button>
        <button
          data-action="clear-live-selection"
          class="btn btn-xs btn-ghost ml-auto"
          title="Clear current selection (${selectedCount} selected)"
        >✕ Clear</button>
      `;
      return;
    }

    bar.innerHTML = `
      <button
        data-action="toggle-select-all-live"
        class="btn btn-xs btn-ghost"
        ${visibleTabs.length === 0 ? 'disabled' : ''}
        title="Select all ${visibleTabs.length} visible open Chrome links to batch-stash"
      >Select All</button>
      <button
        data-action="freeze-inactive-tabs"
        class="btn btn-xs btn-ghost"
        ${discardableCount === 0 ? 'disabled' : ''}
        title="${discardableCount > 0 ? `Discard ${discardableCount} inactive, non-pinned, non-audible Chrome tab(s) from memory (tabs stay in your tab bar and reload when clicked)` : 'No inactive unpinned tabs available to discard'}"
      >Zzz Discard${discardableCount > 0 ? ` (${discardableCount})` : ''}</button>
      <button data-action="dedupe-live-tabs" class="btn btn-xs ${dupCount > 0 ? 'btn-warning btn-soft' : 'btn-ghost'}" ${dupCount === 0 ? 'disabled' : ''} title="Close duplicate non-pinned tabs across all open Chrome windows">
        Dedupe ${dupCount > 0 ? `(${dupCount})` : ''}
      </button>
      <button data-action="sweep-stale-now" class="btn btn-xs ${staleCount > 0 ? 'btn-warning btn-soft' : 'btn-ghost'}" title="Stash &amp; close Chrome tabs untouched for ${state.settings.autoSweep?.hours || 24}h+ (skips pinned &amp; allowlist)">
        🧹 Stale${staleCount > 0 ? ` (${staleCount})` : ''}
      </button>
      <button data-action="save-all-session" class="btn btn-xs btn-ghost ml-auto" title="Save every currently open Chrome window and Tab Group as one named Session">Save All</button>
    `;
    return;
  }

  if (state.view === 'inbox') {
    const allInboxIds = ['__unsorted__', ...state.inboxFolders.map((f) => f.id)];
    const allExpanded = allInboxIds.every((id) => state.expandedInboxFolders.has(id));

    bar.innerHTML = `
      <button data-action="toggle-expand-all-inbox" class="btn btn-xs btn-ghost" title="${allExpanded ? 'Collapse all Inbox folders' : 'Expand all Inbox folders'}">${allExpanded ? 'Collapse All' : 'Expand All'}</button>
      <span class="text-[10px] opacity-55">Right-click folder or link for menu · Drag to move</span>
      ${state.activeTag ? `<button data-action="clear-tag" class="badge badge-primary badge-xs gap-1 cursor-pointer ml-auto" title="Click to clear tag filter">#${esc(state.activeTag)} ✕</button>` : ''}
    `;
    return;
  }

  if (state.view === 'bookmarks') {
    const allExpanded =
      state.bookmarkFolders.length > 0 &&
      state.bookmarkFolders.every((f) => state.expandedBookmarkFolders.has(f.id));

    bar.innerHTML = `
      <button data-action="toggle-expand-all-bookmarks" class="btn btn-xs btn-ghost" title="${allExpanded ? 'Collapse all bookmark folders' : 'Expand all bookmark folders'}">${allExpanded ? 'Collapse All' : 'Expand All'}</button>
      <span class="text-[10px] opacity-55">Right-click folder or link for menu · Drag to move</span>
      <button data-action="sync-bookmarks" class="btn btn-xs btn-ghost ml-auto" title="Sync tree bi-directionally with Chrome Bookmarks now">↻ Sync</button>
      ${state.activeTag ? `<button data-action="clear-tag" class="badge badge-primary badge-xs gap-1 cursor-pointer" title="Click to clear tag filter">#${esc(state.activeTag)} ✕</button>` : ''}
    `;
    return;
  }

  if (state.view === 'scanner') {
    const updCount = state.scannerEntries.filter((e) => e.watch_status === 'updated').length;
    const snzCount = state.scannerEntries.filter((e) => !!e.snooze_until).length;
    const watchCount = state.scannerEntries.filter((e) => e.enabled).length;
    const errCount = state.scannerEntries.filter((e) => isScannerEntryBroken(e)).length;
    const muted = !!state.settings.scannerMuted;
    const f = state.scannerFilter;

    bar.innerHTML = `
      <button data-action="scanner-filter" data-filter="all" class="btn btn-xs px-1.5 ${f === 'all' ? 'btn-primary btn-soft' : 'btn-ghost'}" title="Show all Scanner &amp; Snoozed items">All</button>
      <button data-action="scanner-filter" data-filter="updated" class="btn btn-xs px-1.5 ${f === 'updated' ? 'btn-success btn-soft' : 'btn-ghost'}" title="Show unread updates">● ${updCount}</button>
      <button data-action="scanner-filter" data-filter="snoozed" class="btn btn-xs px-1.5 ${f === 'snoozed' ? 'btn-warning btn-soft' : 'btn-ghost'}" title="Show snoozed reminders">⏰ ${snzCount}</button>
      <button data-action="scanner-filter" data-filter="watching" class="btn btn-xs px-1.5 ${f === 'watching' ? 'btn-primary btn-soft' : 'btn-ghost'}" title="Show actively watched URLs">◉ ${watchCount}</button>
      <button data-action="scanner-filter" data-filter="error" class="btn btn-xs px-1.5 ${f === 'error' ? 'btn-error btn-soft' : 'btn-ghost'}" title="Show broken / 404 links">! ${errCount}</button>
      <div class="flex items-center gap-0.5 ml-auto">
        <button data-action="scan-all-now" class="btn btn-xs btn-ghost px-1.5" title="Scan all watched URLs now">↻</button>
        <button data-action="run-health-audit" class="btn btn-xs btn-ghost px-1.5" title="Run a gentle Link-Health check across your saved links to find 404s">Health</button>
        <button data-action="toggle-scanner-mute" class="btn btn-xs btn-ghost btn-square" title="${muted ? 'Scanner alerts muted — click to unmute' : 'Mute scanner sounds &amp; toast notifications'}">${muted ? '🔇' : '🔊'}</button>
      </div>
    `;
    return;
  }

  bar.innerHTML = '';
}

function renderContent() {
  const area = $('contentArea');
  const bridgePort = state.settings.bridgePort || 47821;
  const activeQuery = state.search.trim();
  const hasSemQuery = semanticEngine.enabled && activeQuery && semanticEngine.lastSearch.query === activeQuery;
  const semanticScores = hasSemQuery ? semanticEngine.lastSearch.scores : null;
  const liveScores = hasSemQuery ? semanticEngine.lastSearch.liveScores : null;

  if (state.view === 'live') {
    area.innerHTML = renderLiveTabsView(state.live, state.search, bridgePort, {
      liveScores,
      liveSuggestions: semanticEngine.enabled ? semanticEngine.liveSuggestions : null,
      selectedTabIds: state.selectedLiveTabIds,
      chromeMemory: state.chromeMemory,
      ramPeakGb: state.chromeRamPeakGb,
    });
    for (const cb of area.querySelectorAll('input[data-indeterminate="true"]')) {
      cb.indeterminate = true;
    }
    return;
  }
  if (state.view === 'inbox') {
    area.innerHTML = renderInboxTreeView(state.inboxFolders, state.inboxItems, {
      expandedIds: state.expandedInboxFolders,
      selectedFolderId: state.inboxFolderId || '__unsorted__',
      search: state.search,
      activeTag: state.activeTag,
      bridgePort,
      semanticScores,
      inboxSuggestions: semanticEngine.enabled ? semanticEngine.inboxSuggestions : null,
    });
    return;
  }
  if (state.view === 'bookmarks') {
    area.innerHTML = renderBookmarkTreeView(state.bookmarkFolders, state.bookmarkItems, {
      expandedIds: state.expandedBookmarkFolders,
      selectedFolderId: state.bookmarkFolderId,
      search: state.search,
      activeTag: state.activeTag,
      bridgePort,
      semanticScores,
      bookmarkSuggestions: semanticEngine.enabled ? semanticEngine.bookmarkSuggestions : null,
    });
    return;
  }
  if (state.view === 'sessions') {
    area.innerHTML = renderSessionsView(state.sessions, state.search, bridgePort);
    return;
  }
  if (state.view === 'scanner') {
    area.innerHTML = renderScannerView(state.scannerEntries, {
      filter: state.scannerFilter,
      search: state.search,
      bridgePort,
    });
  }
}

function renderAll() {
  renderHeaderAndCounts();
  renderSubToolbar();
  renderContent();
}

function mergeSessionDetailsCache(prevSessions, nextSessions) {
  const prevById = new Map((prevSessions || []).map((s) => [s.id, s]));
  return (nextSessions || []).map((s) => {
    if (Array.isArray(s.tabs)) return s;
    const prev = prevById.get(s.id);
    if (prev && Array.isArray(prev.tabs) && prev.tab_count === s.tab_count) {
      return { ...s, tabsLoaded: true, tabs: prev.tabs };
    }
    return s;
  });
}

function applyItemStatusPatch(itemStatuses) {
  if (!Array.isArray(itemStatuses) || itemStatuses.length === 0) return;
  const byId = new Map(itemStatuses.map((s) => [s.id, s]));
  const patchList = (list) =>
    (list || []).map((item) => {
      const s = byId.get(item.id);
      if (!s) return item;
      return {
        ...item,
        watch_status: s.watch_status,
        snooze_until: s.snooze_until,
        health_status: s.health_status,
        health_detail: s.health_detail,
        url_revision: s.url_revision ?? item.url_revision,
      };
    });
  state.inboxItems = patchList(state.inboxItems);
  state.bookmarkItems = patchList(state.bookmarkItems);
}

// M03: Serialized scoped refresh queue — merges overlapping scopes instead of dropping sibling events
let refreshGen = 0;
let refreshInFlight = false;
const queuedRefreshScopes = new Set();

async function drainRefreshQueue() {
  if (refreshInFlight) return;
  refreshInFlight = true;
  try {
    while (queuedRefreshScopes.size > 0) {
      const batch = [...queuedRefreshScopes];
      queuedRefreshScopes.clear();
      const res = await tiny.api.call('getScopedState', { scopes: batch });
      if (res?.full && res.data) {
        applyBootstrapData(res.data);
        renderAll();
        continue;
      }
      const p = res?.patch || {};
      if (p.inboxItems !== undefined) state.inboxItems = p.inboxItems;
      if (p.inboxFolders !== undefined) state.inboxFolders = p.inboxFolders;
      if (p.bookmarkItems !== undefined) state.bookmarkItems = p.bookmarkItems;
      if (p.bookmarkFolders !== undefined) state.bookmarkFolders = p.bookmarkFolders;
      if (p.tags !== undefined) state.tags = p.tags;
      if (p.sessions !== undefined) state.sessions = mergeSessionDetailsCache(state.sessions, p.sessions);
      if (p.scannerEntries !== undefined) state.scannerEntries = p.scannerEntries;
      if (p.itemStatuses !== undefined) applyItemStatusPatch(p.itemStatuses);
      if (p.staleTabCount !== undefined) state.staleTabCount = p.staleTabCount;
      if (p.scannerMetrics !== undefined) state.scannerMetrics = p.scannerMetrics;
      if (p.storageStats !== undefined) state.storageStats = p.storageStats;
      if (p.pendingSyncCount !== undefined) state.pendingSyncCount = p.pendingSyncCount;
      if (p.failedSyncCount !== undefined) state.failedSyncCount = p.failedSyncCount;
      if (p.reviewSyncCount !== undefined) state.reviewSyncCount = p.reviewSyncCount;
      if (p.uncertainSyncCount !== undefined) state.uncertainSyncCount = p.uncertainSyncCount;
      if (p.unresolvedSyncCount !== undefined) state.unresolvedSyncCount = p.unresolvedSyncCount;
      if (p.syncQueueItems !== undefined) state.syncQueueItems = p.syncQueueItems;
      if (p.bookmarkQuarantine !== undefined) state.bookmarkQuarantine = p.bookmarkQuarantine;
      if (p.hasLegacyBookmarkArchive !== undefined) state.hasLegacyBookmarkArchive = p.hasLegacyBookmarkArchive;
      renderAll();
      if (state.settings.semantic?.enabled && semanticEngine.status === 'ready' && (p.inboxItems || p.bookmarkItems)) {
        semanticEngine.syncAndIndex(state).catch(() => {});
      }
    }
  } finally {
    refreshInFlight = false;
    if (queuedRefreshScopes.size > 0) {
      drainRefreshQueue().catch(() => {});
    }
  }
}

async function refreshScopes(scopes = ['all']) {
  for (const s of Array.isArray(scopes) ? scopes : [scopes]) {
    if (s) queuedRefreshScopes.add(s);
  }
  await drainRefreshQueue();
}

let chromeRamPollTimer = null;
let chromeRamBurstTimer = null;
let chromeRamPollBusy = false;
let lastWindowTitle = '';

function updateChromeMemoryState(mem) {
  if (!mem) return;
  state.chromeMemory = mem;
  const nextTitle = formatWindowTitleTelemetry(mem);
  if (nextTitle !== lastWindowTitle) {
    lastWindowTitle = nextTitle;
    try {
      tiny?.win?.setTitle?.(nextTitle)?.catch?.(() => {});
    } catch {
      // ignore if window API unavailable
    }
  }
}

async function pollChromeMemory({ force = false } = {}) {
  if (chromeRamPollBusy) return;
  // Poll across all tabs whenever the window is visible so the native Windows title bar stays live!
  if (!force && document.hidden) return;
  chromeRamPollBusy = true;
  try {
    const mem = await tiny.api.call('getChromeMemory', { force });
    if (mem) updateChromeMemoryState(mem);
  } catch {
    // non-fatal telemetry failure
  } finally {
    chromeRamPollBusy = false;
  }
}

function schedulePostActionRamRefresh() {
  if (chromeRamBurstTimer) clearTimeout(chromeRamBurstTimer);
  chromeRamBurstTimer = setTimeout(() => {
    chromeRamBurstTimer = null;
    pollChromeMemory({ force: true }).catch(() => {});
  }, 850);
}

function startChromeMemoryPoller() {
  if (chromeRamPollTimer) return;
  // Refresh shortly after boot so the initial CPU FILETIME delta populates immediately
  setTimeout(() => {
    pollChromeMemory({ force: true }).catch(() => {});
  }, 1100);
  chromeRamPollTimer = setInterval(() => {
    pollChromeMemory({ force: false }).catch(() => {});
  }, 3500);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      pollChromeMemory({ force: true }).catch(() => {});
    }
  });
}

function applyBootstrapData(data) {
  state.settings = data.settings;
  if (data.settings?.appVersion && $('appVersionBadge')) {
    $('appVersionBadge').textContent = `v${data.settings.appVersion}`;
  }
  state.dbPath = data.dbPath;
  state.soundsDir = data.soundsDir || '';
  state.customSounds = data.customSounds || [];
  state.staleTabCount = data.staleTabCount || 0;
  state.storageStats = data.storageStats || null;
  if (data.chromeMemory) updateChromeMemoryState(data.chromeMemory);
  state.live = data.live;
  pruneSelectedLiveTabs();
  state.inboxItems = data.inboxItems;
  state.bookmarkItems = data.bookmarkItems;
  state.inboxFolders = data.inboxFolders;
  state.bookmarkFolders = data.bookmarkFolders;
  state.tags = data.tags;
  state.sessions = mergeSessionDetailsCache(state.sessions, data.sessions);
  state.scannerEntries = data.scannerEntries || [];
  state.pendingSyncCount = data.pendingSyncCount || 0;
  state.failedSyncCount = data.failedSyncCount || 0;
  state.reviewSyncCount = data.reviewSyncCount || 0;
  state.uncertainSyncCount = data.uncertainSyncCount || 0;
  state.unresolvedSyncCount = data.unresolvedSyncCount || 0;
  state.syncQueueItems = data.syncQueueItems || [];
  state.bookmarkQuarantine = data.bookmarkQuarantine || null;
  state.hasLegacyBookmarkArchive = data.hasLegacyBookmarkArchive || { exists: false, items: 0, folders: 0 };
  state.scannerMetrics = data.scannerMetrics || state.scannerMetrics;
}

async function refreshBootstrap() {
  const myGen = ++refreshGen;
  const data = await tiny.api.call('bootstrap');
  if (myGen !== refreshGen) return;
  applyBootstrapData(data);

  if (!state.hasInitializedInboxExpansion) {
    const validInboxIds = new Set(['__unsorted__', ...state.inboxFolders.map((f) => f.id)]);
    if (Array.isArray(state.settings.expandedInboxFolders)) {
      state.expandedInboxFolders = new Set(
        state.settings.expandedInboxFolders.filter((id) => validInboxIds.has(id))
      );
    } else {
      state.expandedInboxFolders = new Set(['__unsorted__']);
      for (const f of state.inboxFolders) {
        if (!f.parent_id) state.expandedInboxFolders.add(f.id);
      }
      persistExpandedFolders('inbox');
    }
    state.hasInitializedInboxExpansion = true;
  }

  // Restore saved bookmark folder expansion state (or expand root folders on very first load).
  if (!state.hasInitializedTreeExpansion && state.bookmarkFolders.length > 0) {
    const validBookmarkIds = new Set(state.bookmarkFolders.map((f) => f.id));
    if (Array.isArray(state.settings.expandedBookmarkFolders)) {
      state.expandedBookmarkFolders = new Set(
        state.settings.expandedBookmarkFolders.filter((id) => validBookmarkIds.has(id))
      );
    } else {
      state.expandedBookmarkFolders = new Set();
      for (const f of state.bookmarkFolders) {
        if (!f.parent_id) state.expandedBookmarkFolders.add(f.id);
      }
      persistExpandedFolders('bookmark');
    }
    if (!state.bookmarkFolderId) {
      const defCid = String(state.settings?.defaultChromeRootId || '1');
      const bar =
        state.bookmarkFolders.find((f) => String(f.chrome_bookmark_id) === defCid) ||
        state.bookmarkFolders.find((f) => String(f.chrome_bookmark_id) === '1') ||
        state.bookmarkFolders[0];
      if (bar) state.bookmarkFolderId = bar.id;
    }
    state.hasInitializedTreeExpansion = true;
  }

  applyTheme(state.settings.theme);
  renderAll();

  // Keep offline bge-small-en-v1.5 worker strictly synced with user's Enable Semantic Search toggle
  if (state.settings.semantic?.enabled) {
    if (!semanticEngine.enabled) {
      semanticEngine.enable({ bridgePort: state.settings.bridgePort || 47821, state }).catch(() => {});
    } else if (semanticEngine.status === 'ready') {
      semanticEngine.syncAndIndex(state).catch(() => {});
    }
  } else if (semanticEngine.enabled) {
    semanticEngine.disable();
  }
}

// ── Modals ───────────────────────────────────────────────────────────────────

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function renderStorageStatsUI() {
  const st = state.storageStats;
  if (!st) return;
  if ($('modalDbSizeBadge')) $('modalDbSizeBadge').textContent = formatBytes(st.dbBytes);
  if ($('modalStorageSummary')) {
    $('modalStorageSummary').textContent = `${st.itemCount} links · ${st.snapshotCount} offline snapshots · ${st.sessionCount} sessions`;
  }
}

function openSettingsModal() {
  $('modalEndpoint').textContent = `127.0.0.1:${state.settings.bridgePort}`;
  $('modalTokenInput').value = state.settings.pairingToken || '';
  $('hideOnCloseToggle').checked = !!state.settings.hideOnClose;
  $('modalDbPath').textContent = state.dbPath || '';
  renderStorageStatsUI();

  // Alerts & Quiet Hours
  const qh = state.settings.quietHours || { enabled: false, start: '22:00', end: '08:00' };
  $('quietHoursToggle').checked = !!qh.enabled;
  $('quietStartInput').value = qh.start || '22:00';
  $('quietEndInput').value = qh.end || '08:00';
  const customCount = (state.customSounds || []).length;
  $('customSoundsHint').textContent =
    customCount > 0
      ? `${customCount} custom sound(s) loaded from ./data/sounds/`
      : 'Drop .wav/.mp3 files in ./data/sounds/ to use per-URL';

  // Auto-Sweep Settings
  const sw = state.settings.autoSweep || { enabled: false, hours: 24, skipPinned: true, skipAudible: true, folderId: null, allowlistText: '' };
  $('sweepEnabledToggle').checked = !!sw.enabled;
  $('sweepHoursSelect').value = String(sw.hours || 24);
  $('sweepSkipPinned').checked = sw.skipPinned !== false;
  $('sweepSkipAudible').checked = sw.skipAudible !== false;
  $('sweepAllowlistInput').value = sw.allowlistText || '';
  populateFolderSelect($('sweepFolderSelect'), state.inboxFolders, sw.folderId || null, 'Inbox → Unsorted');

  // Local AI Summarizer Settings
  const ai = state.settings.ai || { provider: 'online', autoFallback: true, summaryType: 'tldr', summaryLength: 'medium' };
  for (const r of document.querySelectorAll('input[name="aiProviderRadio"]')) {
    r.checked = r.value === (ai.provider || 'online');
  }
  if ($('aiAutoFallbackToggle')) $('aiAutoFallbackToggle').checked = ai.autoFallback !== false;
  if ($('aiAutoFallbackRow')) $('aiAutoFallbackRow').classList.toggle('hidden', (ai.provider || 'online') !== 'online');
  if ($('aiSummaryTypeSelect')) $('aiSummaryTypeSelect').value = ai.summaryType || 'tldr';
  if ($('aiSummaryLengthSelect')) $('aiSummaryLengthSelect').value = ai.summaryLength || 'medium';
  refreshAiStatusUI();

  // Offline Semantic Search Settings (bge-small-en-v1.5)
  const sem = state.settings.semantic || { enabled: false, autoFile: false, threshold: 88 };
  if ($('semanticEnabledToggle')) $('semanticEnabledToggle').checked = !!sem.enabled;
  if ($('semanticAutoFileToggle')) $('semanticAutoFileToggle').checked = !!sem.autoFile;
  if ($('semanticThresholdRange')) $('semanticThresholdRange').value = String(sem.threshold || 88);
  if ($('semanticThresholdReadout')) $('semanticThresholdReadout').textContent = `${sem.threshold || 88}%`;
  renderSemanticStatusUI();

  // Privacy & Background Network Settings (R12)
  const priv = state.settings.privacy || {};
  if ($('privacyOfflineToggle')) $('privacyOfflineToggle').checked = !!priv.offlineNoBackgroundNetwork;
  if ($('privacyThirdPartyFaviconToggle')) $('privacyThirdPartyFaviconToggle').checked = !!priv.thirdPartyFaviconLookup;
  if ($('privacyBgHealthToggle')) $('privacyBgHealthToggle').checked = !!priv.backgroundHealthAudit;

  renderSyncSafetyUI();
  refreshSyncQueueInSettings().catch(() => {});

  renderDockControls();
  $('settingsModal').showModal();
}

function renderSyncSafetyUI() {
  const conflict = state.live?.profileConflict || null;
  const quarantine = state.bookmarkQuarantine || null;
  const legacyArchive = state.hasLegacyBookmarkArchive?.exists ? state.hasLegacyBookmarkArchive : null;
  const ops = Array.isArray(state.syncQueueItems) ? state.syncQueueItems : [];
  const reviewCnt = state.reviewSyncCount || ops.filter((o) => o.status === 'review').length;
  const failedCnt = state.failedSyncCount || ops.filter((o) => o.status === 'failed').length;
  const uncertainCnt = state.uncertainSyncCount || ops.filter((o) => o.status === 'uncertain').length;
  const pendingCnt = ops.filter((o) => o.status === 'pending').length;
  const hasQueueItems = ops.length > 0 || reviewCnt > 0 || failedCnt > 0 || uncertainCnt > 0 || pendingCnt > 0;

  $('syncSafetyBox')?.classList.toggle('hidden', !conflict && !quarantine && !legacyArchive && !hasQueueItems);
  $('profileConflictRow')?.classList.toggle('hidden', !conflict);
  if (conflict && $('profileConflictDetail')) {
    $('profileConflictDetail').textContent = `Paired profile ${conflict.existingProfileId} vs incoming ${conflict.incomingProfileId}. Resolve any remaining queue items below before confirming switch.`;
  }
  $('bookmarkQuarantineRow')?.classList.toggle('hidden', !quarantine);
  if (quarantine && $('bookmarkQuarantineDetail')) {
    $('bookmarkQuarantineDetail').textContent = `Incoming Chrome tree was missing ${quarantine.wouldDeleteCount} of ${quarantine.existingCount} mirrored bookmarks — pruning was paused to protect your data.`;
  }
  $('legacyArchiveRow')?.classList.toggle('hidden', !legacyArchive);
  if (legacyArchive && $('legacyArchiveDetail')) {
    $('legacyArchiveDetail').textContent = `${legacyArchive.items || 0} bookmark(s) and ${legacyArchive.folders || 0} folder(s) from before profile pairing were safely isolated to prevent cross-profile metadata leaks.`;
  }
  $('failedSyncOpsRow')?.classList.toggle('hidden', !hasQueueItems);

  const badgesEl = $('syncQueueBadges');
  if (badgesEl) {
    badgesEl.innerHTML = [
      reviewCnt > 0 ? `<span class="badge badge-error badge-xs">${reviewCnt} review</span>` : '',
      failedCnt > 0 ? `<span class="badge badge-warning badge-xs">${failedCnt} failed</span>` : '',
      uncertainCnt > 0 ? `<span class="badge badge-info badge-xs">${uncertainCnt} uncertain</span>` : '',
      pendingCnt > 0 ? `<span class="badge badge-ghost badge-xs">${pendingCnt} pending</span>` : '',
    ]
      .filter(Boolean)
      .join('');
  }
  if ($('failedSyncOpsDetail')) {
    $('failedSyncOpsDetail').textContent =
      reviewCnt > 0
        ? 'Items marked "review" require inspection and explicit association or dismissal before profile switching or retry.'
        : failedCnt > 0
          ? `${failedCnt} failed bookmark operation(s) can be retried or dismissed individually below.`
          : `${ops.length} queued bookmark operation(s) awaiting Chrome reconciliation.`;
  }
  if ($('retryFailedSyncBtn')) {
    $('retryFailedSyncBtn').disabled = failedCnt === 0;
  }

  const listEl = $('syncQueueList');
  if (listEl) {
    listEl.innerHTML = ops
      .map((op) => {
        const badgeCls =
          op.status === 'review'
            ? 'badge-error'
            : op.status === 'failed'
              ? 'badge-warning'
              : op.status === 'uncertain'
                ? 'badge-info'
                : 'badge-ghost';
        const target = op.payload?.title || op.payload?.url || (op.payload?.id ? `Chrome #${op.payload.id}` : op.localId || '(unbound)');
        const owner = op.ownerProfileId || '(unowned)';
        const candidates =
          op.status === 'review' && op.op === 'bookmarks.create' && Array.isArray(op.payload?.candidateMatches)
            ? op.payload.candidateMatches
            : [];
        const candBtns = candidates
          .slice(0, 3)
          .map((c) => {
            const countSuffix =
              op.entityType === 'folder' || Number(c.childCount) > 0
                ? ` (${Number(c.childCount || 0)} items)`
                : '';
            return `<button
              type="button"
              data-associate-sync-id="${op.id}"
              data-chrome-id="${esc(c.id)}"
              class="btn btn-outline btn-primary btn-xs h-5 min-h-0 px-1.5 text-[10px]"
              ${op.inFlight ? 'disabled' : ''}
              title="Explicitly bind local ${esc(op.entityType || 'bookmark')} to Chrome #${esc(c.id)} (${esc(c.title || c.url || '')}${esc(countSuffix)})"
            >Link #${esc(c.id)}${esc(countSuffix)}</button>`;
          })
          .join('');
        const canRequeueCreate =
          op.status === 'review' &&
          op.op === 'bookmarks.create' &&
          candidates.length === 0 &&
          !op.deletedLocally &&
          op.localEntityExists;
        const createInChromeBtn = canRequeueCreate
          ? `<button
              type="button"
              data-requeue-create-id="${op.id}"
              class="btn btn-outline btn-primary btn-xs h-5 min-h-0 px-1.5 text-[10px]"
              ${op.inFlight ? 'disabled' : ''}
              title="Send this local ${esc(op.entityType || 'bookmark')} to Chrome once (logged in SQLite audit table)"
            >Create in Chrome</button>`
          : '';
        const actionBtnsHtml = candBtns || createInChromeBtn;
        return `
          <div class="rounded bg-base-100 border border-base-300 px-2 py-1.5 flex items-start justify-between gap-2">
            <div class="min-w-0 flex-1 space-y-0.5">
              <div class="flex items-center gap-1 flex-wrap">
                <span class="badge ${badgeCls} badge-xs">${esc(op.status)}</span>
                <code class="text-[10px] font-mono font-semibold">${esc(op.op)}</code>
                <span class="text-[10px] opacity-60 truncate">owner: ${esc(owner)}</span>
              </div>
              <div class="text-[11px] truncate font-medium" title="${esc(target)}">${esc(target)}</div>
              ${op.lastError ? `<div class="text-[10px] text-error/90 leading-snug">${esc(op.lastError)}</div>` : ''}
              ${actionBtnsHtml ? `<div class="flex items-center gap-1 flex-wrap pt-1">${actionBtnsHtml}</div>` : ''}
            </div>
            <button
              type="button"
              data-dismiss-sync-id="${op.id}"
              class="btn btn-ghost btn-xs h-6 min-h-0 px-1.5 text-error shrink-0"
              ${op.inFlight ? 'disabled' : ''}
              title="${op.inFlight ? 'Cannot dismiss while actively in flight' : 'Permanently dismiss this queued operation (records an audit log entry)'}"
            >Dismiss</button>
          </div>`;
      })
      .join('');
  }
}

async function refreshSyncQueueInSettings() {
  const res = await tiny.api.call('listSyncQueue');
  if (!res) return;
  const counts = res.counts || {};
  state.syncQueueItems = Array.isArray(res.ops) ? res.ops : [];
  state.pendingSyncCount = counts.pending || 0;
  state.failedSyncCount = counts.failed || 0;
  state.reviewSyncCount = counts.review || 0;
  state.uncertainSyncCount = counts.uncertain || 0;
  state.unresolvedSyncCount = counts.unresolved || 0;
  renderSyncSafetyUI();
  renderHeaderAndCounts();
}

async function refreshAiStatusUI() {
  const badge = $('modalAiBadge');
  const detail = $('modalAiDetail');
  if (!badge || !detail) return;
  badge.textContent = 'Checking…';
  badge.className = 'badge badge-xs badge-ghost';
  try {
    const res = await tiny.api.call('getAiStatus');
    detail.textContent = res.detail || '';
    if (res.status === 'available') {
      badge.textContent = 'Nano Ready';
      badge.className = 'badge badge-xs badge-success';
    } else if (res.status === 'downloadable') {
      badge.textContent = '1-Click DL';
      badge.className = 'badge badge-xs badge-info';
    } else if (res.status === 'downloading') {
      badge.textContent = 'Downloading';
      badge.className = 'badge badge-xs badge-warning';
    } else if (res.status === 'disconnected') {
      badge.textContent = 'Ext Offline';
      badge.className = 'badge badge-xs badge-warning';
    } else {
      badge.textContent = 'Unavailable';
      badge.className = 'badge badge-xs badge-ghost';
    }
  } catch (err) {
    badge.textContent = 'Error';
    badge.className = 'badge badge-xs badge-error';
    detail.textContent = String(err?.message || err);
  }
}

function openItemModal(item = null, defaults = {}) {
  const isNew = !item;
  $('itemModalTitle').textContent = isNew ? 'Add Link' : `Edit ${item.space === 'bookmark' ? 'Bookmark' : 'Stashed Tab'}`;
  $('itemIdField').value = item?.id || '';
  $('itemSpaceRow').classList.toggle('hidden', !isNew);

  const space = item?.space || defaults.space || (state.view === 'bookmarks' ? 'bookmark' : 'inbox');
  $('itemSpaceField').value = space;
  $('itemTitleField').value = item?.title || '';
  $('itemUrlField').value = item?.url || '';
  $('itemNoteField').value = item?.note || '';
  $('itemHighlightField').value = item?.highlight_text || '';
  if ($('itemSummaryField')) $('itemSummaryField').value = item?.summary || '';
  $('itemTagsField').value = (item?.tags || []).map((t) => t.name).join(', ');

  const folders = space === 'bookmark' ? state.bookmarkFolders : state.inboxFolders;
  const rawTargetFolder =
    item?.folder_id ??
    defaults.folderId ??
    (space === 'bookmark' ? state.bookmarkFolderId : state.inboxFolderId);
  const targetFolderId = rawTargetFolder === '__unsorted__' ? null : rawTargetFolder;
  populateFolderSelect(
    $('itemFolderField'),
    folders,
    targetFolderId,
    space === 'bookmark' ? 'Bookmarks Bar (Default)' : 'Unsorted (Default)'
  );

  $('itemModal').showModal();
}

function openMoveBookmarkModal(item) {
  $('moveBookmarkItemId').value = item.id;
  $('moveBookmarkItemTitle').textContent = item.title;
  populateFolderSelect($('moveBookmarkFolderSelect'), state.bookmarkFolders, null, 'Bookmarks Bar (Default)');
  $('moveBookmarkModal').showModal();
}

async function openWatchModal(itemId) {
  const [entry, customSounds] = await Promise.all([
    tiny.api.call('getWatchConfig', { itemId }).catch(() => null),
    tiny.api.call('listCustomSounds').catch(() => state.customSounds || []),
  ]);
  if (!entry) {
    showToast('Could not load link details', 'error');
    return;
  }
  state.customSounds = customSounds || [];

  // Populate built-in chimes + custom ./data/sounds/ audio files
  const soundSel = $('watchSoundName');
  const builtIns = [
    { id: 'chime', label: 'Soft Chime' },
    { id: 'ping', label: 'Sonar Ping' },
    { id: 'bell', label: 'Triple Bell' },
  ];
  soundSel.innerHTML = [...builtIns, ...state.customSounds]
    .map((s) => `<option value="${esc(s.id)}">${esc(s.label)}</option>`)
    .join('');

  const hasExisting = entry.interval_min != null;
  $('watchModalHeading').textContent = hasExisting ? 'Configure Scanner Watch' : 'Add to Scanner';
  $('watchItemId').value = entry.id;
  $('watchItemUrl').value = entry.url;
  $('watchItemLabel').textContent = `${entry.title} — ${entry.domain || entry.url}`;
  $('watchEnabled').checked = hasExisting ? !!entry.enabled : true;
  $('watchInterval').value = String(entry.interval_min || 60);
  $('watchFetchMode').value = entry.fetch_mode || 'auto';
  $('watchSelector').value = entry.css_selector || '';
  $('watchSelectorPreview').textContent = entry.css_selector ? `Selector active: ${entry.css_selector}` : '';
  $('watchCondType').value = entry.condition_type || 'any';
  $('watchCondValue').value = entry.condition_value || '';
  $('watchSoundOn').checked = !!entry.sound_enabled;
  soundSel.value = entry.sound_name || 'chime';
  $('watchToastOn').checked = hasExisting ? !!entry.toast_enabled : true;
  $('watchAutoOpen').checked = !!entry.auto_open_chrome;
  $('watchCooldown').value = String(entry.cooldown_min || 60);
  $('removeWatchBtn').classList.toggle('hidden', !hasExisting);
  $('watchModal').showModal();
}

function computeSnoozePresetMs(preset) {
  const now = new Date();
  if (preset === 'tonight') {
    const t = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 19, 0, 0, 0);
    if (t.getTime() - now.getTime() < 30 * 60000) {
      return now.getTime() + 2 * 3600 * 1000;
    }
    return t.getTime();
  }
  if (preset === 'tomorrow') {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9, 0, 0, 0).getTime();
  }
  // nextweek -> next Monday 9:00 AM
  const day = now.getDay();
  const daysUntilMon = day === 0 ? 1 : 8 - day;
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysUntilMon, 9, 0, 0, 0).getTime();
}

function toLocalDateTimeInputValue(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function openReaderModal(itemId, initialTab = 'reader', { autoSummarize = false } = {}) {
  try {
    await tiny.api.call('openReaderWindow', {
      itemId,
      tab: initialTab,
      autoSummarize: !!autoSummarize,
    });
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
}

function openSnoozeModal(itemId) {
  const item =
    state.inboxItems.find((i) => i.id === itemId) ||
    state.bookmarkItems.find((i) => i.id === itemId) ||
    state.scannerEntries.find((i) => i.id === itemId);
  if (!item) return;

  $('snoozeItemId').value = item.id;
  $('snoozeItemTitle').textContent = item.title;
  $('snoozeAutoOpenToggle').checked = !!item.snooze_auto_open;
  $('snoozeCustomInput').value = toLocalDateTimeInputValue(item.snooze_until || Date.now() + 3600 * 1000);
  $('clearSnoozeBtn').classList.toggle('hidden', !item.snooze_until);
  $('snoozeModal').showModal();
}

async function openDiffModal(itemId) {
  try {
    await tiny.api.call('openReaderWindow', {
      itemId,
      tab: 'diff',
      autoSummarize: false,
    });
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
}

// Styled daisyUI prompt & confirm dialogs (replaces native Win32 GDI dialogs)
function uiPrompt({ title = 'Chrome-Band', label = '', defaultValue = '', placeholder = '', okLabel = 'OK' } = {}) {
  return new Promise((resolve) => {
    const dlg = $('promptModal');
    const input = $('promptInput');
    $('promptModalHeading').textContent = title;
    $('promptLabel').textContent = label;
    $('promptLabel').classList.toggle('hidden', !label);
    input.value = defaultValue || '';
    input.placeholder = placeholder || '';
    $('promptOkBtn').textContent = okLabel;

    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      cleanup();
      if (dlg.open) dlg.close();
      resolve(val);
    };

    const onSubmit = (ev) => {
      ev.preventDefault();
      finish(input.value);
    };
    const onCancel = () => finish(null);
    const onDialogCancel = (ev) => {
      ev.preventDefault();
      finish(null);
    };

    const cleanup = () => {
      $('promptForm').removeEventListener('submit', onSubmit);
      $('promptCancelBtn').removeEventListener('click', onCancel);
      $('promptCloseX').removeEventListener('click', onCancel);
      $('promptBackdrop').removeEventListener('click', onCancel);
      dlg.removeEventListener('cancel', onDialogCancel);
    };

    $('promptForm').addEventListener('submit', onSubmit);
    $('promptCancelBtn').addEventListener('click', onCancel);
    $('promptCloseX').addEventListener('click', onCancel);
    $('promptBackdrop').addEventListener('click', onCancel);
    dlg.addEventListener('cancel', onDialogCancel);

    dlg.showModal();
    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
  });
}

function uiConfirm({ title = 'Are you sure?', detail = '', okLabel = 'Confirm', variant = 'error' } = {}) {
  return new Promise((resolve) => {
    const dlg = $('confirmModal');
    $('confirmModalHeading').textContent = title;
    $('confirmDetail').textContent = detail || '';
    $('confirmDetail').classList.toggle('hidden', !detail);

    const okBtn = $('confirmOkBtn');
    okBtn.textContent = okLabel;
    okBtn.className = `btn btn-xs ${variant === 'warning' ? 'btn-warning' : variant === 'primary' ? 'btn-primary' : 'btn-error'}`;

    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      cleanup();
      if (dlg.open) dlg.close();
      resolve(val);
    };

    const onOk = () => finish(true);
    const onCancel = () => finish(false);
    const onDialogCancel = (ev) => {
      ev.preventDefault();
      finish(false);
    };

    const cleanup = () => {
      okBtn.removeEventListener('click', onOk);
      $('confirmCancelBtn').removeEventListener('click', onCancel);
      $('confirmCloseX').removeEventListener('click', onCancel);
      $('confirmBackdrop').removeEventListener('click', onCancel);
      dlg.removeEventListener('cancel', onDialogCancel);
    };

    okBtn.addEventListener('click', onOk);
    $('confirmCancelBtn').addEventListener('click', onCancel);
    $('confirmCloseX').addEventListener('click', onCancel);
    $('confirmBackdrop').addEventListener('click', onCancel);
    dlg.addEventListener('cancel', onDialogCancel);

    dlg.showModal();
    requestAnimationFrame(() => okBtn.focus());
  });
}

// ── Event Wiring ─────────────────────────────────────────────────────────────

$('navTabs').addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-view]');
  if (!btn) return;
  state.view = btn.dataset.view;
  renderAll();
  if (state.view === 'live') {
    pollChromeMemory({ force: true }).catch(() => {});
  }
});

let semanticSearchTimer = null;
let searchRenderTimer = null;
$('searchInput').addEventListener('input', (ev) => {
  state.search = ev.target.value;
  if (searchRenderTimer) clearTimeout(searchRenderTimer);
  if (!state.search.trim()) {
    renderContent();
  } else {
    searchRenderTimer = setTimeout(() => {
      searchRenderTimer = null;
      renderContent();
    }, 120);
  }
  if (semanticSearchTimer) clearTimeout(semanticSearchTimer);
  if (!state.search.trim()) {
    semanticEngine.lastSearch = { query: '', scores: new Map(), liveScores: new Map() };
    return;
  }
  if (semanticEngine.enabled) {
    semanticSearchTimer = setTimeout(() => {
      semanticSearchTimer = null;
      semanticEngine.runSearch(state.search, state).catch(() => {});
    }, 140);
  }
});

window.addEventListener('keydown', (ev) => {
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'k') {
    ev.preventDefault();
    $('searchInput').focus();
    $('searchInput').select();
    return;
  }
  // L01 (Review v5): Open context menu via keyboard (Shift+F10 or ContextMenu key)
  if ((ev.shiftKey && ev.key === 'F10') || ev.key === 'ContextMenu') {
    const active = document.activeElement;
    const area = $('contentArea');
    if (active && area && area.contains(active)) {
      ev.preventDefault();
      const rect = active.getBoundingClientRect();
      active.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: Math.round(rect.left + Math.min(24, rect.width / 2)),
          clientY: Math.round(rect.top + rect.height / 2),
        })
      );
    }
  }
});

$('bridgeStatusBtn').addEventListener('click', openSettingsModal);
$('settingsBtn').addEventListener('click', openSettingsModal);
$('addItemBtn').addEventListener('click', () => openItemModal(null));

$('resizeGrip')?.addEventListener('mousedown', (ev) => {
  if (ev.button !== 0) return;
  ev.preventDefault();
  tiny.win.startResize('se').catch(() => {});
});

async function applyDockMode(mode) {
  try {
    const res = await tiny.api.call('setDockMode', { mode });
    state.settings.dock = res;
    renderDockControls();
    if (res.note) {
      showToast(res.note, 'warning');
    } else if (res.mode === 'normal') {
      showToast('Undocked to Normal Window');
    } else {
      const side = res.mode.endsWith('-left') ? 'Left' : 'Right';
      const label = res.mode.startsWith('appbar-') ? 'AppBar Column' : 'Floating Edge';
      showToast(`Docked ${side} (${label})`);
    }
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
}

$('dockLeftBtn')?.addEventListener('click', () => {
  const dock = state.settings.dock || { mode: 'normal', style: 'appbar' };
  const isLeft = dock.mode === 'appbar-left' || dock.mode === 'float-left';
  applyDockMode(isLeft ? 'normal' : `${dock.style || 'appbar'}-left`);
});

$('dockRightBtn')?.addEventListener('click', () => {
  const dock = state.settings.dock || { mode: 'normal', style: 'appbar' };
  const isRight = dock.mode === 'appbar-right' || dock.mode === 'float-right';
  applyDockMode(isRight ? 'normal' : `${dock.style || 'appbar'}-right`);
});

$('modalDockLeftBtn')?.addEventListener('click', () => {
  const style = state.settings.dock?.style || 'appbar';
  applyDockMode(`${style}-left`);
});

$('modalDockNormalBtn')?.addEventListener('click', () => applyDockMode('normal'));

$('modalDockRightBtn')?.addEventListener('click', () => {
  const style = state.settings.dock?.style || 'appbar';
  applyDockMode(`${style}-right`);
});

$('dockStyleSelect')?.addEventListener('change', async (ev) => {
  try {
    const res = await tiny.api.call('setDockStyle', { style: ev.target.value });
    state.settings.dock = res;
    renderDockControls();
    showToast(res.style === 'appbar' ? 'Dock style: True Windows AppBar' : 'Dock style: Floating Edge-Snap');
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
});

$('dockWidthRange')?.addEventListener('input', (ev) => {
  $('dockWidthReadout').textContent = `${ev.target.value}px`;
});

$('dockWidthRange')?.addEventListener('change', async (ev) => {
  try {
    const res = await tiny.api.call('setDockWidth', { width: Number(ev.target.value) });
    state.settings.dock = res;
    renderDockControls();
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
});

$('coffeeBtn')?.addEventListener('click', () => {
  tiny.api.call('openUrlInChrome', { url: 'https://buymeacoffee.com/tenuvahdesigns' }).catch(() => {});
});

$('themeToggleBtn').addEventListener('click', async () => {
  const next = state.settings.theme === 'chromeband-dark' ? 'chromeband-light' : 'chromeband-dark';
  applyTheme(next);
  await tiny.api.call('setTheme', { theme: next }).catch(() => {});
});

$('copyTokenBtn').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(state.settings.pairingToken);
    showToast('Pairing token copied!');
  } catch {
    $('modalTokenInput').select();
    document.execCommand('copy');
    showToast('Pairing token copied!');
  }
});

$('regenTokenBtn').addEventListener('click', async () => {
  const ok = await uiConfirm({
    title: 'Create a new pairing token?',
    detail: 'Your current token stays permanent until changed. Generating a new token will disconnect the extension until you paste the new one.',
    okLabel: 'Create New Token',
    variant: 'warning',
  });
  if (!ok) return;
  const res = await tiny.api.call('regeneratePairingToken');
  state.settings.pairingToken = res.pairingToken;
  $('modalTokenInput').value = res.pairingToken;
  showToast('New pairing token created', 'warning');
});

$('hideOnCloseToggle').addEventListener('change', async (ev) => {
  const enabled = ev.target.checked;
  state.settings.hideOnClose = enabled;
  await tiny.api.call('setHideOnClose', { enabled });
  showToast(enabled ? 'Closing hides Chrome-Band to System Tray' : 'Closing quits Chrome-Band');
});

// ── Quiet Hours, Custom Sounds & Auto-Sweep Settings Handlers ────────────────

$('openSoundsDirBtn')?.addEventListener('click', async () => {
  try {
    await tiny.api.call('openSoundsFolder');
    showToast('Opened ./data/sounds/ folder');
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
});

async function saveQuietHoursFromUI() {
  const res = await tiny.api.call('updateQuietHours', {
    enabled: $('quietHoursToggle').checked,
    start: $('quietStartInput').value || '22:00',
    end: $('quietEndInput').value || '08:00',
  });
  state.settings.quietHours = res;
  showToast(res.enabled ? `Quiet Hours active (${res.start}–${res.end})` : 'Quiet Hours disabled');
}

$('quietHoursToggle')?.addEventListener('change', saveQuietHoursFromUI);
$('quietStartInput')?.addEventListener('change', saveQuietHoursFromUI);
$('quietEndInput')?.addEventListener('change', saveQuietHoursFromUI);

async function saveAutoSweepFromUI() {
  const res = await tiny.api.call('updateAutoSweepSettings', {
    enabled: $('sweepEnabledToggle').checked,
    hours: Number($('sweepHoursSelect').value) || 24,
    skipPinned: $('sweepSkipPinned').checked,
    skipAudible: $('sweepSkipAudible').checked,
    folderId: $('sweepFolderSelect').value || null,
    allowlistText: $('sweepAllowlistInput').value.trim(),
  });
  state.settings.autoSweep = res.autoSweep;
  state.staleTabCount = res.staleTabCount || 0;
  if (state.view === 'live') renderSubToolbar();
}

$('sweepEnabledToggle')?.addEventListener('change', async () => {
  await saveAutoSweepFromUI();
  showToast($('sweepEnabledToggle').checked ? 'Auto-Sweep enabled' : 'Auto-Sweep disabled');
});
$('sweepHoursSelect')?.addEventListener('change', saveAutoSweepFromUI);
$('sweepFolderSelect')?.addEventListener('change', saveAutoSweepFromUI);
$('sweepSkipPinned')?.addEventListener('change', saveAutoSweepFromUI);
$('sweepSkipAudible')?.addEventListener('change', saveAutoSweepFromUI);
$('sweepAllowlistInput')?.addEventListener('change', saveAutoSweepFromUI);

async function triggerStaleSweepWithConfirm() {
  const preview = await tiny.api.call('previewAutoSweep');
  if (!preview || preview.count === 0) {
    showToast(`No open Chrome tabs untouched for ${state.settings.autoSweep?.hours || 24}h+`, 'warning');
    return;
  }
  const sample = preview.tabs.slice(0, 4).map((t) => `• ${t.title}`).join('\n');
  const ok = await uiConfirm({
    title: `Sweep ${preview.count} stale tab(s)?`,
    detail: `Stashes into Inbox and closes in Chrome:\n${sample}${preview.count > 4 ? `\n…and ${preview.count - 4} more` : ''}`,
    okLabel: `Sweep ${preview.count} Tab(s)`,
    variant: 'warning',
  });
  if (!ok) return;
  const res = await tiny.api.call('runAutoSweepNow');
  showToast(`Swept ${res.swept} stale tab(s) into Inbox!`);
  await refreshBootstrap();
}

$('settingsSweepNowBtn')?.addEventListener('click', triggerStaleSweepWithConfirm);

$('compactDbBtn')?.addEventListener('click', async () => {
  $('compactDbBtn').disabled = true;
  try {
    const res = await tiny.api.call('compactDatabase', { maxSnapshotsPerItem: 3, maxAgeDays: 30 });
    state.storageStats = res.stats;
    renderStorageStatsUI();
    const saved = Math.max(0, res.beforeBytes - res.afterBytes);
    showToast(`Compacted DB · pruned ${res.prunedSnapshots} old snaps · freed ${formatBytes(saved)}`);
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  } finally {
    $('compactDbBtn').disabled = false;
  }
});

$('captureUiSnapshotBtn')?.addEventListener('click', async () => {
  $('captureUiSnapshotBtn').disabled = true;
  try {
    const res = await tiny.api.call('captureDiagnosticSnapshot', { windowId: 'main', reveal: true });
    const dim = res?.width && res?.height ? ` (${res.width}×${res.height})` : '';
    showToast(`Saved UI snapshot${dim} in ./data/logs/`);
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  } finally {
    $('captureUiSnapshotBtn').disabled = false;
  }
});

$('openDiagLogsBtn')?.addEventListener('click', async () => {
  try {
    await tiny.api.call('openDiagnosticLogs');
    showToast('Opened portable ./data/logs/ folder');
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
});

// ── Local AI Settings Handlers (Phase 3.1) ───────────────────────────────────

$('refreshAiStatusBtn')?.addEventListener('click', () => refreshAiStatusUI());

async function saveAiSettingsFromUI(patch = {}) {
  const checkedRadio = document.querySelector('input[name="aiProviderRadio"]:checked');
  const provider = patch.provider || checkedRadio?.value || state.settings.ai?.provider || 'online';
  const autoFallback =
    patch.autoFallback !== undefined
      ? patch.autoFallback
      : $('aiAutoFallbackToggle')
        ? $('aiAutoFallbackToggle').checked
        : true;
  const res = await tiny.api.call('updateAiSettings', {
    provider,
    autoFallback,
    summaryType: $('aiSummaryTypeSelect')?.value || 'tldr',
    summaryLength: $('aiSummaryLengthSelect')?.value || 'medium',
  });
  state.settings.ai = res;
  if ($('aiAutoFallbackRow')) $('aiAutoFallbackRow').classList.toggle('hidden', res.provider !== 'online');
  if (res.provider === 'off') {
    semanticEngine.unloadOfflineSummarizer().catch(() => {});
  }
  const labels = {
    online: 'Default summarizer: Online (Chrome Built-in)',
    offline: 'Default summarizer: Offline (flan-t5-small)',
    off: 'AI Summarizer turned Off (Zero-AI mode)',
  };
  showToast(patch.provider ? labels[res.provider] : 'Saved Local AI settings');
}

for (const radio of document.querySelectorAll('input[name="aiProviderRadio"]')) {
  radio.addEventListener('change', (ev) => {
    if (ev.target.checked) saveAiSettingsFromUI({ provider: ev.target.value });
  });
}
$('aiAutoFallbackToggle')?.addEventListener('change', (ev) => {
  saveAiSettingsFromUI({ autoFallback: ev.target.checked });
});
$('unloadOfflineT5Btn')?.addEventListener('click', async () => {
  await semanticEngine.unloadOfflineSummarizer();
  showToast('Offline flan-t5-small unloaded from RAM');
});
$('aiSummaryTypeSelect')?.addEventListener('change', () => saveAiSettingsFromUI());
$('aiSummaryLengthSelect')?.addEventListener('change', () => saveAiSettingsFromUI());

// ── Offline Semantic Search Settings Handlers (Phase 3.2) ────────────────────

$('semanticEnabledToggle')?.addEventListener('change', async (ev) => {
  const enabled = ev.target.checked;
  const res = await tiny.api.call('updateSemanticSettings', { enabled });
  state.settings.semantic = res;
  if (enabled) {
    showToast('Loading packaged bge-small-en-v1.5 model into memory…', 'warning');
    try {
      await semanticEngine.enable({ bridgePort: state.settings.bridgePort || 47821, state });
      showToast('Offline Semantic Search ready!');
    } catch (err) {
      showToast(`Semantic Search failed: ${err?.message || err}`, 'error');
    }
  } else {
    semanticEngine.disable();
    showToast('Semantic Search off — model unloaded from RAM');
  }
  renderSemanticStatusUI();
});

$('semanticReindexBtn')?.addEventListener('click', async () => {
  if (!semanticEngine.enabled) return;
  showToast('Re-indexing library vectors in background…', 'warning');
  await semanticEngine.syncAndIndex(state, { forceRebuild: true });
  showToast('Semantic vector index rebuilt!');
});

$('semanticClearIndexBtn')?.addEventListener('click', async () => {
  const ok = await uiConfirm({
    title: 'Clear stored semantic vectors?',
    detail: 'Deletes all cached 384-dim vectors from SQLite (packaged models stay ready on disk for instant re-indexing).',
    okLabel: 'Clear Vectors',
    variant: 'warning',
  });
  if (!ok) return;
  const res = await tiny.api.call('clearEmbeddingsIndex');
  semanticEngine.itemVectors.clear();
  semanticEngine.indexProgress.done = 0;
  semanticEngine.indexProgress.bytes = res?.stats?.bytes || 0;
  if (state.settings.semantic) state.settings.semantic.embeddingStats = res?.stats || { count: 0, bytes: 0 };
  renderSemanticStatusUI();
  showToast('Cleared stored semantic vectors');
});

$('semanticAutoFileToggle')?.addEventListener('change', async (ev) => {
  const autoFile = ev.target.checked;
  const res = await tiny.api.call('updateSemanticSettings', { autoFile });
  state.settings.semantic = res;
  showToast(autoFile ? `Auto-File enabled (≥${res.threshold}%)` : 'Auto-File off (1-click suggestion chips only)');
});

$('semanticThresholdRange')?.addEventListener('input', (ev) => {
  if ($('semanticThresholdReadout')) $('semanticThresholdReadout').textContent = `${ev.target.value}%`;
});

$('semanticThresholdRange')?.addEventListener('change', async (ev) => {
  const threshold = Number(ev.target.value) || 88;
  const res = await tiny.api.call('updateSemanticSettings', { threshold });
  state.settings.semantic = res;
  if ($('semanticThresholdReadout')) $('semanticThresholdReadout').textContent = `${res.threshold}%`;
  showToast(`Auto-File threshold set to ${res.threshold}%`);
});

// ── Inbox Folder Picker Modal (Live "Add to Inbox Folder…" & Inbox "Move to…") ─

let pickInboxMode = 'stash-tab'; // 'stash-tab' | 'stash-batch' | 'move-item'
let pickInboxItemId = '';
let pickInboxBatchTabIds = [];
let pickInboxCurrentFolderId = '__unsorted__';
let pickInboxSelectedFolderId = '__unsorted__';
const pickInboxExpanded = new Set(['__unsorted__']);

function renderInboxFolderPickerTree() {
  const container = $('pickInboxFolderTree');
  if (!container) return;

  const nodeMap = new Map();
  for (const f of state.inboxFolders || []) {
    nodeMap.set(f.id, { ...f, subfolders: [] });
  }
  const userRoots = [];
  for (const node of nodeMap.values()) {
    if (node.parent_id && nodeMap.has(node.parent_id)) {
      nodeMap.get(node.parent_id).subfolders.push(node);
    } else {
      userRoots.push(node);
    }
  }

  const sortFolders = (arr) => {
    arr.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base', numeric: true }));
    for (const f of arr) sortFolders(f.subfolders);
  };
  sortFolders(userRoots);

  const renderBranch = (node, depth, isUnsorted = false) => {
    const hasKids = node.subfolders && node.subfolders.length > 0;
    const isExp = pickInboxExpanded.has(node.id);
    const isSel = pickInboxSelectedFolderId === node.id;
    const isCurrent = pickInboxMode === 'move-item' && pickInboxCurrentFolderId === node.id;
    const pad = depth * 14 + 6;
    const icon = isUnsorted ? '📥' : (isExp ? '📂' : '📁');
    const chev = hasKids
      ? `<button type="button" data-pick-toggle="${esc(node.id)}" class="w-4 h-4 flex items-center justify-center opacity-70 hover:opacity-100 cursor-pointer shrink-0">${isExp ? '▾' : '▸'}</button>`
      : `<span class="w-4 h-4 shrink-0 inline-block"></span>`;

    const kidsHtml = hasKids && isExp
      ? `<div class="space-y-1 mt-1">${node.subfolders.map((sf) => renderBranch(sf, depth + 1, false)).join('')}</div>`
      : '';

    const badge = isCurrent
      ? '<span class="badge badge-xs badge-ghost text-[10px]">current</span>'
      : isUnsorted
        ? '<span class="text-[10px] opacity-55">default</span>'
        : '';

    return `
      <div>
        <div
          data-pick-select="${esc(node.id)}"
          style="padding-left:${pad}px"
          class="flex items-center gap-1.5 pr-2 py-1.5 rounded-md cursor-pointer border transition-colors ${isSel ? 'bg-primary/20 border-primary/40 font-semibold' : 'border-transparent hover:bg-base-100'}"
          title="Click to select · Double-click to confirm"
        >
          ${chev}
          <span class="shrink-0">${icon}</span>
          <span class="truncate flex-1">${esc(node.name)}</span>
          ${badge}
        </div>
        ${kidsHtml}
      </div>`;
  };

  const unsortedHtml = renderBranch({ id: '__unsorted__', name: 'Unsorted', subfolders: [] }, 0, true);
  const restHtml = userRoots.map((f) => renderBranch(f, 0, false)).join('');
  container.innerHTML = unsortedHtml + restHtml;
}

function openPickInboxFolderModal({ tabId = null, tabIds = null, itemId = null, title = '', currentFolderId = null }) {
  const isMove = Boolean(itemId);
  const batchIds = Array.isArray(tabIds) ? [...new Set(tabIds.map(Number).filter(Number.isFinite))] : [];
  const isBatch = !isMove && batchIds.length > 1;
  pickInboxMode = isMove ? 'move-item' : isBatch ? 'stash-batch' : 'stash-tab';
  pickInboxItemId = isMove ? String(itemId) : '';
  pickInboxBatchTabIds = isBatch ? batchIds : (tabId != null ? [Number(tabId)] : batchIds);
  pickInboxCurrentFolderId = currentFolderId || '__unsorted__';

  $('pickInboxTabId').value = pickInboxBatchTabIds[0] != null ? String(pickInboxBatchTabIds[0]) : '';
  $('pickInboxTabLabel').textContent =
    title ||
    (isMove
      ? 'Selected Inbox Link'
      : isBatch
        ? `${batchIds.length} selected Chrome tabs`
        : 'Selected Chrome Tab');
  $('pickInboxCloseTabToggle').checked = true;

  if ($('pickInboxModalIcon')) $('pickInboxModalIcon').textContent = isMove ? '📁' : '📥';
  if ($('pickInboxModalTitle')) {
    $('pickInboxModalTitle').textContent = isMove
      ? 'Move to Inbox Folder'
      : isBatch
        ? `Stash ${batchIds.length} Tabs to Folder`
        : 'Add to Inbox Folder';
  }
  $('pickInboxCloseTabRow')?.classList.toggle('hidden', isMove);
  const confirmBtn = $('pickInboxConfirmBtn');
  if (confirmBtn) {
    confirmBtn.textContent = isMove ? 'Move Here' : isBatch ? `Stash ${batchIds.length} Tabs` : 'Add to Folder';
    confirmBtn.title = isMove
      ? 'Move this link into the selected Inbox folder'
      : isBatch
        ? `Stash all ${batchIds.length} selected tabs into the chosen Inbox folder`
        : 'Stash this tab into the selected Inbox folder';
  }

  pickInboxSelectedFolderId = isMove ? pickInboxCurrentFolderId : (state.inboxFolderId || '__unsorted__');
  pickInboxExpanded.clear();
  for (const id of state.expandedInboxFolders) pickInboxExpanded.add(id);
  if (isMove && currentFolderId && currentFolderId !== '__unsorted__') {
    const byId = new Map((state.inboxFolders || []).map((f) => [f.id, f]));
    let cur = currentFolderId;
    const seen = new Set();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      pickInboxExpanded.add(cur);
      cur = byId.get(cur)?.parent_id || null;
    }
  }
  renderInboxFolderPickerTree();
  $('pickInboxFolderModal').showModal();
}

async function confirmPickInboxFolder() {
  const folderId = pickInboxSelectedFolderId === '__unsorted__' ? null : pickInboxSelectedFolderId;
  try {
    if (pickInboxMode === 'move-item') {
      const id = pickInboxItemId;
      if (!id) return;
      const item = state.inboxItems.find((i) => i.id === id);
      const prevFolderId = item?.folder_id || null;
      $('pickInboxFolderModal').close();
      if (prevFolderId === folderId) {
        showToast('Link is already in that folder');
        return;
      }
      await tiny.api.call('updateItem', { id, patch: { folderId } });
      if (folderId) {
        expandInboxFolderWithAncestors(folderId);
      } else {
        state.expandedInboxFolders.add('__unsorted__');
        state.inboxFolderId = '__unsorted__';
        persistExpandedFolders('inbox');
      }
      const fName = folderId ? buildFolderBreadcrumb(folderId, state.inboxFolders).path : 'Unsorted';
      await refreshBootstrap();
      showToast(folderId ? `Moved to 📁 ${fName}` : 'Moved to Unsorted', 'success', {
        onUndo: async () => {
          await tiny.api.call('updateItem', { id, patch: { folderId: prevFolderId } });
          await refreshBootstrap();
          showToast(prevFolderId ? 'Moved back to previous folder' : 'Moved back to Unsorted');
        },
      });
      return;
    }

    const closeAfter = $('pickInboxCloseTabToggle').checked;
    if (pickInboxMode === 'stash-batch' && pickInboxBatchTabIds.length > 0) {
      $('pickInboxFolderModal').close();
      await runStashLiveTabsBatch(pickInboxBatchTabIds, { closeAfter, folderId });
      await refreshBootstrap();
      return;
    }

    const tabId = Number($('pickInboxTabId').value);
    const stashRes = await tiny.api.call('stashLiveTab', { tabId, closeAfter, folderId });
    state.selectedLiveTabIds.delete(tabId);
    $('pickInboxFolderModal').close();
    if (folderId) expandInboxFolderWithAncestors(folderId);
    const fName = folderId ? buildFolderBreadcrumb(folderId, state.inboxFolders).path : 'Unsorted';
    const closeSuffix = formatTabCloseOutcome({
      closeRequested: !!closeAfter,
      requestedCount: 1,
      closeResult: stashRes?.closeResult,
    });
    showToast(
      stashRes?.deduplicated
        ? `Already in Inbox → updated in ${fName} ${closeSuffix}`.trim()
        : `Added to Inbox → ${fName} ${closeSuffix}`.trim()
    );
    await refreshBootstrap();
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
}

$('pickInboxCancelBtn')?.addEventListener('click', () => $('pickInboxFolderModal').close());

$('pickInboxFolderTree')?.addEventListener('click', (ev) => {
  const tog = ev.target.closest('[data-pick-toggle]');
  if (tog) {
    const id = tog.dataset.pickToggle;
    if (pickInboxExpanded.has(id)) pickInboxExpanded.delete(id);
    else pickInboxExpanded.add(id);
    renderInboxFolderPickerTree();
    return;
  }
  const sel = ev.target.closest('[data-pick-select]');
  if (sel) {
    pickInboxSelectedFolderId = sel.dataset.pickSelect;
    renderInboxFolderPickerTree();
  }
});

$('pickInboxFolderTree')?.addEventListener('dblclick', (ev) => {
  if (ev.target.closest('[data-pick-toggle]')) return;
  const sel = ev.target.closest('[data-pick-select]');
  if (!sel) return;
  pickInboxSelectedFolderId = sel.dataset.pickSelect;
  confirmPickInboxFolder();
});

$('pickInboxNewFolderBtn')?.addEventListener('click', async () => {
  const parentId = pickInboxSelectedFolderId === '__unsorted__' ? null : pickInboxSelectedFolderId;
  const name = await uiPrompt({
    title: 'New Inbox Folder',
    label: parentId ? 'Subfolder name' : 'Folder name',
    placeholder: 'e.g. Research',
    okLabel: 'Create',
  });
  if (!name || !name.trim()) return;
  const created = await tiny.api.call('createFolder', { space: 'inbox', name: name.trim(), parentId });
  await refreshBootstrap();
  if (created?.id) {
    if (parentId) pickInboxExpanded.add(parentId);
    pickInboxExpanded.add(created.id);
    pickInboxSelectedFolderId = created.id;
  }
  renderInboxFolderPickerTree();
  showToast('Inbox folder created');
});

$('pickInboxConfirmBtn')?.addEventListener('click', confirmPickInboxFolder);

// ── Subfolder-Aware Smart Sort Confirmation Modal ────────────────────────────
const smartSortState = {
  requestId: 0,
  tab: null,
  item: null,
  matches: [],
  selectedFolderId: null,
  suggestedNewName: '',
  busy: false,
};

function populateInboxParentDropdown(selectEl, defaultParentId = '') {
  if (!selectEl) return;
  const folders = state.inboxFolders || [];
  const byParent = new Map();
  for (const f of folders) {
    const pid = f.parent_id && folders.some((x) => x.id === f.parent_id) ? f.parent_id : '__root__';
    if (!byParent.has(pid)) byParent.set(pid, []);
    byParent.get(pid).push(f);
  }
  const sortAlpha = (arr) =>
    arr.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base', numeric: true }));

  const options = ['<option value="">Top-Level Inbox Folder</option>'];
  const walk = (parentKey) => {
    const kids = sortAlpha([...(byParent.get(parentKey) || [])]);
    for (const f of kids) {
      const crumb = buildFolderBreadcrumb(f.id, folders);
      const icon = crumb.isSubfolder ? '📂' : '📁';
      const sel = f.id === defaultParentId ? 'selected' : '';
      options.push(`<option value="${esc(f.id)}" ${sel}>↳ Inside ${icon} ${esc(crumb.path)}</option>`);
      walk(f.id);
    }
  };
  walk('__root__');
  selectEl.innerHTML = options.join('');
}

function renderSmartSortMatches() {
  const listEl = $('smartSortMatchList');
  if (!listEl) return;
  listEl.innerHTML = smartSortState.matches
    .map((m, idx) => {
      const selected = smartSortState.selectedFolderId === m.folderId;
      const icon = m.isSubfolder ? '📂' : '📁';
      const badgeCls = idx === 0 ? 'badge-success badge-soft font-semibold' : 'badge-primary badge-soft';
      return `
        <button
          type="button"
          data-smart-pick-id="${esc(m.folderId)}"
          class="w-full text-left p-2.5 rounded-box border transition-colors cursor-pointer space-y-1 ${
            selected
              ? 'border-primary bg-primary/10 ring-1 ring-primary/40'
              : 'border-base-300 bg-base-200/70 hover:border-primary/50 hover:bg-base-200'
          }"
          title="Click to select ${esc(m.folderPath)} (double-click to move immediately)"
        >
          <div class="flex items-center justify-between gap-2">
            <span class="font-semibold truncate">${icon} ${esc(m.folderPath)}</span>
            <span class="badge badge-xs font-mono shrink-0 ${badgeCls}">${m.scorePct}%</span>
          </div>
          <div class="text-[10px] opacity-70 truncate">${esc(m.reason || '')}</div>
        </button>`;
    })
    .join('');
}

function showSmartSortNewFolderView({ autoOpened = false } = {}) {
  $('smartSortLoading')?.classList.add('hidden');
  $('smartSortViewMatch')?.classList.add('hidden');
  $('smartSortViewNew')?.classList.remove('hidden');

  const notice = $('smartSortNewNotice');
  if (notice) {
    notice.textContent = autoOpened
      ? 'No related Inbox folder or subfolder matched — create a new folder with this suggested name (or pick a parent to make it a subfolder):'
      : 'Create a new Inbox folder (or subfolder) instead and move this link into it:';
  }
  const backBtn = $('smartSortBackBtn');
  if (backBtn) {
    backBtn.classList.toggle('hidden', smartSortState.matches.length === 0);
  }

  populateInboxParentDropdown($('smartSortNewParentSelect'), '');
  const input = $('smartSortNewNameInput');
  if (input) {
    if (!input.value.trim()) input.value = smartSortState.suggestedNewName || 'Reading';
    setTimeout(() => {
      input.focus();
      input.select();
    }, 20);
  }
}

async function openSmartSortModal({ tabId = null, itemId = null }) {
  const tab = tabId != null ? (state.live?.tabs || []).find((t) => t.id === tabId) : null;
  const item = itemId ? state.inboxItems.find((i) => i.id === itemId) : null;
  if (!tab && !item) return;

  const reqId = ++smartSortState.requestId;
  smartSortState.tab = tab;
  smartSortState.item = item;
  smartSortState.matches = [];
  smartSortState.selectedFolderId = null;
  smartSortState.busy = false;

  const title = item?.title || tab?.title || 'Untitled Link';
  const domain = item?.domain || tab?.domain || '';
  smartSortState.suggestedNewName = deriveShortFolderName(title, domain);

  $('smartSortSourceBadge').textContent = tab ? '🌐 From Live Chrome Tab' : '📥 From Unsorted';
  $('smartSortItemDomain').textContent = domain;
  $('smartSortItemTitle').textContent = title;
  $('smartSortCloseTabToggle').checked = true;
  $('smartSortCloseTabToggleNew').checked = true;
  $('smartSortCloseTabRow').classList.toggle('hidden', !tab);
  $('smartSortCloseTabRowNew').classList.toggle('hidden', !tab);
  $('smartSortNewNameInput').value = smartSortState.suggestedNewName;

  $('smartSortViewMatch').classList.add('hidden');
  $('smartSortViewNew').classList.add('hidden');
  $('smartSortLoading').classList.remove('hidden');

  const dlg = $('smartSortModal');
  if (!dlg.open) dlg.showModal();

  try {
    const matches = await semanticEngine.findTopInboxFolders({ item, tab, state, limit: 3 });
    if (reqId !== smartSortState.requestId || !dlg.open) return;

    smartSortState.matches = matches || [];
    $('smartSortLoading').classList.add('hidden');

    if (smartSortState.matches.length > 0) {
      smartSortState.selectedFolderId = smartSortState.matches[0].folderId;
      const engineBadge = $('smartSortEngineBadge');
      if (engineBadge) {
        const via = smartSortState.matches[0].via;
        engineBadge.textContent = via === 'semantic' ? 'bge-small' : 'Keyword';
        engineBadge.title =
          via === 'semantic'
            ? 'Ranked semantically via local bge-small-en-v1.5 embeddings'
            : 'Matched by folder path keywords & site domain (enable Semantic Search in Settings for deeper AI matching)';
      }
      renderSmartSortMatches();
      $('smartSortViewMatch').classList.remove('hidden');
      setTimeout(() => $('smartSortConfirmMoveBtn')?.focus(), 20);
    } else {
      const useOfflineAiForName =
        state.settings.ai?.provider === 'offline' || semanticEngine.summarizerLoaded;
      if (useOfflineAiForName) {
        $('smartSortLoading').classList.remove('hidden');
        const aiName = await semanticEngine.suggestShortFolderName({
          bridgePort: state.settings.bridgePort || 47821,
          title,
          domain,
          summary: item?.summary || '',
          allowOfflineAi: true,
        });
        if (reqId !== smartSortState.requestId || !dlg.open) return;
        smartSortState.suggestedNewName = aiName || smartSortState.suggestedNewName;
        $('smartSortNewNameInput').value = smartSortState.suggestedNewName;
      }
      showSmartSortNewFolderView({ autoOpened: true });
    }
  } catch (err) {
    if (reqId !== smartSortState.requestId) return;
    $('smartSortLoading').classList.add('hidden');
    showSmartSortNewFolderView({ autoOpened: true });
    showToast(String(err?.message || err), 'error');
  }
}

async function executeSmartSortToFolder({ folderId, folderPath, closeAfter, createdNew = false }) {
  if (smartSortState.busy || !folderId) return;
  smartSortState.busy = true;
  const moveBtn = $('smartSortConfirmMoveBtn');
  const createBtn = $('smartSortCreateMoveBtn');
  if (moveBtn) moveBtn.disabled = true;
  if (createBtn) createBtn.disabled = true;

  try {
    const { tab, item } = smartSortState;
    if (tab) {
      const stashRes = await tiny.api.call('stashLiveTab', { tabId: tab.id, folderId, closeAfter: !!closeAfter });
      $('smartSortModal').close();
      await refreshBootstrap();
      expandInboxFolderWithAncestors(folderId);
      renderAll();
      const verb = createdNew ? 'Created' : 'Smart-stashed →';
      const closeSuffix = formatTabCloseOutcome({
        closeRequested: !!closeAfter,
        requestedCount: 1,
        closeResult: stashRes?.closeResult,
      });
      showToast(`🧠 ${verb} 📁 ${folderPath} ${closeSuffix}`.trim());
    } else if (item) {
      const prevFolderId = item.folder_id || null;
      await tiny.api.call('updateItem', { id: item.id, patch: { folderId } });
      $('smartSortModal').close();
      await refreshBootstrap();
      expandInboxFolderWithAncestors(folderId);
      renderAll();
      const verb = createdNew ? 'Created & moved →' : 'Smart-sorted →';
      showToast(`🧠 ${verb} 📁 ${folderPath}`, 'success', {
        onUndo: async () => {
          await tiny.api.call('updateItem', { id: item.id, patch: { folderId: prevFolderId } });
          await refreshBootstrap();
          showToast(prevFolderId ? 'Moved back to previous folder' : 'Moved back to Unsorted');
        },
      });
    }
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  } finally {
    smartSortState.busy = false;
    if (moveBtn) moveBtn.disabled = false;
    if (createBtn) createBtn.disabled = false;
  }
}

$('smartSortCloseX')?.addEventListener('click', () => $('smartSortModal').close());
$('smartSortCancelMatchBtn')?.addEventListener('click', () => $('smartSortModal').close());
$('smartSortCancelNewBtn')?.addEventListener('click', () => $('smartSortModal').close());

$('smartSortCloseTabToggle')?.addEventListener('change', (ev) => {
  if ($('smartSortCloseTabToggleNew')) $('smartSortCloseTabToggleNew').checked = ev.target.checked;
});
$('smartSortCloseTabToggleNew')?.addEventListener('change', (ev) => {
  if ($('smartSortCloseTabToggle')) $('smartSortCloseTabToggle').checked = ev.target.checked;
});

$('smartSortMatchList')?.addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-smart-pick-id]');
  if (!btn) return;
  smartSortState.selectedFolderId = btn.dataset.smartPickId;
  renderSmartSortMatches();
});

$('smartSortMatchList')?.addEventListener('dblclick', (ev) => {
  const btn = ev.target.closest('[data-smart-pick-id]');
  if (!btn) return;
  smartSortState.selectedFolderId = btn.dataset.smartPickId;
  const picked = smartSortState.matches.find((m) => m.folderId === smartSortState.selectedFolderId);
  if (picked) {
    executeSmartSortToFolder({
      folderId: picked.folderId,
      folderPath: picked.folderPath,
      closeAfter: $('smartSortCloseTabToggle')?.checked ?? true,
      createdNew: false,
    });
  }
});

$('smartSortSwitchNewBtn')?.addEventListener('click', () => {
  showSmartSortNewFolderView({ autoOpened: false });
});

$('smartSortBackBtn')?.addEventListener('click', () => {
  $('smartSortViewNew')?.classList.add('hidden');
  $('smartSortViewMatch')?.classList.remove('hidden');
  setTimeout(() => $('smartSortConfirmMoveBtn')?.focus(), 20);
});

$('smartSortConfirmMoveBtn')?.addEventListener('click', () => {
  const picked =
    smartSortState.matches.find((m) => m.folderId === smartSortState.selectedFolderId) ||
    smartSortState.matches[0];
  if (!picked) return;
  executeSmartSortToFolder({
    folderId: picked.folderId,
    folderPath: picked.folderPath,
    closeAfter: $('smartSortCloseTabToggle')?.checked ?? true,
    createdNew: false,
  });
});

$('smartSortViewNew')?.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (smartSortState.busy) return;
  const cleanName = ($('smartSortNewNameInput')?.value || '').trim();
  if (!cleanName) {
    $('smartSortNewNameInput')?.focus();
    return;
  }
  const parentId = $('smartSortNewParentSelect')?.value || null;
  const closeAfter = $('smartSortCloseTabToggleNew')?.checked ?? true;

  try {
    const existingSame = state.inboxFolders.find(
      (f) =>
        (f.parent_id || null) === parentId &&
        String(f.name || '').toLowerCase() === cleanName.toLowerCase()
    );
    const targetFolder =
      existingSame ||
      (await tiny.api.call('createFolder', { space: 'inbox', name: cleanName, parentId }));
    const parentPath = parentId ? buildFolderBreadcrumb(parentId, state.inboxFolders).path : '';
    const fullPath = parentPath ? `${parentPath} / ${targetFolder.name}` : targetFolder.name;
    await executeSmartSortToFolder({
      folderId: targetFolder.id,
      folderPath: fullPath,
      closeAfter,
      createdNew: !existingSame,
    });
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
});

$('snoozeCancelBtn')?.addEventListener('click', () => $('snoozeModal').close());

$('snoozeModal')?.addEventListener('click', async (ev) => {
  const btn = ev.target.closest('[data-snooze-preset]');
  if (!btn) return;
  const itemId = $('snoozeItemId').value;
  if (!itemId) return;
  const snoozeUntil = computeSnoozePresetMs(btn.dataset.snoozePreset);
  const autoOpen = $('snoozeAutoOpenToggle').checked;
  await tiny.api.call('setSnooze', { itemId, snoozeUntil, autoOpen });
  $('snoozeModal').close();
  showToast('⏰ Snooze reminder set');
  await refreshBootstrap();
});

$('snoozeCustomApplyBtn')?.addEventListener('click', async () => {
  const itemId = $('snoozeItemId').value;
  const raw = $('snoozeCustomInput').value;
  const ts = raw ? new Date(raw).getTime() : NaN;
  if (!itemId || !Number.isFinite(ts) || ts <= Date.now()) {
    showToast('Pick a future date and time', 'error');
    return;
  }
  await tiny.api.call('setSnooze', {
    itemId,
    snoozeUntil: ts,
    autoOpen: $('snoozeAutoOpenToggle').checked,
  });
  $('snoozeModal').close();
  showToast('⏰ Custom snooze reminder set');
  await refreshBootstrap();
});

$('clearSnoozeBtn')?.addEventListener('click', async () => {
  const itemId = $('snoozeItemId').value;
  if (!itemId) return;
  await tiny.api.call('clearSnooze', { itemId });
  $('snoozeModal').close();
  showToast('Snooze cleared');
  await refreshBootstrap();
});

$('itemSpaceField').addEventListener('change', (ev) => {
  const space = ev.target.value;
  const folders = space === 'bookmark' ? state.bookmarkFolders : state.inboxFolders;
  populateFolderSelect(
    $('itemFolderField'),
    folders,
    null,
    space === 'bookmark' ? 'Bookmarks Bar (Default)' : 'Unsorted (Default)'
  );
});

$('itemCancelBtn').addEventListener('click', () => $('itemModal').close());
$('moveCancelBtn').addEventListener('click', () => $('moveBookmarkModal').close());

$('itemForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const id = $('itemIdField').value;
  const space = $('itemSpaceField').value;
  const title = $('itemTitleField').value.trim();
  const url = $('itemUrlField').value.trim();
  const folderId = $('itemFolderField').value || null;
  const note = $('itemNoteField').value.trim();
  const highlightText = $('itemHighlightField').value.trim();
  const summary = $('itemSummaryField') ? $('itemSummaryField').value.trim() : '';
  const tags = $('itemTagsField')
    .value.split(',')
    .map((t) => t.trim())
    .filter(Boolean);

  try {
    if (id) {
      await tiny.api.call('updateItem', {
        id,
        patch: { title, url, folderId, note, highlightText, summary, tags },
      });
      showToast('Saved changes');
    } else if (space === 'bookmark') {
      const created = await tiny.api.call('createBookmark', { title, url, folderId, note });
      if (tags.length > 0 || highlightText || summary) {
        await tiny.api.call('updateItem', { id: created.id, patch: { tags, highlightText, summary } });
      }
      showToast('Bookmark created & synced to Chrome');
    } else {
      const created = await tiny.api.call('createInboxItem', { title, url, folderId, note, highlightText, summary, tags });
      showToast(created?.deduplicated ? 'Link already in Tab Inbox — updated without duplicating' : 'Added to Tab Inbox');
    }
    $('itemModal').close();
    await refreshBootstrap();
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
});

$('moveConfirmBtn').addEventListener('click', async () => {
  const id = $('moveBookmarkItemId').value;
  const folderId = $('moveBookmarkFolderSelect').value || null;
  try {
    await tiny.api.call('moveInboxToBookmarks', { id, folderId });
    $('moveBookmarkModal').close();
    showToast('Moved to Chrome Bookmarks!');
    await refreshBootstrap();
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
});

// ── Watch Config & Diff Modal Handlers ───────────────────────────────────────

$('watchCancelBtn')?.addEventListener('click', () => $('watchModal').close());

$('testSoundBtn')?.addEventListener('click', () => {
  playScannerChime($('watchSoundName').value || 'chime');
});

$('pickElementBtn')?.addEventListener('click', async () => {
  const url = $('watchItemUrl').value;
  try {
    await tiny.api.call('startElementPicker', { url });
    showToast('Element Picker active in Chrome — click any element (Esc to cancel)', 'warning');
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
});

$('removeWatchBtn')?.addEventListener('click', async () => {
  const itemId = $('watchItemId').value;
  if (!itemId) return;
  await tiny.api.call('removeWatchConfig', { itemId });
  $('watchModal').close();
  showToast('Removed from Scanner');
  await refreshBootstrap();
});

$('watchForm')?.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const itemId = $('watchItemId').value;
  const config = {
    enabled: $('watchEnabled').checked,
    intervalMin: Number($('watchInterval').value) || 60,
    fetchMode: $('watchFetchMode').value || 'auto',
    cssSelector: $('watchSelector').value.trim(),
    conditionType: $('watchCondType').value || 'any',
    conditionValue: $('watchCondValue').value.trim(),
    soundEnabled: $('watchSoundOn').checked,
    soundName: $('watchSoundName').value || 'chime',
    toastEnabled: $('watchToastOn').checked,
    autoOpenChrome: $('watchAutoOpen').checked,
    cooldownMin: Number($('watchCooldown').value) || 60,
  };
  try {
    await tiny.api.call('saveWatchConfig', { itemId, config, scanImmediately: config.enabled });
    $('watchModal').close();
    showToast(config.enabled ? 'Added to Scanner — capturing baseline…' : 'Watch paused');
    await refreshBootstrap();
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
});

// ── Delegated Click Actions (SubToolbar + Content Area) ──────────────────────

async function handleActionClick(ev) {
  const el = ev.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;

  try {
    switch (action) {
      case 'open-settings':
        openSettingsModal();
        break;

      case 'toggle-select-live-tab':
        applyLiveSelectionToggle(Number(el.dataset.tabId), { shiftKey: !!ev.shiftKey });
        break;

      case 'toggle-select-live-window': {
        const winId = Number(el.dataset.windowId);
        const winTabs = getVisibleLiveTabs().filter((t) => t.windowId === winId);
        const allSel = winTabs.length > 0 && winTabs.every((t) => state.selectedLiveTabIds.has(t.id));
        for (const t of winTabs) {
          if (allSel) state.selectedLiveTabIds.delete(t.id);
          else state.selectedLiveTabIds.add(t.id);
        }
        renderSubToolbar();
        renderContent();
        break;
      }

      case 'toggle-select-all-live': {
        const vis = getVisibleLiveTabs();
        const allSel = vis.length > 0 && vis.every((t) => state.selectedLiveTabIds.has(t.id));
        if (allSel) {
          for (const t of vis) state.selectedLiveTabIds.delete(t.id);
        } else {
          for (const t of vis) state.selectedLiveTabIds.add(t.id);
        }
        renderSubToolbar();
        renderContent();
        break;
      }

      case 'clear-live-selection':
        state.selectedLiveTabIds.clear();
        state.lastSelectedLiveTabId = null;
        renderSubToolbar();
        renderContent();
        break;

      case 'stash-selected-live-tabs': {
        const closeAfter = el.dataset.closeAfter !== 'false';
        await runStashLiveTabsBatch([...state.selectedLiveTabIds], { closeAfter });
        break;
      }

      case 'open-pick-inbox-folder-batch': {
        const ids = [...state.selectedLiveTabIds];
        if (ids.length === 0) break;
        openPickInboxFolderModal({
          tabIds: ids,
          title: `${ids.length} selected Chrome tab${ids.length === 1 ? '' : 's'}`,
        });
        break;
      }

      case 'discard-selected-live-tabs': {
        const ids = [...state.selectedLiveTabIds];
        if (ids.length === 0) break;
        const res = await tiny.api.call('discardLiveTabsBatch', { tabIds: ids });
        const count = Array.isArray(res?.discarded) ? res.discarded.length : 0;
        showToast(count > 0 ? `Frozen ${count} selected tab(s) in Chrome` : 'No selected inactive/unpinned tabs could be frozen', count > 0 ? 'success' : 'warning');
        schedulePostActionRamRefresh();
        break;
      }

      case 'close-selected-live-tabs': {
        const ids = [...state.selectedLiveTabIds];
        if (ids.length === 0) break;
        if (ids.length > 1) {
          const ok = await uiConfirm({
            title: `Close ${ids.length} Chrome Tab(s) Without Stashing?`,
            detail: 'These open tabs will be closed in Chrome without saving them to Tab Inbox.',
            okLabel: `Close ${ids.length} Tabs`,
            variant: 'error',
          });
          if (!ok) break;
        }
        const res = await tiny.api.call('closeLiveTabsBatch', { tabIds: ids });
        for (const id of ids) state.selectedLiveTabIds.delete(id);
        renderSubToolbar();
        renderContent();
        showToast(`Closed ${res?.closed || 0} tab(s) in Chrome`);
        schedulePostActionRamRefresh();
        break;
      }

      case 'focus-live-tab':
        if (ev.ctrlKey || ev.metaKey || ev.shiftKey) {
          ev.preventDefault();
          applyLiveSelectionToggle(Number(el.dataset.tabId), { shiftKey: !!ev.shiftKey });
          break;
        }
        await tiny.api.call('focusLiveTab', {
          tabId: Number(el.dataset.tabId),
          windowId: Number(el.dataset.windowId),
        });
        break;

      case 'close-live-tab': {
        const tid = Number(el.dataset.tabId);
        state.selectedLiveTabIds.delete(tid);
        await tiny.api.call('closeLiveTab', { tabId: tid });
        schedulePostActionRamRefresh();
        break;
      }

      case 'discard-live-tab':
        await tiny.api.call('discardLiveTab', { tabId: Number(el.dataset.tabId) });
        showToast('Tab frozen in Chrome to free RAM');
        schedulePostActionRamRefresh();
        break;

      case 'freeze-inactive-tabs': {
        const res = await tiny.api.call('freezeInactiveLiveTabs');
        if (res?.chromeMemory) updateChromeMemoryState(res.chromeMemory, { renderInPlace: true });
        if (!res || res.requestedCount === 0) {
          showToast('No inactive unpinned tabs to discard', 'warning');
        } else {
          const skipped = (res.skippedTabs || []).length;
          const failed = (res.failedTabIds || []).length;
          const parts = [`Discarded ${res.frozenCount}/${res.requestedCount} tab(s)`];
          if (skipped > 0) parts.push(`${skipped} skipped`);
          if (failed > 0) parts.push(`${failed} failed`);
          showToast(parts.join(' · '), failed > 0 ? 'warning' : 'success');
          schedulePostActionRamRefresh();
        }
        break;
      }

      case 'stash-live-tab': {
        const tid = Number(el.dataset.tabId);
        const closeAfter = el.dataset.closeAfter !== 'false';
        const stashRes = await tiny.api.call('stashLiveTab', { tabId: tid, closeAfter });
        state.selectedLiveTabIds.delete(tid);
        const closeSuffix = formatTabCloseOutcome({
          closeRequested: closeAfter,
          requestedCount: 1,
          closeResult: stashRes?.closeResult,
        });
        if (stashRes?.deduplicated) {
          showToast(`Already in Tab Inbox — updated ${closeSuffix}`.trim());
        } else {
          showToast(`Stashed to Tab Inbox ${closeSuffix}`.trim());
        }
        renderSubToolbar();
        schedulePostActionRamRefresh();
        break;
      }

      case 'open-pick-inbox-folder':
        openPickInboxFolderModal({
          tabId: Number(el.dataset.tabId),
          title: el.dataset.tabTitle || 'Chrome Tab',
        });
        break;

      case 'open-move-inbox-folder': {
        const item = state.inboxItems.find((i) => i.id === el.dataset.id);
        if (item) {
          openPickInboxFolderModal({
            itemId: item.id,
            title: item.title,
            currentFolderId: item.folder_id || '__unsorted__',
          });
        }
        break;
      }

      case 'apply-live-suggestion': {
        const tabId = Number(el.dataset.tabId);
        const folderId = el.dataset.folderId || null;
        const fName = folderId ? buildFolderBreadcrumb(folderId, state.inboxFolders).path : 'Inbox';
        const stashRes = await tiny.api.call('stashLiveTab', { tabId, folderId, closeAfter: true });
        if (folderId) expandInboxFolderWithAncestors(folderId);
        const closeSuffix = formatTabCloseOutcome({
          closeRequested: true,
          requestedCount: 1,
          closeResult: stashRes?.closeResult,
        });
        showToast(`Stashed ${closeSuffix} → 📁 ${fName}`.trim());
        await refreshBootstrap();
        break;
      }

      case 'apply-inbox-folder-suggestion': {
        const id = el.dataset.id;
        const folderId = el.dataset.folderId || null;
        if (!id || !folderId) break;
        const fName = buildFolderBreadcrumb(folderId, state.inboxFolders).path;
        await tiny.api.call('updateItem', { id, patch: { folderId } });
        expandInboxFolderWithAncestors(folderId);
        await refreshBootstrap();
        showToast(`Moved to 📁 ${fName}`, 'success', {
          onUndo: async () => {
            await tiny.api.call('updateItem', { id, patch: { folderId: null } });
            await refreshBootstrap();
            showToast('Moved back to Unsorted');
          },
        });
        break;
      }

      case 'apply-bookmark-folder-suggestion': {
        const id = el.dataset.id;
        const folderId = el.dataset.folderId || null;
        if (!id || !folderId) break;
        const prevItem = state.bookmarkItems.find((b) => b.id === id);
        const prevFolderId = prevItem?.folder_id || null;
        const fName = state.bookmarkFolders.find((f) => f.id === folderId)?.name || 'folder';
        await tiny.api.call('moveBookmark', { id, folderId });
        state.expandedBookmarkFolders.add(folderId);
        persistExpandedFolders('bookmark');
        await refreshBootstrap();
        showToast(`Moved bookmark → 📁 ${fName}`, 'success', {
          onUndo: async () => {
            if (prevFolderId) {
              await tiny.api.call('moveBookmark', { id, folderId: prevFolderId });
              await refreshBootstrap();
              showToast('Bookmark moved back');
            }
          },
        });
        break;
      }

      case 'apply-tag-suggestion': {
        const id = el.dataset.id;
        const tag = el.dataset.tag;
        if (!id || !tag) break;
        const item = state.inboxItems.find((i) => i.id === id) || state.bookmarkItems.find((i) => i.id === id);
        if (!item) break;
        const nextTags = [...new Set([...(item.tags || []).map((t) => t.name), tag])];
        await tiny.api.call('updateItem', { id, patch: { tags: nextTags } });
        showToast(`Added tag #${tag}`);
        await refreshBootstrap();
        break;
      }

      case 'dismiss-suggestion':
        if (el.dataset.key) semanticEngine.dismissSuggestion(el.dataset.key);
        break;

      case 'smart-sort-to-inbox': {
        const tabId = el.dataset.tabId ? Number(el.dataset.tabId) : null;
        const itemId = el.dataset.id || null;
        await openSmartSortModal({ tabId, itemId });
        break;
      }

      case 'dedupe-live-tabs': {
        const preview = await tiny.api.call('previewDedupeLiveTabs');
        if (!preview || preview.count === 0) {
          showToast('No duplicate unpinned/inactive tabs to close', 'warning');
          break;
        }
        const ok = await uiConfirm({
          title: `Close ${preview.count} Exact Duplicate Tab(s)?`,
          detail: `Pinned and active tabs are protected. Each tab's current URL will be re-verified in Chrome before closing (unsaved form inputs are not preserved).`,
          okLabel: `Close ${preview.count} Duplicate(s)`,
          variant: 'warning',
        });
        if (!ok) break;
        const res = await tiny.api.call('dedupeLiveTabs', {
          confirmedCandidates: preview.candidates || [],
          connectionEpoch: preview.connectionEpoch,
        });
        const skipped = (res.skippedTabs || []).length;
        const failed = (res.failedTabIds || []).length;
        const parts = [`Closed ${res.closedCount} duplicate tab(s)`];
        if (skipped > 0) parts.push(`${skipped} skipped`);
        if (failed > 0) parts.push(`${failed} failed`);
        showToast(parts.join(' · '), failed > 0 ? 'warning' : 'success');
        schedulePostActionRamRefresh();
        break;
      }

      case 'sweep-stale-now':
        await triggerStaleSweepWithConfirm();
        break;

      case 'save-window-session': {
        const closeAfter = el.dataset.close === 'true';
        const name = await uiPrompt({
          title: closeAfter ? 'Sweep Window to Session' : 'Save Window Session',
          label: 'Session name',
          defaultValue: `Window ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
          okLabel: closeAfter ? 'Sweep & Save' : 'Save Session',
        });
        if (!name || !name.trim()) return;
        const saveRes = await tiny.api.call('saveLiveWindowSession', {
          windowId: Number(el.dataset.windowId),
          name: name.trim(),
          closeAfter,
        });
        if (!closeAfter) {
          showToast('Window saved to Sessions');
        } else {
          const nonPinnedCount = (saveRes?.tabs || []).filter((t) => !t.pinned).length;
          const closeSuffix = formatTabCloseOutcome({
            closeRequested: true,
            requestedCount: nonPinnedCount,
            closeResult: saveRes?.closeResult,
          });
          showToast(`Window saved to Sessions ${closeSuffix}`.trim());
        }
        break;
      }

      case 'save-all-session': {
        const name = await uiPrompt({
          title: 'Save All Chrome Windows',
          label: 'Session name',
          defaultValue: `All Windows ${new Date().toLocaleDateString()}`,
          okLabel: 'Save Session',
        });
        if (!name || !name.trim()) return;
        await tiny.api.call('saveLiveWindowSession', { windowId: null, name: name.trim(), closeAfter: false });
        showToast('Saved all open windows as Session');
        break;
      }

      case 'select-inbox-tree-folder':
        state.inboxFolderId = el.dataset.folderId || '__unsorted__';
        renderAll();
        break;

      case 'toggle-inbox-folder': {
        const fid = el.dataset.folderId || '__unsorted__';
        if (state.expandedInboxFolders.has(fid)) {
          state.expandedInboxFolders.delete(fid);
        } else {
          state.expandedInboxFolders.add(fid);
        }
        state.inboxFolderId = fid;
        persistExpandedFolders('inbox');
        renderAll();
        break;
      }

      case 'toggle-expand-all-inbox': {
        const allIds = ['__unsorted__', ...state.inboxFolders.map((f) => f.id)];
        const allExpanded = allIds.every((id) => state.expandedInboxFolders.has(id));
        state.expandedInboxFolders.clear();
        if (!allExpanded) {
          for (const id of allIds) state.expandedInboxFolders.add(id);
        }
        persistExpandedFolders('inbox');
        renderAll();
        break;
      }

      case 'add-inbox-link-in-folder': {
        const fid = el.dataset.folderId || '__unsorted__';
        state.expandedInboxFolders.add(fid);
        state.inboxFolderId = fid;
        persistExpandedFolders('inbox');
        openItemModal(null, { space: 'inbox', folderId: fid === '__unsorted__' ? null : fid });
        break;
      }

      case 'filter-tag':
        state.activeTag = el.dataset.tag || null;
        renderAll();
        break;

      case 'clear-tag':
        state.activeTag = null;
        renderAll();
        break;

      case 'new-folder': {
        const space = el.dataset.space || 'inbox';
        const rawParent = el.dataset.parentId || null;
        const parentId = rawParent === '__unsorted__' ? null : rawParent;
        const name = await uiPrompt({
          title: space === 'bookmark' ? 'New Bookmark Folder' : 'New Inbox Folder',
          label: 'Folder name',
          placeholder: space === 'bookmark' ? 'e.g. Dev Tools' : 'e.g. Research',
          okLabel: 'Create',
        });
        if (!name || !name.trim()) return;
        const created = await tiny.api.call('createFolder', { space, name: name.trim(), parentId });
        if (space === 'bookmark') {
          if (parentId) state.expandedBookmarkFolders.add(parentId);
          if (created?.id) {
            state.expandedBookmarkFolders.add(created.id);
            state.bookmarkFolderId = created.id;
          }
          persistExpandedFolders('bookmark');
        } else {
          if (parentId) state.expandedInboxFolders.add(parentId);
          if (created?.id) {
            state.expandedInboxFolders.add(created.id);
            state.inboxFolderId = created.id;
          }
          persistExpandedFolders('inbox');
        }
        showToast(space === 'bookmark' ? 'Category created & synced to Chrome' : 'Inbox folder created');
        await refreshBootstrap();
        break;
      }

      case 'toggle-tree-folder': {
        const fid = el.dataset.folderId;
        if (!fid) break;
        if (state.expandedBookmarkFolders.has(fid)) {
          state.expandedBookmarkFolders.delete(fid);
        } else {
          state.expandedBookmarkFolders.add(fid);
        }
        state.bookmarkFolderId = fid;
        persistExpandedFolders('bookmark');
        renderAll();
        break;
      }

      case 'select-tree-folder': {
        const fid = el.dataset.folderId;
        if (!fid) break;
        state.bookmarkFolderId = fid;
        renderAll();
        break;
      }

      case 'toggle-expand-all-bookmarks': {
        const allExpanded =
          state.bookmarkFolders.length > 0 &&
          state.bookmarkFolders.every((f) => state.expandedBookmarkFolders.has(f.id));
        state.expandedBookmarkFolders.clear();
        if (!allExpanded) {
          for (const f of state.bookmarkFolders) state.expandedBookmarkFolders.add(f.id);
        }
        persistExpandedFolders('bookmark');
        renderAll();
        break;
      }

      case 'add-bookmark-in-folder': {
        const fid = el.dataset.folderId || state.bookmarkFolderId || null;
        if (fid) {
          state.expandedBookmarkFolders.add(fid);
          state.bookmarkFolderId = fid;
          persistExpandedFolders('bookmark');
        }
        openItemModal(null, { space: 'bookmark', folderId: fid });
        break;
      }

      case 'rename-folder': {
        const fid = el.dataset.folderId;
        const folder = state.bookmarkFolders.find((f) => f.id === fid) || state.inboxFolders.find((f) => f.id === fid);
        if (!folder) break;
        const name = await uiPrompt({
          title: 'Rename Folder',
          label: 'New folder name',
          defaultValue: folder.name,
          okLabel: 'Rename',
        });
        if (!name || !name.trim() || name.trim() === folder.name) return;
        await tiny.api.call('renameFolder', { id: fid, name: name.trim() });
        showToast(folder.space === 'bookmark' ? 'Folder renamed & synced to Chrome' : 'Folder renamed');
        await refreshBootstrap();
        break;
      }

      case 'delete-folder': {
        const fid = el.dataset.folderId;
        if (fid === '__unsorted__') break;
        const folder = state.bookmarkFolders.find((f) => f.id === fid) || state.inboxFolders.find((f) => f.id === fid);
        if (!folder) break;
        const ok = await uiConfirm({
          title: `Delete "${folder.name}"?`,
          detail:
            folder.space === 'bookmark'
              ? 'This deletes the folder and all bookmarks inside it from Chrome-Band AND Google Chrome.'
              : 'Links inside will move safely into the Unsorted folder.',
          okLabel: 'Delete Folder',
          variant: 'error',
        });
        if (!ok) return;
        await tiny.api.call('deleteFolder', { id: fid });
        if (state.bookmarkFolderId === fid) state.bookmarkFolderId = null;
        if (state.inboxFolderId === fid) state.inboxFolderId = '__unsorted__';
        if (state.expandedBookmarkFolders.delete(fid)) persistExpandedFolders('bookmark');
        if (state.expandedInboxFolders.delete(fid)) persistExpandedFolders('inbox');
        showToast(folder.space === 'bookmark' ? 'Folder deleted & synced to Chrome' : 'Folder deleted (links moved to Unsorted)');
        await refreshBootstrap();
        break;
      }

      case 'sync-bookmarks':
        await tiny.api.call('syncBookmarksNow');
        showToast('Synced Chrome Bookmarks');
        await refreshBootstrap();
        break;

      case 'open-url':
        await tiny.api.call('openUrlInChrome', { url: el.dataset.url });
        break;

      case 'open-move-bookmark': {
        const item = state.inboxItems.find((i) => i.id === el.dataset.id);
        if (item) openMoveBookmarkModal(item);
        break;
      }

      case 'edit-item': {
        const item =
          state.inboxItems.find((i) => i.id === el.dataset.id) ||
          state.bookmarkItems.find((i) => i.id === el.dataset.id);
        if (item) openItemModal(item);
        break;
      }

      case 'delete-item': {
        const item =
          state.inboxItems.find((i) => i.id === el.dataset.id) ||
          state.bookmarkItems.find((i) => i.id === el.dataset.id);
        if (!item) return;
        const ok = await uiConfirm({
          title: `Delete "${item.title}"?`,
          detail: item.space === 'bookmark' ? 'This will also remove it from Google Chrome Bookmarks.' : 'Removes this link from Tab Inbox.',
          okLabel: 'Delete',
          variant: 'error',
        });
        if (!ok) return;
        await tiny.api.call('deleteItem', { id: item.id });
        showToast('Deleted');
        await refreshBootstrap();
        break;
      }

      case 'load-session-tabs': {
        const sid = el.dataset.id;
        if (!sid) break;
        const existing = state.sessions.find((s) => s.id === sid);
        if (existing && Array.isArray(existing.tabs)) break;
        const full = await tiny.api.call('getSessionDetails', { id: sid });
        if (full) {
          state.sessions = state.sessions.map((s) => (s.id === sid ? full : s));
          renderContent();
        }
        break;
      }

      case 'restore-session': {
        const sid = el.dataset.id;
        if (!state.pendingRestoreOps) state.pendingRestoreOps = new Map();
        let operationId = state.pendingRestoreOps.get(sid);
        if (!operationId) {
          operationId = `rst_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
          state.pendingRestoreOps.set(sid, operationId);
        }
        let res = await tiny.api.call('restoreSession', { id: sid, openInNewWindow: true, operationId });
        if (res?.operationId) {
          operationId = res.operationId;
          state.pendingRestoreOps.set(sid, operationId);
        }
        if (res?.requiresConfirmation) {
          const ok = await uiConfirm({
            title: 'Chrome Extension Disconnected',
            detail: `Open the first ${Math.min(res.totalTabs, res.externalLimit || 10)} of ${res.totalTabs} HTTP(S) tabs via your OS default browser? Click Cancel to wait for Chrome.`,
            okLabel: 'Open Externally',
            variant: 'warning',
          });
          if (!ok) break;
          res = await tiny.api.call('restoreSession', {
            id: sid,
            openInNewWindow: true,
            allowPartialExternal: true,
            operationId,
          });
        }
        const opened = res?.opened ?? 0;
        const requested = res?.requested ?? opened;
        const skipped = res?.skipped ?? 0;
        const failed = res?.failed ?? 0;
        if (failed === 0 && opened + skipped >= requested) {
          state.pendingRestoreOps.delete(sid);
        }
        const targetLabel = res?.restoredExternally ? 'externally' : 'in Chrome';
        const suffix = [
          skipped > 0 ? `${skipped} skipped` : '',
          failed > 0 ? `${failed} failed` : '',
        ].filter(Boolean).join(', ');
        showToast(
          `Restored ${opened}/${requested} tab(s) ${targetLabel}${suffix ? ` (${suffix})` : ''}`,
          failed > 0 || skipped > 0 ? 'warning' : 'success'
        );
        break;
      }

      case 'rename-session': {
        const ses = state.sessions.find((s) => s.id === el.dataset.id);
        const name = await uiPrompt({
          title: ses?.isAutoRecovery ? 'Keep Auto-Snapshot as Saved' : 'Rename Session',
          label: 'Session name',
          defaultValue: ses?.name || 'Saved Session',
          okLabel: 'Save',
        });
        if (!name || !name.trim()) return;
        await tiny.api.call('renameSession', { id: el.dataset.id, name: name.trim() });
        showToast('Session saved');
        await refreshBootstrap();
        break;
      }

      case 'delete-session': {
        const ok = await uiConfirm({
          title: 'Delete this session?',
          detail: 'This permanently removes the saved session snapshot from Chrome-Band.',
          okLabel: 'Delete Session',
          variant: 'error',
        });
        if (!ok) return;
        await tiny.api.call('deleteSession', { id: el.dataset.id });
        showToast('Session deleted');
        await refreshBootstrap();
        break;
      }

      // ── Scanner Actions ────────────────────────────────────────────────────

      case 'scanner-filter':
        state.scannerFilter = el.dataset.filter || 'all';
        renderAll();
        break;

      case 'open-watch-config':
        if (el.dataset.id) await openWatchModal(el.dataset.id);
        break;

      case 'open-snooze-modal':
        if (el.dataset.id) openSnoozeModal(el.dataset.id);
        break;

      case 'open-diff':
        if (el.dataset.id) await openDiffModal(el.dataset.id);
        break;

      case 'open-reader':
        if (el.dataset.id) await openReaderModal(el.dataset.id, 'reader');
        break;

      case 'summarize-item':
        if (el.dataset.id) await openReaderModal(el.dataset.id, 'reader', { autoSummarize: true });
        break;

      case 'open-live-preview':
        if (el.dataset.url) {
          await tiny.api.call('openLivePreview', {
            url: el.dataset.url,
            title: el.dataset.title || '',
          });
        }
        break;

      case 'scan-single-now': {
        showToast('Scanning URL…', 'warning');
        const res = await tiny.api.call('scanItemNow', { itemId: el.dataset.id });
        if (res?.error) showToast(`Scan error: ${res.error}`, 'error');
        else if (res?.changed) showToast('Update detected!');
        else if (res?.baseline) showToast('Baseline snapshot captured');
        else showToast('No changes detected');
        await refreshBootstrap();
        break;
      }

      case 'scan-all-now': {
        showToast('Scanning watched URLs…', 'warning');
        const res = await tiny.api.call('scanAllNow');
        showToast(`Scanned ${res.scanned} URL(s) · ${res.updated} updated`);
        await refreshBootstrap();
        break;
      }

      case 'run-health-audit': {
        showToast('Running Link-Health check…', 'warning');
        const res = await tiny.api.call('runHealthAuditNow', { limit: 15 });
        showToast(`Checked ${res.checked} links · ${res.broken} broken`);
        await refreshBootstrap();
        break;
      }

      case 'mark-watch-seen':
        await tiny.api.call('markWatchSeen', { itemId: el.dataset.id });
        await refreshBootstrap();
        break;

      case 'remove-watch':
        await tiny.api.call('removeWatchConfig', { itemId: el.dataset.id });
        showToast('Removed from Scanner');
        await refreshBootstrap();
        break;

      case 'toggle-scanner-mute': {
        const nextMuted = !state.settings.scannerMuted;
        state.settings.scannerMuted = nextMuted;
        await tiny.api.call('setScannerMuted', { muted: nextMuted });
        showToast(nextMuted ? 'Scanner alerts muted' : 'Scanner alerts unmuted');
        renderSubToolbar();
        break;
      }
    }
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
}

$('subToolbar').addEventListener('click', handleActionClick);
$('contentArea').addEventListener('click', handleActionClick);

// ── Right-Click Context Menu for Bookmark Tree ───────────────────────────────

function hideTreeContextMenu() {
  const menu = $('treeContextMenu');
  if (menu) {
    menu.classList.add('hidden');
    menu.innerHTML = '';
  }
}

function showTreeContextMenu(x, y, itemsHtml) {
  const menu = $('treeContextMenu');
  if (!menu) return;
  menu.innerHTML = itemsHtml;
  menu.classList.remove('hidden');

  // Clamp inside viewport so menu never clips on narrow 340x480 windows
  const rect = menu.getBoundingClientRect();
  const maxX = Math.max(4, window.innerWidth - rect.width - 6);
  const maxY = Math.max(4, window.innerHeight - rect.height - 6);
  menu.style.left = `${Math.min(x, maxX)}px`;
  menu.style.top = `${Math.min(y, maxY)}px`;
}

$('contentArea').addEventListener('contextmenu', (ev) => {
  if (state.view !== 'bookmarks' && state.view !== 'inbox' && state.view !== 'live') return;
  const ctxEl = ev.target.closest('[data-ctx-type]');
  ev.preventDefault();

  // ── Live Tabs Context Menu (Single or Multi-Selected Links) ───────────────
  if (state.view === 'live') {
    if (ctxEl?.dataset.ctxType === 'live-tab') {
      const tabId = Number(ctxEl.dataset.tabId);
      if (!state.selectedLiveTabIds.has(tabId)) {
        if (ev.ctrlKey || ev.metaKey || ev.shiftKey) {
          applyLiveSelectionToggle(tabId, { shiftKey: !!ev.shiftKey, forceSelect: true });
        } else if (state.selectedLiveTabIds.size > 0) {
          state.selectedLiveTabIds.clear();
          state.selectedLiveTabIds.add(tabId);
          state.lastSelectedLiveTabId = tabId;
          renderSubToolbar();
          renderContent();
        }
      }
    }

    const selCount = state.selectedLiveTabIds.size;
    if (selCount > 1 || (selCount === 1 && ctxEl?.dataset.ctxType !== 'live-tab')) {
      const rows = [
        `<li><button data-action="stash-selected-live-tabs" data-close-after="true" class="font-semibold text-primary" title="Save all ${selCount} selected links to Tab Inbox and close them in Chrome">📥 Stash (${selCount})</button></li>`,
        `<li><button data-action="stash-selected-live-tabs" data-close-after="false" title="Save all ${selCount} selected links to Tab Inbox while keeping them open in Chrome">📥 Stash &amp; Keep Open (${selCount})</button></li>`,
        `<li><button data-action="open-pick-inbox-folder-batch" title="Choose an Inbox folder and stash all ${selCount} selected links into it">📁 Stash (${selCount}) to Folder…</button></li>`,
        `<li class="my-1.5 border-t border-base-300 pointer-events-none"></li>`,
        `<li><button data-action="discard-selected-live-tabs" title="Freeze inactive/unpinned selected tabs in Chrome to free RAM">Zzz Freeze Selected (${selCount})</button></li>`,
        `<li><button data-action="close-selected-live-tabs" class="text-error" title="Close all ${selCount} selected tabs in Chrome without stashing">✕ Close Selected (${selCount})…</button></li>`,
        `<li class="my-1.5 border-t border-base-300 pointer-events-none"></li>`,
        `<li><button data-action="clear-live-selection" title="Deselect all selected links">Clear Selection</button></li>`,
      ];
      showTreeContextMenu(ev.clientX, ev.clientY, rows.join(''));
      return;
    }

    if (ctxEl?.dataset.ctxType !== 'live-tab') return;
    const tabId = Number(ctxEl.dataset.tabId);
    const windowId = Number(ctxEl.dataset.windowId);
    const tabTitle = ctxEl.dataset.tabTitle || 'Chrome Tab';
    const isDiscarded = ctxEl.dataset.discarded === 'true';
    const isActive = ctxEl.dataset.active === 'true';
    const rows = [
      `<li><button data-action="stash-live-tab" data-tab-id="${tabId}" data-close-after="true" class="font-semibold text-primary" title="Save this link to Tab Inbox (Unsorted) and close the tab in Chrome">📥 Stash</button></li>`,
      `<li><button data-action="stash-live-tab" data-tab-id="${tabId}" data-close-after="false" title="Save this link to Tab Inbox while keeping the tab open in Chrome">📥 Stash &amp; Keep Open</button></li>`,
      `<li><button data-action="open-pick-inbox-folder" data-tab-id="${tabId}" data-tab-title="${esc(tabTitle)}" title="Browse Inbox folders and stash this tab into a chosen folder">📁 Add to Inbox Folder…</button></li>`,
      `<li><button data-action="smart-sort-to-inbox" data-tab-id="${tabId}" title="Automatically sort into a semantically related Inbox folder, or create a new folder with a short suggested name">🧠 Smart Sort to Inbox…</button></li>`,
      `<li class="my-1.5 border-t border-base-300 pointer-events-none"></li>`,
      `<li><button data-action="focus-live-tab" data-tab-id="${tabId}" data-window-id="${windowId}" title="Bring this tab to the front in Chrome">Switch to Tab</button></li>`,
      !isDiscarded && !isActive
        ? `<li><button data-action="discard-live-tab" data-tab-id="${tabId}" title="Freeze tab in place to free RAM">Zzz Freeze Tab</button></li>`
        : '',
      `<li><button data-action="close-live-tab" data-tab-id="${tabId}" class="text-error" title="Close this tab in Chrome">Close Tab</button></li>`,
    ].filter(Boolean);
    showTreeContextMenu(ev.clientX, ev.clientY, rows.join(''));
    return;
  }

  // ── Inbox Tree Context Menu ────────────────────────────────────────────────
  if (state.view === 'inbox') {
    if (ctxEl?.dataset.ctxType === 'inbox-folder') {
      const fid = ctxEl.dataset.ctxId;
      const isUnsorted = ctxEl.dataset.isUnsorted === 'true';
      state.inboxFolderId = fid;
      const rows = [
        `<li><button data-action="add-inbox-link-in-folder" data-folder-id="${esc(fid)}" title="Add a new link into this Inbox folder">New Link…</button></li>`,
        `<li><button data-action="new-folder" data-space="inbox" data-parent-id="${esc(isUnsorted ? '' : fid)}" title="${isUnsorted ? 'Create a new top-level Inbox folder' : 'Create a new subfolder inside this folder'}">${isUnsorted ? 'New Folder…' : 'New Subfolder…'}</button></li>`,
      ];
      if (!isUnsorted) {
        rows.push(`<li class="my-1.5 border-t border-base-300 pointer-events-none"></li>`);
        rows.push(`<li><button data-action="rename-folder" data-folder-id="${esc(fid)}" title="Rename this Inbox folder">Rename Folder…</button></li>`);
        rows.push(`<li><button data-action="delete-folder" data-folder-id="${esc(fid)}" class="text-error" title="Delete folder (links inside move safely to Unsorted)">Delete Folder…</button></li>`);
      }
      showTreeContextMenu(ev.clientX, ev.clientY, rows.join(''));
      return;
    }

    if (ctxEl?.dataset.ctxType === 'inbox-item') {
      const id = ctxEl.dataset.ctxId;
      const item = state.inboxItems.find((i) => i.id === id);
      if (!item) return;
      const parentFid = item.folder_id || '__unsorted__';
      const isWatched = state.scannerEntries.some((s) => s.id === item.id && s.enabled);
      const isSnoozed = !!item.snooze_until || item.watch_status === 'snoozed';
      const rows = [
        `<li><button data-action="open-move-inbox-folder" data-id="${esc(item.id)}" title="Choose an Inbox folder or subfolder to move this link into">📁 Move to…</button></li>`,
        !item.folder_id
          ? `<li><button data-action="smart-sort-to-inbox" data-id="${esc(item.id)}" title="Sort into a semantically related Inbox folder, or create a new folder with a short suggested name">🧠 Smart Sort to Folder…</button></li>`
          : '',
        `<li><button data-action="open-url" data-url="${esc(item.url)}" title="Open this link in Chrome">Open in Chrome</button></li>`,
        `<li><button data-action="open-live-preview" data-url="${esc(item.url)}" data-title="${esc(item.title)}" title="Open in a lightweight child WebView2 preview window (bypasses iframe blocks &amp; frees RAM on close)">🌐 Live Preview</button></li>`,
        `<li><button data-action="open-reader" data-id="${esc(item.id)}" title="Open cached offline Reader &amp; Snapshot Diff History">📖 Offline Reader / Diff…</button></li>`,
        `<li><button data-action="summarize-item" data-id="${esc(item.id)}" title="Generate a local 1–10 sentence summary via Chrome Built-in Gemini Nano">✨ ${item.summary ? 'Re-summarize (AI)…' : 'Summarize (AI)…'}</button></li>`,
        `<li class="my-1.5 border-t border-base-300 pointer-events-none"></li>`,
        `<li><button data-action="open-watch-config" data-id="${esc(item.id)}" title="Watch this URL for updates in the Scanner tab">📡 ${isWatched ? 'Configure Scanner…' : 'Add to Scanner…'}</button></li>`,
        `<li><button data-action="open-snooze-modal" data-id="${esc(item.id)}" title="Set or edit a Resurface Later reminder timer">⏰ ${isSnoozed ? 'Edit Snooze…' : 'Snooze…'}</button></li>`,
        `<li><button data-action="open-move-bookmark" data-id="${esc(item.id)}" title="Promote this link into Chrome Bookmarks">★ Move to Bookmarks…</button></li>`,
        `<li><button data-action="edit-item" data-id="${esc(item.id)}" title="Edit title, URL, folder, note, highlight, or tags">Edit Link…</button></li>`,
        `<li><button data-action="add-inbox-link-in-folder" data-folder-id="${esc(parentFid)}" title="Add a new link in this folder">New Link Here…</button></li>`,
        `<li class="my-1.5 border-t border-base-300 pointer-events-none"></li>`,
        `<li><button data-action="delete-item" data-id="${esc(item.id)}" class="text-error" title="Delete this link from Tab Inbox (asks confirmation)">Delete Link…</button></li>`,
      ].filter(Boolean);
      showTreeContextMenu(ev.clientX, ev.clientY, rows.join(''));
      return;
    }

    showTreeContextMenu(
      ev.clientX,
      ev.clientY,
      [
        `<li><button data-action="add-inbox-link-in-folder" data-folder-id="__unsorted__" title="Add a new link into Unsorted">New Link in Unsorted…</button></li>`,
        `<li><button data-action="new-folder" data-space="inbox" data-parent-id="" title="Create a new Inbox folder">New Folder…</button></li>`,
      ].join('')
    );
    return;
  }

  // ── Bookmark Tree Context Menu ─────────────────────────────────────────────
  if (ctxEl?.dataset.ctxType === 'folder') {
    const fid = ctxEl.dataset.ctxId;
    const isRoot = ctxEl.dataset.isRoot === 'true';
    state.bookmarkFolderId = fid;
    const rows = [
      `<li><button data-action="add-bookmark-in-folder" data-folder-id="${esc(fid)}" title="Create a new bookmark inside this folder">New Link…</button></li>`,
      `<li><button data-action="new-folder" data-space="bookmark" data-parent-id="${esc(fid)}" title="Create a new subfolder inside this folder">New Subfolder…</button></li>`,
    ];
    if (!isRoot) {
      rows.push(`<li class="my-1.5 border-t border-base-300 pointer-events-none"></li>`);
      rows.push(`<li><button data-action="rename-folder" data-folder-id="${esc(fid)}" title="Rename this folder in Chrome-Band and Chrome">Rename Folder…</button></li>`);
      rows.push(`<li><button data-action="delete-folder" data-folder-id="${esc(fid)}" class="text-error" title="Delete this folder and its contents (asks confirmation)">Delete Folder…</button></li>`);
    }
    showTreeContextMenu(ev.clientX, ev.clientY, rows.join(''));
    return;
  }

  if (ctxEl?.dataset.ctxType === 'bookmark') {
    const id = ctxEl.dataset.ctxId;
    const item = state.bookmarkItems.find((i) => i.id === id);
    if (!item) return;
    const parentFid = item.folder_id || state.bookmarkFolderId || '';
    const isWatched = state.scannerEntries.some((s) => s.id === item.id && s.enabled);
    const isSnoozed = !!item.snooze_until || item.watch_status === 'snoozed';
    const rows = [
      `<li><button data-action="open-url" data-url="${esc(item.url)}" title="Open this bookmark in Chrome">Open in Chrome</button></li>`,
      `<li><button data-action="open-live-preview" data-url="${esc(item.url)}" data-title="${esc(item.title)}" title="Open in a lightweight child WebView2 preview window (bypasses iframe blocks &amp; frees RAM on close)">🌐 Live Preview</button></li>`,
      `<li><button data-action="open-reader" data-id="${esc(item.id)}" title="Open cached offline Reader &amp; Snapshot Diff History">📖 Offline Reader / Diff…</button></li>`,
        `<li><button data-action="summarize-item" data-id="${esc(item.id)}" title="Generate a local 1–10 sentence summary via Chrome Built-in Gemini Nano">✨ ${item.summary ? 'Re-summarize (AI)…' : 'Summarize (AI)…'}</button></li>`,
      `<li class="my-1.5 border-t border-base-300 pointer-events-none"></li>`,
      `<li><button data-action="open-watch-config" data-id="${esc(item.id)}" title="Watch this bookmark for updates in the Scanner tab">📡 ${isWatched ? 'Configure Scanner…' : 'Add to Scanner…'}</button></li>`,
      `<li><button data-action="open-snooze-modal" data-id="${esc(item.id)}" title="Set or edit a Resurface Later reminder timer">⏰ ${isSnoozed ? 'Edit Snooze…' : 'Snooze…'}</button></li>`,
      `<li><button data-action="edit-item" data-id="${esc(item.id)}" title="Edit bookmark title, URL, folder, note, or tags">Edit Link…</button></li>`,
      `<li><button data-action="add-bookmark-in-folder" data-folder-id="${esc(parentFid)}" title="Create a new bookmark in this same folder">New Link Here…</button></li>`,
      `<li class="my-1.5 border-t border-base-300 pointer-events-none"></li>`,
      `<li><button data-action="delete-item" data-id="${esc(item.id)}" class="text-error" title="Delete this bookmark from Chrome-Band and Chrome (asks confirmation)">Delete Link…</button></li>`,
    ];
    showTreeContextMenu(ev.clientX, ev.clientY, rows.join(''));
    return;
  }

  // Right-click on empty area inside Bookmarks tree
  const defaultFid = state.bookmarkFolderId || '';
  showTreeContextMenu(
    ev.clientX,
    ev.clientY,
    [
      `<li><button data-action="add-bookmark-in-folder" data-folder-id="${esc(defaultFid)}" title="Create a new bookmark">New Link…</button></li>`,
      `<li><button data-action="new-folder" data-space="bookmark" data-parent-id="${esc(defaultFid)}" title="Create a new bookmark folder">New Folder…</button></li>`,
    ].join('')
  );
});

$('treeContextMenu').addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-action]');
  hideTreeContextMenu();
  if (btn) handleActionClick(ev);
});

document.addEventListener('click', (ev) => {
  if (!ev.target.closest('#treeContextMenu')) hideTreeContextMenu();
});

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') hideTreeContextMenu();
});

$('contentArea').addEventListener('scroll', hideTreeContextMenu);

// ── Pointer-Based Drag-and-Drop in Bookmark Tree (100% WebView2 reliable) ────
// Supports moving bookmarks into any folder, reordering bookmarks before/after
// sibling bookmarks, and moving folders into other folders (synced live to Chrome).

let ptrDrag = null;
let suppressNextClick = false;
let dragGhostEl = null;

function clearDropHighlights() {
  for (const el of $('contentArea').querySelectorAll('.ring-2, .border-t-primary, .border-b-primary')) {
    el.classList.remove('ring-2', 'ring-primary', 'border-t-primary', 'border-b-primary');
  }
}

function endPointerDrag(cancel = false) {
  if (!ptrDrag) return;
  const d = ptrDrag;
  ptrDrag = null;
  if (d.sourceEl) d.sourceEl.classList.remove('opacity-45');
  clearDropHighlights();
  if (dragGhostEl) {
    dragGhostEl.remove();
    dragGhostEl = null;
  }
  document.body.style.cursor = '';
  if (cancel) d.dropTarget = null;
  return d;
}

$('contentArea').addEventListener('pointerdown', (ev) => {
  if ((state.view !== 'bookmarks' && state.view !== 'inbox') || ev.button !== 0) return;
  if (ev.target.closest('button')) return; // Don't hijack expand chevrons or tag chips
  const row = ev.target.closest('[data-drag-type]');
  if (!row) return;
  ptrDrag = {
    type: row.dataset.dragType,
    id: row.dataset.dragId,
    label: row.dataset.dragLabel || 'Item',
    sourceEl: row,
    startX: ev.clientX,
    startY: ev.clientY,
    active: false,
    dropTarget: null,
  };
});

window.addEventListener('pointermove', (ev) => {
  if (!ptrDrag) return;
  const dx = ev.clientX - ptrDrag.startX;
  const dy = ev.clientY - ptrDrag.startY;

  if (!ptrDrag.active) {
    if (Math.hypot(dx, dy) < 6) return;
    ptrDrag.active = true;
    suppressNextClick = true;
    hideTreeContextMenu();
    ptrDrag.sourceEl.classList.add('opacity-45');
    document.body.style.cursor = 'grabbing';

    dragGhostEl = document.createElement('div');
    dragGhostEl.className = 'fixed z-50 pointer-events-none px-2.5 py-1 rounded-md bg-primary text-primary-content text-xs font-medium shadow-lg max-w-[240px] truncate';
    const isFolderDrag = ptrDrag.type === 'folder' || ptrDrag.type === 'inbox-folder';
    dragGhostEl.textContent = `${isFolderDrag ? '📁' : '🔗'} ${ptrDrag.label}`;
    document.body.appendChild(dragGhostEl);
  }

  if (dragGhostEl) {
    dragGhostEl.style.left = `${ev.clientX + 12}px`;
    dragGhostEl.style.top = `${ev.clientY + 12}px`;
  }

  // Auto-scroll tree when dragging near top or bottom edge of contentArea
  const areaRect = $('contentArea').getBoundingClientRect();
  if (ev.clientY < areaRect.top + 28) $('contentArea').scrollTop -= 8;
  else if (ev.clientY > areaRect.bottom - 28) $('contentArea').scrollTop += 8;

  clearDropHighlights();
  ptrDrag.dropTarget = null;

  const under = document.elementFromPoint(ev.clientX, ev.clientY);
  if (!under) return;

  // 1. Dropping onto any folder (or inbox row carrying data-drop-folder-id)
  const folderRow = under.closest('[data-drop-folder-id]');
  if (folderRow && folderRow.dataset.dropFolderId) {
    const destFolderId = folderRow.dataset.dropFolderId;
    if ((ptrDrag.type === 'folder' || ptrDrag.type === 'inbox-folder') && destFolderId === ptrDrag.id) return;
    folderRow.classList.add('ring-2', 'ring-primary');
    ptrDrag.dropTarget = { kind: 'folder', folderId: destFolderId };
    return;
  }

  // 2. Dropping a bookmark onto another bookmark row moves it into that row's folder (P7: A-Z sorted)
  if (ptrDrag.type === 'bookmark') {
    const bmkRow = under.closest('[data-drag-type="bookmark"]');
    if (bmkRow && bmkRow.dataset.bookmarkFolderId) {
      bmkRow.classList.add('ring-2', 'ring-primary');
      ptrDrag.dropTarget = {
        kind: 'folder',
        folderId: bmkRow.dataset.bookmarkFolderId,
      };
    }
  }
});

window.addEventListener('pointerup', async () => {
  if (!ptrDrag) return;
  const finished = endPointerDrag(false);
  if (!finished?.active) return;

  setTimeout(() => { suppressNextClick = false; }, 80);

  const target = finished.dropTarget;
  if (!target) return;

  try {
    if (finished.type === 'bookmark') {
      if (target.kind === 'folder') {
        await tiny.api.call('moveBookmark', { id: finished.id, folderId: target.folderId });
        if (target.folderId) {
          state.expandedBookmarkFolders.add(target.folderId);
          persistExpandedFolders('bookmark');
        }
        showToast('Moved link & synced to Chrome');
      }
      await refreshBootstrap();
    } else if (finished.type === 'folder' && target.kind === 'folder' && finished.id !== target.folderId) {
      const current = state.bookmarkFolders.find((f) => f.id === finished.id);
      if (current && current.parent_id === target.folderId) return;
      await tiny.api.call('moveFolder', { id: finished.id, parentId: target.folderId });
      state.expandedBookmarkFolders.add(target.folderId);
      persistExpandedFolders('bookmark');
      showToast('Moved folder & synced to Chrome');
      await refreshBootstrap();
    } else if (finished.type === 'inbox-item' && target.kind === 'folder') {
      const destId = target.folderId === '__unsorted__' ? null : target.folderId;
      const current = state.inboxItems.find((i) => i.id === finished.id);
      if (current && (current.folder_id || null) === destId) return;
      await tiny.api.call('updateItem', { id: finished.id, patch: { folderId: destId } });
      state.expandedInboxFolders.add(target.folderId);
      persistExpandedFolders('inbox');
      showToast(destId ? 'Moved link to Inbox folder' : 'Moved link to Unsorted');
      await refreshBootstrap();
    } else if (finished.type === 'inbox-folder' && target.kind === 'folder' && finished.id !== target.folderId) {
      const destParentId = target.folderId === '__unsorted__' ? null : target.folderId;
      const current = state.inboxFolders.find((f) => f.id === finished.id);
      if (current && (current.parent_id || null) === destParentId) return;
      await tiny.api.call('moveFolder', { id: finished.id, parentId: destParentId });
      if (destParentId) {
        state.expandedInboxFolders.add(destParentId);
        persistExpandedFolders('inbox');
      }
      showToast(destParentId ? 'Moved Inbox folder' : 'Moved folder to top level');
      await refreshBootstrap();
    }
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
});

window.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && ptrDrag) {
    endPointerDrag(true);
    setTimeout(() => { suppressNextClick = false; }, 50);
  }
});

$('contentArea').addEventListener('click', (ev) => {
  if (suppressNextClick) {
    ev.stopImmediatePropagation();
    ev.preventDefault();
  }
}, true);

// ── Live Backend Push Subscriptions ──────────────────────────────────────────

let liveEmbedTimer = null;
tiny.api.on('live-tabs', (liveState) => {
  state.live = liveState;
  pruneSelectedLiveTabs();
  renderHeaderAndCounts();
  if (state.view === 'live') {
    renderSubToolbar();
    renderContent();
  }
  if (semanticEngine.enabled) {
    if (liveEmbedTimer) clearTimeout(liveEmbedTimer);
    liveEmbedTimer = setTimeout(async () => {
      liveEmbedTimer = null;
      await semanticEngine.embedLiveTabs(state.live?.tabs || []);
      semanticEngine.recomputeSuggestions(state);
    }, 600);
  }
});

tiny.api.on('dock-changed', (dockState) => {
  state.settings.dock = dockState;
  renderDockControls();
});

tiny.api.on('navigate', (ev) => {
  if (ev?.kind === 'crash' && (!ev.window || ev.window === 'main')) {
    refreshBootstrap().catch(() => {});
  }
});

// Phase 3.3: Shared offline flan-t5-small Web Worker responder (serves both main & Reader windows!)
tiny.api.on('offline-ai-request', async ({ reqId, task, payload }) => {
  if (!reqId) return;
  try {
    if (task === 'summarize') {
      const result = await semanticEngine.summarizeOffline({
        bridgePort: state.settings.bridgePort || 47821,
        ...(payload || {}),
      });
      await tiny.api.call('resolveOfflineAiRequest', { reqId, ok: true, result });
      return;
    }
    throw new Error(`Unknown offline AI task: ${task}`);
  } catch (err) {
    await tiny.api.call('resolveOfflineAiRequest', {
      reqId,
      ok: false,
      error: String(err?.message || err),
    }).catch(() => {});
  }
});

tiny.api.on('scanner-alert', (alert) => {
  if (alert?.soundEnabled) {
    playScannerChime(alert.soundName || 'chime');
  }
  showToast(`Updated: ${alert?.title || 'Watched page'}`, 'success');
});

tiny.api.on('element-picked', (payload) => {
  if (payload?.cancelled) {
    showToast('Element picker cancelled', 'warning');
    return;
  }
  if (payload?.selector) {
    $('watchSelector').value = payload.selector;
    $('watchFetchMode').value = 'selector';
    $('watchEnabled').checked = true;
    $('watchSelectorPreview').textContent = payload.sampleText
      ? `Preview: "${payload.sampleText.slice(0, 140)}"`
      : `Selector: ${payload.selector}`;
    showToast(`Picked selector: ${payload.selector}`);
  }
});

let refreshTimer = null;
const pendingRefreshScopes = new Set();
tiny.api.on('data-changed', (ev) => {
  pendingRefreshScopes.add(ev?.scope || 'all');
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    const scopes = [...pendingRefreshScopes];
    pendingRefreshScopes.clear();
    refreshScopes(scopes).catch(() => {});
  }, 150);
});

// Privacy & Sync Safety Settings listeners (R02 / R04 / R12)
$('openExtensionFolderBtn')?.addEventListener('click', async () => {
  try {
    const res = await tiny.api.call('openExtensionInstallHelper');
    showToast(
      res?.chromeOpened
        ? 'Opened chrome://extensions & ./extension — enable Developer mode and drag-and-drop!'
        : 'Opened ./extension in Explorer — open chrome://extensions and drag-and-drop it in!'
    );
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
});

$('footerSyncBadge')?.addEventListener('click', () => {
  openSettingsModal();
});

async function savePrivacyFromSettings() {
  try {
    const res = await tiny.api.call('updatePrivacySettings', {
      offlineNoBackgroundNetwork: !!$('privacyOfflineToggle')?.checked,
      thirdPartyFaviconLookup: !!$('privacyThirdPartyFaviconToggle')?.checked,
      backgroundHealthAudit: !!$('privacyBgHealthToggle')?.checked,
    });
    state.settings.privacy = res;
    showToast(res.offlineNoBackgroundNetwork ? 'Offline mode enabled (zero background network)' : 'Privacy settings saved');
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
}
$('privacyOfflineToggle')?.addEventListener('change', savePrivacyFromSettings);
$('privacyThirdPartyFaviconToggle')?.addEventListener('change', savePrivacyFromSettings);
$('privacyBgHealthToggle')?.addEventListener('change', savePrivacyFromSettings);

async function handleConfirmProfileSwitch() {
  const incoming = state.live?.profileConflict?.incomingProfileId;
  if (!incoming) return;
  try {
    await tiny.api.call('confirmProfileReplacement', { profileId: incoming });
    showToast('Profile updated — Chrome extension will reconnect shortly');
    if ($('settingsModal')?.open) $('settingsModal').close();
    await refreshBootstrap();
  } catch (err) {
    showToast(String(err?.message || err), 'error');
    if (!$('settingsModal')?.open) openSettingsModal();
  }
}

$('confirmProfileSwitchBtn')?.addEventListener('click', handleConfirmProfileSwitch);
$('topSwitchProfileBtn')?.addEventListener('click', handleConfirmProfileSwitch);
$('topInspectConflictBtn')?.addEventListener('click', openSettingsModal);

// v4 M03: Only close modal and report success when backend explicitly confirms approval applied.
$('confirmLargeRemovalBtn')?.addEventListener('click', async () => {
  const token = String(state.bookmarkQuarantine?.deletionHash || '').trim();
  if (!token) {
    showToast('No quarantined bookmark deletion set to confirm', 'warning');
    return;
  }
  try {
    const res = await tiny.api.call('confirmLargeBookmarkRemoval', {
      approvalToken: token,
    });
    if (res?.ok === true) {
      showToast('Confirmed and synced Chrome bookmark tree');
      $('settingsModal').close();
      await refreshBootstrap();
    } else if (res?.disconnected) {
      showToast(res.reason || 'Chrome extension is disconnected — reconnect and try again', 'error');
      await refreshBootstrap();
    } else if (res?.quarantined) {
      showToast(res.reason || 'Pending bookmark deletion set changed — please review the updated count', 'warning');
      await refreshBootstrap();
    } else {
      showToast(res?.reason || 'Bookmark deletion approval was rejected', 'error');
      await refreshBootstrap();
    }
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
});

$('retryFailedSyncBtn')?.addEventListener('click', async () => {
  try {
    const res = await tiny.api.call('retryFailedSyncOps');
    await refreshSyncQueueInSettings();
    await refreshBootstrap();
    if (!res?.ok) {
      showToast(`Sync retry failed: ${res?.error || 'Check Chrome connection'}`, 'error');
    } else {
      showToast(`Retried ${res.retriedCount || 0} failed op(s) · ${res.flushed || 0} synced`, res.failed > 0 ? 'warning' : 'success');
    }
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
});

$('refreshSyncQueueBtn')?.addEventListener('click', async () => {
  try {
    await refreshSyncQueueInSettings();
    showToast('Sync queue refreshed');
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
});

$('claimLegacyBookmarksBtn')?.addEventListener('click', async () => {
  const ok = await uiConfirm({
    title: 'Claim Legacy Bookmarks?',
    detail: 'Restores the isolated pre-profile bookmark notes, tags, watches, and snapshots into your currently paired Chrome profile.',
    okLabel: 'Claim Bookmarks',
    variant: 'primary',
  });
  if (!ok) return;
  try {
    const res = await tiny.api.call('claimLegacyBookmarkArchive', {});
    showToast(`Claimed ${res?.restoredItems || 0} bookmark(s) and ${res?.restoredFolders || 0} folder(s)`);
    await refreshBootstrap();
    renderSyncSafetyUI();
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
});

$('syncQueueList')?.addEventListener('click', async (ev) => {
  const requeueBtn = ev.target.closest('[data-requeue-create-id]');
  if (requeueBtn) {
    const opId = Number(requeueBtn.dataset.requeueCreateId);
    const op = (state.syncQueueItems || []).find((o) => o.id === opId);
    if (!op) return;
    const ok = await uiConfirm({
      title: 'Create in Chrome?',
      detail: `Re-sends this local ${op.entityType || 'bookmark'} ("${op.payload?.title || op.payload?.url || op.localId}") to Chrome and records an audit log entry.`,
      okLabel: 'Create in Chrome',
      variant: 'primary',
    });
    if (!ok) return;
    try {
      const res = await tiny.api.call('requeueReviewedCreate', {
        id: opId,
        reason: 'Explicitly requested Create in Chrome in Settings',
      });
      showToast(res?.flush ? 'Created in Chrome' : 'Queued for Chrome when connected');
      await refreshSyncQueueInSettings();
      await refreshBootstrap();
    } catch (err) {
      showToast(String(err?.message || err), 'error');
    }
    return;
  }

  const assocBtn = ev.target.closest('[data-associate-sync-id]');
  if (assocBtn) {
    const opId = Number(assocBtn.dataset.associateSyncId);
    const chromeId = String(assocBtn.dataset.chromeId || '').trim();
    const op = (state.syncQueueItems || []).find((o) => o.id === opId);
    if (!op || !chromeId) return;
    const ok = await uiConfirm({
      title: `Link to Chrome #${chromeId}?`,
      detail: `Explicitly associates this local ${op.entityType || 'bookmark'} ("${op.payload?.title || op.payload?.url || op.localId}") with Chrome ID #${chromeId} and records an audit log entry.`,
      okLabel: `Link #${chromeId}`,
      variant: 'primary',
    });
    if (!ok) return;
    try {
      await tiny.api.call('confirmUncertainCreateAssociation', {
        id: opId,
        chromeBookmarkId: chromeId,
        reason: `Explicitly linked to Chrome #${chromeId} in Settings`,
      });
      showToast(`Associated with Chrome #${chromeId}`);
      await refreshSyncQueueInSettings();
      await refreshBootstrap();
    } catch (err) {
      showToast(String(err?.message || err), 'error');
    }
    return;
  }

  const btn = ev.target.closest('[data-dismiss-sync-id]');
  if (!btn) return;
  const opId = Number(btn.dataset.dismissSyncId);
  const op = (state.syncQueueItems || []).find((o) => o.id === opId);
  if (!op) return;
  const ok = await uiConfirm({
    title: `Dismiss "${op.op}"?`,
    detail: `Removes this ${op.status} operation from the sync queue without sending it to Chrome. An audit entry will be saved in SQLite.`,
    okLabel: 'Dismiss Operation',
    variant: 'warning',
  });
  if (!ok) return;
  try {
    await tiny.api.call('dismissSyncOp', { id: opId, reason: `User dismissed ${op.status} ${op.op} in Settings` });
    showToast('Dismissed queued sync operation');
    await refreshSyncQueueInSettings();
    await refreshBootstrap();
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
});

// Enforce 340x480 minimum window size (compact band floor)
async function enforceWindowMinSize() {
  try {
    await tiny.win.setMinSize(340, 480);
    const st = await tiny.win.getState();
    if (st && (st.width < 340 || st.height < 480)) {
      await tiny.win.setSize(Math.max(340, st.width), Math.max(480, st.height));
    }
  } catch {
    // ignore on platforms without programmatic sizing
  }
}

// Boot
installZoomLock({ windowKind: 'main' });
enforceWindowMinSize();
startChromeMemoryPoller();
refreshBootstrap().catch((err) => {
  showToast(`Boot error: ${err?.message || err}`, 'error');
});
