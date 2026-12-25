// Chrome-Band MV3 Service Worker
// Bridges Chrome Tabs, Tab Groups, and Bookmarks with the local TinyJS desktop app over 127.0.0.1.

const DEFAULT_PORT = 47821;
const KEEPALIVE_ALARM = 'chromeband-keepalive';
const RECOVERY_ALARM = 'chromeband-auto-recovery';

let ws = null;
let connected = false;
let reconnectTimer = null;
let heartbeatTimer = null;
let snapshotTimer = null;
let bookmarkNotifyTimer = null;
let activeBookmarkRpcDepth = 0;
let bookmarkDirtyDuringRpc = false;
const ownMutatedBookmarkIds = new Set();
const createdIdsDuringRpc = new Set();
const restoreOperations = new Map();
const activeRestoreOpIds = new Set();
const RESTORE_OP_TTL_MS = 6 * 3600 * 1000;
const MAX_STORED_RESTORE_OPS = 20;
let lastAutoConnectAttempt = 0;

function matchOpenTabUrl(tabUrl, targetUrl) {
  const a = String(tabUrl || '').trim();
  const b = String(targetUrl || '').trim();
  if (!a || !b) return false;
  if (a === b) return true;
  // H07: Never collapse non-empty SPA hash routes (#/a vs #/b or /app#/x vs /app).
  // Only treat trailing bare '#' as equivalent.
  return a.replace(/#$/, '') === b.replace(/#$/, '');
}

async function readResponseTextBounded(res, maxBytes = 2 * 1024 * 1024) {
  const contentLen = Number(res.headers?.get?.('content-length') || 0);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    try {
      await res.body?.cancel?.();
    } catch {
      // ignore cancel errors
    }
    throw new Error(`Response exceeded ${maxBytes} byte limit`);
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
        totalBytes += bytes.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Response exceeded ${maxBytes} byte limit`);
        }
        chunks.push(bytes);
      }
    } finally {
      try {
        reader.releaseLock?.();
      } catch {
        // ignore
      }
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(merged);
  }

  const text = await res.text();
  const byteLen = new TextEncoder().encode(text).byteLength;
  if (byteLen > maxBytes) {
    throw new Error(`Response exceeded ${maxBytes} byte limit`);
  }
  return text;
}

const RESTORE_KEY_PREFIX = 'cb_restore_op_';

function restoreStorageKey(opId) {
  return `${RESTORE_KEY_PREFIX}${String(opId)}`;
}

function computeTabsDigest(tabs = []) {
  const str = (tabs || []).map((t, i) => `${i}|${t?.window_key || t?.windowKey || 'win_0'}|${String(t?.url || '')}`).join('\n');
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

async function loadRestoreOpState(opId) {
  if (restoreOperations.has(opId)) return restoreOperations.get(opId);
  try {
    const store = chrome.storage?.session || chrome.storage?.local;
    if (!store) return null;
    const key = restoreStorageKey(opId);
    const data = await store.get({ [key]: null });
    const saved = data?.[key];
    if (!saved || typeof saved !== 'object') return null;
    const hydrated = {
      completedIndices: new Set(Array.isArray(saved.completedIndices) ? saved.completedIndices : []),
      windowIdByKey: new Map(Object.entries(saved.windowIdByKey || {})),
      tabIdsByIndex: new Map(
        Object.entries(saved.tabIdsByIndex || {}).map(([k, v]) => [Number(k), Number(v)])
      ),
      groupIdsByKey: new Map(Object.entries(saved.groupIdsByKey || {})),
      tabDigest: String(saved.tabDigest || ''),
      createdAt: Number(saved.createdAt || Date.now()),
    };
    restoreOperations.set(opId, hydrated);
    return hydrated;
  } catch {
    return null;
  }
}

async function pruneRestoreOpStorage(store) {
  if (!store || typeof store.get !== 'function' || typeof store.remove !== 'function') return;
  try {
    const all = await store.get(null);
    if (!all || typeof all !== 'object') return;
    const now = Date.now();
    const entries = [];
    const expiredKeys = [];
    for (const [k, v] of Object.entries(all)) {
      if (!k.startsWith(RESTORE_KEY_PREFIX)) continue;
      const createdAt = Number(v?.createdAt || 0);
      if (!createdAt || now - createdAt > RESTORE_OP_TTL_MS) {
        expiredKeys.push(k);
      } else {
        entries.push({ key: k, createdAt });
      }
    }
    entries.sort((a, b) => b.createdAt - a.createdAt);
    const overflowKeys = entries.slice(MAX_STORED_RESTORE_OPS).map((e) => e.key);
    const toRemove = [...expiredKeys, ...overflowKeys];
    if (toRemove.length > 0) {
      await store.remove(toRemove);
    }
  } catch {
    // non-fatal storage hygiene
  }
}

async function persistRestoreOpState(opId, opState) {
  restoreOperations.set(opId, opState);
  if (restoreOperations.size > MAX_STORED_RESTORE_OPS) {
    const oldest = restoreOperations.keys().next().value;
    restoreOperations.delete(oldest);
  }
  try {
    const store = chrome.storage?.session || chrome.storage?.local;
    if (!store) return false;
    // M04 (Review v3): Isolated per-operation storage key eliminates cross-session read-modify-write overwrites!
    const key = restoreStorageKey(opId);
    await store.set({
      [key]: {
        completedIndices: Array.from(opState.completedIndices),
        windowIdByKey: Object.fromEntries(opState.windowIdByKey.entries()),
        tabIdsByIndex: Object.fromEntries(opState.tabIdsByIndex.entries()),
        groupIdsByKey: Object.fromEntries(opState.groupIdsByKey.entries()),
        tabDigest: String(opState.tabDigest || ''),
        createdAt: opState.createdAt || Date.now(),
      },
    });
    return true;
  } catch {
    return false;
  }
}

async function safeDiscardVerifiedTabs(expectedTabs = []) {
  const discarded = [];
  const skippedTabs = [];
  const failedTabIds = [];

  for (const exp of expectedTabs) {
    const tabId = Number(exp?.id);
    if (!Number.isFinite(tabId)) continue;
    let live = null;
    try {
      live = await chrome.tabs.get(tabId);
    } catch {
      skippedTabs.push({ id: tabId, reason: 'already-closed' });
      continue;
    }
    if (!live) {
      skippedTabs.push({ id: tabId, reason: 'already-closed' });
      continue;
    }
    if (live.discarded) {
      skippedTabs.push({ id: tabId, reason: 'already-discarded' });
      continue;
    }
    if (exp.skipPinned !== false && live.pinned) {
      skippedTabs.push({ id: tabId, reason: 'pinned' });
      continue;
    }
    if (exp.skipActive !== false && live.active) {
      skippedTabs.push({ id: tabId, reason: 'active' });
      continue;
    }
    if (exp.skipAudible !== false && live.audible) {
      skippedTabs.push({ id: tabId, reason: 'audible' });
      continue;
    }
    if (exp.url) {
      const expectedUrl = String(exp.url).trim();
      const currentUrl = String(live.pendingUrl || live.url || '').trim();
      if ((live.pendingUrl && String(live.pendingUrl).trim() !== expectedUrl) || currentUrl !== expectedUrl) {
        skippedTabs.push({ id: tabId, reason: 'navigated' });
        continue;
      }
    }
    try {
      const t = await chrome.tabs.discard(tabId);
      if (t) discarded.push(t.id ?? tabId);
      else failedTabIds.push(tabId);
    } catch {
      failedTabIds.push(tabId);
    }
  }

  return {
    requested: expectedTabs.length,
    discarded,
    skippedTabs,
    failedTabIds,
  };
}

function isStorableUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (
    lower === 'about:blank' ||
    lower === 'about:newtab' ||
    lower === 'chrome://newtab/' ||
    lower === 'chrome://newtab' ||
    lower === 'edge://newtab/' ||
    lower === 'edge://newtab'
  ) {
    return false;
  }
  try {
    const u = new URL(trimmed);
    return !!u.protocol;
  } catch {
    return false;
  }
}

function generateOpId(prefix = 'op') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

async function getOrCreateProfileId() {
  const stored = await chrome.storage.local.get({ cb_profile_id: '' });
  if (stored.cb_profile_id) return String(stored.cb_profile_id);
  const pid = generateOpId('prof');
  await chrome.storage.local.set({ cb_profile_id: pid });
  return pid;
}

const debugState = {
  phase: 'init',
  lastError: '',
  lastCloseCode: null,
  lastCloseReason: '',
  lastAttemptAt: null,
  lastConnectedAt: null,
  reconnectAttempts: 0,
  healthProbe: null,
  authProbe: null,
  logs: [],
};

function addDebugLog(level, message) {
  const now = new Date();
  const ts = now.toTimeString().slice(0, 8);
  debugState.logs.push({ ts, level, message: String(message) });
  if (debugState.logs.length > 20) {
    debugState.logs.shift();
  }
}

function maskToken(token) {
  if (!token) return '(none)';
  if (token.length <= 10) return `${token.slice(0, 2)}…(${token.length} chars)`;
  return `${token.slice(0, 6)}…${token.slice(-4)} (${token.length} chars)`;
}

function wsReadyStateName(socket) {
  if (!socket) return 'NONE';
  return ['CONNECTING (0)', 'OPEN (1)', 'CLOSING (2)', 'CLOSED (3)'][socket.readyState] || String(socket.readyState);
}

function ensureConnectedSoon() {
  if (connected) return;
  const now = Date.now();
  if (now - lastAutoConnectAttempt < 3000) return;
  lastAutoConnectAttempt = now;
  connect(false).catch(() => {});
}

async function getConfig() {
  const stored = await chrome.storage.local.get({ port: DEFAULT_PORT, token: '' });
  return {
    port: Number(stored.port) || DEFAULT_PORT,
    token: String(stored.token || '').trim(),
  };
}

function updateBadge(isConnected, reason = '', isError = false) {
  chrome.action.setBadgeText({ text: isConnected ? '' : '!' }).catch(() => {});
  if (chrome.action.setBadgeTextColor) {
    chrome.action.setBadgeTextColor({ color: '#ffffff' }).catch(() => {});
  }
  if (!isConnected) {
    chrome.action.setBadgeBackgroundColor({ color: isError ? '#dc2626' : '#d97706' }).catch(() => {});
    chrome.action.setTitle({
      title: `Chrome-Band — Disconnected${reason ? `: ${reason}` : ''}`,
    }).catch(() => {});
  } else {
    chrome.action.setTitle({
      title: 'Chrome-Band — Connected',
    }).catch(() => {});
  }
}

async function runConnectionProbe(port, token) {
  let healthProbe = { ok: false, status: null, detail: 'Not checked' };
  let authProbe = { ok: false, status: null, detail: 'Skipped' };

  try {
    const hRes = await fetch(`http://127.0.0.1:${port}/health`, { cache: 'no-store' });
    const hJson = await hRes.json().catch(() => null);
    healthProbe = {
      ok: hRes.ok && !!hJson?.ok,
      status: hRes.status,
      detail: hRes.ok ? `${hJson?.app || 'Server'} v${hJson?.version || '?'} reachable` : `HTTP ${hRes.status}`,
    };
  } catch (err) {
    healthProbe = {
      ok: false,
      status: null,
      detail: `Unreachable on 127.0.0.1:${port} (${err?.message || err}) — is Chrome-Band running?`,
    };
  }

  if (healthProbe.ok) {
    if (!token) {
      authProbe = { ok: false, status: null, detail: 'No pairing token saved in extension' };
    } else {
      try {
        const aRes = await fetch(`http://127.0.0.1:${port}/api/ping`, {
          headers: { 'X-Chrome-Band-Token': token },
          cache: 'no-store',
        });
        const aJson = await aRes.json().catch(() => ({}));
        authProbe = {
          ok: aRes.ok && !!aJson?.paired,
          status: aRes.status,
          detail: aRes.ok ? 'Token accepted' : (aJson?.error || `HTTP ${aRes.status} — token mismatch`),
        };
      } catch (err) {
        authProbe = { ok: false, status: null, detail: String(err?.message || err) };
      }
    }
  }

  debugState.healthProbe = healthProbe;
  debugState.authProbe = authProbe;

  if (!healthProbe.ok) {
    debugState.lastError = healthProbe.detail;
  } else if (!authProbe.ok) {
    debugState.lastError = authProbe.detail;
  }

  return { healthProbe, authProbe };
}

