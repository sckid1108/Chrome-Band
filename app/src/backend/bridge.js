// Local 127.0.0.1 HTTP + WebSocket bridge between the TinyJS desktop app
// and the Chrome-Band MV3 Extension. 100% portable (zero Windows Registry edits).

import { canonicalizeUrl, extractDomain, isStorableUrl } from './url.js';

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Chrome-Band-Token',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      ...extraHeaders,
    },
  });
}

function getAuthTokenFromRequest(req, urlObj) {
  const queryToken = urlObj.searchParams.get('token');
  if (queryToken) return queryToken.trim();
  const headerToken = req.headers.get('x-chrome-band-token');
  if (headerToken) return headerToken.trim();
  const auth = req.headers.get('authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  return '';
}

function isTransportOrTimeoutError(err) {
  const msg = String(err?.message || err || '');
  return /timed out|timeout|not connected|failed to send|bridge stopped|socket closed|disconnected|superseded|profile/i.test(msg);
}

function isDefinitiveChromeRejection(err) {
  const msg = String(err?.message || err || '');
  return /can't find bookmark|no bookmark|cannot modify|can't modify|root bookmark|invalid url|invalid parent|not a folder/i.test(msg);
}

function flattenChromeTreeNodes(treeNodes) {
  const out = [];
  const walk = (node, parentChromeId) => {
    if (!node || typeof node !== 'object') return;
    const cid = String(node.id);
    if (cid !== '0') {
      out.push({
        id: cid,
        parentId: parentChromeId ? String(parentChromeId) : String(node.parentId || ''),
        title: String(node.title || ''),
        url: node.url ? String(node.url) : '',
        isFolder: !node.url,
      });
    }
    for (const ch of node.children || []) {
      walk(ch, cid);
    }
  };
  for (const r of treeNodes || []) walk(r, null);
  return out;
}

export class ExtensionBridge {
  constructor({ db, faviconCache = null, soundLibrary = null, aiAssetsDir = null, onStateChange, onDataChange, onExtensionConnected, onElementPicked, onItemsStashed }) {
    this.db = db;
    this.faviconCache = faviconCache;
    this.soundLibrary = soundLibrary;
    this.aiAssetsDir = aiAssetsDir ? String(aiAssetsDir).replace(/\\/g, '/').replace(/\/$/, '') : null;
    this.onStateChange = onStateChange || (() => {});
    this.onDataChange = onDataChange || (() => {});
    this.onExtensionConnected = onExtensionConnected || (() => {});
    this.onElementPicked = onElementPicked || (() => {});
    this.onItemsStashed = onItemsStashed || (() => {});

    this.server = null;
    this.port = db.getBridgePort();

    // Single-owner extension session state (R02)
    this.activeSocket = null;
    this.unverifiedSockets = new Set();
    this.activeProfileId = null;
    this.connectionEpoch = 0;
    this.hasFreshSnapshot = false;
    this.pendingProfileConflict = null;

    this.pendingRpc = new Map();
    this.nextRpcId = 1;
    this.heartbeatTimer = null;

    // Shared promise chain serializing all bookmark queue flushes & tree reconciliations (R04)
    this._bookmarkSyncChain = Promise.resolve();

    this.liveState = this._createEmptyLiveState();
  }

  _createEmptyLiveState() {
    return {
      connected: false,
      extensionVersion: null,
      profileId: this.activeProfileId || null,
      hasFreshSnapshot: false,
      profileConflict: this.pendingProfileConflict || null,
      windows: [],
      tabs: [],
      groups: [],
      duplicateCanonicalUrls: [],
      lastUpdatedAt: null,
    };
  }

  start() {
    if (this.server) return this.port;

    const tryPorts = [this.port, this.port + 1, this.port + 2, 0];
    let lastError = null;

    for (const candidatePort of tryPorts) {
      try {
        this.server = tjs.serve({
          listenIp: '127.0.0.1',
          port: candidatePort,
          fetch: (req, ctx) => this._handleHttp(req, ctx),
          websocket: {
            open: (ws) => this._handleWsOpen(ws),
            message: (ws, data) => this._handleWsMessage(ws, data),
            close: (ws) => this._handleWsClose(ws),
            error: (ws) => this._handleWsClose(ws),
          },
        });
        this.port = this.server.port;
        this.db.setSetting('bridge_port', String(this.port));
        this._startHeartbeat();
        return this.port;
      } catch (err) {
        lastError = err;
      }
    }

    throw lastError || new Error('Failed to bind local Chrome-Band bridge');
  }

  async stop() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this._rejectPendingRpcs(null, 'Bridge stopped');
    if (this.activeSocket) {
      try { this.activeSocket.close(); } catch {}
      this.activeSocket = null;
    }
    for (const ws of this.unverifiedSockets) {
      try { ws.close(); } catch {}
    }
    this.unverifiedSockets.clear();
    this.hasFreshSnapshot = false;
    this.liveState = this._createEmptyLiveState();
    if (this.server) {
      await this.server.close();
      this.server = null;
    }
  }

  isConnected() {
    return this.activeSocket !== null;
  }

  _rejectPendingRpcs(forSocket = null, reason = 'Extension socket closed') {
    for (const [id, entry] of this.pendingRpc.entries()) {
      if (forSocket && entry.ws !== forSocket) continue;
      clearTimeout(entry.timer);
      this.pendingRpc.delete(id);
      entry.reject(new Error(reason));
    }
  }

  disconnectAll(code = 4001, reason = 'Token rotated') {
    this._rejectPendingRpcs(null, reason);
    if (this.activeSocket) {
      try { this.activeSocket.close(code, reason); } catch {}
      this.activeSocket = null;
    }
    for (const ws of Array.from(this.unverifiedSockets)) {
      try { ws.close(code, reason); } catch {}
    }
    this.unverifiedSockets.clear();
    this.hasFreshSnapshot = false;
    this.liveState = this._createEmptyLiveState();
    this.onStateChange(this.getLiveState());
  }

  confirmProfileReplacement(profileId) {
    const clean = String(profileId || '').trim();
    if (!clean) throw new Error('Profile ID is required');
    this.db.setSetting('paired_profile_id', clean);
    this.pendingProfileConflict = null;
    this.disconnectAll(4002, 'Profile replaced — reconnect to sync');
    return { pairedProfileId: clean };
  }

  getLiveState() {
    return {
      ...this.liveState,
      connected: this.isConnected(),
      hasFreshSnapshot: this.hasFreshSnapshot,
      profileId: this.activeProfileId || this.db.getSetting('paired_profile_id', '') || null,
      profileConflict: this.pendingProfileConflict,
      port: this.port,
    };
  }

  _isAuthorized(req, urlObj) {
    const expected = this.db.getSetting('pairing_token', '');
    if (!expected) return false;
    const provided = getAuthTokenFromRequest(req, urlObj);
    return provided.length > 0 && provided === expected;
  }

  // IMPORTANT: Must remain SYNCHRONOUS for `/ws` so `ctx.server.upgrade(req)`
  // returns `undefined` (not a Promise<undefined>) to `tjs.serve()`.
  _handleHttp(req, ctx) {
    const urlObj = new URL(req.url);

    if (req.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Chrome-Band-Token',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        },
      });
    }

    // Minimal unauthenticated health probe (returns app name & version only, never data or token).
    if (urlObj.pathname === '/health') {
      return jsonResponse({
        ok: true,
        app: 'Chrome-Band',
        version: '0.8.0',
        port: this.port,
        connected: this.isConnected(),
      });
    }

    // Local disk-cached site favicons for the Band UI (returns icon image bytes only).
    if (urlObj.pathname === '/favicon' && req.method === 'GET') {
      if (!this.faviconCache) return new Response(null, { status: 404 });
      return this.faviconCache.getIconResponse(urlObj.searchParams.get('domain') || '');
    }

    // Packaged offline AI runtime & ONNX model assets (read-only static files from resources/ai/).
    if (urlObj.pathname.startsWith('/ai/') && (req.method === 'GET' || req.method === 'HEAD')) {
      return this._handleAiAssetRequest(urlObj.pathname.slice(4), req.method === 'HEAD');
    }

    // All data, WebSocket, and custom user sound routes require valid pairing token (R12).
    if (!this._isAuthorized(req, urlObj)) {
      return jsonResponse({ ok: false, error: 'Unauthorized: invalid pairing token' }, 401);
    }

    // Portable custom alert sounds from ./data/sounds/ (authenticated)
    if (urlObj.pathname === '/sound' && req.method === 'GET') {
      if (!this.soundLibrary) return new Response(null, { status: 404 });
      return this.soundLibrary.getSoundResponse(urlObj.searchParams.get('file') || '');
    }

    if (urlObj.pathname === '/ws') {
      const upgraded = ctx.server.upgrade(req, { data: { connectedAt: Date.now(), lastSeenAt: Date.now() } });
      if (upgraded) return;
      return jsonResponse({ ok: false, error: 'WebSocket upgrade required' }, 400);
    }

    if (urlObj.pathname === '/api/ping' && req.method === 'GET') {
      return jsonResponse({ ok: true, paired: true, port: this.port });
    }

    if (urlObj.pathname === '/api/stash' && req.method === 'POST') {
      return this._handlePostStash(req);
    }

    if (urlObj.pathname === '/api/session' && req.method === 'POST') {
      return this._handlePostSession(req);
    }

    return jsonResponse({ ok: false, error: 'Not found' }, 404);
  }

  async _handleAiAssetRequest(rawRelPath, isHead = false) {
    if (!this.aiAssetsDir) {
      return new Response('AI assets directory not configured', { status: 404 });
    }
    let relPath = '';
    try {
      relPath = decodeURIComponent(String(rawRelPath || '')).replace(/\\/g, '/').replace(/^\/+/, '');
    } catch {
      return new Response('Bad path', { status: 400 });
    }
    if (!relPath || relPath.includes('..') || relPath.includes('\0')) {
      return new Response('Forbidden', { status: 403 });
    }

    const fullPath = `${this.aiAssetsDir}/${relPath}`;
    try {
      const st = await tjs.stat(fullPath);
      if (!st || !st.isFile) {
        return new Response('Not found', { status: 404 });
      }
      const lower = relPath.toLowerCase();
      let contentType = 'application/octet-stream';
      if (lower.endsWith('.js') || lower.endsWith('.mjs')) contentType = 'application/javascript; charset=utf-8';
      else if (lower.endsWith('.wasm')) contentType = 'application/wasm';
      else if (lower.endsWith('.json')) contentType = 'application/json; charset=utf-8';

      const headers = {
        'Content-Type': contentType,
        'Content-Length': String(st.size),
        'Access-Control-Allow-Origin': '*',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Cache-Control': 'public, max-age=86400',
      };
      if (isHead) {
        return new Response(null, { status: 200, headers });
      }
      const bytes = await tjs.readFile(fullPath);
      return new Response(bytes, { status: 200, headers });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  }

  // R01: Commit atomically with receipt, refuse empty commits, and return accepted tab IDs!
  async _handlePostStash(req) {
    try {
      const body = await req.json();
      const result = this._ingestStashedTabs(body);
      if (!result.committed || result.count === 0) {
        return jsonResponse(
          {
            ok: false,
            error: 'No storable tabs were committed',
            ...result,
          },
          400
        );
      }
      return jsonResponse({ ok: true, ...result });
    } catch (err) {
      return jsonResponse({ ok: false, error: String(err?.message || err) }, 400);
    }
  }

  // R01: Commit session atomically with receipt, refuse empty commits, return accepted tab IDs!
  async _handlePostSession(req) {
    try {
      const body = await req.json();
      const result = this.db.createSessionWithReceipt({
        opId: body.opId || null,
        name: body.name || 'Saved Session',
        tabs: Array.isArray(body.tabs) ? body.tabs : [],
        isAutoRecovery: false,
      });
      if (!result.committed || !result.sessionId) {
        return jsonResponse(
          {
            ok: false,
            error: 'No storable tabs were committed for session',
            ...result,
          },
          400
        );
      }
      if (!result.replayedReceipt) {
        this.onDataChange('sessions');
      }
      return jsonResponse({ ok: true, ...result });
    } catch (err) {
      return jsonResponse({ ok: false, error: String(err?.message || err) }, 400);
    }
  }

  _startHeartbeat() {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      if (this.activeSocket) {
        const ok = this._safeSend(this.activeSocket, { type: 'ping', t: Date.now() });
        if (!ok) {
          this._handleWsClose(this.activeSocket);
        }
      }
    }, 5000);
  }

  _promoteSocketToActive(ws, profileId = null) {
    const prev = this.activeSocket;
    if (prev && prev !== ws) {
      this._rejectPendingRpcs(prev, 'Connection superseded by reconnect');
      try { prev.close(4000, 'Superseded by newer connection'); } catch {}
    }
    this.unverifiedSockets.delete(ws);
    this.activeSocket = ws;
    this.connectionEpoch++;
    this.hasFreshSnapshot = false;
    if (profileId) {
      this.activeProfileId = profileId;
    }
    this.liveState = {
      ...this._createEmptyLiveState(),
      connected: true,
      profileId: this.activeProfileId,
    };
    this.onStateChange(this.getLiveState());
  }

  _handleWsOpen(ws) {
    // If no active socket and no persisted profile lock yet, allow immediate attachment for
    // simple/legacy callers, while still validating `hello.profileId` once received.
    const pairedProfile = this.db.getSetting('paired_profile_id', '');
    if (!this.activeSocket && !pairedProfile) {
      this._promoteSocketToActive(ws, null);
    } else {
      this.unverifiedSockets.add(ws);
    }
  }

  _handleWsClose(ws) {
    this.unverifiedSockets.delete(ws);
    this._rejectPendingRpcs(ws, 'Extension socket closed');
    if (this.activeSocket === ws) {
      this.activeSocket = null;
      this.hasFreshSnapshot = false;
      this.liveState = this._createEmptyLiveState();
      this.onStateChange(this.getLiveState());
    }
  }

  _handleWsMessage(ws, raw) {
    if (ws.data && typeof ws.data === 'object') {
      ws.data.lastSeenAt = Date.now();
    }
    let msg;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'ping') {
      this._safeSend(ws, { type: 'pong', t: Date.now() });
      return;
    }
    if (msg.type === 'pong') {
      return;
    }

    // Handshake: verify single-profile ownership BEFORE accepting snapshots, trees, or RPCs (R02).
    if (msg.type === 'hello') {
      const incomingProfile = String(msg.profileId || '').trim();
      const pairedProfile = this.db.getSetting('paired_profile_id', '');

      if (incomingProfile) {
        if (!pairedProfile) {
          this.db.setSetting('paired_profile_id', incomingProfile);
        } else if (pairedProfile !== incomingProfile) {
          // Different Chrome profile attempted to connect! Reject and surface confirmation conflict.
          this.pendingProfileConflict = {
            existingProfileId: pairedProfile,
            incomingProfileId: incomingProfile,
            detectedAt: Date.now(),
          };
          this.unverifiedSockets.delete(ws);
          this._safeSend(ws, {
            type: 'error',
            code: 'PROFILE_MISMATCH',
            message: 'Another Chrome profile is already paired with Chrome-Band. Confirm profile switch in Settings.',
          });
          try { ws.close(4009, 'Profile mismatch'); } catch {}
          this.onStateChange(this.getLiveState());
          return;
        }
      } else if (pairedProfile && this.activeSocket && this.activeSocket !== ws) {
        // Anonymous second socket while a profile is already paired — reject.
        this.unverifiedSockets.delete(ws);
        try { ws.close(4009, 'Active profile already connected'); } catch {}
        return;
      }

      this.pendingProfileConflict = null;
      if (this.activeSocket !== ws) {
        this._promoteSocketToActive(ws, incomingProfile || pairedProfile || null);
      } else if (incomingProfile) {
        this.activeProfileId = incomingProfile;
      }
      this.liveState.extensionVersion = msg.version || '0.1.0';
      this.liveState.profileId = this.activeProfileId;
      this.onStateChange(this.getLiveState());
      Promise.resolve(this.onExtensionConnected()).catch(() => {});
      return;
    }

    // Strictly ignore ALL messages from any non-active socket (prevents cross-profile / stale interference — R02).
    if (ws !== this.activeSocket) {
      return;
    }

    // RPC response from extension: verify BOTH socket identity AND connection epoch!
    if (msg.type === 'rpc.result' && msg.id != null) {
      const pending = this.pendingRpc.get(msg.id);
      if (pending && pending.ws === ws && pending.epoch === this.connectionEpoch) {
        clearTimeout(pending.timer);
        this.pendingRpc.delete(msg.id);
        if (msg.ok) pending.resolve(msg.result);
        else pending.reject(new Error(msg.error || 'Extension command failed'));
      }
      return;
    }

    if (msg.type === 'tabs.snapshot') {
      this._updateLiveTabs(msg);
      return;
    }

    if (msg.type === 'tabs.autoRecovery') {
      const tabs = (msg.tabs || []).filter((t) => isStorableUrl(t.url));
      if (tabs.length > 0) {
        const created = this.db.createSession({
          name: msg.name || 'Chrome Auto Snapshot',
          tabs,
          isAutoRecovery: true,
        });
        if (created) this.onDataChange('sessions');
      }
      return;
    }

    if (msg.type === 'tabs.stash') {
      const res = this._ingestStashedTabs(msg);
      if (msg.reqId) {
        this._safeSend(ws, { type: 'write.ack', reqId: msg.reqId, ok: !!res.committed, ...res });
      }
      return;
    }

    if (msg.type === 'session.save') {
      const res = this.db.createSessionWithReceipt({
        opId: msg.opId || null,
        name: msg.name || 'Saved Window',
        tabs: Array.isArray(msg.tabs) ? msg.tabs : [],
        isAutoRecovery: false,
      });
      if (res.committed && !res.replayedReceipt) {
        this.onDataChange('sessions');
      }
      if (msg.reqId) {
        this._safeSend(ws, { type: 'write.ack', reqId: msg.reqId, ok: !!res.committed, ...res });
      }
      return;
    }

    if (msg.type === 'bookmarks.tree') {
      this._enqueueSerializedBookmarkSync(async () => {
        const stats = this.db.syncChromeBookmarkTree(msg.tree || []);
        if (stats?.ok) {
          this.onDataChange('bookmarks');
        } else if (stats?.quarantined) {
          this.onDataChange('bookmarks');
        }
      }).catch(() => {});
      return;
    }

    if (msg.type === 'bookmarks.changed') {
      this.requestBookmarkSync().catch(() => {});
      return;
    }

    if (msg.type === 'scanner.elementPicked') {
      this.onElementPicked({
        selector: msg.selector || '',
        sampleText: msg.sampleText || '',
        url: msg.url || '',
        cancelled: !!msg.cancelled,
      });
    }
  }

  _ingestStashedTabs(payload) {
    const rawTabs = Array.isArray(payload.tabs) ? payload.tabs : [payload];
    const result = this.db.stashTabsWithReceipt({
      opId: payload.opId || null,
      tabs: rawTabs,
      folderId: payload.folderId || null,
      note: payload.note ?? '',
      highlightText: payload.highlightText ?? '',
      summary: payload.summary ?? '',
      tags: payload.tags ?? [],
    });

    if (result.committed && !result.replayedReceipt && Array.isArray(result.items) && result.items.length > 0) {
      this.onDataChange('inbox');
      // Optional article extraction runs strictly outside the DB commit (R01)
      Promise.resolve(this.onItemsStashed(result.items)).catch(() => {});
    }
    return result;
  }

  _updateLiveTabs(msg) {
    const groups = Array.isArray(msg.groups) ? msg.groups : [];
    const groupMap = new Map(groups.map((g) => [g.id, g]));
    const rawTabs = Array.isArray(msg.tabs) ? msg.tabs : [];

    // Use exact URL counts for duplicate badge (canonical URL only for non-destructive hints)
    const exactCounts = new Map();
    const tabs = rawTabs.map((t) => {
      const rawUrl = String(t.url || '').trim();
      const canonical = canonicalizeUrl(rawUrl);
      if (rawUrl && isStorableUrl(rawUrl)) {
        exactCounts.set(rawUrl, (exactCounts.get(rawUrl) || 0) + 1);
      }
      const grp = t.groupId != null && t.groupId >= 0 ? groupMap.get(t.groupId) : null;
      return {
        id: t.id,
        windowId: t.windowId,
        index: t.index,
        title: t.title || extractDomain(rawUrl) || rawUrl || 'Untitled',
        url: rawUrl,
        canonicalUrl: canonical,
        domain: extractDomain(rawUrl),
        favIconUrl: t.favIconUrl || '',
        active: !!t.active,
        pinned: !!t.pinned,
        discarded: !!t.discarded,
        audible: !!t.audible,
        lastAccessed: t.lastAccessed || null,
        groupId: t.groupId ?? -1,
        groupKey: t.groupId != null && t.groupId >= 0 ? `grp_${t.windowId}_${t.groupId}` : '',
        groupTitle: grp?.title || '',
        groupColor: grp?.color || '',
      };
    });

    const duplicateUrls = [];
    for (const [u, count] of exactCounts.entries()) {
      if (count > 1) duplicateUrls.push(u);
    }

    const dupSet = new Set(duplicateUrls);
    for (const t of tabs) {
      t.isDuplicate = dupSet.has(t.url);
    }

    this.hasFreshSnapshot = true;
    this.liveState = {
      ...this.liveState,
      connected: this.isConnected(),
      hasFreshSnapshot: true,
      windows: Array.isArray(msg.windows) ? msg.windows : [],
      groups,
      tabs,
      duplicateCanonicalUrls: duplicateUrls,
      lastUpdatedAt: Date.now(),
    };
    this.onStateChange(this.getLiveState());
  }

  _safeSend(ws, obj) {
    try {
      const text = JSON.stringify(obj);
      if (typeof ws.sendText === 'function') {
        ws.sendText(text);
      } else {
        ws.send(text);
      }
      return true;
    } catch {
      return false;
    }
  }

  callExtension(action, payload = {}, timeoutMs = 8000) {
    const ws = this.activeSocket;
    if (!ws) {
      return Promise.reject(new Error('Chrome extension is not connected'));
    }
    const epoch = this.connectionEpoch;
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id);
        reject(new Error(`Extension command timed out: ${action}`));
      }, timeoutMs);

      this.pendingRpc.set(id, { resolve, reject, timer, ws, epoch });
      const sent = this._safeSend(ws, { type: 'rpc.call', id, action, payload });
      if (!sent) {
        clearTimeout(timer);
        this.pendingRpc.delete(id);
        reject(new Error('Failed to send command to Chrome extension'));
      }
    });
  }

  // Serialize all bookmark flushes and authoritative tree reads through one shared promise (R04).
  _enqueueSerializedBookmarkSync(taskFn) {
    const run = this._bookmarkSyncChain.then(() => taskFn(), () => taskFn());
    this._bookmarkSyncChain = run.catch(() => {});
    return run;
  }

  async _resolveChromeParentForOp(item) {
    if (item.localParentId) {
      const parentFolder = this.db.getFolder(item.localParentId);
      if (!parentFolder) {
        return { ok: true, parentId: '1' };
      }
      if (!parentFolder.chrome_bookmark_id) {
        return { ok: false, waitingForParent: true, reason: `Parent folder "${parentFolder.name}" has not synced to Chrome yet` };
      }
      return { ok: true, parentId: parentFolder.chrome_bookmark_id };
    }
    return { ok: true, parentId: String(item.payload?.parentId || '1') };
  }

  async _resolveChromeTargetIdForOp(item) {
    if (item.payload?.id) return { ok: true, id: String(item.payload.id) };
    if (item.localId) {
      const entity =
        item.entityType === 'folder'
          ? this.db.getFolder(item.localId)
          : this.db.getItem(item.localId);
      if (!entity) return { ok: false, missingLocal: true };
      if (!entity.chrome_bookmark_id) return { ok: false, waitingForCreate: true };
      return { ok: true, id: String(entity.chrome_bookmark_id) };
    }
    return { ok: false, missingLocal: true };
  }

  async _tryReconcileUncertainCreate(item, resolvedParentId) {
    try {
      const tree = await this.callExtension('bookmarks.getTree', {}, 10000);
      const nodes = flattenChromeTreeNodes(tree);
      const isFolder = item.entityType === 'folder' || !item.payload?.url;
      const wantTitle = String(item.payload?.title || '').trim();
      const wantUrl = String(item.payload?.url || '').trim();

      // Match only a Chrome node under the exact parent with exact title+url that is NOT already bound in SQLite!
      for (const n of nodes) {
        if (n.isFolder !== isFolder) continue;
        if (n.parentId !== String(resolvedParentId)) continue;
        if (n.title.trim() !== wantTitle) continue;
        if (!isFolder && n.url.trim() !== wantUrl) continue;
        const alreadyBound = isFolder
          ? this.db.getFolderByChromeId(n.id)
          : this.db.getItemByChromeId(n.id);
        if (!alreadyBound) {
          return n.id;
        }
      }
    } catch {
      // Cannot reconcile right now
    }
    return null;
  }

  async requestBookmarkSync({ allowLargeRemoval = false } = {}) {
    return this._enqueueSerializedBookmarkSync(async () => {
      if (!this.isConnected()) return null;
      const tree = await this.callExtension('bookmarks.getTree', {});
      const stats = this.db.syncChromeBookmarkTree(tree || [], { allowLargeRemoval });
      this.onDataChange('bookmarks');
      return stats;
    });
  }

  async flushBookmarkSyncQueue() {
    return this._enqueueSerializedBookmarkSync(async () => {
      if (!this.isConnected()) return { flushed: 0, failed: 0, remaining: this.db.countSyncOps().pending };

      const ops = this.db.listSyncOps({ includeFailed: false });
      let flushed = 0;
      let failed = 0;
      let skipped = 0;

      for (const item of ops) {
        if (!this.isConnected()) break;

        try {
          if (item.op === 'bookmarks.create') {
            // Skip if the local row was already deleted
            if (item.localId) {
              const exists =
                item.entityType === 'folder'
                  ? this.db.getFolder(item.localId)
                  : this.db.getItem(item.localId);
              if (!exists) {
                this.db.deleteSyncOp(item.id);
                continue;
              }
              if (exists.chrome_bookmark_id) {
                this.db.deleteSyncOp(item.id);
                continue;
              }
            }

            const parentRes = await this._resolveChromeParentForOp(item);
            if (!parentRes.ok) {
              // Parent folder hasn't been assigned a Chrome ID yet — keep queued, never dump into Bookmarks Bar '1'!
              skipped++;
              continue;
            }

            // If previous attempt timed out (unknown outcome), reconcile against Chrome tree before re-creating!
            if (item.status === 'uncertain') {
              const existingChromeId = await this._tryReconcileUncertainCreate(item, parentRes.parentId);
              if (existingChromeId) {
                this.db.bindChromeIdAndDeleteSyncOp({
                  syncOpId: item.id,
                  entityType: item.entityType,
                  localId: item.localId,
                  chromeBookmarkId: existingChromeId,
                });
                flushed++;
                continue;
              }
            }

            const createPayload = {
              ...item.payload,
              parentId: parentRes.parentId,
            };
            const created = await this.callExtension('bookmarks.create', createPayload);
            if (!created?.id) {
              throw new Error('Chrome bookmarks.create did not return an ID');
            }
            this.db.bindChromeIdAndDeleteSyncOp({
              syncOpId: item.id,
              entityType: item.entityType,
              localId: item.localId,
              chromeBookmarkId: String(created.id),
            });
            flushed++;
            continue;
          }

          // Update / Move / Remove operations
          const targetRes = await this._resolveChromeTargetIdForOp(item);
          if (!targetRes.ok) {
            if (targetRes.missingLocal) {
              this.db.deleteSyncOp(item.id);
            } else {
              skipped++;
            }
            continue;
          }

          const resolvedPayload = { ...item.payload, id: targetRes.id };
          if (item.op === 'bookmarks.move' && item.localParentId) {
            const parentRes = await this._resolveChromeParentForOp(item);
            if (!parentRes.ok) {
              skipped++;
              continue;
            }
            resolvedPayload.parentId = parentRes.parentId;
          }

          await this.callExtension(item.op, resolvedPayload);
          this.db.deleteSyncOp(item.id);
          flushed++;
        } catch (err) {
          const errMsg = String(err?.message || err);
          if (isDefinitiveChromeRejection(err)) {
            // Preserve definitive failures visibly rather than silently discarding them (R04).
            this.db.markSyncOpStatus(item.id, { status: 'failed', lastError: errMsg });
            failed++;
            continue;
          }
          // Timeout, disconnect, or unknown outcome: preserve op in queue and halt flush!
          const nextStatus = item.op === 'bookmarks.create' ? 'uncertain' : 'pending';
          this.db.markSyncOpStatus(item.id, { status: nextStatus, lastError: errMsg });
          if (isTransportOrTimeoutError(err) || !this.isConnected()) {
            break;
          }
          break;
        }
      }

      if (flushed > 0 && this.isConnected()) {
        const tree = await this.callExtension('bookmarks.getTree', {}).catch(() => null);
        if (tree) {
          this.db.syncChromeBookmarkTree(tree);
        }
        this.onDataChange('bookmarks');
      } else if (failed > 0) {
        this.onDataChange('bookmarks');
      }

      const counts = this.db.countSyncOps();
      return { flushed, failed, skipped, remaining: counts.pending, totalQueue: counts.total };
    });
  }

  async syncBookmarksFull({ allowLargeRemoval = false } = {}) {
    await this.flushBookmarkSyncQueue();
    return this.requestBookmarkSync({ allowLargeRemoval });
  }
}
