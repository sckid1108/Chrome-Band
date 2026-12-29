// Chrome-Band TinyJS Backend (txiki.js)
// Hosts the portable SQLite database, 127.0.0.1 Chrome Extension bridge,
// System Tray integration, and tiny.api RPC methods for the Band UI.

import { ChromeBandDB } from './db.js';
import { ExtensionBridge } from './bridge.js';
import { FaviconCache } from './favicons.js';
import { SoundLibrary } from './sounds.js';
import { DesktopBandController } from './docking.js';
import { ChromeMemoryMonitor } from './chrome-memory.js';
import { UrlScanner, extractReadableText, looksLikeRawHtml } from './scanner.js';
import { isStorableUrl, classifyLaunchUrl } from './url.js';
import { resolveSelfContainedDataDir, isOsUserProfileAppDataPath } from './portable.js';

let db = null;
let bridge = null;
let docking = null;
let chromeMemory = null;
let scanner = null;
let soundLibrary = null;
let appRef = null;
let tokenFilePath = null;
let resolvedDataDir = '';
let resolvedAppVersion = '0.8.8';
let activePreviewWinId = null;
let lastPreviewSpec = null;
let previewSeq = 0;
let activeReaderWinOpen = false;
let pendingReaderState = null;
let isWindowVisible = true;
let shutdownPromise = null;
const crashRecoveryHistory = new Map(); // windowId -> timestamps[]
const pendingOfflineAi = new Map();
let offlineAiSeq = 1;

// TinyJS v0.85.0+/v0.86.0: When `onError` is exported, TinyJS's runtime installs a fatal
// `unhandledrejection` handler unless `event.preventDefault()` was already called by the app.
// Guard non-fatal background rejections here and record them in `./data/logs/errors.log` instead of exiting.
if (typeof globalThis !== 'undefined' && typeof globalThis.addEventListener === 'function') {
  globalThis.addEventListener('unhandledrejection', (ev) => {
    try {
      ev.preventDefault();
    } catch {
      // ignore
    }
    const reason = ev?.reason;
    if (resolvedDataDir) {
      const allowOverride = Boolean(
        typeof tjs !== 'undefined' &&
          (tjs.env?.CHROME_BAND_DATA_DIR || tjs.env?.TINYJS_TEST === '1')
      );
      appendPortableErrorLog(
        resolvedDataDir,
        {
          time: Date.now(),
          fatal: false,
          source: 'unhandledrejection',
          name: String(reason?.name || 'UnhandledRejection'),
          message: String(reason?.message || reason || 'Unhandled promise rejection'),
          stack: String(reason?.stack || ''),
        },
        { allowAppDataOverride: allowOverride }
      ).catch(() => {});
    }
  });
}

// v4 M04: Reusable atomic single-flight initializer.
// Resources are created in a temporary context, cleaned up completely on failure,
// and published ONLY after every required startup step succeeds; failed promises
// are cleared so transient storage/lock errors can retry cleanly.
export function createSingleFlightInitializer({ build, publish, cleanup }) {
  let ready = false;
  let inFlight = null;

  return {
    isReady() {
      return ready;
    },
    async ensure(...args) {
      if (ready) return;
      if (inFlight) return inFlight;

      const ctx = {};
      const run = (async () => {
        try {
          await build(ctx, ...args);
          publish(ctx);
          ready = true;
        } catch (err) {
          try {
            await cleanup(ctx);
          } catch {
            // Best-effort cleanup of partially opened handles
          }
          throw err;
        } finally {
          inFlight = null;
        }
      })();

      inFlight = run;
      return run;
    },
    reset() {
      ready = false;
      inFlight = null;
    },
  };
}

// TinyJS v0.85.0: Honor TINYJS_TEST_DATA ONLY when running under the dev `tjs` runtime during `tinyjs test`,
// never in a packaged `chrome-band.exe` build (preserving v4 H04 AppData isolation).
export function resolveStartupEnvDataDir({ env = {}, exePath = '' } = {}) {
  const explicit = String(env?.CHROME_BAND_DATA_DIR || '').trim();
  if (explicit) return explicit;
  const isDevTjsRuntime = /(?:^|[\\/])tjs(?:\.exe)?$/i.test(String(exePath || '').trim());
  if (isDevTjsRuntime && String(env?.TINYJS_TEST || '') === '1') {
    return String(env?.TINYJS_TEST_DATA || '').trim();
  }
  return '';
}

// TinyJS v0.85.0 `onSecondLaunch`: extract background/silent flags and any storable CLI URLs.
export function parseSecondLaunchDirective(info = {}) {
  const rawArgs = Array.isArray(info?.args) ? info.args.map((a) => String(a || '').trim()).filter(Boolean) : [];
  let backgroundOnly = false;
  const storableUrls = [];
  for (const arg of rawArgs) {
    const lower = arg.toLowerCase();
    if (lower === '--minimized' || lower === '--background' || lower === '--silent') {
      backgroundOnly = true;
      continue;
    }
    if (/^https?:\/\//i.test(arg) && isStorableUrl(arg)) {
      storableUrls.push(arg);
    }
  }
  return { backgroundOnly, storableUrls };
}

// TinyJS v0.85.0 `onError`: format bounded diagnostic log entry for page/crash/backend errors.
export function formatDiagnosticErrorLine(err = {}) {
  const ts = new Date(Number(err?.time) || Date.now()).toISOString();
  const level = err?.fatal ? 'FATAL' : 'ERROR';
  const source = String(err?.source || 'backend');
  const winSuffix = err?.window ? `:${String(err.window)}` : '';
  const name = String(err?.name || '').trim();
  const msg = String(err?.message || 'Unknown error').trim().slice(0, 1000);
  const head = name && !msg.startsWith(name) ? `${name}: ${msg}` : msg;
  const loc = err?.url ? ` @ ${String(err.url)}${err?.line ? `:${err.line}:${err.column ?? 0}` : ''}` : '';
  const stack = String(err?.stack || '').trim().slice(0, 3000);
  return `[${ts}] [${level}] [${source}${winSuffix}] ${head}${loc}${stack ? `\n${stack}` : ''}\n`;
}

const MAX_PORTABLE_ERROR_LOG_BYTES = 256 * 1024;