function getDebugSnapshot(cfg) {
  return {
    phase: debugState.phase,
    connected,
    endpoint: `ws://127.0.0.1:${cfg.port}/ws`,
    port: cfg.port,
    tokenPreview: maskToken(cfg.token),
    wsReadyState: wsReadyStateName(ws),
    lastError: debugState.lastError,
    lastCloseCode: debugState.lastCloseCode,
    lastCloseReason: debugState.lastCloseReason,
    lastAttemptAt: debugState.lastAttemptAt,
    lastConnectedAt: debugState.lastConnectedAt,
    reconnectAttempts: debugState.reconnectAttempts,
    healthProbe: debugState.healthProbe,
    authProbe: debugState.authProbe,
    extensionVersion: chrome.runtime.getManifest().version,
    logs: [...debugState.logs],
  };
}

function sendJson(obj) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(obj));
    return true;
  } catch {
    return false;
  }
}

function startHeartbeat() {
  stopHeartbeat();
  // Active WebSocket traffic every 5s keeps Chrome MV3 service workers alive indefinitely
  // (well under Chrome's 30s idle suspension timer) with negligible overhead.
  heartbeatTimer = setInterval(() => {
    if (connected && ws && ws.readyState === WebSocket.OPEN) {
      sendJson({ type: 'ping', t: Date.now() });
    }
  }, 5000);
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

async function connect(force = false) {
  const { port, token } = await getConfig();
  debugState.lastAttemptAt = Date.now();

  if (!token) {
    stopHeartbeat();
    connected = false;
    debugState.phase = 'unpaired';
    debugState.lastError = 'No pairing token saved. Copy token from Chrome-Band Settings.';
    addDebugLog('warn', 'Cannot connect: no pairing token saved');
    updateBadge(false, 'No pairing token saved', false);
    return false;
  }

  if (ws && !force && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return true;
  }

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  const prev = ws;
  ws = null;
  if (prev) {
    try {
      prev.close();
    } catch {
      // ignore
    }
  }

  debugState.phase = 'connecting';
  debugState.reconnectAttempts++;
  addDebugLog('info', `Connecting to ws://127.0.0.1:${port}/ws (attempt #${debugState.reconnectAttempts})`);

  const wsUrl = `ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`;
  let socket;
  try {
    socket = new WebSocket(wsUrl);
  } catch (err) {
    connected = false;
    debugState.phase = 'error';
    debugState.lastError = `WebSocket init failed: ${err?.message || err}`;
    addDebugLog('error', debugState.lastError);
    updateBadge(false, debugState.lastError, true);
    scheduleReconnect();
    return false;
  }

  ws = socket;

  socket.addEventListener('open', async () => {
    if (ws !== socket) {
      try { socket.close(); } catch {}
      return;
    }
    connected = true;
    debugState.phase = 'connected';
    debugState.lastError = '';
    debugState.lastCloseCode = null;
    debugState.lastCloseReason = '';
    debugState.lastConnectedAt = Date.now();
    debugState.reconnectAttempts = 0;
    addDebugLog('ok', `Connected to 127.0.0.1:${port}`);
    updateBadge(true);
    startHeartbeat();
    const profileId = await getOrCreateProfileId();
    sendJson({ type: 'hello', version: chrome.runtime.getManifest().version, profileId });
    await pushTabsSnapshot();
    // Note (R04): Do NOT push unsolicited bookmarks.tree on open — desktop runs serialized
    // flushBookmarkSyncQueue() -> requestBookmarkSync() on hello so startup never races offline replay.
  });

  socket.addEventListener('message', async (ev) => {
    if (ws !== socket) return;
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg?.type === 'ping') {
      sendJson({ type: 'pong', t: Date.now() });
      return;
    }
    if (msg?.type === 'pong') {
      return;
    }
    if (msg?.type === 'error') {
      debugState.lastError = msg.message || msg.code || 'Bridge rejected connection';
      addDebugLog('error', debugState.lastError);
      updateBadge(false, debugState.lastError, true);
      return;
    }
    if (msg?.type === 'rpc.call') {
      await handleRpcCall(msg);
    }
  });

  socket.addEventListener('close', (ev) => {
    if (ws !== socket) return; // Ignore stale socket close events!
    connected = false;
    ws = null;
    stopHeartbeat();
    debugState.phase = 'disconnected';
    debugState.lastCloseCode = ev?.code ?? null;
    debugState.lastCloseReason = ev?.reason || '';
    const closeMsg = `WebSocket closed (code ${ev?.code ?? '?'}${ev?.reason ? `: ${ev.reason}` : ''})`;
    if (!debugState.lastError) debugState.lastError = closeMsg;
    addDebugLog('warn', closeMsg);
    updateBadge(false, closeMsg, true);
    runConnectionProbe(port, token).catch(() => {});
    scheduleReconnect();
  });

  socket.addEventListener('error', () => {
    if (ws !== socket) return;
    connected = false;
    debugState.phase = 'error';
    addDebugLog('error', `WebSocket transport error on 127.0.0.1:${port}`);
    updateBadge(false, `Connection error on 127.0.0.1:${port}`, true);
  });

  return true;
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect(false).catch(() => {});
  }, 4000);
}

