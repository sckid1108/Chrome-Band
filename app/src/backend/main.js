// Chrome-Band TinyJS Backend (txiki.js)
// Hosts the portable SQLite database, 127.0.0.1 Chrome Extension bridge,
// System Tray integration, and tiny.api RPC methods for the Band UI.

import { ChromeBandDB } from './db.js';
import { ExtensionBridge } from './bridge.js';
import { FaviconCache } from './favicons.js';
import { SoundLibrary } from './sounds.js';
import { DesktopBandController } from './docking.js';
import { UrlScanner, extractReadableText, looksLikeRawHtml } from './scanner.js';
import { isStorableUrl, classifyLaunchUrl } from './url.js';

const PROTECTED_CHROME_ROOT_IDS = new Set(['0', '1', '2', '3']);

let db = null;
let bridge = null;
let docking = null;
let scanner = null;
let soundLibrary = null;
let appRef = null;
let tokenFilePath = null;
let activePreviewWinId = null;
let previewSeq = 0;
let activeReaderWinOpen = false;
let pendingReaderState = null;
let isWindowVisible = true;
let initPromise = null;
const pendingOfflineAi = new Map();
let offlineAiSeq = 1;

function callOfflineAiWorker(task, payload, timeoutMs = 120000) {
  if (!appRef) return Promise.reject(new Error('App window not ready for offline AI worker'));
  const reqId = `oai_${offlineAiSeq++}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingOfflineAi.delete(reqId);
      reject(new Error('Offline flan-t5-small summarizer timed out'));
    }, timeoutMs);
    pendingOfflineAi.set(reqId, { resolve, reject, timer });
    try {
      appRef.push('offline-ai-request', { reqId, task, payload });
    } catch (err) {
      clearTimeout(timer);
      pendingOfflineAi.delete(reqId);
      reject(err);
    }
  });
}

function getAiSettingsFromDb() {
  const provider = db.getSetting('ai_summarizer_provider', 'online');
  return {
    provider: provider === 'offline' || provider === 'off' ? provider : 'online',
    autoFallback: db.getSetting('ai_summarizer_autofallback', 'true') !== 'false',
    summaryType: db.getSetting('ai_summary_type', 'tldr'),
    summaryLength: db.getSetting('ai_summary_length', 'medium'),
    offlineModel: 'Xenova/flan-t5-small',
  };
}

async function runPluggableSummarize({ text, type = 'tldr', length = 'medium', mode = 'article', context = '' }) {
  const aiCfg = getAiSettingsFromDb();
  if (aiCfg.provider === 'off') {
    throw new Error('AI Summarizer is set to Off (Zero-AI mode) in Settings → Local AI.');
  }

  if (aiCfg.provider === 'offline') {
    const res = await callOfflineAiWorker('summarize', { text, type, length, mode, context });
    return {
      summary: res.summary,
      provider: res.provider || 'offline-flan-t5-small',
      fallbackUsed: false,
      type,
      length,
    };
  }

  // Primary: Online (Chrome Built-in Gemini Nano via Extension)
  let onlineErr = null;
  if (bridge.isConnected()) {
    try {
      const res = await bridge.callExtension(
        'ai.summarize',
        { text, type, length, context },
        45000
      );
      return {
        summary: res.summary,
        provider: res.provider || 'chrome-gemini-nano',
        fallbackUsed: false,
        type: res.type || type,
        length: res.length || length,
      };
    } catch (err) {
      onlineErr = err;
    }
  } else {
    onlineErr = new Error('Chrome extension is not connected.');
  }

  // Auto-fallback to packaged offline flan-t5-small if enabled
  if (aiCfg.autoFallback) {
    const res = await callOfflineAiWorker('summarize', { text, type, length, mode, context });
    return {
      summary: res.summary,
      provider: res.provider || 'offline-flan-t5-small',
      fallbackUsed: true,
      fallbackReason: String(onlineErr?.message || onlineErr),
      type,
      length,
    };
  }

  throw onlineErr || new Error('Chrome Built-in Summarizer unavailable.');
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function bytesToBase64(bytes) {
  if (!bytes) return '';
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = '';
  for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
  return btoa(bin);
}

function base64ToBytes(b64) {
  if (!b64) return new Uint8Array(0);
  const bin = atob(String(b64));
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
}

async function readSavedTokenFile(filePath) {
  try {
    const bytes = await tjs.readFile(filePath);
    return dec.decode(bytes).trim();
  } catch {
    return '';
  }
}

async function writeSavedTokenFile(filePath, token) {
  if (!filePath || !token) return;
  try {
    await tjs.writeFile(filePath, enc.encode(String(token).trim() + '\n'));
  } catch {
    // non-fatal; SQLite still holds the token
  }
}

async function ensureInitialized(app) {
  if (app) appRef = app;
  if (db && bridge) return;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const paths = appRef ? await appRef.paths() : null;
    const dataDir =
      tjs.env.CHROME_BAND_DATA_DIR ||
      (paths?.data ? paths.data : `${tjs.cwd}/data`);

    await tjs.makeDir(dataDir, { recursive: true });
    const cleanDataDir = dataDir.replace(/\\/g, '/').replace(/\/$/, '');
    const dbPath = `${cleanDataDir}/chrome-band.sqlite`;
    tokenFilePath = `${cleanDataDir}/pairing.token`;

    const existingFileToken = await readSavedTokenFile(tokenFilePath);
    db = new ChromeBandDB(dbPath, { initialPairingToken: existingFileToken });
    const faviconCache = new FaviconCache(cleanDataDir, { db });
    soundLibrary = new SoundLibrary(cleanDataDir);

    // Mirror permanent token into pairing.token beside the DB so it never changes unless "New Token" is clicked.
    const activeToken = db.getSetting('pairing_token', '');
    if (activeToken && activeToken !== existingFileToken) {
      await writeSavedTokenFile(tokenFilePath, activeToken);
    }
    const resourcesRoot = (paths?.resources || `${tjs.cwd}/resources`).replace(/\\/g, '/').replace(/\/$/, '');
    const aiAssetsDir = `${resourcesRoot}/ai`;

    bridge = new ExtensionBridge({
      db,
      faviconCache,
      soundLibrary,
      aiAssetsDir,
      onStateChange: (liveState) => {
        if (appRef) appRef.push('live-tabs', liveState);
      },
      onDataChange: (scope) => {
        if (appRef) appRef.push('data-changed', { scope, at: Date.now() });
      },
      onExtensionConnected: async () => {
        try {
          await bridge.syncBookmarksFull();
          await bridge.callExtension('tabs.requestSnapshot', {});
        } catch {
          // Extension may reconnect shortly
        }
      },
      onElementPicked: (payload) => {
        if (appRef) {
          appRef.push('element-picked', payload);
          if (!payload.cancelled) {
            appRef.show();
          }
        }
      },
      onItemsStashed: (items) => {
        for (const it of items || []) {
          if (it?.id && /^https?:\/\//i.test(it.url || '')) {
            scanner?.captureOfflineSnapshot(it.id).catch(() => {});
          }
        }
      },
    });
    bridge.start();

    scanner = new UrlScanner({
      db,
      bridge,
      app: appRef,
      onDataChange: (scope) => {
        if (appRef) appRef.push('data-changed', { scope, at: Date.now() });
      },
    });
    scanner.start();

    if (appRef) {
      docking = new DesktopBandController({ db, app: appRef });
    }

    // Configure System Tray + Hide-on-Close so Chrome bridge stays alive in tray.
    if (appRef) {
      try {
        const resDir = paths?.resources;
        const trayIcon = resDir ? `${resDir.replace(/\\/g, '/')}/tray-icon.png` : undefined;
        await appRef.tray.set({
          icon: trayIcon,
          tooltip: 'Chrome-Band — Tab & Bookmark Band',
          primaryAction: true,
          menu: [
            { id: 'toggle', label: 'Show / Hide Chrome-Band' },
            { separator: true },
            { id: 'dock-left', label: 'Dock Left Edge' },
            { id: 'dock-right', label: 'Dock Right Edge' },
            { id: 'dock-normal', label: 'Undock (Normal Window)' },
            { separator: true },
            { id: 'sync', label: 'Sync Chrome Bookmarks' },
            { separator: true },
            { id: 'quit', label: 'Quit Chrome-Band' },
          ],
        });
        if (db.getSetting('hide_on_close', 'true') === 'true') {
          await appRef.setHideOnClose(true);
        }
        docking?.applySavedModeOnStartup();
      } catch {
        // Tray optional on restricted environments
      }
    }
  })();

  return initPromise;
}

function parseJsonArraySetting(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : null;
  } catch {
    return null;
  }
}

function parseJsonObjectSetting(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

async function getFullState() {
  const settings = db.getAllSettings();
  const inboxItems = db.listItems({ space: 'inbox' });
  const bookmarkItems = db.listItems({ space: 'bookmark' });
  const inboxFolders = db.listFolders('inbox');
  const bookmarkFolders = db.listFolders('bookmark');
  const tags = db.listTags();
  // R16: Send lightweight session summaries on bootstrap (load session_tabs on demand!)
  const sessions = db.listSessionSummaries();
  const scannerEntries = db.listScannerEntries();
  const customSounds = soundLibrary ? await soundLibrary.listCustomSounds() : [];
  const syncCounts = db.countSyncOps();
  const live = bridge.getLiveState();
  const autoSweep = scanner ? scanner.getAutoSweepSettings() : null;
  const staleTabCount = scanner ? scanner.getStaleTabs().length : 0;
  const scannerMetrics = scanner ? scanner.getMetrics() : { overdueCount: 0, maxLatenessMs: 0, activeScans: 0 };

  return {
    settings: {
      pairingToken: settings.pairing_token,
      bridgePort: bridge.port,
      theme: settings.theme || 'chromeband-light',
      hideOnClose: settings.hide_on_close !== 'false',
      scannerMuted: settings.scanner_muted === 'true',
      privacy: {
        offlineNoBackgroundNetwork: settings.offline_no_background_network === 'true',
        thirdPartyFaviconLookup: settings.third_party_favicon_lookup === 'true',
        backgroundHealthAudit: settings.background_health_audit === 'true',
      },
      quietHours: {
        enabled: settings.quiet_hours_enabled === 'true',
        start: settings.quiet_hours_start || '22:00',
        end: settings.quiet_hours_end || '08:00',
      },
      autoSweep,
      ai: getAiSettingsFromDb(),
      semantic: {
        enabled: settings.semantic_enabled === 'true',
        autoFile: settings.semantic_auto_file === 'true',
        threshold: Math.max(70, Math.min(98, Number(settings.semantic_threshold) || 88)),
        model: 'Xenova/bge-small-en-v1.5',
        embeddingStats: db.getEmbeddingStats(),
      },
      expandedInboxFolders: parseJsonArraySetting(settings.ui_expanded_inbox_folders),
      expandedBookmarkFolders: parseJsonArraySetting(settings.ui_expanded_bookmark_folders),
      dock: docking
        ? docking.getState()
        : {
            mode: settings.dock_mode || 'normal',
            style: settings.dock_style || 'appbar',
            width: Number(settings.dock_width) || 380,
            appBarSupported: false,
          },
    },
    dbPath: db.dbPath,
    soundsDir: soundLibrary?.dir || '',
    customSounds,
    staleTabCount,
    scannerMetrics,
    storageStats: db.getStorageStats(),
    bookmarkQuarantine: parseJsonObjectSetting(settings.bookmark_quarantine_json),
    live,
    inboxItems,
    bookmarkItems,
    inboxFolders,
    bookmarkFolders,
    tags,
    sessions,
    scannerEntries,
    pendingSyncCount: syncCounts.pending,
    failedSyncCount: syncCounts.failed,
  };
}

// R16: Scoped state refresh — avoids reading unrelated tables (especially session_tabs) on isolated updates!
async function getScopedState(scopes = ['all']) {
  const scopeSet = new Set(Array.isArray(scopes) ? scopes : [String(scopes || 'all')]);
  if (scopeSet.has('all')) {
    return { full: true, data: await getFullState() };
  }
  const patch = {};
  if (scopeSet.has('inbox')) {
    patch.inboxItems = db.listItems({ space: 'inbox' });
    patch.inboxFolders = db.listFolders('inbox');
    patch.tags = db.listTags();
  }
  if (scopeSet.has('bookmarks') || scopeSet.has('bookmark')) {
    patch.bookmarkItems = db.listItems({ space: 'bookmark' });
    patch.bookmarkFolders = db.listFolders('bookmark');
    patch.tags = db.listTags();
    const syncCounts = db.countSyncOps();
    patch.pendingSyncCount = syncCounts.pending;
    patch.failedSyncCount = syncCounts.failed;
    patch.bookmarkQuarantine = parseJsonObjectSetting(db.getSetting('bookmark_quarantine_json', ''));
  }
  if (scopeSet.has('sessions')) {
    patch.sessions = db.listSessionSummaries();
  }
  if (scopeSet.has('scanner') || scopeSet.has('reader')) {
    patch.scannerEntries = db.listScannerEntries();
    patch.staleTabCount = scanner ? scanner.getStaleTabs().length : 0;
    patch.scannerMetrics = scanner ? scanner.getMetrics() : { overdueCount: 0, maxLatenessMs: 0, activeScans: 0 };
  }
  if (scopeSet.has('tags')) {
    patch.tags = db.listTags();
  }
  if (scopeSet.has('storage')) {
    patch.storageStats = db.getStorageStats();
  }
  return { full: false, patch };
}

function resolveChromeParentIdStrict(localFolderId) {
  if (!localFolderId) return { ok: true, chromeId: '1' }; // Default to Chrome "Bookmarks Bar"
  const folder = db.getFolder(localFolderId);
  if (!folder) return { ok: true, chromeId: '1' };
  if (folder.chrome_bookmark_id) return { ok: true, chromeId: folder.chrome_bookmark_id };
  return { ok: false, waitingForParent: true, localParentId: folder.id };
}

export async function init(app) {
  await ensureInitialized(app);
}

export async function onTray(id, app) {
  await ensureInitialized(app);
  if (id === 'quit') {
    scanner?.stop();
    docking?.cleanup();
    await bridge.stop();
    db.close();
    app.quit();
    return;
  }
  if (id === 'sync') {
    await bridge.syncBookmarksFull().catch(() => {});
    return;
  }
  if (id === 'dock-left' || id === 'dock-right' || id === 'dock-normal') {
    app.show();
    isWindowVisible = true;
    const style = docking?.preferredStyle || 'appbar';
    const nextMode = id === 'dock-normal' ? 'normal' : `${style}-${id === 'dock-left' ? 'left' : 'right'}`;
    const dockState = await docking?.setMode(nextMode);
    if (dockState) app.push('dock-changed', dockState);
    return;
  }
  // Bare tray click (id === null) or 'toggle'
  if (isWindowVisible) {
    docking?.suspendAppBar();
    app.hide({ app: false });
    isWindowVisible = false;
  } else {
    app.show();
    isWindowVisible = true;
    await docking?.resumeIfNeeded();
  }
}

export function onWindowState(info) {
  if (info?.window && info.window !== 'main') return;
  if (info?.state === 'hidden' || info?.state === 'minimized') {
    isWindowVisible = false;
    docking?.suspendAppBar();
  } else if (info?.state === 'shown' || info?.state === 'normal' || info?.state === 'focused') {
    isWindowVisible = true;
    docking?.resumeIfNeeded().catch(() => {});
  }
}

export function onWindowClosed(id) {
  if (id === 'reader') {
    activeReaderWinOpen = false;
    return;
  }
  if (id && id === activePreviewWinId) {
    activePreviewWinId = null;
    return;
  }
  if (!id || id === 'main') {
    docking?.suspendAppBar();
  }
}

export function onSystem(kind) {
  if (kind === 'screens' && docking && docking.currentMode !== 'normal') {
    docking.setMode(docking.currentMode, { persist: false }).catch(() => {});
  }
}

export const api = {
  async bootstrap(_params, app) {
    await ensureInitialized(app);
    return getFullState();
  },

  async getScopedState({ scopes = ['all'] } = {}, app) {
    await ensureInitialized(app);
    return getScopedState(scopes);
  },

  async getSessionDetails({ id }, app) {
    await ensureInitialized(app);
    const session = db.getSession(id);
    if (!session) throw new Error('Session not found');
    return session;
  },

  // ── Live Chrome Tab Actions ────────────────────────────────────────────────

  async focusLiveTab({ tabId, windowId }, app) {
    await ensureInitialized(app);
    return bridge.callExtension('tabs.focus', { tabId, windowId });
  },

  async closeLiveTab({ tabId }, app) {
    await ensureInitialized(app);
    return bridge.callExtension('tabs.close', { tabIds: [tabId] });
  },

  async discardLiveTab({ tabId }, app) {
    await ensureInitialized(app);
    return bridge.callExtension('tabs.discard', { tabIds: [tabId] });
  },

  async stashLiveTab({ tabId, closeAfter = true, note = '', folderId = null }, app) {
    await ensureInitialized(app);
    const liveTab = bridge.getLiveState().tabs.find((t) => t.id === tabId);
    if (!liveTab) throw new Error('Tab is no longer open in Chrome');
    if (!isStorableUrl(liveTab.url)) throw new Error('Cannot stash empty or internal new-tab page');

    // Commit first before closing tab (R01)
    const res = db.stashTab({
      url: liveTab.url,
      title: liveTab.title,
      favIconUrl: liveTab.favIconUrl,
      folderId,
      note,
    });
    if (!res?.item?.id) throw new Error('Failed to commit stashed tab to database');

    let closeResult = null;
    if (closeAfter) {
      closeResult = await bridge
        .callExtension('tabs.close', {
          expectedTabs: [{ id: tabId, url: liveTab.url, skipPinned: false, skipActive: false }],
        })
        .catch((err) => ({ closedTabIds: [], failedTabIds: [tabId], error: String(err?.message || err) }));
    }
    // Capture a background offline snapshot strictly outside the commit (R01)
    if (res?.item?.id && /^https?:\/\//i.test(liveTab.url) && db.getSetting('offline_no_background_network', 'false') !== 'true') {
      scanner?.captureOfflineSnapshot(res.item.id).catch(() => {});
    }
    app.push('data-changed', { scope: 'inbox', at: Date.now() });
    return { ...res, closeResult };
  },

  // R05: Preview exact-URL duplicate candidates (always protecting pinned and active tabs)
  async previewDedupeLiveTabs(_params, app) {
    await ensureInitialized(app);
    const tabs = bridge.getLiveState().tabs || [];
    const seenExact = new Set();
    const candidates = [];
    // Keep pinned and active tabs first so they are never selected for closing.
    const ordered = [...tabs].sort((a, b) => (b.pinned - a.pinned) || (b.active - a.active) || (a.index - b.index));
    for (const t of ordered) {
      const exactUrl = String(t.url || '').trim();
      if (!exactUrl || !isStorableUrl(exactUrl)) continue;
      if (seenExact.has(exactUrl)) {
        if (!t.pinned && !t.active) {
          candidates.push({ id: t.id, title: t.title, url: exactUrl, windowId: t.windowId });
        }
      } else {
        seenExact.add(exactUrl);
      }
    }
    return { count: candidates.length, tabs: candidates };
  },

  async dedupeLiveTabs(_params, app) {
    await ensureInitialized(app);
    const preview = await api.previewDedupeLiveTabs({}, app);
    if (preview.tabs.length === 0) {
      return { requestedCount: 0, closedCount: 0, closedTabIds: [], skippedTabs: [], failedTabIds: [] };
    }
    const expectedTabs = preview.tabs.map((t) => ({
      id: t.id,
      url: t.url,
      skipPinned: true,
      skipActive: true,
    }));
    const closeRes = await bridge.callExtension('tabs.close', { expectedTabs });
    const closedTabIds = Array.isArray(closeRes?.closedTabIds) ? closeRes.closedTabIds : [];
    const skippedTabs = Array.isArray(closeRes?.skippedTabs) ? closeRes.skippedTabs : [];
    const failedTabIds = Array.isArray(closeRes?.failedTabIds) ? closeRes.failedTabIds : [];
    return {
      requestedCount: expectedTabs.length,
      closedCount: closedTabIds.length,
      closedTabIds,
      skippedTabs,
      failedTabIds,
    };
  },

  async saveLiveWindowSession({ windowId, name, closeAfter = false }, app) {
    await ensureInitialized(app);
    const live = bridge.getLiveState();
    const tabs = live.tabs.filter((t) => (windowId == null || t.windowId === windowId) && isStorableUrl(t.url));
    if (tabs.length === 0) throw new Error('No storable tabs in that window');
    const session = db.createSession({
      name: name || `Window Session (${tabs.length} tabs)`,
      tabs: tabs.map((t) => ({
        windowKey: `win_${t.windowId}`,
        groupKey: t.groupKey || (t.groupId >= 0 ? `grp_${t.windowId}_${t.groupId}` : ''),
        groupTitle: t.groupTitle,
        groupColor: t.groupColor,
        index: t.index,
        url: t.url,
        title: t.title,
        favIconUrl: t.favIconUrl,
        pinned: t.pinned,
      })),
      isAutoRecovery: false,
    });
    if (!session?.id) throw new Error('Failed to commit session to database');

    let closeResult = null;
    if (closeAfter) {
      const expectedTabs = tabs
        .filter((t) => !t.pinned)
        .map((t) => ({ id: t.id, url: t.url, skipPinned: true, skipActive: false }));
      if (expectedTabs.length > 0) {
        closeResult = await bridge
          .callExtension('tabs.close', { expectedTabs })
          .catch((err) => ({ closedTabIds: [], failedTabIds: expectedTabs.map((x) => x.id), error: String(err?.message || err) }));
      }
    }
    app.push('data-changed', { scope: 'sessions', at: Date.now() });
    return { ...session, closeResult };
  },

  // R13: Enforce launch URL policy before forwarding to Chrome or OS shell
  async openUrlInChrome({ url }, app) {
    await ensureInitialized(app);
    const policy = classifyLaunchUrl(url);
    if (!policy.ok) {
      throw new Error(policy.reason || 'Unsupported URL scheme');
    }
    if (bridge.isConnected() && policy.canChromeOpen) {
      return bridge.callExtension('tabs.open', { url: policy.url });
    }
    if (!policy.canShellOpen) {
      throw new Error(policy.reason || 'Connect Chrome to open browser-internal URLs');
    }
    await app.shell.open(policy.url);
    return { openedExternally: true };
  },

  // ── Tab Inbox & Item CRUD ──────────────────────────────────────────────────

  async createInboxItem(params, app) {
    await ensureInitialized(app);
    const res = db.stashTab(params);
    app.push('data-changed', { scope: 'inbox', at: Date.now() });
    return res;
  },

  async updateItem({ id, patch }, app) {
    await ensureInitialized(app);
    const existing = db.getItem(id);
    if (!existing) throw new Error('Item not found');
    const updated = db.updateItem(id, patch);

    // If this item is a Chrome Bookmark, mirror title/url/folder edits to Chrome (or coalesce pending create — R03)!
    if (updated.space === 'bookmark') {
      await _syncBookmarkMutationToChrome('update', existing, updated);
    }

    app.push('data-changed', { scope: updated.space, at: Date.now() });
    return updated;
  },

  async deleteItem({ id }, app) {
    await ensureInitialized(app);
    const existing = db.getItem(id);
    if (!existing) return { deleted: false };

    // Atomically removes local item AND cancels any unsent sync_queue ops for its local_id (R03)
    db.deleteItem(id);

    if (existing.space === 'bookmark' && existing.chrome_bookmark_id) {
      const payload = { id: existing.chrome_bookmark_id };
      if (bridge.isConnected()) {
        await bridge
          .callExtension('bookmarks.remove', payload)
          .catch(() => db.enqueueSyncOp('bookmarks.remove', payload, { entityType: 'item', localId: id }));
      } else {
        db.enqueueSyncOp('bookmarks.remove', payload, { entityType: 'item', localId: id });
      }
    }

    app.push('data-changed', { scope: existing.space, at: Date.now() });
    return { deleted: true };
  },

  async moveInboxToBookmarks({ id, folderId = null }, app) {
    await ensureInitialized(app);
    const item = db.getItem(id);
    if (!item) throw new Error('Item not found');
    const parentRes = resolveChromeParentIdStrict(folderId);

    let chromeBookmarkId = null;
    if (bridge.isConnected() && parentRes.ok) {
      try {
        const created = await bridge.callExtension('bookmarks.create', {
          parentId: parentRes.chromeId,
          title: item.title,
          url: item.url,
        });
        chromeBookmarkId = created?.id ? String(created.id) : null;
      } catch {
        chromeBookmarkId = null;
      }
    }

    const promoted = db.promoteInboxToBookmarkAtomic({
      itemId: id,
      folderId,
      chromeBookmarkId,
      enqueue: !chromeBookmarkId,
    });
    app.push('data-changed', { scope: 'all', at: Date.now() });
    return promoted;
  },

  // ── Chrome Bookmarks CRUD (R03 + R04 Atomic Identity Binding) ──────────────

  async createBookmark({ url, title, folderId = null, note = '' }, app) {
    await ensureInitialized(app);
    const parentRes = resolveChromeParentIdStrict(folderId);
    let chromeBookmarkId = null;

    if (bridge.isConnected() && parentRes.ok) {
      try {
        const created = await bridge.callExtension('bookmarks.create', {
          parentId: parentRes.chromeId,
          title: title || url,
          url,
        });
        chromeBookmarkId = created?.id ? String(created.id) : null;
      } catch {
        chromeBookmarkId = null;
      }
    }

    const item = db.createBookmarkItemAtomic({
      url,
      title,
      folderId,
      note,
      chromeBookmarkId,
      enqueue: !chromeBookmarkId,
    });
    app.push('data-changed', { scope: 'bookmarks', at: Date.now() });
    return item;
  },

  async createFolder({ space = 'inbox', name, parentId = null }, app) {
    await ensureInitialized(app);
    const cleanParentId = parentId === '__unsorted__' ? null : (parentId || null);

    if (space === 'bookmark') {
      const parentRes = resolveChromeParentIdStrict(cleanParentId);
      let chromeBookmarkId = null;
      if (bridge.isConnected() && parentRes.ok) {
        try {
          const created = await bridge.callExtension('bookmarks.create', {
            parentId: parentRes.chromeId,
            title: name,
          });
          chromeBookmarkId = created?.id ? String(created.id) : null;
        } catch {
          chromeBookmarkId = null;
        }
      }
      const folder = db.createBookmarkFolderAtomic({
        name,
        parentId: cleanParentId,
        chromeBookmarkId,
        enqueue: !chromeBookmarkId,
      });
      app.push('data-changed', { scope: 'bookmarks', at: Date.now() });
      return folder;
    }

    const folder = db.createFolder({ space, name, parentId: cleanParentId, chromeBookmarkId: null });
    app.push('data-changed', { scope: space, at: Date.now() });
    return folder;
  },

  async renameFolder({ id, name }, app) {
    await ensureInitialized(app);
    if (id === '__unsorted__') throw new Error('The Unsorted folder cannot be renamed');
    const existing = db.getFolder(id);
    if (!existing) throw new Error('Folder not found');
    if (existing.chrome_bookmark_id && PROTECTED_CHROME_ROOT_IDS.has(existing.chrome_bookmark_id)) {
      throw new Error('Chrome root bookmark folders cannot be renamed');
    }
    const updated = db.renameFolder(id, name);
    if (existing.space === 'bookmark') {
      if (existing.chrome_bookmark_id) {
        const payload = { id: existing.chrome_bookmark_id, title: updated.name };
        if (bridge.isConnected()) {
          await bridge
            .callExtension('bookmarks.update', payload)
            .catch(() => db.enqueueSyncOp('bookmarks.update', payload, { entityType: 'folder', localId: id }));
        } else {
          db.enqueueSyncOp('bookmarks.update', payload, { entityType: 'folder', localId: id });
        }
      } else {
        // Coalesce rename into the unsent bookmarks.create op (R03)
        db.coalescePendingCreate({ entityType: 'folder', localId: id, title: updated.name });
      }
    }
    app.push('data-changed', { scope: existing.space, at: Date.now() });
    return updated;
  },

  async moveFolder({ id, parentId = null }, app) {
    await ensureInitialized(app);
    if (id === '__unsorted__') throw new Error('The Unsorted folder cannot be moved');
    const cleanParentId = parentId === '__unsorted__' ? null : (parentId || null);
    const existing = db.getFolder(id);
    if (!existing) throw new Error('Folder not found');
    if (existing.chrome_bookmark_id && PROTECTED_CHROME_ROOT_IDS.has(existing.chrome_bookmark_id)) {
      throw new Error('Chrome root bookmark folders cannot be moved');
    }
    const updated = db.moveFolder(id, cleanParentId);
    if (existing.space === 'bookmark') {
      if (existing.chrome_bookmark_id) {
        const parentRes = resolveChromeParentIdStrict(cleanParentId);
        if (bridge.isConnected() && parentRes.ok) {
          const payload = { id: existing.chrome_bookmark_id, parentId: parentRes.chromeId };
          await bridge
            .callExtension('bookmarks.move', payload)
            .catch(() =>
              db.enqueueSyncOp('bookmarks.move', payload, {
                entityType: 'folder',
                localId: id,
                localParentId: cleanParentId || '',
              })
            );
        } else {
          db.enqueueSyncOp(
            'bookmarks.move',
            { id: existing.chrome_bookmark_id },
            { entityType: 'folder', localId: id, localParentId: cleanParentId || '' }
          );
        }
      } else {
        db.coalescePendingCreate({ entityType: 'folder', localId: id, localParentId: cleanParentId || '' });
      }
    }
    app.push('data-changed', { scope: existing.space, at: Date.now() });
    return updated;
  },

  async moveBookmark({ id, folderId = null, beforeItemId = null, afterItemId = null }, app) {
    await ensureInitialized(app);
    const existing = db.getItem(id);
    if (!existing) throw new Error('Bookmark not found');

    const beforeItem = beforeItemId ? db.getItem(beforeItemId) : null;
    const afterItem = afterItemId ? db.getItem(afterItemId) : null;
    const targetFolderId = folderId || beforeItem?.folder_id || afterItem?.folder_id || null;

    const updated = db.moveBookmarkItem(id, {
      folderId: targetFolderId,
      beforeItemId,
      afterItemId,
    });

    if (updated.space === 'bookmark') {
      if (updated.chrome_bookmark_id) {
        const parentRes = resolveChromeParentIdStrict(targetFolderId);
        const payload = {
          id: updated.chrome_bookmark_id,
          parentId: parentRes.ok ? parentRes.chromeId : undefined,
          beforeChromeId: beforeItem?.chrome_bookmark_id || null,
          afterChromeId: afterItem?.chrome_bookmark_id || null,
        };
        if (bridge.isConnected() && parentRes.ok) {
          await bridge
            .callExtension('bookmarks.move', payload)
            .catch(() =>
              db.enqueueSyncOp('bookmarks.move', payload, {
                entityType: 'item',
                localId: id,
                localParentId: targetFolderId || '',
              })
            );
        } else {
          db.enqueueSyncOp('bookmarks.move', payload, {
            entityType: 'item',
            localId: id,
            localParentId: targetFolderId || '',
          });
        }
      } else {
        db.coalescePendingCreate({ entityType: 'item', localId: id, localParentId: targetFolderId || '' });
      }
    }

    app.push('data-changed', { scope: 'bookmarks', at: Date.now() });
    return updated;
  },

  async deleteFolder({ id }, app) {
    await ensureInitialized(app);
    if (id === '__unsorted__') throw new Error('The Unsorted folder cannot be deleted');
    const existing = db.getFolder(id);
    if (!existing) return { deleted: false };
    if (existing.chrome_bookmark_id && PROTECTED_CHROME_ROOT_IDS.has(existing.chrome_bookmark_id)) {
      throw new Error('Chrome root bookmark folders cannot be deleted');
    }
    // Atomically deletes local subtree AND cancels any unsent sync_queue ops for removed local IDs (R03)
    db.deleteFolder(id);
    if (existing.space === 'bookmark' && existing.chrome_bookmark_id) {
      const payload = { id: existing.chrome_bookmark_id };
      if (bridge.isConnected()) {
        await bridge
          .callExtension('bookmarks.removeTree', payload)
          .catch(() => db.enqueueSyncOp('bookmarks.removeTree', payload, { entityType: 'folder', localId: id }));
      } else {
        db.enqueueSyncOp('bookmarks.removeTree', payload, { entityType: 'folder', localId: id });
      }
    }
    app.push('data-changed', { scope: existing.space, at: Date.now() });
    return { deleted: true };
  },

  async syncBookmarksNow(_params, app) {
    await ensureInitialized(app);
    return bridge.syncBookmarksFull();
  },

  async confirmProfileReplacement({ profileId }, app) {
    await ensureInitialized(app);
    return bridge.confirmProfileReplacement(profileId);
  },

  async confirmLargeBookmarkRemoval(_params, app) {
    await ensureInitialized(app);
    return bridge.syncBookmarksFull({ allowLargeRemoval: true });
  },

  async listSyncQueue(_params, app) {
    await ensureInitialized(app);
    return db.listSyncOps({ includeFailed: true });
  },

  async retryFailedSyncOps(_params, app) {
    await ensureInitialized(app);
    db.retryFailedSyncOps();
    const res = await bridge.syncBookmarksFull().catch(() => null);
    app.push('data-changed', { scope: 'bookmarks', at: Date.now() });
    return res || { ok: true };
  },

  async dismissSyncOp({ id }, app) {
    await ensureInitialized(app);
    db.deleteSyncOp(Number(id));
    app.push('data-changed', { scope: 'bookmarks', at: Date.now() });
    return { dismissed: true };
  },

  async updatePrivacySettings({ offlineNoBackgroundNetwork, thirdPartyFaviconLookup, backgroundHealthAudit }, app) {
    await ensureInitialized(app);
    if (offlineNoBackgroundNetwork !== undefined) {
      db.setSetting('offline_no_background_network', offlineNoBackgroundNetwork ? 'true' : 'false');
    }
    if (thirdPartyFaviconLookup !== undefined) {
      db.setSetting('third_party_favicon_lookup', thirdPartyFaviconLookup ? 'true' : 'false');
    }
    if (backgroundHealthAudit !== undefined) {
      db.setSetting('background_health_audit', backgroundHealthAudit ? 'true' : 'false');
    }
    return {
      offlineNoBackgroundNetwork: db.getSetting('offline_no_background_network', 'false') === 'true',
      thirdPartyFaviconLookup: db.getSetting('third_party_favicon_lookup', 'false') === 'true',
      backgroundHealthAudit: db.getSetting('background_health_audit', 'false') === 'true',
    };
  },

  // ── Tags ───────────────────────────────────────────────────────────────────

  async createTag({ name, color = 'primary' }, app) {
    await ensureInitialized(app);
    const tag = db.ensureTag(name, color);
    app.push('data-changed', { scope: 'tags', at: Date.now() });
    return tag;
  },

  async deleteTag({ id }, app) {
    await ensureInitialized(app);
    db.deleteTag(id);
    app.push('data-changed', { scope: 'tags', at: Date.now() });
    return { deleted: true };
  },

  // ── Sessions (R10 Accurate Restore Counts & Explicit External Confirmation) ─

  async restoreSession({ id, openInNewWindow = true, allowPartialExternal = false, operationId = null }, app) {
    await ensureInitialized(app);
    const session = db.getSession(id);
    if (!session) throw new Error('Session not found');
    const totalTabs = (session.tabs || []).length;
    const opId = operationId || `rst_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

    if (bridge.isConnected()) {
      const timeoutMs = Math.max(15000, Math.min(120000, totalTabs * 1500));
      const res = await bridge.callExtension(
        'sessions.restore',
        {
          operationId: opId,
          tabs: session.tabs,
          openInNewWindow,
        },
        timeoutMs
      );
      return {
        ok: true,
        restoredInChrome: true,
        operationId: res?.operationId || opId,
        requested: res?.requested ?? totalTabs,
        opened: res?.opened ?? res?.restored ?? 0,
        skipped: res?.skipped ?? 0,
        failed: res?.failed ?? 0,
        failures: res?.failures || [],
      };
    }

    // Disconnected: never silently open partial list and pretend Chrome succeeded (R10)!
    const EXTERNAL_LIMIT = 10;
    if (!allowPartialExternal) {
      return {
        ok: false,
        disconnected: true,
        requiresConfirmation: true,
        operationId: opId,
        totalTabs,
        externalLimit: EXTERNAL_LIMIT,
      };
    }

    // Explicit external fallback: enforce HTTP(S)-only launch policy (R13) and report exact counts!
    const targetSlice = session.tabs.slice(0, EXTERNAL_LIMIT);
    let opened = 0;
    let skipped = Math.max(0, totalTabs - targetSlice.length);
    let failed = 0;
    const failures = [];

    for (const tab of targetSlice) {
      const policy = classifyLaunchUrl(tab.url);
      if (!policy.ok || !policy.canShellOpen) {
        skipped++;
        continue;
      }
      try {
        await app.shell.open(policy.url);
        opened++;
      } catch (err) {
        failed++;
        failures.push({ url: tab.url, error: String(err?.message || err) });
      }
    }

    return {
      ok: opened > 0,
      restoredExternally: true,
      operationId: opId,
      requested: totalTabs,
      opened,
      skipped,
      failed,
      failures,
    };
  },

  async renameSession({ id, name }, app) {
    await ensureInitialized(app);
    const updated = db.renameSession(id, name);
    app.push('data-changed', { scope: 'sessions', at: Date.now() });
    return updated;
  },

  async deleteSession({ id }, app) {
    await ensureInitialized(app);
    db.deleteSession(id);
    app.push('data-changed', { scope: 'sessions', at: Date.now() });
    return { deleted: true };
  },

  // ── Settings & Window Controls ─────────────────────────────────────────────

  async setTheme({ theme }, app) {
    await ensureInitialized(app);
    db.setSetting('theme', theme);
    app.push('theme-changed', { theme });
    return { theme };
  },

  async setHideOnClose({ enabled }, app) {
    await ensureInitialized(app);
    db.setSetting('hide_on_close', enabled ? 'true' : 'false');
    await app.setHideOnClose(!!enabled).catch(() => {});
    return { hideOnClose: !!enabled };
  },

  async regeneratePairingToken(_params, app) {
    await ensureInitialized(app);
    const token = db.regeneratePairingToken();
    await writeSavedTokenFile(tokenFilePath, token);
    bridge.disconnectAll();
    return { pairingToken: token };
  },

  // ── Desktop Banding (Windows AppBar & Floating Edge-Snap) ──────────────────

  async setDockMode({ mode, width = null }, app) {
    await ensureInitialized(app);
    if (!docking) throw new Error('Docking controller not initialized');
    const dockState = await docking.setMode(mode, { width });
    app.push('dock-changed', dockState);
    return dockState;
  },

  async setDockStyle({ style }, app) {
    await ensureInitialized(app);
    if (!docking) throw new Error('Docking controller not initialized');
    const dockState = await docking.setPreferredStyle(style);
    app.push('dock-changed', dockState);
    return dockState;
  },

  async setDockWidth({ width }, app) {
    await ensureInitialized(app);
    if (!docking) throw new Error('Docking controller not initialized');
    const dockState = await docking.setBandWidth(width);
    app.push('dock-changed', dockState);
    return dockState;
  },

  // ── URL Update Scanner & Link-Health Auditor ───────────────────────────────

  async getWatchConfig({ itemId }, app) {
    await ensureInitialized(app);
    return db.getWatchEntry(itemId);
  },

  async saveWatchConfig({ itemId, config, scanImmediately = true }, app) {
    await ensureInitialized(app);
    const entry = db.upsertWatchConfig(itemId, config || {});
    app.push('data-changed', { scope: 'scanner', at: Date.now() });
    if (scanImmediately && entry?.enabled && scanner) {
      // Capture baseline snapshot right away without blocking modal close
      scanner.scanItem(itemId).catch(() => {});
    }
    return entry;
  },

  async removeWatchConfig({ itemId }, app) {
    await ensureInitialized(app);
    db.removeWatchConfig(itemId);
    app.push('data-changed', { scope: 'scanner', at: Date.now() });
    return { removed: true };
  },

  async markWatchSeen({ itemId }, app) {
    await ensureInitialized(app);
    const cfg = db.getWatchConfig(itemId);
    db.setItemWatchStatus(itemId, cfg?.enabled ? 'watching' : 'idle');
    app.push('data-changed', { scope: 'scanner', at: Date.now() });
    return { ok: true };
  },

  async scanItemNow({ itemId }, app) {
    await ensureInitialized(app);
    return scanner.scanItem(itemId);
  },

  async scanAllNow(_params, app) {
    await ensureInitialized(app);
    return scanner.scanAllEnabled();
  },

  async runHealthAuditNow({ limit = 15 } = {}, app) {
    await ensureInitialized(app);
    return scanner.runHealthAuditBatch(limit);
  },

  async setScannerMuted({ muted }, app) {
    await ensureInitialized(app);
    db.setSetting('scanner_muted', muted ? 'true' : 'false');
    return { scannerMuted: !!muted };
  },

  async startElementPicker({ url }, app) {
    await ensureInitialized(app);
    if (!bridge.isConnected()) {
      throw new Error('Connect the Chrome-Band extension first to pick elements on a live page');
    }
    return bridge.callExtension('scanner.startElementPicker', { url: url || '' }, 10000);
  },

  // ── Snooze, Quiet Hours, Custom Sounds & Auto-Sweep ────────────────────────

  async setSnooze({ itemId, snoozeUntil, autoOpen = false }, app) {
    await ensureInitialized(app);
    const updated = db.setItemSnooze(itemId, { snoozeUntil, autoOpen });
    app.push('data-changed', { scope: 'all', at: Date.now() });
    return updated;
  },

  async clearSnooze({ itemId }, app) {
    await ensureInitialized(app);
    const updated = db.clearItemSnooze(itemId);
    app.push('data-changed', { scope: 'all', at: Date.now() });
    return updated;
  },

  async updateQuietHours({ enabled, start, end }, app) {
    await ensureInitialized(app);
    if (enabled !== undefined) db.setSetting('quiet_hours_enabled', enabled ? 'true' : 'false');
    if (start) db.setSetting('quiet_hours_start', String(start));
    if (end) db.setSetting('quiet_hours_end', String(end));
    return {
      enabled: db.getSetting('quiet_hours_enabled', 'false') === 'true',
      start: db.getSetting('quiet_hours_start', '22:00'),
      end: db.getSetting('quiet_hours_end', '08:00'),
    };
  },

  async openSoundsFolder(_params, app) {
    await ensureInitialized(app);
    if (!soundLibrary) throw new Error('Sounds folder not ready');
    await soundLibrary.readyPromise;
    await app.shell.open(soundLibrary.dir);
    return { dir: soundLibrary.dir };
  },

  // Guided portable extension installer helper: opens chrome://extensions AND Explorer to ./extension
  async openExtensionInstallHelper(_params, app) {
    await ensureInitialized(app);
    const paths = app ? await app.paths().catch(() => null) : null;
    const baseDirs = [];
    if (paths?.resources) {
      baseDirs.push(String(paths.resources).replace(/\\/g, '/').replace(/\/resources\/?$/i, ''));
    }
    if (paths?.data) {
      baseDirs.push(String(paths.data).replace(/\\/g, '/').replace(/\/data\/?$/i, ''));
    }
    if (typeof tjs !== 'undefined' && tjs.cwd) {
      const cwdNorm = String(tjs.cwd).replace(/\\/g, '/').replace(/\/$/, '');
      baseDirs.push(cwdNorm);
      baseDirs.push(cwdNorm.replace(/\/[^/]+$/, ''));
      baseDirs.push(cwdNorm.replace(/\/[^/]+\/[^/]+$/, ''));
    }

    let foundExtDir = '';
    for (const dir of [...new Set(baseDirs)].filter(Boolean)) {
      const candidate = `${dir}/extension`;
      try {
        const st = await tjs.stat(`${candidate}/manifest.json`);
        if (st && st.isFile) {
          foundExtDir = candidate;
          break;
        }
      } catch {
        // try next candidate
      }
    }
    if (!foundExtDir) {
      throw new Error('Could not locate the portable ./extension folder beside Chrome-Band.');
    }

    const winExtDir = foundExtDir.replace(/\//g, '\\');

    // 1. Open chrome://extensions in Google Chrome
    let chromeOpened = false;
    if (bridge.isConnected()) {
      try {
        await bridge.callExtension('tabs.open', { url: 'chrome://extensions', active: true });
        chromeOpened = true;
      } catch {
        chromeOpened = false;
      }
    }
    if (!chromeOpened && typeof tjs !== 'undefined' && typeof tjs.spawn === 'function') {
      const localAppData = (tjs.env?.LOCALAPPDATA || '').replace(/\\/g, '/');
      const chromeCandidates = [
        'C:/Program Files/Google/Chrome/Application/chrome.exe',
        'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
        localAppData ? `${localAppData}/Google/Chrome/Application/chrome.exe` : '',
      ].filter(Boolean);

      for (const exe of chromeCandidates) {
        try {
          const st = await tjs.stat(exe);
          if (st && st.isFile) {
            tjs.spawn([exe.replace(/\//g, '\\'), 'chrome://extensions'], {
              stdin: 'ignore',
              stdout: 'ignore',
              stderr: 'ignore',
            });
            chromeOpened = true;
            break;
          }
        } catch {
          // try next Chrome path
        }
      }
      if (!chromeOpened) {
        try {
          tjs.spawn(['cmd.exe', '/c', 'start', '', 'chrome', 'chrome://extensions'], {
            stdin: 'ignore',
            stdout: 'ignore',
            stderr: 'ignore',
          });
          chromeOpened = true;
        } catch {
          chromeOpened = false;
        }
      }
    }

    // 2. Open Windows Explorer directly to the portable ./extension folder
    try {
      await app.shell.open(winExtDir);
    } catch {
      if (typeof tjs !== 'undefined' && typeof tjs.spawn === 'function') {
        tjs.spawn(['explorer.exe', winExtDir], {
          stdin: 'ignore',
          stdout: 'ignore',
          stderr: 'ignore',
        });
      }
    }

    return { ok: true, extensionDir: winExtDir, chromeOpened };
  },

  async listCustomSounds(_params, app) {
    await ensureInitialized(app);
    return soundLibrary ? soundLibrary.listCustomSounds() : [];
  },

  async updateAutoSweepSettings({ enabled, hours, skipPinned, skipAudible, folderId, allowlistText }, app) {
    await ensureInitialized(app);
    if (enabled !== undefined) db.setSetting('sweep_enabled', enabled ? 'true' : 'false');
    if (hours !== undefined) db.setSetting('sweep_hours', String(Math.max(1, Number(hours) || 24)));
    if (skipPinned !== undefined) db.setSetting('sweep_skip_pinned', skipPinned ? 'true' : 'false');
    if (skipAudible !== undefined) db.setSetting('sweep_skip_audible', skipAudible ? 'true' : 'false');
    if (folderId !== undefined) db.setSetting('sweep_folder_id', folderId ? String(folderId) : '');
    if (allowlistText !== undefined) db.setSetting('sweep_allowlist', String(allowlistText));
    return {
      autoSweep: scanner.getAutoSweepSettings(),
      staleTabCount: scanner.getStaleTabs().length,
    };
  },

  async previewAutoSweep(_params, app) {
    await ensureInitialized(app);
    const tabs = scanner.getStaleTabs();
    return {
      count: tabs.length,
      tabs: tabs.map((t) => ({ id: t.id, title: t.title, domain: t.domain, lastAccessed: t.lastAccessed })),
    };
  },

  async runAutoSweepNow(_params, app) {
    await ensureInitialized(app);
    return scanner.runAutoSweepNow();
  },

  // ── Cached Offline Reader, Diff History & Child WebView2 Live Preview ──────

  async getItemReaderData({ itemId }, app) {
    await ensureInitialized(app);
    const entry = db.getWatchEntry(itemId);
    if (!entry) throw new Error('Link not found');
    const snapshots = db.listSnapshots(itemId, 5).map((s) =>
      looksLikeRawHtml(s.extracted_text)
        ? { ...s, extracted_text: extractReadableText(s.extracted_text) }
        : s
    );
    return { item: entry, snapshots };
  },

  async openReaderWindow({ itemId, tab = 'reader', autoSummarize = false }, app) {
    await ensureInitialized(app);
    const entry = db.getWatchEntry(itemId);
    if (!entry) throw new Error('Link not found');

    const theme = db.getSetting('theme', 'chromeband-light');
    const ai = getAiSettingsFromDb();
    pendingReaderState = { itemId, tab, autoSummarize: !!autoSummarize };

    if (activeReaderWinOpen) {
      try {
        app.window('reader').push('reader-load', { ...pendingReaderState, theme, ai });
        app.window('reader').show();
        return { opened: true, reused: true };
      } catch {
        activeReaderWinOpen = false;
      }
    }

    // Load saved window size (default 460x580, clamped between 360x420 and 920x1160 / 100% larger)
    let w = 460;
    let h = 580;
    try {
      const saved = JSON.parse(db.getSetting('ui_reader_win_size', '') || 'null');
      if (saved && Number.isFinite(saved.width) && Number.isFinite(saved.height)) {
        w = Math.max(360, Math.min(920, Math.round(saved.width)));
        h = Math.max(420, Math.min(1160, Math.round(saved.height)));
      }
    } catch {
      // use defaults
    }

    activeReaderWinOpen = true;
    app.win.open('reader', {
      page: 'reader.html',
      title: `Offline Reader — ${entry.title || entry.domain || ''}`.slice(0, 100),
      size: `${w}x${h}`,
      minSize: '360x420',
    });
    return { opened: true, reused: false, width: w, height: h };
  },

  async getPendingReaderState(_params, app) {
    await ensureInitialized(app);
    return {
      pending: pendingReaderState,
      theme: db.getSetting('theme', 'chromeband-light'),
      ai: getAiSettingsFromDb(),
    };
  },

  async saveReaderWindowSize({ width, height }, app) {
    await ensureInitialized(app);
    const w = Math.max(360, Math.min(920, Math.round(Number(width) || 460)));
    const h = Math.max(420, Math.min(1160, Math.round(Number(height) || 580)));
    db.setSetting('ui_reader_win_size', JSON.stringify({ width: w, height: h }));
    return { width: w, height: h };
  },

  async captureItemSnapshot({ itemId }, app) {
    await ensureInitialized(app);
    return scanner.captureOfflineSnapshot(itemId);
  },

  async openLivePreview({ url, title = '' }, app) {
    await ensureInitialized(app);
    const cleanUrl = String(url || '').trim();
    if (!/^https?:\/\//i.test(cleanUrl)) {
      throw new Error('Live Preview only supports http(s) URLs');
    }

    // Close any previous child preview WebView2 window so memory stays minimal
    if (activePreviewWinId) {
      try {
        app.window(activePreviewWinId).close();
      } catch {
        // already closed
      }
      activePreviewWinId = null;
    }

    const winId = `preview_${++previewSeq}`;
    activePreviewWinId = winId;
    const shortTitle = title ? `Chrome-Band Preview — ${title}` : `Chrome-Band Preview — ${cleanUrl}`;
    app.win.open(winId, {
      page: cleanUrl,
      title: shortTitle.slice(0, 100),
      size: '980x720',
      minSize: '480x360',
    });
    return { opened: true, windowId: winId };
  },

  async closeLivePreview(_params, app) {
    await ensureInitialized(app);
    if (activePreviewWinId) {
      try {
        app.window(activePreviewWinId).close();
      } catch {
        // ignore
      }
      activePreviewWinId = null;
    }
    return { closed: true };
  },

  // ── SQLite Storage Maintenance ─────────────────────────────────────────────

  async getStorageStats(_params, app) {
    await ensureInitialized(app);
    return db.getStorageStats();
  },

  async compactDatabase({ maxSnapshotsPerItem = 3, maxAgeDays = 30 } = {}, app) {
    await ensureInitialized(app);
    const result = db.compactAndPrune({ maxSnapshotsPerItem, maxAgeDays });
    app.push('data-changed', { scope: 'storage', at: Date.now() });
    return result;
  },

  async setExpandedFolders({ space, folderIds }, app) {
    await ensureInitialized(app);
    const key = space === 'bookmark' ? 'ui_expanded_bookmark_folders' : 'ui_expanded_inbox_folders';
    const clean = Array.isArray(folderIds) ? [...new Set(folderIds.map((id) => String(id)))] : [];
    db.setSetting(key, JSON.stringify(clean));
    return { space, folderIds: clean };
  },

  // ── Phase 3.1: Local AI Summarizer (Chrome Built-in Gemini Nano) ───────────

  async getAiStatus(_params, app) {
    await ensureInitialized(app);
    const aiSettings = getAiSettingsFromDb();
    if (!bridge.isConnected()) {
      return {
        connected: false,
        status: 'disconnected',
        detail: aiSettings.autoFallback
          ? 'Chrome closed — offline flan-t5-small auto-fallback is ready.'
          : 'Connect the Chrome-Band extension for Chrome Built-in Gemini Nano.',
        settings: aiSettings,
      };
    }
    try {
      const res = await bridge.callExtension(
        'ai.status',
        { type: aiSettings.summaryType, length: aiSettings.summaryLength },
        6000
      );
      return { connected: true, ...res, settings: aiSettings };
    } catch (err) {
      return {
        connected: true,
        status: 'unavailable',
        detail: String(err?.message || err),
        settings: aiSettings,
      };
    }
  },

  async updateAiSettings({ provider, autoFallback, summaryType, summaryLength }, app) {
    await ensureInitialized(app);
    if (provider === 'online' || provider === 'offline' || provider === 'off') {
      db.setSetting('ai_summarizer_provider', provider);
    }
    if (autoFallback !== undefined) {
      db.setSetting('ai_summarizer_autofallback', autoFallback ? 'true' : 'false');
    }
    if (summaryType) db.setSetting('ai_summary_type', String(summaryType));
    if (summaryLength) db.setSetting('ai_summary_length', String(summaryLength));
    const updated = getAiSettingsFromDb();
    app.push('ai-settings-changed', updated);
    return updated;
  },

  async resolveOfflineAiRequest({ reqId, ok, result, error }) {
    const entry = pendingOfflineAi.get(reqId);
    if (!entry) return { resolved: false };
    clearTimeout(entry.timer);
    pendingOfflineAi.delete(reqId);
    if (ok) entry.resolve(result);
    else entry.reject(new Error(error || 'Offline AI request failed'));
    return { resolved: true };
  },

  async summarizeItem({ itemId, type, length }, app) {
    await ensureInitialized(app);
    const item = db.getItem(itemId);
    if (!item) throw new Error('Link not found');

    const aiCfg = getAiSettingsFromDb();
    const summaryType = type || aiCfg.summaryType || 'tldr';
    const summaryLength = length || aiCfg.summaryLength || 'medium';

    let snapshots = db.listSnapshots(itemId, 1);
    if (snapshots.length === 0 && /^https?:\/\//i.test(item.url)) {
      const cap = await scanner.captureOfflineSnapshot(itemId);
      snapshots = cap?.snapshots || [];
    }

    const sourceText =
      snapshots[0]?.extracted_text ||
      [item.title, item.note, item.highlight_text].filter(Boolean).join('\n\n');
    if (!sourceText || sourceText.trim().length < 40) {
      throw new Error('Not enough readable content cached for this link. Click ↻ in Reader to capture text first.');
    }

    const res = await runPluggableSummarize({
      text: sourceText,
      type: summaryType,
      length: summaryLength,
      mode: 'article',
      context: `Webpage titled "${item.title}" (${item.domain || item.url})`,
    });

    const updated = db.setItemSummary(itemId, res.summary);
    app.push('data-changed', { scope: 'all', at: Date.now() });
    return {
      summary: res.summary,
      provider: res.provider,
      fallbackUsed: !!res.fallbackUsed,
      type: res.type || summaryType,
      length: res.length || summaryLength,
      item: updated,
    };
  },

  async summarizeDiff({ itemId, oldText = '', newText = '' }, app) {
    await ensureInitialized(app);
    const item = itemId ? db.getItem(itemId) : null;
    const prev = String(oldText || '').trim().slice(0, 6000);
    const next = String(newText || '').trim().slice(0, 6000);
    const combined = `Previous lines removed:\n${prev || '(none)'}\n\nNew lines added:\n${next || '(none)'}`;
    if (combined.length < 40) {
      throw new Error('Not enough diff text to summarize.');
    }

    const res = await runPluggableSummarize({
      text: combined,
      type: 'tldr',
      length: 'short',
      mode: 'diff',
      context: `Explain concisely in 1 to 3 sentences what changed on "${item?.title || 'this webpage'}" between the removed and added lines.`,
    });
    return {
      summary: res.summary,
      provider: res.provider,
      fallbackUsed: !!res.fallbackUsed,
    };
  },

  // ── Phase 3.2: Offline Semantic Search & Auto-Categorization ───────────────

  async updateSemanticSettings({ enabled, autoFile, threshold }, app) {
    await ensureInitialized(app);
    if (enabled !== undefined) db.setSetting('semantic_enabled', enabled ? 'true' : 'false');
    if (autoFile !== undefined) db.setSetting('semantic_auto_file', autoFile ? 'true' : 'false');
    if (threshold !== undefined) {
      const clamped = Math.max(70, Math.min(98, Math.round(Number(threshold) || 88)));
      db.setSetting('semantic_threshold', String(clamped));
    }
    return {
      enabled: db.getSetting('semantic_enabled', 'false') === 'true',
      autoFile: db.getSetting('semantic_auto_file', 'false') === 'true',
      threshold: Math.max(70, Math.min(98, Number(db.getSetting('semantic_threshold', '88')) || 88)),
      model: 'Xenova/bge-small-en-v1.5',
      embeddingStats: db.getEmbeddingStats(),
    };
  },

  async getSemanticIndexData(_params, app) {
    await ensureInitialized(app);
    const model = 'Xenova/bge-small-en-v1.5';
    const items = db.listItemsForEmbedding();
    const rows = db.listEmbeddings(model);
    return {
      model,
      items,
      embeddings: rows.map((r) => ({
        itemId: r.item_id,
        textHash: r.text_hash || '',
        vectorB64: bytesToBase64(r.vector),
        updatedAt: r.updated_at,
      })),
      stats: db.getEmbeddingStats(),
    };
  },

  async saveEmbeddingsBatch({ model = 'Xenova/bge-small-en-v1.5', entries = [] }, app) {
    await ensureInitialized(app);
    const prepared = (Array.isArray(entries) ? entries : [])
      .filter((e) => e?.itemId && e?.vectorB64)
      .map((e) => ({
        itemId: String(e.itemId),
        model: String(model),
        textHash: String(e.textHash || ''),
        vectorBytes: base64ToBytes(e.vectorB64),
      }));
    const saved = db.upsertEmbeddingsBatch(prepared);
    return { saved, stats: db.getEmbeddingStats() };
  },

  async clearEmbeddingsIndex(_params, app) {
    await ensureInitialized(app);
    db.clearEmbeddings();
    return { stats: db.getEmbeddingStats() };
  },
};

async function _syncBookmarkMutationToChrome(_kind, previous, updated) {
  if (!updated.chrome_bookmark_id) {
    // Coalesce title/url/folder edits into the unsent bookmarks.create op (R03)
    db.coalescePendingCreate({
      entityType: 'item',
      localId: updated.id,
      title: updated.title,
      url: updated.url,
      localParentId: updated.folder_id || '',
    });
    return;
  }
  const chromeId = updated.chrome_bookmark_id;

  if (previous.title !== updated.title || previous.url !== updated.url) {
    const payload = { id: chromeId, title: updated.title, url: updated.url };
    if (bridge.isConnected()) {
      await bridge
        .callExtension('bookmarks.update', payload)
        .catch(() => db.enqueueSyncOp('bookmarks.update', payload, { entityType: 'item', localId: updated.id }));
    } else {
      db.enqueueSyncOp('bookmarks.update', payload, { entityType: 'item', localId: updated.id });
    }
  }

  if (previous.folder_id !== updated.folder_id) {
    const parentRes = resolveChromeParentIdStrict(updated.folder_id);
    const payload = { id: chromeId, parentId: parentRes.ok ? parentRes.chromeId : undefined };
    if (bridge.isConnected() && parentRes.ok) {
      await bridge
        .callExtension('bookmarks.move', payload)
        .catch(() =>
          db.enqueueSyncOp('bookmarks.move', payload, {
            entityType: 'item',
            localId: updated.id,
            localParentId: updated.folder_id || '',
          })
        );
    } else {
      db.enqueueSyncOp('bookmarks.move', payload, {
        entityType: 'item',
        localId: updated.id,
        localParentId: updated.folder_id || '',
      });
    }
  }
}