// Writes strictly inside self-contained `<dataDir>/logs/errors.log` (zero AppData writes, 256 KB rotation).
export async function appendPortableErrorLog(dataDir, err, { allowAppDataOverride = false, fsOps = null } = {}) {
  const cleanDir = String(dataDir || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!cleanDir) return { written: false, reason: 'no-data-dir' };
  if (!allowAppDataOverride && isOsUserProfileAppDataPath(cleanDir)) {
    return { written: false, reason: 'refused-appdata' };
  }
  const io = fsOps || (typeof tjs !== 'undefined' ? tjs : null);
  if (!io || typeof io.makeDir !== 'function') return { written: false, reason: 'no-fs' };

  const logsDir = `${cleanDir}/logs`;
  const logPath = `${logsDir}/errors.log`;
  const lineBytes = enc.encode(formatDiagnosticErrorLine(err));
  try {
    await io.makeDir(logsDir, { recursive: true });
    let existingBytes = null;
    try {
      const st = await io.stat(logPath);
      if (st && st.size > MAX_PORTABLE_ERROR_LOG_BYTES) {
        await io.copyFile(logPath, `${logsDir}/errors.1.log`).catch(() => {});
        existingBytes = new Uint8Array(0);
      } else {
        existingBytes = await io.readFile(logPath);
      }
    } catch {
      existingBytes = new Uint8Array(0);
    }
    const prev = existingBytes instanceof Uint8Array ? existingBytes : new Uint8Array(existingBytes || 0);
    const next = new Uint8Array(prev.byteLength + lineBytes.byteLength);
    next.set(prev, 0);
    next.set(lineBytes, prev.byteLength);
    await io.writeFile(logPath, next);
    return { written: true, logPath };
  } catch (writeErr) {
    return { written: false, reason: String(writeErr?.message || writeErr) };
  }
}

// TinyJS Windows 11 taskbar overlay badge (`ITaskbarList3::SetOverlayIcon`) for unread Scanner updates.
export function syncTaskbarUnreadBadge(targetDb = db, targetApp = appRef) {
  if (!targetDb || !targetApp || typeof targetApp.badge !== 'function') return '';
  try {
    const row = targetDb._one("SELECT COUNT(*) AS c FROM items WHERE watch_status = 'updated'");
    const count = Math.max(0, Number(row?.c || 0));
    const label = count <= 0 ? '' : count > 99 ? '99' : String(count);
    Promise.resolve(targetApp.badge(label)).catch(() => {});
    return label;
  } catch {
    return '';
  }
}

function isTransientWebViewDisconnect(err) {
  const msg = String(err?.message || err || '');
  return /RPC_E_DISCONNECTED|0x80010108|80010108|browser process|disconnected|closed|broken pipe/i.test(msg);
}

async function withWebViewRetry(fn, { delayMs = 250 } = {}) {
  try {
    return await fn();
  } catch (err) {
    if (!isTransientWebViewDisconnect(err)) throw err;
    await new Promise((r) => setTimeout(r, delayMs));
    return fn();
  }
}

function allowCrashRecovery(winId) {
  const key = String(winId || 'main');
  const now = Date.now();
  const recent = (crashRecoveryHistory.get(key) || []).filter((ts) => now - ts < 60000);
  if (recent.length >= 2) return false;
  recent.push(now);
  crashRecoveryHistory.set(key, recent);
  return true;
}

function closeChildWebViewWindows(app) {
  if (!app) return;
  if (activeReaderWinOpen) {
    try {
      app.window('reader').close();
    } catch {
      // already closed
    }
    activeReaderWinOpen = false;
  }
  if (activePreviewWinId) {
    try {
      app.window(activePreviewWinId).close();
    } catch {
      // already closed
    }
    activePreviewWinId = null;
  }
  lastPreviewSpec = null;
}

async function shutdownCleanup(app) {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    closeChildWebViewWindows(app || appRef);
    for (const [, entry] of pendingOfflineAi) {
      clearTimeout(entry.timer);
      try {
        entry.reject(new Error('App shutting down'));
      } catch {
        // ignore
      }
    }
    pendingOfflineAi.clear();
    try {
      scanner?.stop();
    } catch {
      // ignore
    }
    try {
      docking?.cleanup();
    } catch {
      // ignore
    }
    try {
      await bridge?.stop();
    } catch {
      // ignore
    }
    try {
      db?.close();
    } catch {
      // ignore
    }
  })();
  return shutdownPromise;
}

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

async function cleanupInitContext(ctx) {
  if (!ctx) return;
  try { ctx.scanner?.stop(); } catch {}
  try { ctx.docking?.cleanup(); } catch {}
  try { await ctx.bridge?.stop(); } catch {}
  try { ctx.db?.close(); } catch {}
}