async function collectChromeTabState() {
  const [windows, tabs, groups] = await Promise.all([
    chrome.windows.getAll({ populate: false }),
    chrome.tabs.query({}),
    chrome.tabGroups ? chrome.tabGroups.query({}) : Promise.resolve([]),
  ]);

  return {
    windows: windows.map((w) => ({
      id: w.id,
      focused: w.focused,
      incognito: w.incognito,
      type: w.type,
    })),
    groups: groups.map((g) => ({
      id: g.id,
      windowId: g.windowId,
      title: g.title || '',
      color: g.color || 'grey',
      collapsed: !!g.collapsed,
    })),
    tabs: tabs.map((t) => ({
      id: t.id,
      windowId: t.windowId,
      index: t.index,
      title: t.title || t.url || 'Untitled',
      url: t.url || t.pendingUrl || '',
      favIconUrl: t.favIconUrl || '',
      active: !!t.active,
      pinned: !!t.pinned,
      discarded: !!t.discarded,
      audible: !!t.audible,
      lastAccessed: t.lastAccessed || null,
      groupId: t.groupId ?? -1,
    })),
  };
}

async function pushTabsSnapshot() {
  if (!connected) return;
  const state = await collectChromeTabState();
  sendJson({ type: 'tabs.snapshot', ...state });
}

function scheduleTabsSnapshot() {
  ensureConnectedSoon();
  if (snapshotTimer) clearTimeout(snapshotTimer);
  snapshotTimer = setTimeout(() => {
    snapshotTimer = null;
    pushTabsSnapshot().catch(() => {});
  }, 220);
}

async function pushAutoRecoverySnapshot(label = 'Chrome Auto Snapshot') {
  if (!connected) return;
  const state = await collectChromeTabState();
  const groupMap = new Map(state.groups.map((g) => [g.id, g]));
  const tabs = state.tabs
    .filter((t) => isStorableUrl(t.url))
    .map((t) => {
      const grp = t.groupId >= 0 ? groupMap.get(t.groupId) : null;
      return {
        windowKey: `win_${t.windowId}`,
        groupKey: t.groupId >= 0 ? `grp_${t.windowId}_${t.groupId}` : '',
        groupTitle: grp?.title || '',
        groupColor: grp?.color || '',
        index: t.index,
        url: t.url,
        title: t.title,
        favIconUrl: t.favIconUrl,
        pinned: t.pinned,
      };
    });
  if (tabs.length === 0) return;
  sendJson({ type: 'tabs.autoRecovery', name: label, tabs });
}

async function pushBookmarkTree() {
  if (!connected) return;
  const tree = await chrome.bookmarks.getTree();
  sendJson({ type: 'bookmarks.tree', tree });
}

// R04: Track exact in-flight desktop mutations (including newly-minted IDs from bookmarks.create!)
// so desktop creates never fire redundant full-tree pushes while concurrent Chrome edits are never dropped.
function handleChromeBookmarkEvent(changedId = null, { isCreateEvent = false } = {}) {
  const cid = changedId != null ? String(changedId) : null;
  if (activeBookmarkRpcDepth > 0) {
    if (isCreateEvent && cid) {
      createdIdsDuringRpc.add(cid);
    } else if (!cid || !ownMutatedBookmarkIds.has(cid)) {
      bookmarkDirtyDuringRpc = true;
    }
    return;
  }
  if (cid && ownMutatedBookmarkIds.has(cid)) {
    ownMutatedBookmarkIds.delete(cid);
    return;
  }
  scheduleBookmarkChanged();
}

function scheduleBookmarkChanged() {
  if (bookmarkNotifyTimer) clearTimeout(bookmarkNotifyTimer);
  bookmarkNotifyTimer = setTimeout(() => {
    bookmarkNotifyTimer = null;
    pushBookmarkTree().catch(() => {});
  }, 180);
}

async function withBookmarkRpcTracking(targetId, fn) {
  activeBookmarkRpcDepth++;
  if (targetId != null) ownMutatedBookmarkIds.add(String(targetId));
  try {
    const res = await fn();
    if (res?.id != null) {
      const resId = String(res.id);
      createdIdsDuringRpc.delete(resId);
      ownMutatedBookmarkIds.add(resId);
      setTimeout(() => ownMutatedBookmarkIds.delete(resId), 400);
    }
    return res;
  } finally {
    if (targetId != null) {
      setTimeout(() => ownMutatedBookmarkIds.delete(String(targetId)), 400);
    }
    activeBookmarkRpcDepth = Math.max(0, activeBookmarkRpcDepth - 1);
    if (activeBookmarkRpcDepth === 0) {
      const hasForeignCreates = createdIdsDuringRpc.size > 0;
      createdIdsDuringRpc.clear();
      if (bookmarkDirtyDuringRpc || hasForeignCreates) {
        bookmarkDirtyDuringRpc = false;
        scheduleBookmarkChanged();
      }
    }
  }
}

async function captureSelectionFromTab(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const sel = window.getSelection ? window.getSelection().toString().trim() : '';
        return sel.slice(0, 1000);
      },
    });
    return results?.[0]?.result || '';
  } catch {
    return '';
  }
}

