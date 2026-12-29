// Local 127.0.0.1 HTTP + WebSocket bridge between the TinyJS desktop app
// and the Chrome-Band MV3 Extension. 100% portable (zero Windows Registry edits).

import { canonicalizeUrl, extractDomain, isStorableUrl } from './url.js';
import { validateAndIndexChromeBookmarkTree } from './bookmark-tree.js';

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

export class ExtensionBridge {
  constructor({ db, faviconCache = null, soundLibrary = null, aiAssetsDir = null, appVersion = '0.8.6', onStateChange, onDataChange, onExtensionConnected, onElementPicked, onItemsStashed }) {
    this.db = db;
    this.faviconCache = faviconCache;
    this.soundLibrary = soundLibrary;
    this.aiAssetsDir = aiAssetsDir ? String(aiAssetsDir).replace(/\\/g, '/').replace(/\/$/, '') : null;
    this.appVersion = String(appVersion || '0.8.6');
    this.onStateChange = onStateChange || (() => {});
    this.onDataChange = onDataChange || (() => {});
    this.onExtensionConnected = onExtensionConnected || (() => {});
    this.onElementPicked = onElementPicked || (() => {});
    this.onItemsStashed = onItemsStashed || (() => {});

    this.server = null;
    this.port = db.getBridgePort();

    // Single-owner extension session state (R02 + C01)
    this.activeSocket = null;
    this.unverifiedSockets = new Set();
    this.verifyingSockets = new Map();
    this.nextVerifyId = 1;
    this.profileVerifyTimeoutMs = 2500;
    this.activeProfileId = null;
    this.connectionEpoch = 0;
    this.snapshotGen = 0;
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
        if (candidatePort === tryPorts[0]) {
          this.db.setSetting('bridge_port', String(this.port));
        }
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
    this.activeProfileId = null;
    this._clearAllVerifyingSockets();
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
    this.activeProfileId = null;
    this.connectionEpoch++;
    this._clearAllVerifyingSockets();
    for (const ws of Array.from(this.unverifiedSockets)) {
      try { ws.close(code, reason); } catch {}
    }
    this.unverifiedSockets.clear();
    this.hasFreshSnapshot = false;
    this.liveState = this._createEmptyLiveState();
    this.onStateChange(this.getLiveState());
  }

  confirmProfileReplacement(profileId, { forceDiscardPending = false, onBeforeActivate = null } = {}) {
    const clean = String(profileId || '').trim();
    if (!clean) throw new Error('Profile ID is required');
    const prevProfile = this.db.getSetting('paired_profile_id', '');
    if (prevProfile && prevProfile !== clean) {
      const counts = this.db.countSyncOps(prevProfile);
      if (counts.total > 0 && !forceDiscardPending) {
        throw new Error(
          `Cannot switch Chrome profile while ${counts.total} unresolved bookmark sync operation(s) remain for profile "${prevProfile}". Resolve or dismiss them in Settings first.`
        );
      }
    }
    // H02 (Review v3): Archive previous mirror, activate new profile, and restore target mirror in ONE atomic SQLite transaction!
    this.db.switchPairedProfileAtomic(prevProfile, clean, { onBeforeActivate });
    this.pendingProfileConflict = null;
    this.activeProfileId = null;
    this.disconnectAll(4002, 'Profile replaced — reconnect to sync');
    return { pairedProfileId: clean };
  }