const backendInitializer = createSingleFlightInitializer({
  async build(ctx, app) {
    const targetApp = app || appRef;
    const paths = targetApp ? await targetApp.paths() : null;
    const startupEnvDir = resolveStartupEnvDataDir({
      env: tjs.env || {},
      exePath: tjs.exePath || '',
    });
    const dataDir = resolveSelfContainedDataDir({
      envDataDir: startupEnvDir,
      appPathsData: paths?.data || '',
      exePath: tjs.exePath || '',
      cwd: tjs.cwd || '',
    });

    await tjs.makeDir(dataDir, { recursive: true });
    const cleanDataDir = dataDir.replace(/\\/g, '/').replace(/\/$/, '');
    const dbPath = `${cleanDataDir}/chrome-band.sqlite`;
    const localTokenFilePath = `${cleanDataDir}/pairing.token`;

    const existingFileToken = await readSavedTokenFile(localTokenFilePath);
    const localDb = new ChromeBandDB(dbPath, { initialPairingToken: existingFileToken });
    ctx.db = localDb;

    const faviconCache = new FaviconCache(cleanDataDir, { db: localDb });
    const localSoundLibrary = new SoundLibrary(cleanDataDir);
    ctx.soundLibrary = localSoundLibrary;

    // Mirror permanent token into pairing.token beside the DB so it never changes unless "New Token" is clicked.
    const activeToken = localDb.getSetting('pairing_token', '');
    if (activeToken && activeToken !== existingFileToken) {
      await writeSavedTokenFile(localTokenFilePath, activeToken);
    }
    const resourcesRoot = (paths?.resources || `${tjs.cwd}/resources`).replace(/\\/g, '/').replace(/\/$/, '');
    const aiAssetsDir = `${resourcesRoot}/ai`;
    const appInfo = targetApp && typeof targetApp.info === 'function'
      ? await targetApp.info().catch(() => null)
      : null;
    const localAppVersion = String(appInfo?.version || '0.8.8');
    ctx.appVersion = localAppVersion;

    const localBridge = new ExtensionBridge({
      db: localDb,
      faviconCache,
      soundLibrary: localSoundLibrary,
      aiAssetsDir,
      appVersion: localAppVersion,
      onStateChange: (liveState) => {
        if (appRef) appRef.push('live-tabs', liveState);
      },
      onDataChange: (scope) => {
        if (appRef) appRef.push('data-changed', { scope, at: Date.now() });
      },
      onExtensionConnected: async () => {
        try {
          await localBridge.syncBookmarksFull();
          await localBridge.callExtension('tabs.requestSnapshot', {});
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
        // H04: Never schedule automatic background fetches when offline mode is enabled!
        if (localDb.getSetting('offline_no_background_network', 'false') === 'true') return;
        for (const it of items || []) {
          if (it?.id && /^https?:\/\//i.test(it.url || '')) {
            scanner?.captureOfflineSnapshot(it.id, { background: true }).catch(() => {});
          }
        }
      },
    });
    ctx.bridge = localBridge;
    localBridge.start();

    const localScanner = new UrlScanner({
      db: localDb,
      bridge: localBridge,
      app: targetApp,
      onDataChange: (scope) => {
        syncTaskbarUnreadBadge(localDb, targetApp);
        if (appRef) appRef.push('data-changed', { scope, at: Date.now() });
      },
    });
    ctx.scanner = localScanner;
    localScanner.start();
    syncTaskbarUnreadBadge(localDb, targetApp);

    const localDocking = targetApp ? new DesktopBandController({ db: localDb, app: targetApp }) : null;
    ctx.docking = localDocking;

    const localChromeMemory = new ChromeMemoryMonitor();
    ctx.chromeMemory = localChromeMemory;
    ctx.tokenFilePath = localTokenFilePath;
    ctx.resolvedDataDir = cleanDataDir;

    // Configure System Tray + Hide-on-Close so Chrome bridge stays alive in tray.
    if (targetApp) {
      try {
        const resDir = paths?.resources;
        const trayIcon = resDir ? `${resDir.replace(/\\/g, '/')}/tray-icon.png` : undefined;
        await targetApp.tray.set({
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
        if (localDb.getSetting('hide_on_close', 'true') === 'true') {
          await Promise.resolve(targetApp.setHideOnClose(true)).catch(() => {});
        }
        localDocking?.applySavedModeOnStartup();
      } catch {
        // Tray optional on restricted environments
      }
    }
  },
  publish(ctx) {
    db = ctx.db;
    bridge = ctx.bridge;
    scanner = ctx.scanner;
    soundLibrary = ctx.soundLibrary;
    docking = ctx.docking;
    chromeMemory = ctx.chromeMemory;
    tokenFilePath = ctx.tokenFilePath;
    resolvedDataDir = ctx.resolvedDataDir;
    resolvedAppVersion = ctx.appVersion || '0.8.8';
  },
  cleanup: cleanupInitContext,
});

async function ensureInitialized(app) {
  if (app) appRef = app;
  return backendInitializer.ensure(app);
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
      appVersion: resolvedAppVersion,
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
      protectedChromeRootIds: [...db.getProtectedChromeRootIds()],
      defaultChromeRootId: db.getDefaultChromeRootId(),
      dock: docking
        ? docking.getState()
        : {
            mode: settings.dock_mode || 'normal',
            style: settings.dock_style || 'appbar',
            width: Number(settings.dock_width) || 380,
            appBarSupported: false,
          },
    },
    dataDir: resolvedDataDir,
    dbPath: db.dbPath,
    lastCheckpointStatus: db.getLastCheckpointStatus(),
    hasLegacyBookmarkArchive: db.hasLegacyUnassignedArchive(),
    soundsDir: soundLibrary?.dir || '',
    customSounds,
    staleTabCount,
    scannerMetrics,
    storageStats: db.getStorageStats(),
    bookmarkQuarantine: parseJsonObjectSetting(settings.bookmark_quarantine_json),
    chromeMemory: chromeMemory ? chromeMemory.sample() : null,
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
    reviewSyncCount: syncCounts.review,
    uncertainSyncCount: syncCounts.uncertain,
    unresolvedSyncCount: syncCounts.unresolved,
    syncQueueItems: db.listSyncOps({ includeFailed: true }),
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
    patch.reviewSyncCount = syncCounts.review;
    patch.uncertainSyncCount = syncCounts.uncertain;
    patch.unresolvedSyncCount = syncCounts.unresolved;
    patch.syncQueueItems = db.listSyncOps({ includeFailed: true });
    patch.bookmarkQuarantine = parseJsonObjectSetting(db.getSetting('bookmark_quarantine_json', ''));
    patch.hasLegacyBookmarkArchive = db.hasLegacyUnassignedArchive();
  }
  if (scopeSet.has('sessions')) {
    patch.sessions = db.listSessionSummaries();
  }
  if (scopeSet.has('scanner') || scopeSet.has('reader')) {
    patch.scannerEntries = db.listScannerEntries();
    patch.staleTabCount = scanner ? scanner.getStaleTabs().length : 0;
    patch.scannerMetrics = scanner ? scanner.getMetrics() : { overdueCount: 0, maxLatenessMs: 0, activeScans: 0 };
    // M03: Also include compact status updates so other views' dots stay current without full reloads
    patch.itemStatuses = db._all('SELECT id, watch_status, health_status, snooze_until FROM items');
  }
  if (scopeSet.has('tags')) {
    patch.tags = db.listTags();
  }
  if (scopeSet.has('storage')) {
    patch.storageStats = db.getStorageStats();
  }
  return { full: false, patch };
}

export async function init(app) {
  await ensureInitialized(app);
}

export async function onQuit(app) {
  await shutdownCleanup(app || appRef);
}

// TinyJS v0.85.0: Handle second launch while already running (e.g. minimized to tray or passed CLI URLs).
export async function onSecondLaunch(info, app) {
  const targetApp = app || appRef;
  await ensureInitialized(targetApp);
  const { backgroundOnly, storableUrls } = parseSecondLaunchDirective(info);

  if (storableUrls.length > 0 && db) {
    const stashedItems = [];
    for (const url of storableUrls) {
      try {
        const res = db.stashTab({ url });
        if (res?.item) stashedItems.push(res.item);
      } catch {
        // ignore invalid CLI URL
      }
    }
    if (stashedItems.length > 0) {
      if (db.getSetting('offline_no_background_network', 'false') !== 'true') {
        for (const it of stashedItems) {
          if (it?.id && /^https?:\/\//i.test(it.url || '')) {
            scanner?.captureOfflineSnapshot(it.id, { background: true }).catch(() => {});
          }
        }
      }
      targetApp?.push?.('data-changed', { scope: 'inbox', at: Date.now() });
    }
  }

  if (backgroundOnly) {
    return false;
  }

  isWindowVisible = true;
  await docking?.resumeIfNeeded().catch(() => {});
  return true;
}

// TinyJS v0.85.0: Capture uncaught page/crash/backend errors into self-contained ./data/logs/errors.log,
// and release Windows AppBar + checkpoint SQLite WAL before fatal exit!
export async function onError(err, _app) {
  if (err?.fatal) {
    try {
      docking?.cleanup();
    } catch {
      // ignore
    }
    try {
      db?.checkpointWal('TRUNCATE');
    } catch {
      // ignore
    }
  }
  if (resolvedDataDir) {
    const allowOverride = Boolean(
      typeof tjs !== 'undefined' &&
        (tjs.env?.CHROME_BAND_DATA_DIR || tjs.env?.TINYJS_TEST === '1')
    );
    await appendPortableErrorLog(resolvedDataDir, err, { allowAppDataOverride: allowOverride });
  }
}

export function onNavigate(info, app) {
  if (info?.kind !== 'crash') return;
  const targetApp = app || appRef;
  if (!targetApp || shutdownPromise) return;

  const winId = String(info.window || 'main');
  if (!allowCrashRecovery(winId)) return;

  // WebView2 ProcessFailed (e.g. after Evergreen runtime update): recover once instead of leaving a dead pane
  if (winId === 'reader') {
    activeReaderWinOpen = false;
    try {
      targetApp.window('reader').close();
    } catch {
      // already gone
    }
    if (pendingReaderState?.itemId) {
      const stateCopy = { ...pendingReaderState };
      setTimeout(() => {
        if (!shutdownPromise) {
          api.openReaderWindow(stateCopy, targetApp).catch(() => {});
        }
      }, 300);
    }
    return;
  }

  if (winId === activePreviewWinId) {
    const specCopy = lastPreviewSpec ? { ...lastPreviewSpec } : null;
    activePreviewWinId = null;
    try {
      targetApp.window(winId).close();
    } catch {
      // already gone
    }
    if (specCopy?.url) {
      setTimeout(() => {
        if (!shutdownPromise) {
          api.openLivePreview(specCopy, targetApp).catch(() => {});
        }
      }, 300);
    }
    return;
  }

  if (winId === 'main') {
    setTimeout(() => {
      if (shutdownPromise) return;
      withWebViewRetry(() => {
        try {
          targetApp.window('main').eval('window.location.reload()');
        } catch {
          targetApp.show();
        }
      }).catch(() => {});
    }, 300);
  }
}

export async function onTray(id, app) {
  await ensureInitialized(app);
  if (id === 'quit') {
    await shutdownCleanup(app);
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

// Matches TinyJS TinyWindowStateEvent ({ win, fullscreen, maximized, minimized, focused, screenId })
// while staying backward-compatible with legacy { window, state } shapes.
export function onWindowState(info) {
  const winId = info?.win ?? info?.window ?? 'main';
  if (winId !== 'main') return;
  if (info?.minimized === true || info?.state === 'hidden' || info?.state === 'minimized') {
    isWindowVisible = false;
    docking?.suspendAppBar();
  } else if (
    info?.minimized === false ||
    info?.focused === true ||
    info?.state === 'shown' ||
    info?.state === 'normal' ||
    info?.state === 'focused'
  ) {
    const wasHidden = !isWindowVisible;
    isWindowVisible = true;
    if (wasHidden || info?.state === 'shown' || info?.state === 'normal') {
      docking?.resumeIfNeeded().catch(() => {});
    }
  }
}

export function onWindowClosed(id) {
  if (id === 'reader') {
    activeReaderWinOpen = false;
    return;
  }
  if (id && id === activePreviewWinId) {
    activePreviewWinId = null;
    lastPreviewSpec = null;
    return;
  }
  if (!id || id === 'main') {
    docking?.suspendAppBar();
    db?.checkpointWal('TRUNCATE');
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

  async closeLiveTabsBatch({ tabIds = [] } = {}, app) {
    await ensureInitialized(app);
    const live = bridge.getLiveState();
    const idSet = new Set((Array.isArray(tabIds) ? tabIds : []).map(Number).filter(Number.isFinite));
    const expectedTabs = (live.tabs || [])
      .filter((t) => idSet.has(t.id))
      .map((t) => ({ id: t.id, url: t.url || '', skipPinned: false, skipActive: false }));
    if (expectedTabs.length === 0) {
      return { closed: 0, closedTabIds: [], skippedTabs: [], failedTabIds: [] };
    }
    return bridge.callExtension('tabs.close', { expectedTabs });
  },

  async discardLiveTab({ tabId }, app) {
    await ensureInitialized(app);
    return bridge.callExtension('tabs.discard', { tabIds: [tabId] });
  },

  async discardLiveTabsBatch({ tabIds = [] } = {}, app) {
    await ensureInitialized(app);
    const live = bridge.getLiveState();
    const idSet = new Set((Array.isArray(tabIds) ? tabIds : []).map(Number).filter(Number.isFinite));
    const expectedTabs = (live.tabs || [])
      .filter((t) => idSet.has(t.id) && !t.active && !t.pinned && !t.audible && !t.discarded)
      .map((t) => ({ id: t.id, url: t.url || '', skipPinned: true, skipActive: true, skipAudible: true }));
    if (expectedTabs.length === 0) {
      return { requested: 0, discarded: [], skippedTabs: [], failedTabIds: [] };
    }
    return bridge.callExtension('tabs.discard', { expectedTabs });
  },

  async getChromeMemory({ force = false } = {}, app) {
    await ensureInitialized(app);
    return chromeMemory ? chromeMemory.sample({ force: !!force }) : { available: false };
  },

  async freezeInactiveLiveTabs({ operationId = null } = {}, app) {
    await ensureInitialized(app);
    const live = bridge.getLiveState();
    if (!live?.connected) throw new Error('Chrome extension is not connected');
    const opId = String(operationId || `disc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`);
    const candidates = (live.tabs || [])
      .filter((t) => !t.active && !t.pinned && !t.audible && !t.discarded)
      .map((t) => ({
        id: t.id,
        url: t.url || '',
        skipPinned: true,
        skipActive: true,
        skipAudible: true,
      }));
    if (candidates.length === 0) {
      return {
        operationId: opId,
        requestedCount: 0,
        frozenCount: 0,
        discarded: [],
        skippedTabs: [],
        failedTabIds: [],
        chromeMemory: chromeMemory ? chromeMemory.sample({ force: true }) : null,
      };
    }

    // M02 (Review v3): Send verified expectedTabs in bounded batches so Chrome re-checks eligibility live before every discard!
    const BATCH_SIZE = 25;
    const discarded = [];
    const skippedTabs = [];
    const failedTabIds = [];
    for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
      const batch = candidates.slice(i, i + BATCH_SIZE);
      const res = await bridge.callExtension(
        'tabs.discard',
        { operationId: opId, expectedTabs: batch },
        15000
      );
      if (Array.isArray(res?.discarded)) discarded.push(...res.discarded);
      if (Array.isArray(res?.skippedTabs)) skippedTabs.push(...res.skippedTabs);
      if (Array.isArray(res?.failedTabIds)) failedTabIds.push(...res.failedTabIds);
    }
    return {
      operationId: opId,
      requestedCount: candidates.length,
      frozenCount: discarded.length,
      discarded,
      skippedTabs,
      failedTabIds,
      chromeMemory: chromeMemory ? chromeMemory.sample({ force: true }) : null,
    };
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
    // Capture a background offline snapshot strictly outside the commit & respecting offline mode (R01 + H04)
    if (res?.item?.id && /^https?:\/\//i.test(liveTab.url) && db.getSetting('offline_no_background_network', 'false') !== 'true') {
      scanner?.captureOfflineSnapshot(res.item.id, { background: true }).catch(() => {});
    }
    app.push('data-changed', { scope: 'inbox', at: Date.now() });
    return { ...res, closeResult };
  },

  // Atomic multi-tab stash: commits all selected storable tabs in one SQLite transaction,
  // then closes only verified committed tabs in Chrome via one batched RPC (R01 + R05).
  async stashLiveTabsBatch({ tabIds = [], closeAfter = true, note = '', folderId = null } = {}, app) {
    await ensureInitialized(app);
    const liveTabs = bridge.getLiveState().tabs || [];
    const liveById = new Map(liveTabs.map((t) => [t.id, t]));
    const uniqueIds = [...new Set((Array.isArray(tabIds) ? tabIds : []).map(Number).filter(Number.isFinite))];

    const targets = [];
    let skippedNonStorable = 0;
    let missingCount = 0;
    for (const tid of uniqueIds) {
      const t = liveById.get(tid);
      if (!t) {
        missingCount++;
        continue;
      }
      if (!isStorableUrl(t.url)) {
        skippedNonStorable++;
        continue;
      }
      targets.push(t);
    }

    if (targets.length === 0) {
      throw new Error(
        skippedNonStorable > 0
          ? 'Selected tab(s) are empty or internal new-tab pages and cannot be stashed'
          : 'Selected tab(s) are no longer open in Chrome'
      );
    }

    const committedById = new Map();
    const expectedTabs = [];
    let deduplicatedCount = 0;
    db._tx(() => {
      for (const t of targets) {
        const res = db.stashTab({
          url: t.url,
          title: t.title,
          favIconUrl: t.favIconUrl,
          folderId,
          note,
        });
        if (!res?.item?.id) {
          throw new Error(`Failed to commit stashed tab "${t.title || t.url}" to database`);
        }
        if (res.deduplicated) deduplicatedCount++;
        committedById.set(res.item.id, res.item);
        expectedTabs.push({
          id: t.id,
          url: t.url,
          skipPinned: false,
          skipActive: false,
        });
      }
    });
    const committedItems = [...committedById.values()];

    let closeResult = null;
    if (closeAfter && expectedTabs.length > 0 && bridge.isConnected()) {
      closeResult = await bridge
        .callExtension('tabs.close', { expectedTabs })
        .catch((err) => ({
          closed: 0,
          closedTabIds: [],
          skippedTabs: [],
          failedTabIds: expectedTabs.map((e) => e.id),
          error: String(err?.message || err),
        }));
    }

    if (db.getSetting('offline_no_background_network', 'false') !== 'true') {
      for (const it of committedItems.slice(0, 12)) {
        if (it?.id && /^https?:\/\//i.test(it.url || '')) {
          scanner?.captureOfflineSnapshot(it.id, { background: true }).catch(() => {});
        }
      }
    }

    app.push('data-changed', { scope: 'inbox', at: Date.now() });
    return {
      stashedCount: committedItems.length,
      processedTabCount: targets.length,
      deduplicatedCount,
      skippedNonStorable,
      missingCount,
      closedCount: Array.isArray(closeResult?.closedTabIds) ? closeResult.closedTabIds.length : 0,
      items: committedItems,
      closeResult,
    };
  },

  // R05 + H06: Preview exact-URL duplicate candidates with keeperId, snapshotGen & connectionEpoch
  async previewDedupeLiveTabs(_params, app) {
    await ensureInitialized(app);
    const live = bridge.getLiveState();
    const tabs = live.tabs || [];
    const keeperByExactUrl = new Map();
    const candidates = [];
    // Keep pinned and active tabs first so they become keepers and are never selected for closing.
    const ordered = [...tabs].sort((a, b) => (b.pinned - a.pinned) || (b.active - a.active) || (a.index - b.index));
    for (const t of ordered) {
      const exactUrl = String(t.url || '').trim();
      if (!exactUrl || !isStorableUrl(exactUrl)) continue;
      if (keeperByExactUrl.has(exactUrl)) {
        if (!t.pinned && !t.active) {
          candidates.push({
            id: t.id,
            title: t.title,
            url: exactUrl,
            windowId: t.windowId,
            keeperId: keeperByExactUrl.get(exactUrl),
          });
        }
      } else {
        keeperByExactUrl.set(exactUrl, t.id);
      }
    }
    return {
      snapshotGen: live.snapshotGen || 0,
      connectionEpoch: live.connectionEpoch || 0,
      count: candidates.length,
      tabs: candidates,
      candidates,
    };
  },

  // H06: Execute ONLY the confirmed intersection with current Chrome state — never expand the set!
  async dedupeLiveTabs({ confirmedCandidates = null, connectionEpoch = null } = {}, app) {
    await ensureInitialized(app);
    const live = bridge.getLiveState();
    if (!live.connected) throw new Error('Chrome extension is not connected');
    if (connectionEpoch != null && Number(connectionEpoch) !== Number(live.connectionEpoch || 0)) {
      throw new Error('Chrome connection changed since duplicate preview — please preview again');
    }

    let targets;
    if (Array.isArray(confirmedCandidates)) {
      const liveById = new Map((live.tabs || []).map((t) => [t.id, t]));
      targets = confirmedCandidates.filter((c) => {
        const cur = liveById.get(c.id);
        const keeper = liveById.get(c.keeperId);
        return cur && !cur.pinned && !cur.active && cur.url === c.url && keeper && keeper.url === c.url;
      });
    } else {
      const preview = await api.previewDedupeLiveTabs({}, app);
      targets = preview.candidates;
    }

    if (targets.length === 0) {
      return { requestedCount: 0, closedCount: 0, closedTabIds: [], skippedTabs: [], failedTabIds: [] };
    }
    const expectedTabs = targets.map((t) => ({
      id: t.id,
      url: t.url,
      keeperId: t.keeperId,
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
    // H02/H03: Atomically commit local update + durable sync intent, then flush via serialized dispatcher!
    const updated = db.updateBookmarkAtomicWithSync(id, patch);
    if (updated.space === 'bookmark' && bridge.isConnected()) {
      await bridge.flushBookmarkSyncQueue().catch(() => {});
    }
    app.push('data-changed', { scope: updated.space, at: Date.now() });
    return db.getItem(id) || updated;
  },

  async deleteItem({ id }, app) {
    await ensureInitialized(app);
    const res = db.deleteItemAtomicWithSync(id);
    if (!res.deleted) return { deleted: false };
    if (res.existing?.space === 'bookmark' && bridge.isConnected()) {
      await bridge.flushBookmarkSyncQueue().catch(() => {});
    }
    syncTaskbarUnreadBadge(db, app);
    app.push('data-changed', { scope: res.existing.space, at: Date.now() });
    return { deleted: true };
  },

  async moveInboxToBookmarks({ id, folderId = null }, app) {
    await ensureInitialized(app);
    const promoted = db.promoteInboxToBookmarkAtomic({
      itemId: id,
      folderId,
      chromeBookmarkId: null,
      enqueue: true,
    });
    if (bridge.isConnected()) {
      await bridge.flushBookmarkSyncQueue().catch(() => {});
    }
    app.push('data-changed', { scope: 'all', at: Date.now() });
    return db.getItem(id) || promoted;
  },

  // ── Chrome Bookmarks CRUD (Unified Atomic SQLite + Serialized Dispatcher — H02/H03) ──

  async createBookmark({ url, title, folderId = null, note = '' }, app) {
    await ensureInitialized(app);
    const item = db.createBookmarkItemAtomic({
      url,
      title,
      folderId,
      note,
      chromeBookmarkId: null,
      enqueue: true,
    });
    if (bridge.isConnected()) {
      await bridge.flushBookmarkSyncQueue().catch(() => {});
    }
    app.push('data-changed', { scope: 'bookmarks', at: Date.now() });
    return db.getItem(item.id) || item;
  },

  async createFolder({ space = 'inbox', name, parentId = null }, app) {
    await ensureInitialized(app);
    const cleanParentId = parentId === '__unsorted__' ? null : (parentId || null);

    if (space === 'bookmark') {
      const folder = db.createBookmarkFolderAtomic({
        name,
        parentId: cleanParentId,
        chromeBookmarkId: null,
        enqueue: true,
      });
      if (bridge.isConnected()) {
        await bridge.flushBookmarkSyncQueue().catch(() => {});
      }
      app.push('data-changed', { scope: 'bookmarks', at: Date.now() });
      return db.getFolder(folder.id) || folder;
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
    if (existing.chrome_bookmark_id && db.getProtectedChromeRootIds().has(String(existing.chrome_bookmark_id))) {
      throw new Error('Chrome root bookmark folders cannot be renamed');
    }
    const updated = db.renameBookmarkFolderAtomicWithSync(id, name);
    if (existing.space === 'bookmark' && bridge.isConnected()) {
      await bridge.flushBookmarkSyncQueue().catch(() => {});
    }
    app.push('data-changed', { scope: existing.space, at: Date.now() });
    return db.getFolder(id) || updated;
  },

  async moveFolder({ id, parentId = null }, app) {
    await ensureInitialized(app);
    if (id === '__unsorted__') throw new Error('The Unsorted folder cannot be moved');
    const cleanParentId = parentId === '__unsorted__' ? null : (parentId || null);
    const existing = db.getFolder(id);
    if (!existing) throw new Error('Folder not found');
    if (existing.chrome_bookmark_id && db.getProtectedChromeRootIds().has(String(existing.chrome_bookmark_id))) {
      throw new Error('Chrome root bookmark folders cannot be moved');
    }
    const updated = db.moveBookmarkFolderAtomicWithSync(id, cleanParentId);
    if (existing.space === 'bookmark' && bridge.isConnected()) {
      await bridge.flushBookmarkSyncQueue().catch(() => {});
    }
    app.push('data-changed', { scope: existing.space, at: Date.now() });
    return db.getFolder(id) || updated;
  },

  async moveBookmark({ id, folderId = null, beforeItemId = null, afterItemId = null }, app) {
    await ensureInitialized(app);
    const updated = db.moveBookmarkItemAtomicWithSync(id, { folderId, beforeItemId, afterItemId });
    if (updated.space === 'bookmark' && bridge.isConnected()) {
      await bridge.flushBookmarkSyncQueue().catch(() => {});
    }
    app.push('data-changed', { scope: 'bookmarks', at: Date.now() });
    return db.getItem(id) || updated;
  },

  async deleteFolder({ id }, app) {
    await ensureInitialized(app);
    if (id === '__unsorted__') throw new Error('The Unsorted folder cannot be deleted');
    const existing = db.getFolder(id);
    if (!existing) return { deleted: false };
    if (existing.chrome_bookmark_id && db.getProtectedChromeRootIds().has(String(existing.chrome_bookmark_id))) {
      throw new Error('Chrome root bookmark folders cannot be deleted');
    }
    db.deleteFolderAtomicWithSync(id);
    if (existing.space === 'bookmark' && bridge.isConnected()) {
      await bridge.flushBookmarkSyncQueue().catch(() => {});
    }
    app.push('data-changed', { scope: existing.space, at: Date.now() });
    return { deleted: true };
  },

  async syncBookmarksNow(_params, app) {
    await ensureInitialized(app);
    return bridge.syncBookmarksFull();
  },

  async confirmProfileReplacement({ profileId, forceDiscardPending = false }, app) {
    await ensureInitialized(app);
    return bridge.confirmProfileReplacement(profileId, { forceDiscardPending });
  },

  // v4 M03: Strict bookmark quarantine approval — requires exact displayed token,
  // never substitutes stored token, and reports disconnected / changed-set / rejected truthfully.
  async confirmLargeBookmarkRemoval({ approvalToken = '' } = {}, app) {
    await ensureInitialized(app);
    const token = String(approvalToken || '').trim();
    if (!token) {
      return { ok: false, rejected: true, reason: 'Missing bookmark deletion approval token' };
    }
    const q = parseJsonObjectSetting(db.getSetting('bookmark_quarantine_json', ''));
    if (!q?.deletionHash) {
      return { ok: false, rejected: true, reason: 'No quarantined bookmark deletion set to confirm' };
    }
    if (token !== q.deletionHash) {
      return {
        ok: false,
        quarantined: true,
        reason: 'Pending bookmark deletion set changed — please review the updated count',
        quarantine: q,
      };
    }
    if (!bridge.isConnected()) {
      return {
        ok: false,
        disconnected: true,
        reason: 'Chrome extension is disconnected — reconnect Chrome and try again',
      };
    }
    const res = await bridge.syncBookmarksFull({ approvalToken: token });
    if (!res) {
      return {
        ok: false,
        disconnected: !bridge.isConnected(),
        reason: 'Bookmark sync did not complete (Chrome extension may be disconnected)',
      };
    }
    if (res.quarantined) {
      return {
        ok: false,
        quarantined: true,
        reason: 'Pending bookmark deletion set changed during sync — review updated count',
        quarantine: res.quarantine || parseJsonObjectSetting(db.getSetting('bookmark_quarantine_json', '')),
      };
    }
    if (res.rejected) {
      return {
        ok: false,
        rejected: true,
        reason: res.reason || 'Chrome bookmark tree was rejected by integrity checks',
      };
    }
    app.push('data-changed', { scope: 'bookmarks', at: Date.now() });
    return { ok: true, result: res };
  },

  // v4 C02: Explicit user confirmation to associate a reviewed uncertain create with a Chrome ID.
  async confirmUncertainCreateAssociation({ id, chromeBookmarkId, reason = 'Confirmed by user in Settings' }, app) {
    await ensureInitialized(app);
    const res = db.confirmUncertainCreateAssociation(Number(id), String(chromeBookmarkId || ''), { reason });
    app.push('data-changed', { scope: 'bookmarks', at: Date.now() });
    return { ...res, counts: db.countSyncOps() };
  },

  // H03 (Review v5): Explicit user action to re-send a reviewed create with no candidate matches in Chrome.
  async requeueReviewedCreate({ id, reason = 'Requested Create in Chrome in Settings' }, app) {
    await ensureInitialized(app);
    const reqRes = db.requeueReviewedCreate(Number(id), { reason });
    let flush = null;
    if (bridge.isConnected()) {
      flush = await bridge.flushBookmarkSyncQueue();
    }
    app.push('data-changed', { scope: 'bookmarks', at: Date.now() });
    return { ok: true, ...reqRes, flush, counts: db.countSyncOps() };
  },

  // v4 H01 + v5 H05: Explicit user action to claim quarantined legacy ownerless bookmark mirror into current profile.
  async claimLegacyBookmarkArchive({ profileId = '' } = {}, app) {
    await ensureInitialized(app);
    const targetProfile = String(profileId || db.getSetting('paired_profile_id', '')).trim();
    if (!targetProfile) throw new Error('No paired Chrome profile to claim legacy bookmarks into');
    const res = db.claimLegacyBookmarkArchive(targetProfile);
    app.push('data-changed', { scope: 'bookmarks', at: Date.now() });
    return res;
  },

  async listSyncQueue(_params, app) {
    await ensureInitialized(app);
    const counts = db.countSyncOps();
    const ops = db.listSyncOps({ includeFailed: true });
    return { counts, ops };
  },

  async retryFailedSyncOps(_params, app) {
    await ensureInitialized(app);
    const before = db.countSyncOps();
    db.retryFailedSyncOps();
    try {
      const res = await bridge.syncBookmarksFull();
      const after = db.countSyncOps();
      app.push('data-changed', { scope: 'bookmarks', at: Date.now() });
      if (!res) {
        return {
          ok: false,
          disconnected: true,
          retriedCount: before.failed,
          flushed: 0,
          failed: after.failed,
          error: 'Chrome extension is disconnected — queued for next connection',
          counts: after,
        };
      }
      return {
        ok: res.ok !== false,
        retriedCount: before.failed,
        flushed: res.flush?.flushed || 0,
        failed: res.flush?.failed || 0,
        ...(res.reason ? { error: res.reason } : {}),
        counts: after,
      };
    } catch (err) {
      app.push('data-changed', { scope: 'bookmarks', at: Date.now() });
      return {
        ok: false,
        retriedCount: before.failed,
        error: String(err?.message || err),
        counts: db.countSyncOps(),
      };
    }
  },

  async dismissSyncOp({ id, reason = 'Dismissed by user in Settings' }, app) {
    await ensureInitialized(app);
    const res = db.dismissSyncOp(Number(id), { reason });
    app.push('data-changed', { scope: 'bookmarks', at: Date.now() });
    return { ...res, counts: db.countSyncOps() };
  },

  async updatePrivacySettings({ offlineNoBackgroundNetwork, thirdPartyFaviconLookup, backgroundHealthAudit }, app) {
    await ensureInitialized(app);
    if (offlineNoBackgroundNetwork !== undefined) {
      const nextOffline = !!offlineNoBackgroundNetwork;
      db.setSetting('offline_no_background_network', nextOffline ? 'true' : 'false');
      // v4 H02: Immediately abort in-flight background scanner/health requests when switching offline.
      if (nextOffline) {
        scanner?.abortBackgroundWork();
      }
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
    await Promise.resolve(app.setHideOnClose(!!enabled)).catch(() => {});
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
    syncTaskbarUnreadBadge(db, app);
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
    await withWebViewRetry(() =>
      app.win.open('reader', {
        page: 'reader.html',
        title: `Offline Reader — ${entry.title || entry.domain || ''}`.slice(0, 100),
        size: `${w}x${h}`,
        minSize: '360x420',
      })
    );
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

  async captureItemSnapshot({ itemId, background = false, allowNetworkInOffline = false }, app) {
    await ensureInitialized(app);
    return scanner.captureOfflineSnapshot(itemId, {
      background: !!background,
      allowNetworkInOffline: !!allowNetworkInOffline,
    });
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
    lastPreviewSpec = { url: cleanUrl, title: String(title || '') };
    const shortTitle = title ? `Chrome-Band Preview — ${title}` : `Chrome-Band Preview — ${cleanUrl}`;
    await withWebViewRetry(() =>
      app.win.open(winId, {
        page: cleanUrl,
        title: shortTitle.slice(0, 100),
        size: '980x720',
        minSize: '480x360',
      })
    );
    return { opened: true, windowId: winId };
  },

  // ── SQLite Storage Maintenance ─────────────────────────────────────────────

  async compactDatabase({ maxSnapshotsPerItem = 3, maxAgeDays = 30 } = {}, app) {
    await ensureInitialized(app);
    const result = db.compactAndPrune({ maxSnapshotsPerItem, maxAgeDays });
    app.push('data-changed', { scope: 'storage', at: Date.now() });
    return result;
  },

  // TinyJS v0.85.0: Capture a native PNG snapshot of a Chrome-Band window into self-contained ./data/logs/
  async captureDiagnosticSnapshot({ windowId = 'main', reveal = true } = {}, app) {
    await ensureInitialized(app);
    if (!resolvedDataDir) throw new Error('Portable data directory not ready');
    const logsDir = `${resolvedDataDir}/logs`;
    await tjs.makeDir(logsDir, { recursive: true });

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const cleanWin = String(windowId || 'main').replace(/[^a-zA-Z0-9_-]/g, '');
    const outPath = `${logsDir}/snapshot-${cleanWin || 'main'}-${stamp}.png`;
    const handle = (!windowId || windowId === 'main') ? app.win : app.window(windowId);
    if (!handle || typeof handle.snapshot !== 'function') {
      throw new Error('Window snapshot requires TinyJS v0.85.0+');
    }
    const shot = await handle.snapshot(outPath);

    // Keep at most 5 recent diagnostic snapshots so ./data/logs/ never grows unbounded
    try {
      const names = [];
      const dirIter = await tjs.readDir(logsDir);
      for await (const ent of dirIter) {
        if (ent?.name && /^snapshot-.*\.png$/i.test(ent.name)) names.push(ent.name);
      }
      names.sort().reverse();
      for (const oldName of names.slice(5)) {
        await tjs.remove(`${logsDir}/${oldName}`).catch(() => {});
      }
    } catch {
      // best-effort prune
    }

    const finalPath = shot?.path || outPath;
    if (reveal && app?.shell?.reveal) {
      await app.shell.reveal(finalPath).catch(() => {});
    }
    return {
      ok: true,
      path: finalPath,
      width: Number(shot?.width || 0),
      height: Number(shot?.height || 0),
    };
  },

  async openDiagnosticLogs(_params, app) {
    await ensureInitialized(app);
    if (!resolvedDataDir) throw new Error('Portable data directory not ready');
    const logsDir = `${resolvedDataDir}/logs`;
    const errorLogPath = `${logsDir}/errors.log`;
    await tjs.makeDir(logsDir, { recursive: true });
    try {
      await tjs.stat(errorLogPath);
    } catch {
      await tjs.writeFile(errorLogPath, enc.encode('# Chrome-Band self-contained diagnostic error log\n'));
    }
    if (app?.shell?.open) {
      await app.shell.open(logsDir.replace(/\//g, '\\'));
    }
    return { ok: true, logsDir, errorLogPath };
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

    const startUrlRev = Number(item.url_revision || 1);
    const res = await runPluggableSummarize({
      text: sourceText,
      type: summaryType,
      length: summaryLength,
      mode: 'article',
      context: `Webpage titled "${item.title}" (${item.domain || item.url})`,
    });

    // H05: Reject stale summary completion if the item's URL was edited while summarizing
    const updated = db.setItemSummary(itemId, res.summary, { expectedUrlRevision: startUrlRev });
    if (!updated) {
      throw new Error('Link URL changed while summarizing — discarded stale summary');
    }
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

  async getSemanticIndexData({ includeVectors = true, sinceUpdatedAt = 0 } = {}, app) {
    await ensureInitialized(app);
    const model = 'Xenova/bge-small-en-v1.5';
    const syncCursor = Date.now();
    const since = Number(sinceUpdatedAt) || 0;
    const items = db.listItemsForEmbedding({ sinceUpdatedAt: since });
    const allIds = db.listAllItemIds();
    const rows = includeVectors === false ? [] : db.listEmbeddings(model);
    return {
      model,
      syncCursor,
      incremental: includeVectors === false && since > 0,
      allIds,
      items,
      embeddings: rows.map((r) => ({
        itemId: r.item_id,
        textHash: r.text_hash || '',
        urlRevision: Number(r.url_revision || 1),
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
        urlRevision: e.urlRevision !== undefined && e.urlRevision !== null ? Number(e.urlRevision) : null,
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