async function extractPageTextFromTab(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const root = document.querySelector('article, main, [role="main"]') || document.body;
        if (!root) return '';
        const clone = root.cloneNode(true);
        for (const el of clone.querySelectorAll('script, style, noscript, nav, footer, aside, iframe, svg')) {
          el.remove();
        }
        const text = (clone.innerText || clone.textContent || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
        return text.slice(0, 14000);
      },
    });
    return results?.[0]?.result || '';
  } catch {
    return '';
  }
}

let offscreenIdleTimer = null;

function scheduleOffscreenIdleClose() {
  if (offscreenIdleTimer) clearTimeout(offscreenIdleTimer);
  offscreenIdleTimer = setTimeout(() => {
    offscreenIdleTimer = null;
    if (chrome.offscreen?.closeDocument) {
      chrome.offscreen.closeDocument().catch(() => {});
    }
  }, 60000);
}

async function ensureOffscreenDocument() {
  if (!chrome.offscreen?.createDocument) {
    throw new Error('Chrome offscreen API unavailable (reload the Chrome-Band extension in chrome://extensions).');
  }
  const offscreenUrl = chrome.runtime.getURL('offscreen.html');
  if (chrome.runtime.getContexts) {
    const existing = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [offscreenUrl],
    });
    if (existing.length > 0) return;
  }
  try {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['DOM_PARSER'],
      justification: 'Run Chrome Built-in Summarizer API (Gemini Nano) locally for Chrome-Band.',
    });
  } catch (err) {
    if (!String(err?.message || err).includes('Only a single offscreen document')) {
      throw err;
    }
  }
}

async function callOffscreen(type, payload = {}) {
  await ensureOffscreenDocument();
  scheduleOffscreenIdleClose();
  const res = await chrome.runtime.sendMessage({
    target: 'offscreen',
    type,
    ...payload,
  });
  if (!res?.ok) {
    throw new Error(res?.error || 'Offscreen AI worker returned no response');
  }
  return res;
}

// R01: Always use authenticated HTTP POST with an idempotent opId and wait for DB commit receipt
// before ever closing tabs in Chrome!
async function commitStashViaHttp(payload) {
  const { port, token } = await getConfig();
  if (!token) throw new Error('Not paired with Chrome-Band');
  const opId = payload.opId || generateOpId('stash');
  const res = await fetch(`http://127.0.0.1:${port}/api/stash`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Chrome-Band-Token': token,
    },
    body: JSON.stringify({ ...payload, opId }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok || !data.committed || !data.count) {
    throw new Error(data.error || `Stash commit failed (HTTP ${res.status})`);
  }
  return data;
}

async function commitSessionViaHttp(payload) {
  const { port, token } = await getConfig();
  if (!token) throw new Error('Not paired with Chrome-Band');
  const opId = payload.opId || generateOpId('sess');
  const res = await fetch(`http://127.0.0.1:${port}/api/session`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Chrome-Band-Token': token,
    },
    body: JSON.stringify({ ...payload, opId }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok || !data.committed || !data.sessionId) {
    throw new Error(data.error || `Session commit failed (HTTP ${res.status})`);
  }
  return data;
}

// R05: Re-read each tab in Chrome before removing; skip navigated, pinned, active, or audible tabs as configured!
async function safeCloseVerifiedTabs(expectedTabs = []) {
  const closedTabIds = [];
  const skippedTabs = [];
  const failedTabIds = [];

  for (const exp of expectedTabs) {
    const tabId = Number(exp?.id);
    if (!Number.isFinite(tabId)) continue;
    let live = null;
    try {
      live = await chrome.tabs.get(tabId);
    } catch {
      skippedTabs.push({ id: tabId, reason: 'already-closed' });
      continue;
    }
    if (!live) {
      skippedTabs.push({ id: tabId, reason: 'already-closed' });
      continue;
    }
    if (exp.skipPinned !== false && live.pinned) {
      skippedTabs.push({ id: tabId, reason: 'pinned' });
      continue;
    }
    if (exp.skipActive && live.active) {
      skippedTabs.push({ id: tabId, reason: 'active' });
      continue;
    }
    if (exp.skipAudible && live.audible) {
      skippedTabs.push({ id: tabId, reason: 'audible' });
      continue;
    }
    const currentUrl = String(live.pendingUrl || live.url || '').trim();
    if (exp.url) {
      const expectedUrl = String(exp.url).trim();
      if ((live.pendingUrl && String(live.pendingUrl).trim() !== expectedUrl) || currentUrl !== expectedUrl) {
        skippedTabs.push({ id: tabId, reason: 'navigated' });
        continue;
      }
    }
    if (exp.keeperId != null) {
      let keeper = null;
      try {
        keeper = await chrome.tabs.get(Number(exp.keeperId));
      } catch {
        keeper = null;
      }
      const keeperUrl = keeper ? String(keeper.pendingUrl || keeper.url || '').trim() : '';
      if (!keeper || (exp.url && keeperUrl !== String(exp.url).trim())) {
        skippedTabs.push({ id: tabId, reason: 'keeper-missing' });
        continue;
      }
    }
    try {
      await chrome.tabs.remove(tabId);
      closedTabIds.push(tabId);
    } catch {
      failedTabIds.push(tabId);
    }
  }

  return {
    closed: closedTabIds.length,
    closedTabIds,
    skippedTabs,
    failedTabIds,
  };
}

async function resolveDefaultChromeBookmarkRootId() {
  try {
    const tree = await chrome.bookmarks.getTree();
    const root = Array.isArray(tree) ? tree.find((n) => String(n?.id) === '0') : null;
    const kids = Array.isArray(root?.children) ? root.children.filter((c) => !c?.url) : [];
    const pick =
      kids.find((c) => c.folderType === 'bookmarks-bar' && c.syncing) ||
      kids.find((c) => c.folderType === 'bookmarks-bar') ||
      kids.find((c) => String(c.id) === '1') ||
      kids.find((c) => c.folderType === 'other' && c.syncing) ||
      kids.find((c) => c.folderType === 'other' || String(c.id) === '2') ||
      kids[0];
    return pick ? String(pick.id) : '1';
  } catch {
    return '1';
  }
}

