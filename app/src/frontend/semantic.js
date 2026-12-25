// Chrome-Band Frontend Semantic Engine (Phase 3.2 — Vanilla ES Module)
// Manages lazy Web Worker lifecycle (0 MB RAM when disabled), SQLite vector sync,
// Hybrid Ctrl+K search across Live/Inbox/Bookmarks, and non-destructive folder/tag suggestions.

const MODEL_ID = 'Xenova/bge-small-en-v1.5';
const SUMMARIZER_IDLE_SECONDS = 120;
const MIN_SUGGEST_INBOX = 0.62;
const MIN_SUGGEST_LIVE = 0.62;
const MIN_SUGGEST_BOOKMARK = 0.66;
const MIN_SUGGEST_TAG = 0.64;
const MIN_SEARCH_SCORE = 0.56;

const FOLDER_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'your', 'into', 'about', 'how', 'what',
  'when', 'where', 'why', 'guide', 'tutorial', 'docs', 'documentation', 'overview', 'home',
  'page', 'official', 'site', 'blog', 'post', 'article', 'news', 'best', 'top', 'free', 'new',
  'using', 'build', 'make', 'create', 'getting', 'started', 'introduction', 'intro', 'review',
  'complete', 'ultimate', 'simple', 'quick', 'learn', 'online', 'app', 'web', 'www', 'com',
  'org', 'net', 'io', 'dev', 'gov', 'edu', 'html', 'http', 'https', 'index', 'untitled',
]);

export function buildFolderBreadcrumb(folderId, folders = []) {
  if (!folderId) return { path: 'Unsorted', name: 'Unsorted', depth: 0, isSubfolder: false };
  const byId = new Map((folders || []).map((f) => [f.id, f]));
  const chain = [];
  const seen = new Set();
  let cur = byId.get(folderId);
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.unshift(cur.name || 'Folder');
    cur = cur.parent_id ? byId.get(cur.parent_id) : null;
  }
  if (chain.length === 0) return { path: 'Folder', name: 'Folder', depth: 0, isSubfolder: false };
  return {
    path: chain.join(' / '),
    name: chain[chain.length - 1],
    depth: Math.max(0, chain.length - 1),
    isSubfolder: chain.length > 1,
  };
}