  getLiveState() {
    return {
      ...this.liveState,
      connected: this.isConnected(),
      hasFreshSnapshot: this.hasFreshSnapshot,
      connectionEpoch: this.connectionEpoch,
      snapshotGen: this.snapshotGen,
      profileId: this.activeProfileId || null,
      pairedProfileId: this.db.getSetting('paired_profile_id', '') || null,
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
        version: this.appVersion,
        port: this.port,
        connected: this.isConnected(),
      });
    }

    // Local disk-cached site favicons for the Band UI (L02: serve only known saved/live domains; no wildcard CORS).
    if (urlObj.pathname === '/favicon' && req.method === 'GET') {
      if (!this.faviconCache) return new Response(null, { status: 404 });
      const reqDomain = String(urlObj.searchParams.get('domain') || '').trim().toLowerCase().replace(/^www\./, '');
      if (!reqDomain || !this._isKnownFaviconDomain(reqDomain)) {
        return new Response(null, { status: 404 });
      }
      return this.faviconCache.getIconResponse(reqDomain);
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

  _isKnownFaviconDomain(domain) {
    if ((this.liveState.tabs || []).some((t) => String(t.domain || '').toLowerCase() === domain)) {
      return true;
    }
    if (this.db?._one?.('SELECT 1 AS ok FROM items WHERE LOWER(domain) = ? LIMIT 1', domain)) {
      return true;
    }
    if (this.db?._one?.('SELECT 1 AS ok FROM session_tabs WHERE LOWER(url) LIKE ? LIMIT 1', `%${domain}%`)) {
      return true;
    }
    return false;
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

  _clearVerifyingSocket(ws) {
    const entry = this.verifyingSockets.get(ws);
    if (entry) {
      clearTimeout(entry.timer);
      this.verifyingSockets.delete(ws);
    }
  }

  _clearAllVerifyingSockets() {
    for (const entry of this.verifyingSockets.values()) {
      clearTimeout(entry.timer);
    }
    this.verifyingSockets.clear();
  }

  _rejectProfileMismatch(ws, existingProfileId, incomingProfileId) {
    this._clearVerifyingSocket(ws);
    this.pendingProfileConflict = {
      existingProfileId,
      incomingProfileId,
      detectedAt: Date.now(),
    };
    this.unverifiedSockets.delete(ws);
    this._safeSend(ws, {
      type: 'error',
      code: 'PROFILE_MISMATCH',
      message: 'Another Chrome profile is already paired with Chrome-Band. Confirm profile switch in Chrome-Band.',
    });
    try { ws.close(4009, 'Profile mismatch'); } catch {}
    this.onStateChange(this.getLiveState());
  }

  _activateVerifiedHelloSocket(ws, incomingProfile, extensionVersion = '0.1.0', bufferedSnapshot = null) {
    this._clearVerifyingSocket(ws);
    this.pendingProfileConflict = null;
    if (this.activeSocket !== ws) {
      this._promoteSocketToActive(ws, incomingProfile);
    } else {
      this.activeProfileId = incomingProfile;
    }
    this.liveState.extensionVersion = extensionVersion || '0.1.0';
    this.liveState.profileId = this.activeProfileId;
    if (bufferedSnapshot) {
      this._updateLiveTabs(bufferedSnapshot);
    } else {
      this.onStateChange(this.getLiveState());
    }
    Promise.resolve(this.onExtensionConnected()).catch(() => {});
  }

  _beginSameProfileVerification(ws, helloMsg, pairedProfile, incomingProfile) {
    this._clearVerifyingSocket(ws);
    const rpcId = `__cb_verify_profile_${this.nextVerifyId++}`;
    const timer = setTimeout(() => {
      if (!this.verifyingSockets.has(ws)) return;
      this._rejectProfileMismatch(ws, pairedProfile, incomingProfile);
    }, this.profileVerifyTimeoutMs);
    this.verifyingSockets.set(ws, {
      rpcId,
      timer,
      pairedProfile,
      incomingProfile,
      extensionVersion: helloMsg.version || '0.1.0',
      bufferedSnapshot: null,
    });
    const sent = this._safeSend(ws, {
      type: 'rpc.call',
      id: rpcId,
      action: 'bookmarks.getTree',
      payload: {},
    });
    if (!sent) {
      this._rejectProfileMismatch(ws, pairedProfile, incomingProfile);
    }
  }

  _handleWsOpen(ws) {
    // C01: Always keep new sockets unverified until a non-empty hello.profileId is validated!
    this.unverifiedSockets.add(ws);
  }

  _handleWsClose(ws) {
    this._clearVerifyingSocket(ws);
    this.unverifiedSockets.delete(ws);
    this._rejectPendingRpcs(ws, 'Extension socket closed');
    if (this.activeSocket === ws) {
      this.activeSocket = null;
      this.activeProfileId = null;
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

    // Pre-activation same-profile verification response (socket remains unverified until tree matches!)
    const verifying = this.verifyingSockets.get(ws);
    if (verifying && ws !== this.activeSocket) {
      if (msg.type === 'tabs.snapshot') {
        verifying.bufferedSnapshot = msg;
        return;
      }
      if (msg.type === 'rpc.result' && msg.id === verifying.rpcId) {
        this._clearVerifyingSocket(ws);
        const currentPaired = this.db.getSetting('paired_profile_id', '');
        if (this.activeSocket !== null || (currentPaired && currentPaired !== verifying.pairedProfile)) {
          this._rejectProfileMismatch(ws, currentPaired || verifying.pairedProfile, verifying.incomingProfile);
          return;
        }
        const check =
          msg.ok && Array.isArray(msg.result) && typeof this.db.verifySameChromeProfileByBookmarks === 'function'
            ? this.db.verifySameChromeProfileByBookmarks(verifying.pairedProfile, msg.result)
            : { match: false };
        if (check?.match) {
          this.db.rebindPairedProfileIdAtomic(verifying.pairedProfile, verifying.incomingProfile, {
            matchStats: check,
          });
          this._activateVerifiedHelloSocket(
            ws,
            verifying.incomingProfile,
            verifying.extensionVersion,
            verifying.bufferedSnapshot
          );
          this.onDataChange('bookmarks');
        } else {
          this._rejectProfileMismatch(ws, verifying.pairedProfile, verifying.incomingProfile);
        }
        return;
      }
    }

    // Handshake: require non-empty profileId and verify single-profile ownership BEFORE activating (C01).
    if (msg.type === 'hello') {
      const incomingProfile = String(msg.profileId || '').trim();
      const pairedProfile = this.db.getSetting('paired_profile_id', '');

      if (!incomingProfile) {
        // Reject anonymous hello — never activate an unidentified socket!
        this._clearVerifyingSocket(ws);
        this.unverifiedSockets.delete(ws);
        this._safeSend(ws, {
          type: 'error',
          code: 'PROFILE_ID_REQUIRED',
          message: 'Extension hello requires a non-empty profileId.',
        });
        try { ws.close(4008, 'Profile identity required'); } catch {}
        return;
      }

      if (!pairedProfile) {
        // C02 (Review v3): Atomically record initial profile & adopt ONLY strictly local never-paired creations;
        // ownerless remote-ID operations stay quarantined in 'review' and are NEVER replayed onto the first connecting profile!
        this.db.pairInitialProfileAtomic(incomingProfile);
      } else if (pairedProfile !== incomingProfile) {
        // If pairedProfile is NOT currently connected and has mirrored bookmarks, run a bounded read-only
        // pre-activation bookmark-tree check so a reinstalled / Chrome Web Store extension in the SAME
        // Chrome profile seamlessly rebinds without modifying the extension or losing bookmark metadata!
        const canVerifyReinstall =
          this.activeSocket === null &&
          typeof this.db.countMirroredBookmarksForProfile === 'function' &&
          this.db.countMirroredBookmarksForProfile(pairedProfile) > 0;
        if (canVerifyReinstall) {
          this._beginSameProfileVerification(ws, msg, pairedProfile, incomingProfile);
          return;
        }
        // Different Chrome profile attempted to connect! Reject and surface confirmation conflict.
        this._rejectProfileMismatch(ws, pairedProfile, incomingProfile);
        return;
      }

      this._activateVerifiedHelloSocket(ws, incomingProfile, msg.version || '0.1.0');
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
        else pending.reject(Object.assign(new Error(msg.error || 'Extension command failed'), { fromExtension: true }));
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
      const expectedOwner = this.activeProfileId;
      const expectedEpoch = this.connectionEpoch;
      this._enqueueSerializedBookmarkSync(async () => {
        if (this.activeProfileId !== expectedOwner || this.connectionEpoch !== expectedEpoch) return;
        const stats = this.db.syncChromeBookmarkTree(msg.tree || [], { ownerProfileId: expectedOwner });
        if (stats?.ok || stats?.quarantined) {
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
    this.snapshotGen++;
    this.liveState = {
      ...this.liveState,
      connected: this.isConnected(),
      hasFreshSnapshot: true,
      snapshotGen: this.snapshotGen,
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

  _isSameSession(expectedOwner, expectedEpoch) {
    return (
      this.isConnected() &&
      !!expectedOwner &&
      this.activeProfileId === expectedOwner &&
      this.connectionEpoch === expectedEpoch
    );
  }

  async _resolveChromeParentForOp(item) {
    const localParentId = String(item.localParentId || item.payload?.localParentId || '').trim();
    if (localParentId) {
      const parentFolder = this.db.getFolder(localParentId);
      if (!parentFolder) {
        // M07: Distinguish missing deleted parent from intentional root placement (localParentId === '')!
        return {
          ok: false,
          missingParent: true,
          reason: `Referenced local parent folder (${localParentId}) no longer exists`,
        };
      }
      if (!parentFolder.chrome_bookmark_id) {
        return {
          ok: false,
          waitingForParent: true,
          reason: `Parent folder "${parentFolder.name}" has not synced to Chrome yet`,
        };
      }
      return { ok: true, parentId: parentFolder.chrome_bookmark_id };
    }
    return { ok: true, parentId: String(item.payload?.parentId || this.db.getDefaultChromeRootId()) };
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

  // C01 + H01 (Review v3): Validate Chrome tree FIRST using shared pure validator & O(N) index.
  // Never infer deletion authority from a name/URL match; never re-create blindly on invalid/absent reads.
  async _reconcileUncertainCreatesWithTree(tree, expectedOwner) {
    const validated = validateAndIndexChromeBookmarkTree(tree);
    if (!validated.ok) {
      return {
        treeOk: false,
        reason: validated.reason,
        boundCount: 0,
        ambiguousCount: 0,
        reviewCount: 0,
      };
    }

    const uncertainOps = this.db
      .listSyncOps({ includeFailed: false, ownerProfileId: expectedOwner })
      .filter((o) => o.op === 'bookmarks.create' && o.status === 'uncertain');

    let boundCount = 0;
    let ambiguousCount = 0;
    let reviewCount = 0;

    for (const item of uncertainOps) {
      if (!item.localId) {
        this.db.markSyncOpStatus(item.id, {
          status: 'review',
          lastError: 'Legacy unbound create requires review',
          incrementAttempt: false,
        });
        reviewCount++;
        continue;
      }

      // C01 (Review v3): If the local entity was deleted during an uncertain/timed-out create,
      // NEVER guess a matching Chrome node and NEVER emit a compensating delete/removeTree!
      const localEntity =
        item.entityType === 'folder'
          ? this.db.getFolder(item.localId)
          : this.db.getItem(item.localId);
      if (!localEntity || item.deletedLocally) {
        this.db.markSyncOpStatus(item.id, {
          status: 'review',
          lastError: `Local ${item.entityType || 'bookmark'} was deleted while create status was uncertain — manual review required (automatic remote delete blocked)`,
          incrementAttempt: false,
        });
        reviewCount++;
        continue;
      }

      const parentRes = await this._resolveChromeParentForOp(item);
      if (!parentRes.ok) continue;

      const isFolder = item.entityType === 'folder' || !item.payload?.url;
      const wantTitle = String(item.payload?.title || '').trim();
      const wantUrl = isFolder ? '' : String(item.payload?.url || '').trim();
      const lookupKey = `${isFolder ? 'F' : 'I'}|${String(parentRes.parentId)}|${wantTitle}|${wantUrl}`;
      const rawCandidates = validated.byKey.get(lookupKey) || [];

      const matches = [];
      for (const n of rawCandidates) {
        const alreadyBound = isFolder
          ? this.db.getFolderByChromeId(n.id)
          : this.db.getItemByChromeId(n.id);
        if (!alreadyBound) matches.push(n);
      }

      if (matches.length >= 1) {
        // C02 (Review v4): NEVER turn a speculative title/parent/URL match into permanent writable authority!
        // Persist candidate match(es) separately on the review record until explicit user association or dismissal.
        const candidateSummaries = matches.map((n) => ({
          id: String(n.id),
          title: String(n.title || ''),
          url: String(n.url || ''),
          parentId: n.parentId != null ? String(n.parentId) : '',
          childCount: n.childCount || 0,
        }));
        const reason =
          matches.length === 1
            ? `Timed-out create matched candidate Chrome ${isFolder ? 'folder' : 'bookmark'} #${matches[0].id} by name/parent — explicit review & association required before binding`
            : `Ambiguous reconciliation (${matches.length} matching Chrome nodes) — explicit review required`;
        this.db.markUncertainCreateForReview(item.id, { candidates: candidateSummaries, reason });
        if (matches.length > 1) ambiguousCount++;
        reviewCount++;
      } else {
        // H01 (Review v3): Even on a valid tree, absence at the original name/parent cannot distinguish
        // an unexecuted write from a renamed/moved node — keep for review instead of issuing a blind 2nd create!
        this.db.markSyncOpStatus(item.id, {
          status: 'review',
          lastError: 'Timed-out create was not found at expected parent/name — review before retrying or dismissing',
          incrementAttempt: false,
        });
        reviewCount++;
      }
    }

    return { treeOk: true, boundCount, ambiguousCount, reviewCount };
  }

  async _flushBookmarkSyncQueueUnlocked({ skipTrailingTreeSync = false } = {}) {
    const expectedOwner = this.activeProfileId;
    const expectedEpoch = this.connectionEpoch;
    if (!this._isSameSession(expectedOwner, expectedEpoch)) {
      return { flushed: 0, failed: 0, skipped: 0, remaining: this.db.countSyncOps(expectedOwner || null).pending };
    }

    let flushed = 0;
    let failed = 0;
    let skipped = 0;
    let cachedTreeForReconcile = null;

    // H01/H02: One validated reconciliation pass per flush batch if any uncertain creates exist!
    const initialOps = this.db.listSyncOps({ includeFailed: false, ownerProfileId: expectedOwner });
    if (initialOps.some((o) => o.op === 'bookmarks.create' && o.status === 'uncertain')) {
      try {
        cachedTreeForReconcile = await this.callExtension('bookmarks.getTree', {}, 10000);
        if (!this._isSameSession(expectedOwner, expectedEpoch)) {
          return { flushed: 0, failed: 0, skipped: 0, remaining: this.db.countSyncOps(expectedOwner).pending };
        }
        const rec = await this._reconcileUncertainCreatesWithTree(cachedTreeForReconcile, expectedOwner);
        if (!rec.treeOk) {
          // H01 (Review v3): Incomplete/partial tree -> abort flush with zero new writes, keeping uncertain ops intact!
          return {
            flushed,
            failed,
            skipped,
            remaining: this.db.countSyncOps(expectedOwner).pending,
            reconcileFailed: true,
            reason: rec.reason,
          };
        }
        flushed += rec.boundCount;
      } catch {
        // Tree read failed -> DO NOT treat uncertain creates as uncreated! Keep them uncertain and abort flush.
        return {
          flushed,
          failed,
          skipped,
          remaining: this.db.countSyncOps(expectedOwner).pending,
          reconcileFailed: true,
        };
      }
    }

    // Loop up to 3 passes so compensating deletes / follow-up updates enqueued during bind run immediately!
    for (let pass = 0; pass < 3; pass++) {
      if (!this._isSameSession(expectedOwner, expectedEpoch)) break;
      const ops = this.db.listSyncOps({ includeFailed: false, ownerProfileId: expectedOwner });
      if (ops.length === 0) break;

      let progressedThisPass = false;
      let halted = false;

      for (const item of ops) {
        // C01: Verify profile owner & epoch strictly before every single command!
        if (!this._isSameSession(expectedOwner, expectedEpoch)) {
          halted = true;
          break;
        }
        if (item.ownerProfileId !== expectedOwner) {
          skipped++;
          continue;
        }

        // C02 (Review v4): Never blindly replay an uncertain create — only explicit review/reconciliation resolves it!
        if (item.op === 'bookmarks.create' && item.status === 'uncertain') {
          skipped++;
          continue;
        }

        try {
          if (item.op === 'bookmarks.create') {
            // M07: Legacy unbound create -> review state, never create an unowned orphan!
            if (!item.localId) {
              this.db.markSyncOpStatus(item.id, {
                status: 'review',
                lastError: 'Legacy unbound create without local_id requires manual review',
                incrementAttempt: false,
              });
              failed++;
              continue;
            }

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

            const parentRes = await this._resolveChromeParentForOp(item);
            if (!parentRes.ok) {
              if (parentRes.missingParent) {
                this.db.markSyncOpStatus(item.id, {
                  status: 'review',
                  lastError: parentRes.reason,
                  incrementAttempt: false,
                });
                failed++;
              } else {
                skipped++;
              }
              continue;
            }

            // H03: Mark op in_flight and snapshot freshest payload + revision BEFORE dispatching!
            const snap = this.db.markSyncOpInFlight(item.id, true);
            if (!snap || snap.deletedLocally) {
              if (snap) this.db.deleteSyncOp(item.id);
              continue;
            }

            const createPayload = {
              ...snap.payload,
              parentId: parentRes.parentId,
            };
            const created = await this.callExtension('bookmarks.create', createPayload);

            // C01: Validate session & epoch right after await!
            if (!created?.id) {
              this.db.markSyncOpInFlight(item.id, false);
              throw new Error('Chrome bookmarks.create did not return an ID');
            }

            // C01/H03: Positive creation ack -> bind returned Chrome ID atomically; compensating delete allowed ONLY here!
            const bindRes = this.db.bindChromeIdAndDeleteSyncOp({
              syncOpId: item.id,
              entityType: item.entityType,
              localId: item.localId,
              chromeBookmarkId: String(created.id),
              expectedRevision: snap.revision,
              confirmedCreation: true,
            });
            flushed++;
            progressedThisPass = true;
            if (bindRes?.compensatedRemove || bindRes?.followUpEnqueued) {
              // Immediately loop to dispatch compensating remove or follow-up update
              break;
            }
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
              if (parentRes.missingParent) {
                this.db.markSyncOpStatus(item.id, { status: 'review', lastError: parentRes.reason, incrementAttempt: false });
                failed++;
              } else {
                skipped++;
              }
              continue;
            }
            resolvedPayload.parentId = parentRes.parentId;
          }

          // C01 (Review v4): Compensating folder deletion MUST NEVER dispatch bookmarks.removeTree!
          // Always downgrade to empty-folder-only bookmarks.remove, and require a verified empty children array before dispatch.
          const isCompensating = Boolean(item.payload?.compensating);
          let dispatchOp = item.op;
          if (isCompensating && dispatchOp === 'bookmarks.removeTree') {
            dispatchOp = 'bookmarks.remove';
          }
          if (isCompensating && item.payload?.checkEmptyFolder) {
            let sub = null;
            let subErr = null;
            try {
              sub = await this.callExtension('bookmarks.getSubTree', { id: targetRes.id });
            } catch (err) {
              subErr = String(err?.message || err);
            }
            const node = Array.isArray(sub) ? sub[0] : sub;
            const hasVerifiedEmptyChildren = Boolean(node && Array.isArray(node.children) && node.children.length === 0);
            if (!hasVerifiedEmptyChildren) {
              const reason = subErr
                ? `Compensating delete paused: could not verify Chrome folder ${targetRes.id} is empty (${subErr})`
                : !node || !Array.isArray(node.children)
                  ? `Compensating delete paused: incomplete subtree response for Chrome folder ${targetRes.id}`
                  : `Refused compensating delete of Chrome folder ${targetRes.id}: folder contains ${node.children.length} child item(s)`;
              this.db.markSyncOpStatus(item.id, {
                status: 'review',
                lastError: reason,
                incrementAttempt: false,
              });
              failed++;
              continue;
            }
          }

          if (dispatchOp === 'bookmarks.removeTree') {
            let sub = null;
            let subErr = null;
            try {
              sub = await this.callExtension('bookmarks.getSubTree', { id: targetRes.id });
            } catch (err) {
              subErr = err;
            }
            if (subErr?.fromExtension && /can't find bookmark|no bookmark/i.test(String(subErr.message || ''))) {
              this.db.deleteSyncOp(item.id);
              flushed++;
              progressedThisPass = true;
              continue;
            }
            const node = Array.isArray(sub) ? sub[0] : sub;
            const known = new Set((item.payload?.knownIds || []).map(String));
            const unknown = [];
            const visit = (n) => {
              for (const c of n?.children || []) {
                if (!known.has(String(c.id))) unknown.push(c);
                visit(c);
              }
            };
            if (node && Array.isArray(node.children)) visit(node);
            if (subErr || !Array.isArray(node?.children) || unknown.length > 0) {
              const reason = subErr
                ? `Folder delete paused: could not read Chrome folder ${targetRes.id} (${String(subErr.message || subErr)})`
                : !Array.isArray(node?.children)
                  ? `Folder delete paused: could not read the Chrome folder ${targetRes.id}`
                  : `Folder delete paused: Chrome folder holds ${unknown.length} item(s) that were not in it when you deleted it`;
              this.db.markSyncOpStatus(item.id, {
                status: 'review',
                lastError: reason,
                incrementAttempt: false,
              });
              failed++;
              continue;
            }
            delete resolvedPayload.knownIds;
          }

          this.db.markSyncOpInFlight(item.id, true);
          await this.callExtension(dispatchOp, resolvedPayload);
          this.db.deleteSyncOp(item.id);
          flushed++;
          progressedThisPass = true;
        } catch (err) {
          const errMsg = String(err?.message || err);
          // C01 (Review v4): If a compensating delete fails (e.g. Chrome's bookmarks.remove rejected a newly-populated folder or reply lost),
          // keep it in 'review' rather than retrying blindly or escalating to removeTree!
          if (item.payload?.compensating) {
            this.db.markSyncOpStatus(item.id, { status: 'review', lastError: errMsg, incrementAttempt: false });
            failed++;
            continue;
          }
          if (err?.fromExtension && /^bookmarks\.remove/.test(item.op) && /can't find bookmark|no bookmark/i.test(errMsg)) {
            this.db.deleteSyncOp(item.id);
            flushed++;
            progressedThisPass = true;
            continue;
          }
          if (err?.fromExtension) {
            this.db.markSyncOpStatus(item.id, { status: 'failed', lastError: errMsg });
            failed++;
            continue;
          }
          const nextStatus = item.op === 'bookmarks.create' ? 'uncertain' : 'pending';
          this.db.markSyncOpStatus(item.id, { status: nextStatus, lastError: errMsg });
          halted = true;
          break;
        }
      }

      if (halted || !progressedThisPass) break;
    }

    if (!skipTrailingTreeSync && flushed > 0 && this._isSameSession(expectedOwner, expectedEpoch)) {
      const tree = await this.callExtension('bookmarks.getTree', {}).catch(() => null);
      if (tree && this._isSameSession(expectedOwner, expectedEpoch)) {
        await this._reconcileUncertainCreatesWithTree(tree, expectedOwner);
        this.db.syncChromeBookmarkTree(tree, { ownerProfileId: expectedOwner });
      }
      this.onDataChange('bookmarks');
    } else if (failed > 0 || flushed > 0) {
      this.onDataChange('bookmarks');
    }

    const counts = this.db.countSyncOps(expectedOwner);
    return { flushed, failed, skipped, remaining: counts.pending, totalQueue: counts.total };
  }

  async _requestBookmarkSyncUnlocked({ allowLargeRemoval = false, approvalToken = null } = {}) {
    const expectedOwner = this.activeProfileId;
    const expectedEpoch = this.connectionEpoch;
    if (!this._isSameSession(expectedOwner, expectedEpoch)) return null;

    const tree = await this.callExtension('bookmarks.getTree', {});
    if (!this._isSameSession(expectedOwner, expectedEpoch)) return null;

    // H02: Reconcile any uncertain creates against this tree BEFORE normal import so no duplicates are created!
    await this._reconcileUncertainCreatesWithTree(tree || [], expectedOwner);

    const stats = this.db.syncChromeBookmarkTree(tree || [], {
      allowLargeRemoval,
      approvalToken,
      ownerProfileId: expectedOwner,
    });
    this.onDataChange('bookmarks');
    return stats;
  }

  async requestBookmarkSync({ allowLargeRemoval = false, approvalToken = null } = {}) {
    return this._enqueueSerializedBookmarkSync(() =>
      this._requestBookmarkSyncUnlocked({ allowLargeRemoval, approvalToken })
    );
  }

  async flushBookmarkSyncQueue() {
    return this._enqueueSerializedBookmarkSync(() =>
      this._flushBookmarkSyncQueueUnlocked({ skipTrailingTreeSync: false })
    );
  }

  // Serialized full sync with ZERO redundant tree reads!
  async syncBookmarksFull({ allowLargeRemoval = false, approvalToken = null } = {}) {
    return this._enqueueSerializedBookmarkSync(async () => {
      const flush = await this._flushBookmarkSyncQueueUnlocked({ skipTrailingTreeSync: true });
      const stats = await this._requestBookmarkSyncUnlocked({ allowLargeRemoval, approvalToken });
      if (!stats) return null;
      return { ...stats, flush };
    });
  }
}