async function handleRpcCall({ id, action, payload }) {
  try {
    let result = null;
    switch (action) {
      case 'tabs.requestSnapshot': {
        await pushTabsSnapshot();
        result = { ok: true };
        break;
      }
      case 'tabs.focus': {
        if (payload.windowId != null) {
          await chrome.windows.update(payload.windowId, { focused: true }).catch(() => {});
        }
        await chrome.tabs.update(payload.tabId, { active: true });
        result = { ok: true };
        break;
      }
      case 'tabs.close': {
        if (Array.isArray(payload.expectedTabs)) {
          result = await safeCloseVerifiedTabs(payload.expectedTabs);
        } else {
          const ids = Array.isArray(payload.tabIds) ? payload.tabIds : [payload.tabId];
          const closedTabIds = [];
          const failedTabIds = [];
          for (const tid of ids) {
            try {
              await chrome.tabs.remove(tid);
              closedTabIds.push(tid);
            } catch {
              failedTabIds.push(tid);
            }
          }
          result = { closed: closedTabIds.length, closedTabIds, skippedTabs: [], failedTabIds };
        }
        break;
      }
      case 'tabs.discard': {
        if (Array.isArray(payload.expectedTabs)) {
          result = await safeDiscardVerifiedTabs(payload.expectedTabs);
        } else {
          const ids = Array.isArray(payload.tabIds) ? payload.tabIds : [payload.tabId];
          const discarded = [];
          const failedTabIds = [];
          for (const tabId of ids) {
            try {
              const t = await chrome.tabs.discard(tabId);
              if (t) discarded.push(t.id ?? tabId);
              else failedTabIds.push(tabId);
            } catch {
              failedTabIds.push(tabId);
            }
          }
          result = { requested: ids.length, discarded, skippedTabs: [], failedTabIds };
        }
        scheduleTabsSnapshot();
        break;
      }
      case 'tabs.open': {
        const created = await chrome.tabs.create({ url: payload.url, active: payload.active !== false });
        result = { id: created.id, windowId: created.windowId };
        break;
      }
      case 'sessions.restore': {
        const tabs = Array.isArray(payload.tabs) ? payload.tabs : [];
        const opId = String(payload.operationId || generateOpId('rst'));
        if (tabs.length === 0) {
          result = { operationId: opId, requested: 0, opened: 0, restored: 0, skipped: 0, failed: 0, failures: [] };
          break;
        }
        if (activeRestoreOpIds.has(opId)) {
          throw new Error('Restore is already in progress for this operation');
        }
        activeRestoreOpIds.add(opId);

        try {
          // Track durable progress per isolated operationId key in chrome.storage.session (M04/M01/R10)
          const tabDigest = computeTabsDigest(tabs);
          let opState = await loadRestoreOpState(opId);
          let resumePersisted = true;
          if (!opState) {
            opState = {
              completedIndices: new Set(),
              windowIdByKey: new Map(),
              tabIdsByIndex: new Map(),
              groupIdsByKey: new Map(),
              tabDigest,
              createdAt: Date.now(),
            };
            resumePersisted = await persistRestoreOpState(opId, opState);
          } else if (opState.tabDigest && opState.tabDigest !== tabDigest) {
            throw new Error(`Restore operationId "${opId}" was reused with a different session tab list`);
          }

          // Group indexed tabs by window_key
          const byWindow = new Map();
          tabs.forEach((t, globalIdx) => {
            const wk = t.window_key || t.windowKey || 'win_0';
            if (!byWindow.has(wk)) byWindow.set(wk, []);
            byWindow.get(wk).push({ meta: t, globalIdx });
          });

          let opened = 0;
          let skipped = 0;
          let failed = 0;
          const failures = [];

          for (const [wk, winEntries] of byWindow.entries()) {
            let targetWindowId = opState.windowIdByKey.get(wk) ?? null;
            if (targetWindowId != null) {
              const existingWin = await chrome.windows.get(targetWindowId).catch(() => null);
              if (!existingWin) {
                targetWindowId = null;
                opState.windowIdByKey.delete(wk);
              }
            }
            const createdTabs = [];

            for (const entry of winEntries) {
              if (opState.completedIndices.has(entry.globalIdx)) {
                skipped++;
                continue;
              }
              const item = entry.meta;
              try {
                let tabObj = null;
                if (payload.openInNewWindow !== false && targetWindowId == null) {
                  const win = await chrome.windows.create({ url: item.url, focused: true });
                  targetWindowId = win.id;
                  opState.windowIdByKey.set(wk, targetWindowId);
                  tabObj = win.tabs?.[0] || null;
                  if (tabObj && item.pinned) {
                    await chrome.tabs.update(tabObj.id, { pinned: true }).catch(() => {});
                  }
                } else {
                  tabObj = await chrome.tabs.create({
                    windowId: targetWindowId ?? undefined,
                    url: item.url,
                    pinned: !!item.pinned,
                    active: false,
                  });
                  if (targetWindowId == null && tabObj?.windowId != null) {
                    targetWindowId = tabObj.windowId;
                    opState.windowIdByKey.set(wk, targetWindowId);
                  }
                }
                if (tabObj) {
                  opState.completedIndices.add(entry.globalIdx);
                  opState.tabIdsByIndex.set(entry.globalIdx, tabObj.id);
                  const savedOk = await persistRestoreOpState(opId, opState);
                  if (!savedOk) resumePersisted = false;
                  createdTabs.push({ tab: tabObj, meta: item });
                  opened++;
                } else {
                  failed++;
                  failures.push({ url: item.url, error: 'Chrome did not return created tab' });
                }
              } catch (err) {
                failed++;
                failures.push({ url: item.url, error: String(err?.message || err) });
              }
            }

            // Reconstruct Chrome Tab Groups across BOTH prior and newly restored tabs in this window (M01/R11)
            if (chrome.tabs.group && chrome.tabGroups && (createdTabs.length > 0 || opState.tabIdsByIndex.size > 0)) {
              const groupBuckets = new Map();
              for (const entry of winEntries) {
                const tabId = opState.tabIdsByIndex.get(entry.globalIdx);
                if (tabId == null) continue;
                const gKey = entry.meta.group_key || entry.meta.groupKey || '';
                const gTitle = entry.meta.group_title || entry.meta.groupTitle || '';
                const gColor = entry.meta.group_color || entry.meta.groupColor || '';
                if (!gKey && !gTitle && !gColor) continue;
                const liveTab = await chrome.tabs.get(tabId).catch(() => null);
                if (!liveTab || liveTab.pinned) continue;
                if (targetWindowId != null && liveTab.windowId !== targetWindowId) continue;
                const bucketKey = `${wk}::${gKey || `${gTitle}::${gColor}`}`;
                if (!groupBuckets.has(bucketKey)) groupBuckets.set(bucketKey, { title: gTitle, color: gColor, tabIds: [] });
                groupBuckets.get(bucketKey).tabIds.push(tabId);
              }
              for (const [bucketKey, bucket] of groupBuckets.entries()) {
                if (bucket.tabIds.length === 0) continue;
                try {
                  let existingGroupId = opState.groupIdsByKey.get(bucketKey);
                  if (existingGroupId != null) {
                    const existingGrp = await chrome.tabGroups.get(existingGroupId).catch(() => null);
                    if (!existingGrp) existingGroupId = null;
                  }
                  const gid = existingGroupId != null
                    ? await chrome.tabs.group({ groupId: existingGroupId, tabIds: bucket.tabIds })
                    : await chrome.tabs.group({
                        tabIds: bucket.tabIds,
                        createProperties: targetWindowId ? { windowId: targetWindowId } : undefined,
                      });
                  opState.groupIdsByKey.set(bucketKey, gid);
                  await chrome.tabGroups.update(gid, {
                    title: bucket.title,
                    color: bucket.color || 'grey',
                  });
                } catch {
                  // ignore grouping failure on pinned/closed tabs
                }
              }
              const savedOk = await persistRestoreOpState(opId, opState);
              if (!savedOk) resumePersisted = false;
            }
          }
          result = {
            operationId: opId,
            requested: tabs.length,
            opened,
            restored: opened,
            skipped,
            failed,
            failures,
            resumePersisted,
          };
          pruneRestoreOpStorage(chrome.storage?.session || chrome.storage?.local).catch(() => {});
        } finally {
          activeRestoreOpIds.delete(opId);
        }
        break;
      }
      case 'bookmarks.getTree': {
        result = await chrome.bookmarks.getTree();
        break;
      }
      case 'bookmarks.getSubTree': {
        result = await chrome.bookmarks.getSubTree(String(payload.id));
        break;
      }
      case 'bookmarks.create': {
        const fallbackParent = payload.parentId ? String(payload.parentId) : await resolveDefaultChromeBookmarkRootId();
        result = await withBookmarkRpcTracking(null, () => {
          const createArgs = {
            parentId: fallbackParent,
            title: payload.title || '',
          };
          if (payload.url) createArgs.url = payload.url;
          return chrome.bookmarks.create(createArgs);
        });
        break;
      }
      case 'bookmarks.update': {
        result = await withBookmarkRpcTracking(payload.id, () => {
          const changes = {};
          if (payload.title !== undefined) changes.title = payload.title;
          if (payload.url !== undefined) changes.url = payload.url;
          return chrome.bookmarks.update(String(payload.id), changes);
        });
        break;
      }
      case 'bookmarks.move': {
        const fallbackParent = payload.parentId ? String(payload.parentId) : await resolveDefaultChromeBookmarkRootId();
        result = await withBookmarkRpcTracking(payload.id, async () => {
          const movingId = String(payload.id);
          let dest = { parentId: fallbackParent };

          if (payload.beforeChromeId || payload.afterChromeId) {
            const refId = String(payload.beforeChromeId || payload.afterChromeId);
            const [refNode] = await chrome.bookmarks.get(refId).catch(() => []);
            const [movingNode] = await chrome.bookmarks.get(movingId).catch(() => []);
            if (refNode) {
              dest.parentId = String(refNode.parentId || dest.parentId);
              let targetIndex = refNode.index + (payload.afterChromeId ? 1 : 0);
              if (movingNode && String(movingNode.parentId) === dest.parentId && movingNode.index < targetIndex) {
                targetIndex = Math.max(0, targetIndex - 1);
              }
              dest.index = targetIndex;
            }
          } else if (typeof payload.index === 'number') {
            dest.index = payload.index;
          }

          return chrome.bookmarks.move(movingId, dest);
        });
        break;
      }
      case 'bookmarks.remove': {
        await withBookmarkRpcTracking(payload.id, () => chrome.bookmarks.remove(String(payload.id)));
        result = { removed: true };
        break;
      }
      case 'bookmarks.removeTree': {
        await withBookmarkRpcTracking(payload.id, () => chrome.bookmarks.removeTree(String(payload.id)));
        result = { removed: true };
        break;
      }
      case 'scanner.fetchPage': {
        const targetUrl = String(payload.url || '').trim();
        const selector = String(payload.cssSelector || '').trim();
        const timeoutMs = Math.min(30000, Math.max(1000, Number(payload.timeoutMs) || 10000));
        const maxBytes = Math.min(5 * 1024 * 1024, Math.max(65536, Number(payload.maxBytes) || 2 * 1024 * 1024));
        let text = '';
        let via = 'fetch';

        // Prefer live DOM of an already-open exact-URL matching tab (handles SPAs + auth-walled pages without collapsing hash routes — H07)
        if (payload.useOpenTab && targetUrl) {
          const allTabs = await chrome.tabs.query({});
          const match = allTabs.find((t) => t.url && matchOpenTabUrl(t.url, targetUrl));
          if (match?.id) {
            try {
              const resArr = await chrome.scripting.executeScript({
                target: { tabId: match.id },
                args: [selector],
                func: (sel) => {
                  if (sel) {
                    const targetEl = document.querySelector(sel);
                    if (!targetEl) return { matched: false, text: '' };
                    const clone = targetEl.cloneNode(true);
                    for (const n of clone.querySelectorAll('script, style, noscript, nav, footer, aside, iframe, svg')) {
                      n.remove();
                    }
                    return {
                      matched: true,
                      text: (clone.innerText || clone.textContent || '')
                        .replace(/[ \t]+/g, ' ')
                        .replace(/\n{3,}/g, '\n\n')
                        .trim()
                        .slice(0, 16000),
                    };
                  }
                  const root = document.querySelector('article, main, [role="main"]') || document.body;
                  if (!root) return { matched: false, text: '' };
                  const clone = root.cloneNode(true);
                  for (const n of clone.querySelectorAll('script, style, noscript, nav, footer, aside, iframe, svg')) {
                    n.remove();
                  }
                  return {
                    matched: true,
                    text: (clone.innerText || clone.textContent || '')
                      .replace(/[ \t]+/g, ' ')
                      .replace(/\n{3,}/g, '\n\n')
                      .trim()
                      .slice(0, 16000),
                  };
                },
              });
              const liveRes = resArr?.[0]?.result;
              if (selector && liveRes && !liveRes.matched) {
                // H07: Strict selector mode — do NOT fall back to full page text
                result = {
                  ok: false,
                  status: 200,
                  text: '',
                  via: 'open-tab',
                  selectorMatched: false,
                  error: `CSS selector "${selector}" did not match any element in open tab`,
                };
                break;
              }
              const liveText = liveRes?.text || '';
              if (liveText) {
                text = liveText;
                via = 'open-tab';
              }
            } catch {
              // Fall back to extension fetch when no selector is required
            }
          }
        }

        if (!text && payload.onlyOpenTab) {
          result = { ok: false, status: 404, text: '', via: 'none' };
          break;
        }

        if (!text && targetUrl) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          try {
            const r = await fetch(targetUrl, { credentials: 'include', signal: controller.signal });
            const html = await readResponseTextBounded(r, maxBytes);
            if (selector) {
              // H08 (Review v5): Parse fetched HTML with a real DOMParser inside the Offscreen Document!
              try {
                const offRes = await callOffscreen('offscreen.querySelector', { html, selector });
                result = {
                  ok: Boolean(offRes.matched && offRes.text),
                  status: r.status,
                  text: offRes.text || '',
                  via: 'offscreen-dom',
                  selectorMatched: Boolean(offRes.matched),
                  ...(offRes.matched ? {} : { error: `CSS selector "${selector}" did not match any element` }),
                };
                break;
              } catch {
                result = {
                  ok: false,
                  status: 422,
                  text: '',
                  via: 'fetch',
                  selectorMatched: false,
                  error: `CSS selector "${selector}" requires a matching DOM element`,
                };
                break;
              }
            }
            let stripped = html.replace(/<!--[\s\S]*?-->/g, ' ');
            const dropRe = /<(script|style|noscript|svg|iframe|template|head|object|embed|canvas|select|nav|footer|aside|dialog|menu)\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/\1\s*>/gi;
            for (let pass = 0; pass < 3; pass++) {
              const next = stripped.replace(dropRe, ' ');
              if (next === stripped) break;
              stripped = next;
            }
            text = stripped
              .replace(/<(script|style|noscript|svg|template)\b[\s\S]*$/gi, ' ')
              .replace(/<\/(?:p|div|li|tr|h[1-6]|section|blockquote|article|header|pre)>/gi, '\n')
              .replace(/<(?:br|hr)\b[^>]*\/?>/gi, '\n')
              .replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g, ' ')
              .replace(/&nbsp;/gi, ' ')
              .replace(/&amp;/gi, '&')
              .replace(/&lt;/gi, '<')
              .replace(/&gt;/gi, '>')
              .replace(/&quot;/gi, '"')
              .replace(/&#39;|&apos;/gi, "'")
              .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n) || 32))
              .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCharCode(parseInt(hex, 16) || 32))
              .replace(/[ \t]+/g, ' ')
              .replace(/\n{3,}/g, '\n\n')
              .trim()
              .slice(0, 16000);
            result = { ok: r.ok, status: r.status, text, via };
          } finally {
            clearTimeout(timer);
          }
          break;
        }

        result = { ok: !!text, status: 200, text, via, selectorMatched: !!text };
        break;
      }
      case 'scanner.startElementPicker': {
        const targetUrl = String(payload.url || '').trim();
        let tab = null;
        if (targetUrl) {
          const allTabs = await chrome.tabs.query({});
          tab = allTabs.find((t) => t.url && matchOpenTabUrl(t.url, targetUrl)) || null;
          if (!tab) {
            tab = await chrome.tabs.create({ url: targetUrl, active: true });
            // Wait briefly for initial load
            await new Promise((r) => setTimeout(r, 1400));
          } else {
            await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
            await chrome.tabs.update(tab.id, { active: true });
          }
        } else {
          const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
          tab = active || null;
        }
        if (!tab?.id) throw new Error('No Chrome tab available for element picker');

        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: () => {
            if (window.__chromeBandPickerCleanup) window.__chromeBandPickerCleanup();

            const banner = document.createElement('div');
            banner.id = '__cb_picker_banner';
            Object.assign(banner.style, {
              position: 'fixed',
              top: '12px',
              left: '50%',
              transform: 'translateX(-50%)',
              zIndex: '2147483647',
              background: '#1d4ed8',
              color: '#ffffff',
              padding: '8px 14px',
              borderRadius: '10px',
              fontFamily: 'system-ui, -apple-system, sans-serif',
              fontSize: '12px',
              fontWeight: '600',
              boxShadow: '0 10px 25px rgba(0,0,0,0.35)',
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              pointerEvents: 'none',
            });
            const bannerLabel = document.createElement('span');
            bannerLabel.textContent = 'Chrome-Band Element Picker — Click any element to watch (Esc to cancel)';
            const bannerCode = document.createElement('code');
            bannerCode.id = '__cb_picker_sel';
            Object.assign(bannerCode.style, {
              background: 'rgba(0,0,0,0.28)',
              padding: '2px 6px',
              borderRadius: '4px',
              fontWeight: '400',
            });
            bannerCode.textContent = 'hover…';
            banner.append(bannerLabel, bannerCode);
            document.documentElement.appendChild(banner);

            const highlight = document.createElement('div');
            highlight.id = '__cb_picker_box';
            Object.assign(highlight.style, {
              position: 'fixed',
              zIndex: '2147483646',
              pointerEvents: 'none',
              border: '2px solid #2563eb',
              background: 'rgba(37,99,235,0.14)',
              borderRadius: '4px',
              transition: 'all 50ms ease',
            });
            document.documentElement.appendChild(highlight);

            function computeSelector(el) {
              if (!el || el.nodeType !== 1) return '';
              if (el.id && /^[a-zA-Z][\w-]*$/.test(el.id)) return `#${el.id}`;
              const dtid = el.getAttribute('data-testid');
              if (dtid) return `[data-testid="${dtid.replace(/"/g, '\\"')}"]`;
              const parts = [];
              let cur = el;
              for (let depth = 0; cur && cur.nodeType === 1 && depth < 4; depth++) {
                let part = cur.tagName.toLowerCase();
                if (cur.id && /^[a-zA-Z][\w-]*$/.test(cur.id)) {
                  parts.unshift(`#${cur.id}`);
                  break;
                }
                const cls = Array.from(cur.classList || [])
                  .filter((c) => c.length < 32 && /^[a-zA-Z_-][\w-]*$/.test(c))
                  .slice(0, 2);
                if (cls.length) part += '.' + cls.join('.');
                parts.unshift(part);
                const candidate = parts.join(' > ');
                try {
                  if (document.querySelectorAll(candidate).length === 1) return candidate;
                } catch {}
                cur = cur.parentElement;
              }
              return parts.join(' > ');
            }

            let hoveredEl = null;
            const onMove = (ev) => {
              const target = document.elementFromPoint(ev.clientX, ev.clientY);
              if (!target || target === banner || target === highlight || banner.contains(target)) return;
              hoveredEl = target;
              const r = target.getBoundingClientRect();
              highlight.style.left = r.left + 'px';
              highlight.style.top = r.top + 'px';
              highlight.style.width = r.width + 'px';
              highlight.style.height = r.height + 'px';
              const selEl = document.getElementById('__cb_picker_sel');
              if (selEl) selEl.textContent = computeSelector(target) || target.tagName.toLowerCase();
            };

            const cleanup = () => {
              document.removeEventListener('mousemove', onMove, true);
              document.removeEventListener('click', onClick, true);
              document.removeEventListener('keydown', onKey, true);
              window.removeEventListener('pagehide', onPageHide);
              banner.remove();
              highlight.remove();
              delete window.__chromeBandPickerCleanup;
            };

            const onPageHide = () => {
              cleanup();
            };

            const onClick = (ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              ev.stopImmediatePropagation();
              const target = hoveredEl || ev.target;
              const selector = computeSelector(target);
              const sampleText = (target?.innerText || target?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 400);
              cleanup();
              chrome.runtime.sendMessage({
                type: 'picker.result',
                selector,
                sampleText,
                url: location.href,
                cancelled: false,
              });
            };

            const onKey = (ev) => {
              if (ev.key === 'Escape') {
                ev.preventDefault();
                cleanup();
                chrome.runtime.sendMessage({ type: 'picker.result', cancelled: true, url: location.href });
              }
            };

            window.__chromeBandPickerCleanup = cleanup;
            document.addEventListener('mousemove', onMove, true);
            document.addEventListener('click', onClick, true);
            document.addEventListener('keydown', onKey, true);
            window.addEventListener('pagehide', onPageHide, { once: true });
          },
        });
        result = { started: true, tabId: tab.id };
        break;
      }
      case 'ai.status': {
        const res = await callOffscreen('offscreen.aiStatus', { options: payload || {} });
        result = {
          status: res.status,
          raw: res.raw,
          api: res.api,
          detail: res.detail,
        };
        break;
      }
      case 'ai.summarize': {
        const res = await callOffscreen('offscreen.summarize', {
          text: String(payload?.text || ''),
          summaryType: payload?.type || 'tldr',
          length: payload?.length || 'medium',
          context: String(payload?.context || ''),
        });
        result = {
          summary: res.summary,
          provider: res.provider,
          type: res.type,
          length: res.length,
        };
        break;
      }
      default:
        throw new Error(`Unknown RPC action: ${action}`);
    }
    sendJson({ type: 'rpc.result', id, ok: true, result });
  } catch (err) {
    sendJson({ type: 'rpc.result', id, ok: false, error: String(err?.message || err) });
  }
}