export function deriveShortFolderName(title = '', domain = '') {
  const cleanTitle = String(title || '')
    .replace(/\|.*$/, '')
    .replace(/\s+[-–—:]\s+.*$/, '')
    .replace(/[^a-zA-Z0-9\s+#-]/g, ' ')
    .trim();

  const words = cleanTitle
    .split(/\s+/)
    .map((w) => w.replace(/^[-]+|[-]+$/g, ''))
    .filter((w) => w.length >= 2 && !/^\d+$/.test(w) && !FOLDER_STOP_WORDS.has(w.toLowerCase()));

  if (words.length >= 2) {
    return words
      .slice(0, 2)
      .map((w) => (w === w.toUpperCase() && w.length <= 6 ? w : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()))
      .join(' ');
  }
  if (words.length === 1) {
    const w = words[0];
    return w === w.toUpperCase() && w.length <= 6 ? w : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
  }

  // Fallback to cleaned domain brand name (e.g. "developer.mozilla.org" -> "Mozilla")
  const host = String(domain || '').toLowerCase().replace(/^www\./, '');
  const parts = host.split('.').filter((p) => p && !FOLDER_STOP_WORDS.has(p));
  const brand = parts.length > 0 ? parts[parts.length - 1] : '';
  if (brand && brand.length >= 2) {
    return brand.charAt(0).toUpperCase() + brand.slice(1);
  }
  return 'Reading';
}

export function fnv1aHash(str) {
  const s = String(str || '');
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export function float32ToBase64(f32) {
  const u8 = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
  let bin = '';
  for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
  return btoa(bin);
}

export function base64ToFloat32(b64) {
  if (!b64) return null;
  const bin = atob(String(b64));
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  if (u8.byteLength === 0 || u8.byteLength % 4 !== 0) return null;
  return new Float32Array(u8.buffer);
}

export function dotProduct(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

export function computeCentroid(vectors) {
  if (!vectors || vectors.length === 0) return null;
  const dim = vectors[0].length;
  const acc = new Float32Array(dim);
  for (const v of vectors) {
    if (!v || v.length !== dim) continue;
    for (let i = 0; i < dim; i++) acc[i] += v[i];
  }
  let norm = 0;
  for (let i = 0; i < dim; i++) norm += acc[i] * acc[i];
  norm = Math.sqrt(norm);
  if (norm <= 1e-8) return null;
  for (let i = 0; i < dim; i++) acc[i] /= norm;
  return acc;
}

export function buildItemEmbeddingText(item) {
  const tagsText = Array.isArray(item.tags) ? item.tags.map((t) => (typeof t === 'string' ? t : t.name)).join(' ') : '';
  return [
    item.title || '',
    item.domain || '',
    item.summary || '',
    item.note || '',
    item.highlight_text || '',
    tagsText,
    (item.snapshot_excerpt || '').slice(0, 1000),
  ]
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .join('\n')
    .slice(0, 1800);
}

export function buildLiveTabText(tab) {
  return [tab.title || '', tab.domain || '', tab.groupTitle || '']
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .join(' — ')
    .slice(0, 400);
}

export class SemanticEngine {
  constructor({ onStatusChange, onSuggestionsUpdated, onSearchUpdated, onAutoFile }) {
    this.onStatusChange = onStatusChange || (() => {});
    this.onSuggestionsUpdated = onSuggestionsUpdated || (() => {});
    this.onSearchUpdated = onSearchUpdated || (() => {});
    this.onAutoFile = onAutoFile || (async () => {});

    this.worker = null;
    this.workerBlobUrl = null;
    this.nextMsgId = 1;
    this.pending = new Map();

    this.enabled = false;
    this.bridgePort = 47821;
    this.status = 'disabled'; // 'disabled' | 'loading' | 'ready' | 'indexing' | 'error'
    this.device = 'unloaded';
    this.lastError = '';

    // Persistent SQLite-backed item vectors: Map<itemId, { textHash, vector: Float32Array }>
    this.itemVectors = new Map();
    // Ephemeral in-RAM live tab vectors: Map<tabCacheKey, Float32Array>
    this.liveVectors = new Map();
    // Query LRU cache: Map<queryLower, Float32Array>
    this.queryCache = new Map();

    this.indexProgress = { done: 0, total: 0, bytes: 0 };
    this.indexing = false;
    this.resyncQueued = false;
    this.vectorsHydrated = false;
    this.lastSyncAt = 0;
    this.embeddingLive = false;

    // Computed suggestions
    this.inboxSuggestions = new Map();    // itemId -> { folderId, folderName, scorePct, tags: [{name, scorePct}] }
    this.bookmarkSuggestions = new Map(); // itemId -> { folderId, folderName, scorePct }
    this.liveSuggestions = new Map();     // tabId -> { folderId, folderName, scorePct }
    this.dismissedIds = new Set();
    this.autoFiledIds = new Set();

    // Latest query scores: { query, inbox: Map, bookmarks: Map, live: Map }
    this.lastSearch = { query: '', scores: new Map(), liveScores: new Map() };

    // Phase 3.3: Offline flan-t5-small summarizer state + 2-min idle auto-unload
    this.summarizerLoaded = false;
    this.summarizerBusy = false;
    this.summarizerDevice = 'unloaded';
    this.summarizerIdleLeft = 0;
    this.summarizerIdleTimer = null;
  }

  getStatusSnapshot() {
    return {
      enabled: this.enabled,
      status: this.status,
      device: this.device,
      lastError: this.lastError,
      model: MODEL_ID,
      indexedCount: this.itemVectors.size,
      totalItems: this.indexProgress.total,
      bytes: this.indexProgress.bytes,
      indexing: this.indexing,
      summarizerLoaded: this.summarizerLoaded,
      summarizerBusy: this.summarizerBusy,
      summarizerDevice: this.summarizerDevice,
      summarizerIdleLeft: this.summarizerIdleLeft,
    };
  }

  _emitStatus() {
    this.onStatusChange(this.getStatusSnapshot());
  }

  async _createWorker() {
    if (this.worker) return;
    try {
      this.worker = new Worker(new URL('./ai-worker.js', import.meta.url), { type: 'module' });
    } catch {
      // Fallback for strict file:// WebView2 worker rules: load ai-worker via Blob URL
      const workerUrl = new URL('./ai-worker.js', import.meta.url).href;
      const resp = await fetch(workerUrl);
      const code = await resp.text();
      const blob = new Blob([code], { type: 'application/javascript' });
      this.workerBlobUrl = URL.createObjectURL(blob);
      this.worker = new Worker(this.workerBlobUrl, { type: 'module' });
    }

    this.worker.addEventListener('message', (ev) => {
      const { id, ok, result, error } = ev.data || {};
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      if (ok) entry.resolve(result);
      else entry.reject(new Error(error || 'AI worker error'));
    });

    this.worker.addEventListener('error', (err) => {
      const msg = err?.message || 'AI worker crashed';
      for (const entry of this.pending.values()) entry.reject(new Error(msg));
      this.pending.clear();
      this.status = 'error';
      this.lastError = msg;
      this._emitStatus();
    });
  }

  _callWorker(type, payload) {
    if (!this.worker) return Promise.reject(new Error('Semantic worker is not running'));
    const id = this.nextMsgId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, type, payload });
    });
  }

  async enable({ bridgePort = 47821, state }) {
    this.bridgePort = bridgePort;
    if (this.enabled && (this.status === 'ready' || this.status === 'indexing' || this.status === 'loading')) {
      return;
    }
    this.enabled = true;
    this.status = 'loading';
    this.lastError = '';
    this._emitStatus();

    try {
      await this._createWorker();
      const initRes = await this._callWorker('init', { bridgePort: this.bridgePort, modelId: MODEL_ID });
      if (!this.enabled) return; // Disabled while loading

      this.device = initRes.device || 'wasm';
      this.status = 'ready';
      this._emitStatus();

      await this.syncAndIndex(state);
    } catch (err) {
      this.status = 'error';
      this.lastError = String(err?.message || err);
      this._emitStatus();
      throw err;
    }
  }

  _terminateWorker() {
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // ignore
      }
      this.worker = null;
    }
    if (this.workerBlobUrl) {
      URL.revokeObjectURL(this.workerBlobUrl);
      this.workerBlobUrl = null;
    }
    for (const entry of this.pending.values()) entry.reject(new Error('AI worker stopped'));
    this.pending.clear();
  }

  _resetSummarizerIdleTimer() {
    if (this.summarizerIdleTimer) {
      clearInterval(this.summarizerIdleTimer);
      this.summarizerIdleTimer = null;
    }
    this.summarizerIdleLeft = SUMMARIZER_IDLE_SECONDS;
    this.summarizerIdleTimer = setInterval(() => {
      if (this.summarizerBusy) return;
      this.summarizerIdleLeft--;
      if (this.summarizerIdleLeft <= 0) {
        this.unloadOfflineSummarizer().catch(() => {});
      } else {
        this._emitStatus();
      }
    }, 1000);
  }

  async unloadOfflineSummarizer() {
    if (this.summarizerIdleTimer) {
      clearInterval(this.summarizerIdleTimer);
      this.summarizerIdleTimer = null;
    }
    this.summarizerLoaded = false;
    this.summarizerBusy = false;
    this.summarizerDevice = 'unloaded';
    this.summarizerIdleLeft = 0;

    if (!this.enabled) {
      this._terminateWorker();
    } else if (this.worker) {
      await this._callWorker('unload-summarizer', {}).catch(() => {});
    }
    this._emitStatus();
  }

  async summarizeOffline({ bridgePort = 47821, text = '', type = 'tldr', length = 'medium', mode = 'article', context = '' }) {
    this.bridgePort = bridgePort || this.bridgePort;
    this.summarizerBusy = true;
    this._emitStatus();
    try {
      await this._createWorker();
      const res = await this._callWorker('summarize', {
        bridgePort: this.bridgePort,
        text,
        type,
        length,
        mode,
        context,
      });
      this.summarizerLoaded = true;
      this.summarizerDevice = res?.device || 'wasm';
      this.summarizerBusy = false;
      this._resetSummarizerIdleTimer();
      this._emitStatus();
      return res;
    } catch (err) {
      this.summarizerBusy = false;
      this._emitStatus();
      throw err;
    }
  }

  async suggestShortFolderName({ bridgePort = 47821, title = '', domain = '', summary = '', allowOfflineAi = true }) {
    const fallback = deriveShortFolderName(title, domain);
    if (!allowOfflineAi) return fallback;
    try {
      this.bridgePort = bridgePort || this.bridgePort;
      this.summarizerBusy = true;
      this._emitStatus();
      await this._createWorker();
      const res = await this._callWorker('suggest-folder-name', {
        bridgePort: this.bridgePort,
        title,
        domain,
        summary,
      });
      this.summarizerLoaded = true;
      this.summarizerBusy = false;
      this._resetSummarizerIdleTimer();
      this._emitStatus();
      const candidate = String(res?.name || '').trim();
      if (candidate.length >= 2 && candidate.length <= 28 && !/^(website|webpage|page|link|article|folder|category|general|other|misc)$/i.test(candidate)) {
        return candidate;
      }
      return fallback;
    } catch {
      this.summarizerBusy = false;
      this._emitStatus();
      return fallback;
    }
  }

  async findTopInboxFolders({ item = null, tab = null, state, limit = 3 }) {
    const inboxFolders = state?.inboxFolders || [];
    const inboxItems = state?.inboxItems || [];
    if (inboxFolders.length === 0) return [];

    // Precompute breadcrumb paths & existing item titles per folder (including nested subfolders)
    const crumbMap = new Map();
    const folderItemsMap = new Map();
    for (const f of inboxFolders) {
      crumbMap.set(f.id, buildFolderBreadcrumb(f.id, inboxFolders));
      folderItemsMap.set(f.id, []);
    }
    for (const it of inboxItems) {
      if (it.folder_id && folderItemsMap.has(it.folder_id)) {
        folderItemsMap.get(it.folder_id).push(it);
      }
    }

    const formatReason = (folderId, via, domainCount = 0) => {
      const members = folderItemsMap.get(folderId) || [];
      if (via === 'semantic') {
        if (members.length === 0) return 'Matches folder / subfolder topic name';
        const sample = members
          .slice(0, 2)
          .map((m) => String(m.title || m.domain || '').trim().slice(0, 24))
          .filter(Boolean)
          .join(', ');
        return `Matches ${members.length} link${members.length === 1 ? '' : 's'}${sample ? ` (${sample}${members.length > 2 ? '…' : ''})` : ''}`;
      }
      if (domainCount > 0 && members.length > 0) {
        return `Matches folder name & ${domainCount} saved ${domainCount === 1 ? 'link' : 'links'} from same site`;
      }
      if (members.length > 0) {
        return `Matches folder name (${members.length} saved ${members.length === 1 ? 'link' : 'links'})`;
      }
      return 'Matches folder / subfolder name';
    };

    // 1. Semantic centroid match across all folders & nested subfolders when bge-small-en-v1.5 is ready
    if (this.enabled && this.worker && (this.status === 'ready' || this.status === 'indexing')) {
      let targetVec = null;
      if (item?.id && this.itemVectors.has(item.id)) {
        targetVec = this.itemVectors.get(item.id).vector;
      } else if (tab) {
        const key = `${tab.url}|${tab.title || ''}`;
        targetVec = this.liveVectors.get(key) || null;
        if (!targetVec) {
          const res = await this._callWorker('embed', { texts: [buildLiveTabText(tab)], isQuery: false }).catch(() => null);
          if (res?.buffers?.[0]) {
            targetVec = new Float32Array(res.buffers[0]);
            this.liveVectors.set(key, targetVec);
          }
        }
      } else if (item) {
        const res = await this._callWorker('embed', { texts: [buildItemEmbeddingText(item)], isQuery: false }).catch(() => null);
        if (res?.buffers?.[0]) targetVec = new Float32Array(res.buffers[0]);
      }

      if (targetVec) {
        const folderBuckets = new Map();
        for (const it of inboxItems) {
          if (!it.folder_id) continue;
          const v = this.itemVectors.get(it.id)?.vector;
          if (!v) continue;
          if (!folderBuckets.has(it.folder_id)) folderBuckets.set(it.folder_id, []);
          folderBuckets.get(it.folder_id).push(v);
        }

        // Embed full breadcrumb path ("Parent / Subfolder") for empty folders/subfolders
        const emptyFolders = inboxFolders.filter((f) => !folderBuckets.has(f.id));
        if (emptyFolders.length > 0) {
          const nameRes = await this._callWorker('embed', {
            texts: emptyFolders.map((f) => crumbMap.get(f.id)?.path || f.name),
            isQuery: false,
          }).catch(() => null);
          if (nameRes?.buffers) {
            emptyFolders.forEach((f, idx) => {
              if (nameRes.buffers[idx]) folderBuckets.set(f.id, [new Float32Array(nameRes.buffers[idx])]);
            });
          }
        }

        const scored = [];
        for (const f of inboxFolders) {
          const vecs = folderBuckets.get(f.id);
          if (!vecs || vecs.length === 0) continue;
          const centroid = computeCentroid(vecs);
          if (!centroid) continue;
          const sim = dotProduct(targetVec, centroid);
          if (sim >= MIN_SUGGEST_INBOX) {
            const crumb = crumbMap.get(f.id) || { path: f.name, name: f.name, depth: 0, isSubfolder: false };
            scored.push({
              folderId: f.id,
              folderName: f.name,
              folderPath: crumb.path,
              isSubfolder: crumb.isSubfolder,
              depth: crumb.depth,
              sim,
              scorePct: Math.round(sim * 100),
              matchCount: (folderItemsMap.get(f.id) || []).length,
              reason: formatReason(f.id, 'semantic'),
              via: 'semantic',
            });
          }
        }
        scored.sort((a, b) => b.sim - a.sim || b.depth - a.depth);
        if (scored.length > 0) return scored.slice(0, limit);
      }
    }

    // 2. Lightweight token/path/domain fallback (runs when Semantic Search is OFF or below semantic threshold)
    const srcText = `${item?.title || tab?.title || ''} ${item?.domain || tab?.domain || ''} ${item?.summary || ''}`.toLowerCase();
    const srcTokens = new Set(
      srcText
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 3 && !FOLDER_STOP_WORDS.has(w))
    );
    const targetDomain = (item?.domain || tab?.domain || '').toLowerCase();
    if (srcTokens.size === 0 && !targetDomain) return [];

    const kwScored = [];
    for (const f of inboxFolders) {
      const crumb = crumbMap.get(f.id) || { path: f.name, name: f.name, depth: 0, isSubfolder: false };
      const leafTokens = String(f.name || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 3 && !FOLDER_STOP_WORDS.has(w));
      const pathTokens = String(crumb.path || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 3 && !FOLDER_STOP_WORDS.has(w));

      let leafHits = 0;
      for (const lt of leafTokens) {
        if (srcTokens.has(lt) || srcText.includes(lt)) leafHits++;
      }
      let pathHits = 0;
      for (const pt of new Set(pathTokens)) {
        if (srcTokens.has(pt) || srcText.includes(pt)) pathHits++;
      }

      const members = folderItemsMap.get(f.id) || [];
      const domainMatches = targetDomain
        ? members.filter((it) => (it.domain || '').toLowerCase() === targetDomain).length
        : 0;

      // Favor direct subfolder leaf hits so "Hardware / Power Electronics" ranks above "Hardware"
      const score = leafHits * 35 + Math.max(0, pathHits - leafHits) * 15 + (domainMatches > 0 ? 40 : 0) + (crumb.isSubfolder && leafHits > 0 ? 8 : 0);
      if (score >= 35) {
        kwScored.push({
          folderId: f.id,
          folderName: f.name,
          folderPath: crumb.path,
          isSubfolder: crumb.isSubfolder,
          depth: crumb.depth,
          score,
          scorePct: Math.min(92, 50 + Math.round(score * 0.45)),
          matchCount: members.length,
          reason: formatReason(f.id, 'keyword', domainMatches),
          via: 'keyword',
        });
      }
    }
    kwScored.sort((a, b) => b.score - a.score || b.depth - a.depth);
    return kwScored.slice(0, limit);
  }

  disable() {
    this.enabled = false;
    this.indexing = false;
    this.resyncQueued = false;
    this.vectorsHydrated = false;
    this.lastSyncAt = 0;
    this.embeddingLive = false;
    if (this.summarizerLoaded || this.summarizerBusy) {
      if (this.worker) this._callWorker('unload-embedder', {}).catch(() => {});
    } else {
      this._terminateWorker();
    }

    // Release all in-memory vectors immediately so RAM drops back to baseline
    this.itemVectors.clear();
    this.liveVectors.clear();
    this.queryCache.clear();
    this.inboxSuggestions.clear();
    this.bookmarkSuggestions.clear();
    this.liveSuggestions.clear();
    this.lastSearch = { query: '', scores: new Map(), liveScores: new Map() };
    this.device = 'unloaded';
    this.status = 'disabled';
    this.lastError = '';
    this._emitStatus();
    this.onSuggestionsUpdated();
  }

  dismissSuggestion(key) {
    this.dismissedIds.add(String(key));
    this.inboxSuggestions.delete(key);
    this.bookmarkSuggestions.delete(key);
    this.liveSuggestions.delete(Number(key));
    this.onSuggestionsUpdated();
  }

  async syncAndIndex(state, { forceRebuild = false } = {}) {
    if (!this.enabled || !this.worker) return;
    if (this.indexing) {
      this.resyncQueued = true;
      return;
    }
    this.indexing = true;
    try {
      if (forceRebuild) {
        await tiny.api.call('clearEmbeddingsIndex');
        this.itemVectors.clear();
        this.vectorsHydrated = false;
        this.lastSyncAt = 0;
      }

      const needVectors = !this.vectorsHydrated;
      const sinceUpdatedAt = needVectors ? 0 : this.lastSyncAt;
      const data = await tiny.api.call('getSemanticIndexData', {
        includeVectors: needVectors,
        sinceUpdatedAt,
      });
      if (!this.enabled) return;

      const items = data.items || [];
      const allIds = Array.isArray(data.allIds) ? data.allIds : items.map((it) => it.id);
      const validIdSet = new Set(allIds);
      this.indexProgress.total = allIds.length;
      this.indexProgress.bytes = data.stats?.bytes || 0;

      if (needVectors) {
        // Hydrate persisted SQLite BLOB vectors ONCE when Semantic Search is enabled (M09)
        this.itemVectors.clear();
        for (const row of data.embeddings || []) {
          if (!validIdSet.has(row.itemId)) continue;
          const f32 = base64ToFloat32(row.vectorB64);
          if (f32 && f32.length > 0) {
            this.itemVectors.set(row.itemId, {
              textHash: row.textHash || '',
              urlRevision: Number(row.urlRevision || 1),
              vector: f32,
            });
          }
        }
        this.vectorsHydrated = true;
      } else {
        // Incremental pass: evict any removed item IDs from memory without resending existing vectors!
        for (const id of Array.from(this.itemVectors.keys())) {
          if (!validIdSet.has(id)) {
            this.itemVectors.delete(id);
          }
        }
      }
      if (data.syncCursor) {
        this.lastSyncAt = Number(data.syncCursor);
      } else {
        for (const it of items) {
          if (Number(it.updated_at) > this.lastSyncAt) this.lastSyncAt = Number(it.updated_at);
        }
      }

      // Determine items needing embedding among returned items (new, content changed, or url_revision changed)
      const toEmbed = [];
      for (const item of items) {
        const curRev = Number(item.url_revision || 1);
        const text = buildItemEmbeddingText(item);
        const textHash = fnv1aHash(`rev:${curRev}\n${text}`);
        const existing = this.itemVectors.get(item.id);
        if (!existing || existing.textHash !== textHash || existing.urlRevision !== curRev) {
          if (existing && existing.urlRevision !== curRev) {
            this.itemVectors.delete(item.id);
          }
          toEmbed.push({ item, text, textHash, urlRevision: curRev });
        }
      }

      this.indexProgress.done = this.itemVectors.size;
      if (toEmbed.length > 0) {
        this.status = 'indexing';
        this._emitStatus();
      }

      const newlyIndexedUnsorted = [];
      const BATCH = 4;
      for (let i = 0; i < toEmbed.length; i += BATCH) {
        if (!this.enabled || !this.worker) return;
        const slice = toEmbed.slice(i, i + BATCH);
        const res = await this._callWorker('embed', {
          texts: slice.map((x) => x.text),
          isQuery: false,
        });
        if (!this.enabled) return;

        const saveEntries = [];
        for (let j = 0; j < slice.length; j++) {
          const buf = res.buffers?.[j];
          if (!buf) continue;
          const f32 = new Float32Array(buf);
          const { item, textHash, urlRevision } = slice[j];
          this.itemVectors.set(item.id, { textHash, urlRevision, vector: f32 });
          saveEntries.push({
            itemId: item.id,
            textHash,
            urlRevision,
            vectorB64: float32ToBase64(f32),
          });
          if (item.space === 'inbox' && !item.folder_id) {
            newlyIndexedUnsorted.push(item.id);
          }
        }

        if (saveEntries.length > 0) {
          const savedRes = await tiny.api.call('saveEmbeddingsBatch', {
            model: MODEL_ID,
            entries: saveEntries,
          });
          this.indexProgress.bytes = savedRes?.stats?.bytes || this.indexProgress.bytes;
        }
        this.indexProgress.done = this.itemVectors.size;
        this._emitStatus();

        // Yield between small batches so UI stays 100% responsive
        await new Promise((r) => setTimeout(r, 20));
      }

      this.status = 'ready';
      this._emitStatus();

      // Recompute suggestions across Inbox, Bookmarks, and Live tabs
      await this.embedLiveTabs(state?.live?.tabs || []);
      this.recomputeSuggestions(state, { newlyIndexedUnsorted });
    } catch (err) {
      if (this.enabled) {
        this.status = 'error';
        this.lastError = String(err?.message || err);
        this._emitStatus();
      }
    } finally {
      this.indexing = false;
      if (this.resyncQueued && this.enabled && this.worker) {
        this.resyncQueued = false;
        this.syncAndIndex(state).catch(() => {});
      }
    }
  }

  async embedLiveTabs(tabs = []) {
    if (!this.enabled || !this.worker || this.embeddingLive) return { embedded: 0 };
    const MAX_WORKING_SET = 200;
    const MAX_CACHE_ENTRIES = 250;

    // R17: Select a stable active/pinned/most-recent working set BEFORE embedding,
    // and deduplicate keys within the batch so 500 stable tabs never thrash the cache!
    const valid = (tabs || []).filter((t) => t?.url && /^https?:\/\//i.test(t.url));
    const prioritized = [...valid].sort(
      (a, b) =>
        (Number(!!b.active) - Number(!!a.active)) ||
        (Number(!!b.pinned) - Number(!!a.pinned)) ||
        ((Number(b.lastAccessed) || 0) - (Number(a.lastAccessed) || 0)) ||
        ((Number(a.windowId) || 0) - (Number(b.windowId) || 0)) ||
        ((Number(a.index) || 0) - (Number(b.index) || 0)) ||
        ((Number(a.id) || 0) - (Number(b.id) || 0))
    );

    const activeKeys = new Set();
    const missing = [];
    const queuedMissingKeys = new Set();

    for (const tab of prioritized) {
      const key = `${tab.url}|${tab.title || ''}`;
      if (!activeKeys.has(key)) {
        if (activeKeys.size >= MAX_WORKING_SET) continue;
        activeKeys.add(key);
      }
      if (!this.liveVectors.has(key) && !queuedMissingKeys.has(key)) {
        queuedMissingKeys.add(key);
        missing.push({ key, text: buildLiveTabText(tab) });
      }
    }

    if (missing.length === 0) return { embedded: 0 };

    this.embeddingLive = true;
    let embedded = 0;
    try {
      const BATCH = 6;
      for (let i = 0; i < missing.length; i += BATCH) {
        if (!this.enabled || !this.worker) return { embedded };
        const slice = missing.slice(i, i + BATCH);
        const res = await this._callWorker('embed', {
          texts: slice.map((x) => x.text),
          isQuery: false,
        });
        for (let j = 0; j < slice.length; j++) {
          const buf = res?.buffers?.[j];
          if (buf) {
            this.liveVectors.set(slice[j].key, new Float32Array(buf));
            embedded++;
          }
        }
        await new Promise((r) => setTimeout(r, 10));
      }

      // Evict stale keys NOT in the active working set first so cached active tabs are never displaced!
      if (this.liveVectors.size > MAX_CACHE_ENTRIES) {
        for (const k of this.liveVectors.keys()) {
          if (this.liveVectors.size <= MAX_CACHE_ENTRIES) break;
          if (!activeKeys.has(k)) this.liveVectors.delete(k);
        }
        while (this.liveVectors.size > MAX_CACHE_ENTRIES) {
          const oldest = this.liveVectors.keys().next().value;
          this.liveVectors.delete(oldest);
        }
      }
      return { embedded };
    } catch {
      return { embedded };
    } finally {
      this.embeddingLive = false;
    }
  }

  recomputeSuggestions(state, { newlyIndexedUnsorted = [] } = {}) {
    if (!this.enabled || !state) return;

    const inboxFolders = state.inboxFolders || [];
    const bookmarkFolders = state.bookmarkFolders || [];
    const inboxItems = state.inboxItems || [];
    const bookmarkItems = state.bookmarkItems || [];
    const liveTabs = state.live?.tabs || [];

    // 1. Compute Inbox folder centroids (folders with >=1 indexed item)
    const inboxFolderNameMap = new Map(inboxFolders.map((f) => [f.id, f.name]));
    const inboxFolderBuckets = new Map();
    const tagBuckets = new Map();

    for (const it of inboxItems) {
      const vec = this.itemVectors.get(it.id)?.vector;
      if (!vec) continue;
      if (it.folder_id && inboxFolderNameMap.has(it.folder_id)) {
        if (!inboxFolderBuckets.has(it.folder_id)) inboxFolderBuckets.set(it.folder_id, []);
        inboxFolderBuckets.get(it.folder_id).push(vec);
      }
      for (const t of it.tags || []) {
        if (!tagBuckets.has(t.name)) tagBuckets.set(t.name, []);
        tagBuckets.get(t.name).push(vec);
      }
    }

    const inboxCentroids = [];
    for (const [folderId, vecs] of inboxFolderBuckets.entries()) {
      const c = computeCentroid(vecs);
      const crumb = buildFolderBreadcrumb(folderId, inboxFolders);
      if (c) inboxCentroids.push({ folderId, folderName: crumb.path, centroid: c });
    }

    // Also include bookmark tags in tag centroids
    for (const it of bookmarkItems) {
      const vec = this.itemVectors.get(it.id)?.vector;
      if (!vec) continue;
      for (const t of it.tags || []) {
        if (!tagBuckets.has(t.name)) tagBuckets.set(t.name, []);
        tagBuckets.get(t.name).push(vec);
      }
    }

    const tagCentroids = [];
    for (const [tagName, vecs] of tagBuckets.entries()) {
      const c = computeCentroid(vecs);
      if (c) tagCentroids.push({ name: tagName, centroid: c });
    }

    // 2. Compute Bookmark subfolder centroids (non-root Chrome bookmark folders with >=1 indexed bookmark)
    const bmkFolderMap = new Map(bookmarkFolders.map((f) => [f.id, f]));
    const protectedRoots = new Set((state.settings?.protectedChromeRootIds || ['0', '1', '2', '3']).map(String));
    const rootBmkFolderIds = new Set(
      bookmarkFolders
        .filter((f) => !f.parent_id || protectedRoots.has(String(f.chrome_bookmark_id || '')))
        .map((f) => f.id)
    );
    const bmkFolderBuckets = new Map();
    for (const it of bookmarkItems) {
      const vec = this.itemVectors.get(it.id)?.vector;
      if (!vec || !it.folder_id || rootBmkFolderIds.has(it.folder_id)) continue;
      if (!bmkFolderBuckets.has(it.folder_id)) bmkFolderBuckets.set(it.folder_id, []);
      bmkFolderBuckets.get(it.folder_id).push(vec);
    }

    const bmkCentroids = [];
    for (const [folderId, vecs] of bmkFolderBuckets.entries()) {
      const f = bmkFolderMap.get(folderId);
      const c = computeCentroid(vecs);
      if (f && c) bmkCentroids.push({ folderId, folderName: f.name, centroid: c });
    }

    // 3. Score Unsorted Inbox items -> suggest Inbox folder + top 2 tags
    this.inboxSuggestions.clear();
    const autoFileEnabled = !!state.settings?.semantic?.autoFile;
    const autoThreshold = (Number(state.settings?.semantic?.threshold) || 88) / 100;
    const newlySet = new Set(newlyIndexedUnsorted);
    const autoFileCandidates = [];

    for (const it of inboxItems) {
      if (it.folder_id) continue; // Already filed
      if (this.dismissedIds.has(it.id)) continue;
      const vec = this.itemVectors.get(it.id)?.vector;
      if (!vec) continue;

      let bestFolder = null;
      for (const fc of inboxCentroids) {
        const sim = dotProduct(vec, fc.centroid);
        if (sim >= MIN_SUGGEST_INBOX && (!bestFolder || sim > bestFolder.sim)) {
          bestFolder = { folderId: fc.folderId, folderName: fc.folderName, sim };
        }
      }

      const existingTags = new Set((it.tags || []).map((t) => t.name));
      const suggestedTags = tagCentroids
        .filter((tc) => !existingTags.has(tc.name))
        .map((tc) => ({ name: tc.name, sim: dotProduct(vec, tc.centroid) }))
        .filter((x) => x.sim >= MIN_SUGGEST_TAG)
        .sort((a, b) => b.sim - a.sim)
        .slice(0, 2)
        .map((x) => ({ name: x.name, scorePct: Math.round(x.sim * 100) }));

      if (bestFolder || suggestedTags.length > 0) {
        const scorePct = bestFolder ? Math.round(bestFolder.sim * 100) : 0;
        this.inboxSuggestions.set(it.id, {
          folderId: bestFolder?.folderId || null,
          folderName: bestFolder?.folderName || '',
          scorePct,
          tags: suggestedTags,
        });

        if (
          autoFileEnabled &&
          bestFolder &&
          bestFolder.sim >= autoThreshold &&
          newlySet.has(it.id) &&
          !this.autoFiledIds.has(it.id)
        ) {
          this.autoFiledIds.add(it.id);
          autoFileCandidates.push({ item: it, folderId: bestFolder.folderId, folderName: bestFolder.folderName, scorePct });
        }
      }
    }

    // 4. Score root-level Bookmarks -> suggest nested Chrome bookmark subfolder
    this.bookmarkSuggestions.clear();
    for (const it of bookmarkItems) {
      if (it.folder_id && !rootBmkFolderIds.has(it.folder_id)) continue; // Already inside a specific subfolder
      if (this.dismissedIds.has(it.id)) continue;
      const vec = this.itemVectors.get(it.id)?.vector;
      if (!vec) continue;

      let best = null;
      for (const fc of bmkCentroids) {
        const sim = dotProduct(vec, fc.centroid);
        if (sim >= MIN_SUGGEST_BOOKMARK && (!best || sim > best.sim)) {
          best = { folderId: fc.folderId, folderName: fc.folderName, sim };
        }
      }
      if (best) {
        this.bookmarkSuggestions.set(it.id, {
          folderId: best.folderId,
          folderName: best.folderName,
          scorePct: Math.round(best.sim * 100),
        });
      }
    }

    // 5. Score Live Chrome Tabs -> suggest target Inbox folder for 1-click Stash
    this.liveSuggestions.clear();
    for (const tab of liveTabs) {
      if (this.dismissedIds.has(`live:${tab.id}`)) continue;
      const key = `${tab.url}|${tab.title || ''}`;
      const vec = this.liveVectors.get(key);
      if (!vec) continue;

      let best = null;
      for (const fc of inboxCentroids) {
        const sim = dotProduct(vec, fc.centroid);
        if (sim >= MIN_SUGGEST_LIVE && (!best || sim > best.sim)) {
          best = { folderId: fc.folderId, folderName: fc.folderName, sim };
        }
      }
      if (best) {
        this.liveSuggestions.set(tab.id, {
          folderId: best.folderId,
          folderName: best.folderName,
          scorePct: Math.round(best.sim * 100),
        });
      }
    }

    this.onSuggestionsUpdated();

    // Execute optional auto-file for newly stashed high-confidence Unsorted items
    for (const cand of autoFileCandidates) {
      Promise.resolve(this.onAutoFile(cand)).catch(() => {});
    }
  }

  async runSearch(rawQuery, state) {
    const q = String(rawQuery || '').trim();
    if (!q || !this.enabled || !this.worker || this.status === 'loading' || this.status === 'error') {
      this.lastSearch = { query: '', scores: new Map(), liveScores: new Map() };
      return this.lastSearch;
    }

    const qKey = q.toLowerCase();
    let qVec = this.queryCache.get(qKey);
    if (!qVec) {
      const res = await this._callWorker('embed', { texts: [q], isQuery: true });
      const buf = res.buffers?.[0];
      if (!buf) return this.lastSearch;
      qVec = new Float32Array(buf);
      this.queryCache.set(qKey, qVec);
      if (this.queryCache.size > 32) {
        const oldest = this.queryCache.keys().next().value;
        this.queryCache.delete(oldest);
      }
    }

    const scores = new Map();
    for (const [itemId, entry] of this.itemVectors.entries()) {
      const sim = dotProduct(qVec, entry.vector);
      if (sim >= MIN_SEARCH_SCORE) {
        scores.set(itemId, Math.round(sim * 100));
      }
    }

    const liveScores = new Map();
    for (const tab of state?.live?.tabs || []) {
      const key = `${tab.url}|${tab.title || ''}`;
      const vec = this.liveVectors.get(key);
      if (!vec) continue;
      const sim = dotProduct(qVec, vec);
      if (sim >= MIN_SEARCH_SCORE) {
        liveScores.set(tab.id, Math.round(sim * 100));
      }
    }

    this.lastSearch = { query: q, scores, liveScores };
    this.onSearchUpdated(this.lastSearch);
    return this.lastSearch;
  }
}