// ── Chrome Event Listeners ───────────────────────────────────────────────────

chrome.tabs.onCreated.addListener(scheduleTabsSnapshot);
chrome.tabs.onUpdated.addListener((_id, changeInfo) => {
  if (
    changeInfo.status ||
    changeInfo.title ||
    changeInfo.url ||
    changeInfo.favIconUrl !== undefined ||
    changeInfo.audible !== undefined ||
    changeInfo.pinned !== undefined ||
    changeInfo.discarded !== undefined ||
    changeInfo.groupId !== undefined
  ) {
    scheduleTabsSnapshot();
  }
});
chrome.tabs.onRemoved.addListener(scheduleTabsSnapshot);
chrome.tabs.onMoved.addListener(scheduleTabsSnapshot);
chrome.tabs.onActivated.addListener(scheduleTabsSnapshot);
chrome.tabs.onAttached.addListener(scheduleTabsSnapshot);
chrome.tabs.onDetached.addListener(scheduleTabsSnapshot);

if (chrome.tabGroups) {
  chrome.tabGroups.onCreated.addListener(scheduleTabsSnapshot);
  chrome.tabGroups.onUpdated.addListener(scheduleTabsSnapshot);
  chrome.tabGroups.onRemoved.addListener(scheduleTabsSnapshot);
}

chrome.bookmarks.onCreated.addListener((id) => handleChromeBookmarkEvent(id, { isCreateEvent: true }));
chrome.bookmarks.onChanged.addListener((id) => handleChromeBookmarkEvent(id));
chrome.bookmarks.onMoved.addListener((id) => handleChromeBookmarkEvent(id));
chrome.bookmarks.onRemoved.addListener((id) => handleChromeBookmarkEvent(id));
chrome.bookmarks.onChildrenReordered.addListener((id) => handleChromeBookmarkEvent(id));
if (chrome.bookmarks.onImportEnded) {
  chrome.bookmarks.onImportEnded.addListener(() => handleChromeBookmarkEvent(null));
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    if (connected) {
      sendJson({ type: 'ping' });
    } else {
      connect(false).catch(() => {});
    }
  } else if (alarm.name === RECOVERY_ALARM) {
    pushAutoRecoverySnapshot().catch(() => {});
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'stash-active-tab') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !isStorableUrl(tab.url)) return;
  const highlightText = await captureSelectionFromTab(tab.id);
  try {
    const receipt = await commitStashViaHttp({
      tabs: [
        {
          tabId: tab.id,
          url: tab.url,
          title: tab.title,
          favIconUrl: tab.favIconUrl || '',
          highlightText,
        },
      ],
    });
    if (Array.isArray(receipt.acceptedTabIds) && receipt.acceptedTabIds.includes(tab.id)) {
      await safeCloseVerifiedTabs([{ id: tab.id, url: tab.url, skipPinned: false, skipActive: false }]);
    }
  } catch {
    // Keep tab open if Chrome-Band did not confirm DB commit so nothing is lost (R01)
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      if (msg.type === 'picker.result') {
        sendJson({
          type: 'scanner.elementPicked',
          selector: msg.selector || '',
          sampleText: msg.sampleText || '',
          url: msg.url || '',
          cancelled: !!msg.cancelled,
        });
        sendResponse({ ok: true });
        return;
      }

      if (msg.type === 'popup.getStatus') {
        const cfg = await getConfig();
        // Auto-reconnect immediately if we already remember a token and aren't connected yet.
        if (cfg.token && !connected) {
          connect(false).catch(() => {});
          await new Promise((r) => setTimeout(r, 350));
        }
        if (!connected) {
          await runConnectionProbe(cfg.port, cfg.token);
        }
        const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
        let highlightText = '';
        let groupInfo = null;
        if (activeTab?.id) {
          highlightText = await captureSelectionFromTab(activeTab.id);
          if (chrome.tabGroups && activeTab.groupId >= 0) {
            groupInfo = await chrome.tabGroups.get(activeTab.groupId).catch(() => null);
          }
        }
        sendResponse({
          ok: true,
          connected,
          port: cfg.port,
          token: cfg.token,
          hasToken: !!cfg.token,
          debug: getDebugSnapshot(cfg),
          activeTab: activeTab
            ? {
                id: activeTab.id,
                windowId: activeTab.windowId,
                title: activeTab.title || activeTab.url,
                url: activeTab.url || '',
                favIconUrl: activeTab.favIconUrl || '',
                pinned: !!activeTab.pinned,
                groupId: activeTab.groupId ?? -1,
                groupTitle: groupInfo?.title || '',
                groupColor: groupInfo?.color || '',
              }
            : null,
          highlightText,
        });
        return;
      }

      if (msg.type === 'popup.retryConnect') {
        const cfg = await getConfig();
        addDebugLog('info', 'Manual retry triggered from popup');
        await connect(true);
        await new Promise((r) => setTimeout(r, 450));
        if (!connected) {
          await runConnectionProbe(cfg.port, cfg.token);
        }
        sendResponse({ ok: true, connected, debug: getDebugSnapshot(cfg) });
        return;
      }

      if (msg.type === 'popup.saveConfig') {
        const port = Number(msg.port) || DEFAULT_PORT;
        const token = String(msg.token || '').trim();
        // Verify against local HTTP endpoint before persisting
        const res = await fetch(`http://127.0.0.1:${port}/api/ping`, {
          headers: { 'X-Chrome-Band-Token': token },
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.error || `Auth failed (HTTP ${res.status})`);
        }
        await chrome.storage.local.set({ port, token });
        await connect(true);
        sendResponse({ ok: true, connected: true });
        return;
      }

      if (msg.type === 'popup.extractActiveTabText') {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab?.id) throw new Error('No active tab');
        const text = await extractPageTextFromTab(tab.id);
        sendResponse({ ok: true, text, title: tab.title || '', url: tab.url || '' });
        return;
      }

      if (msg.type === 'popup.stashActiveTab') {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab || !isStorableUrl(tab.url)) throw new Error('Current tab URL cannot be stashed');
        const tags = String(msg.tags || '')
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean);
        const receipt = await commitStashViaHttp({
          opId: msg.opId || generateOpId('stash'),
          tabs: [
            {
              tabId: tab.id,
              url: tab.url,
              title: tab.title,
              favIconUrl: tab.favIconUrl || '',
              note: msg.note || '',
              highlightText: msg.highlightText || '',
              summary: msg.summary || '',
              tags,
            },
          ],
        });
        let closeResult = null;
        if (msg.closeTab && Array.isArray(receipt.acceptedTabIds) && receipt.acceptedTabIds.includes(tab.id)) {
          closeResult = await safeCloseVerifiedTabs([
            { id: tab.id, url: tab.url, skipPinned: false, skipActive: false },
          ]);
        }
        sendResponse({ ok: true, opId: receipt.opId, closeResult });
        return;
      }

      if (msg.type === 'popup.saveWindowSession') {
        const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!activeTab) throw new Error('No active window');
        const state = await collectChromeTabState();
        const groupMap = new Map(state.groups.map((g) => [g.id, g]));
        const winTabs = state.tabs.filter((t) =>
          msg.onlyGroupId != null && msg.onlyGroupId >= 0
            ? t.groupId === msg.onlyGroupId
            : t.windowId === activeTab.windowId
        );
        const storable = winTabs.filter((t) => isStorableUrl(t.url));
        if (storable.length === 0) throw new Error('No storable tabs to save');

        const receipt = await commitSessionViaHttp({
          opId: msg.opId || generateOpId('sess'),
          name: msg.name || `Window (${storable.length} tabs)`,
          tabs: storable.map((t) => {
            const grp = t.groupId >= 0 ? groupMap.get(t.groupId) : null;
            return {
              tabId: t.id,
              windowKey: `win_${t.windowId}`,
              groupKey: t.groupId >= 0 ? `grp_${t.windowId}_${t.groupId}` : '',
              groupTitle: grp?.title || '',
              groupColor: grp?.color || '',
              index: t.index,
              url: t.url,
              title: t.title,
              favIconUrl: t.favIconUrl,
              pinned: t.pinned,
            };
          }),
        });

        let closeResult = null;
        if (msg.closeTabs) {
          const acceptedSet = new Set(receipt.acceptedTabIds || []);
          const expectedTabs = storable
            .filter((t) => !t.pinned && acceptedSet.has(t.id))
            .map((t) => ({ id: t.id, url: t.url, skipPinned: true, skipActive: false }));
          if (expectedTabs.length > 0) {
            closeResult = await safeCloseVerifiedTabs(expectedTabs);
          }
        }
        sendResponse({
          ok: true,
          opId: receipt.opId,
          count: receipt.count || storable.length,
          rejectedCount: (receipt.rejectedTabIds || []).length,
          closeResult,
        });
        return;
      }

      sendResponse({ ok: false, error: 'Unknown message' });
    } catch (err) {
      sendResponse({ ok: false, error: String(err?.message || err) });
    }
  })();
  return true;
});

function setupAlarms() {
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 1 });
  chrome.alarms.create(RECOVERY_ALARM, { periodInMinutes: 5 });
}

chrome.runtime.onInstalled.addListener(() => {
  setupAlarms();
  connect(true).catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  setupAlarms();
  connect(true).catch(() => {});
});

setupAlarms();
updateBadge(false, 'Initializing…', false);
connect(false).catch(() => {});
