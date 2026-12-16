// Synchronous SQLite persistence layer using txiki.js's built-in `tjs:sqlite`.
// Note: In tjs:sqlite, statements are fully sync with .run(), .all(), .finalize() only (no .get()).

import { Database } from 'tjs:sqlite';
import { canonicalizeUrl, extractDomain, isStorableUrl } from './url.js';

const MAX_AUTO_RECOVERY_SESSIONS = 15;
const MAX_OPERATION_RECEIPTS = 200;
const DEFAULT_BRIDGE_PORT = 47821;

function newId(prefix = 'id') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function generateToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export class ChromeBandDB {
  constructor(dbPath, { initialPairingToken = '' } = {}) {
    this.dbPath = dbPath;
    this.db = new Database(dbPath);
    this.db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this._migrate();
    this._ensureDefaults(initialPairingToken);
  }

  close() {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  _run(sql, ...params) {
    const stmt = this.db.prepare(sql);
    try {
      stmt.run(...params);
    } finally {
      stmt.finalize();
    }
  }

  _all(sql, ...params) {
    const stmt = this.db.prepare(sql);
    try {
      return stmt.all(...params);
    } finally {
      stmt.finalize();
    }
  }

  _one(sql, ...params) {
    const rows = this._all(sql, ...params);
    return rows.length > 0 ? rows[0] : null;
  }

  _tx(fn) {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  _migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS folders (
        id TEXT PRIMARY KEY,
        space TEXT NOT NULL CHECK(space IN ('inbox', 'bookmark')),
        chrome_bookmark_id TEXT UNIQUE,
        parent_id TEXT,
        name TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY,
        space TEXT NOT NULL CHECK(space IN ('inbox', 'bookmark')),
        chrome_bookmark_id TEXT UNIQUE,
        url TEXT NOT NULL,
        canonical_url TEXT NOT NULL,
        title TEXT NOT NULL,
        domain TEXT NOT NULL DEFAULT '',
        fav_icon_url TEXT DEFAULT '',
        folder_id TEXT,
        note TEXT DEFAULT '',
        highlight_text TEXT DEFAULT '',
        summary TEXT DEFAULT '',
        snooze_until INTEGER,
        watch_status TEXT NOT NULL DEFAULT 'idle',
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_opened_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS tags (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        color TEXT NOT NULL DEFAULT 'primary'
      );

      CREATE TABLE IF NOT EXISTS item_tags (
        item_id TEXT NOT NULL,
        tag_id TEXT NOT NULL,
        PRIMARY KEY (item_id, tag_id),
        FOREIGN KEY (item_id) REFERENCES items(id) ON DELETE CASCADE,
        FOREIGN KEY (tag_id) REFERENCES tags(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        is_auto_recovery INTEGER NOT NULL DEFAULT 0,
        signature TEXT DEFAULT '',
        window_count INTEGER NOT NULL DEFAULT 1,
        tab_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS session_tabs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        window_key TEXT NOT NULL DEFAULT 'win_0',
        group_title TEXT DEFAULT '',
        group_color TEXT DEFAULT '',
        tab_index INTEGER NOT NULL DEFAULT 0,
        url TEXT NOT NULL,
        title TEXT NOT NULL,
        fav_icon_url TEXT DEFAULT '',
        pinned INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS sync_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        op TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS watch_configs (
        item_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        interval_min INTEGER NOT NULL DEFAULT 60,
        fetch_mode TEXT NOT NULL DEFAULT 'auto',
        feed_url TEXT DEFAULT '',
        css_selector TEXT DEFAULT '',
        condition_type TEXT NOT NULL DEFAULT 'any',
        condition_value TEXT DEFAULT '',
        sound_enabled INTEGER NOT NULL DEFAULT 0,
        sound_name TEXT NOT NULL DEFAULT 'chime',
        toast_enabled INTEGER NOT NULL DEFAULT 1,
        auto_open_chrome INTEGER NOT NULL DEFAULT 0,
        cooldown_min INTEGER NOT NULL DEFAULT 60,
        last_checked_at INTEGER,
        last_changed_at INTEGER,
        last_auto_opened_at INTEGER,
        http_status INTEGER,
        health_detail TEXT DEFAULT '',
        last_diff_old TEXT DEFAULT '',
        last_diff_new TEXT DEFAULT '',
        FOREIGN KEY (item_id) REFERENCES items(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS snapshots (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        extracted_text TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (item_id) REFERENCES items(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS embeddings (
        item_id TEXT PRIMARY KEY,
        model TEXT NOT NULL,
        text_hash TEXT NOT NULL DEFAULT '',
        vector BLOB NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (item_id) REFERENCES items(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS operation_receipts (
        op_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS watch_baselines (
        item_id TEXT PRIMARY KEY,
        config_key TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        extracted_text TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (item_id) REFERENCES items(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_items_space ON items(space);
      CREATE INDEX IF NOT EXISTS idx_items_canonical ON items(canonical_url);
      CREATE INDEX IF NOT EXISTS idx_items_folder ON items(folder_id);
      CREATE INDEX IF NOT EXISTS idx_folders_space ON folders(space);
      CREATE INDEX IF NOT EXISTS idx_sessions_recovery ON sessions(is_auto_recovery, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_snapshots_item ON snapshots(item_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_embeddings_model ON embeddings(model);
      CREATE INDEX IF NOT EXISTS idx_receipts_created ON operation_receipts(created_at DESC);
    `);

    // Safe additive column migrations for existing portable databases
    const itemCols = this._all('PRAGMA table_info(items)').map((c) => c.name);
    if (!itemCols.includes('snooze_auto_open')) {
      this.db.exec('ALTER TABLE items ADD COLUMN snooze_auto_open INTEGER NOT NULL DEFAULT 0;');
    }
    if (!itemCols.includes('last_health_check')) {
      this.db.exec('ALTER TABLE items ADD COLUMN last_health_check INTEGER;');
    }
    if (!itemCols.includes('health_status')) {
      this.db.exec("ALTER TABLE items ADD COLUMN health_status TEXT NOT NULL DEFAULT 'unknown';");
    }
    if (!itemCols.includes('health_http_status')) {
      this.db.exec('ALTER TABLE items ADD COLUMN health_http_status INTEGER;');
    }
    if (!itemCols.includes('health_detail')) {
      this.db.exec("ALTER TABLE items ADD COLUMN health_detail TEXT NOT NULL DEFAULT '';");
    }

    const stabCols = this._all('PRAGMA table_info(session_tabs)').map((c) => c.name);
    if (!stabCols.includes('group_key')) {
      this.db.exec("ALTER TABLE session_tabs ADD COLUMN group_key TEXT NOT NULL DEFAULT '';");
    }

    const sqCols = this._all('PRAGMA table_info(sync_queue)').map((c) => c.name);
    if (!sqCols.includes('entity_type')) {
      this.db.exec("ALTER TABLE sync_queue ADD COLUMN entity_type TEXT NOT NULL DEFAULT '';");
    }
    if (!sqCols.includes('local_id')) {
      this.db.exec("ALTER TABLE sync_queue ADD COLUMN local_id TEXT NOT NULL DEFAULT '';");
    }
    if (!sqCols.includes('local_parent_id')) {
      this.db.exec("ALTER TABLE sync_queue ADD COLUMN local_parent_id TEXT NOT NULL DEFAULT '';");
    }
    if (!sqCols.includes('status')) {
      this.db.exec("ALTER TABLE sync_queue ADD COLUMN status TEXT NOT NULL DEFAULT 'pending';");
    }
    if (!sqCols.includes('attempts')) {
      this.db.exec('ALTER TABLE sync_queue ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;');
    }
    if (!sqCols.includes('last_error')) {
      this.db.exec("ALTER TABLE sync_queue ADD COLUMN last_error TEXT NOT NULL DEFAULT '';");
    }
    if (!sqCols.includes('updated_at')) {
      this.db.exec('ALTER TABLE sync_queue ADD COLUMN updated_at INTEGER;');
    }
  }

  _ensureDefaults(initialPairingToken = '') {
    if (!this.getSetting('pairing_token')) {
      const cleanInitial = String(initialPairingToken || '').trim();
      this.setSetting('pairing_token', cleanInitial || generateToken());
    }
    if (!this.getSetting('bridge_port')) {
      this.setSetting('bridge_port', String(DEFAULT_BRIDGE_PORT));
    }
    if (!this.getSetting('theme')) {
      this.setSetting('theme', 'chromeband-light');
    }
    if (!this.getSetting('hide_on_close')) {
      this.setSetting('hide_on_close', 'true');
    }
    if (!this.getSetting('dock_mode')) {
      this.setSetting('dock_mode', 'normal');
    }
    if (!this.getSetting('dock_style')) {
      this.setSetting('dock_style', 'appbar');
    }
    if (!this.getSetting('dock_width')) {
      this.setSetting('dock_width', '380');
    }
    if (!this.getSetting('scanner_muted')) {
      this.setSetting('scanner_muted', 'false');
    }
    if (!this.getSetting('quiet_hours_enabled')) {
      this.setSetting('quiet_hours_enabled', 'false');
    }
    if (!this.getSetting('quiet_hours_start')) {
      this.setSetting('quiet_hours_start', '22:00');
    }
    if (!this.getSetting('quiet_hours_end')) {
      this.setSetting('quiet_hours_end', '08:00');
    }
    if (!this.getSetting('sweep_enabled')) {
      this.setSetting('sweep_enabled', 'false');
    }
    if (!this.getSetting('sweep_hours')) {
      this.setSetting('sweep_hours', '24');
    }
    if (!this.getSetting('sweep_skip_pinned')) {
      this.setSetting('sweep_skip_pinned', 'true');
    }
    if (!this.getSetting('sweep_skip_audible')) {
      this.setSetting('sweep_skip_audible', 'true');
    }
    if (!this.getSetting('sweep_folder_id')) {
      this.setSetting('sweep_folder_id', '');
    }
    if (!this.getSetting('sweep_allowlist')) {
      this.setSetting('sweep_allowlist', 'mail.google.com,calendar.google.com,localhost');
    }
    if (!this.getSetting('offline_no_background_network')) {
      this.setSetting('offline_no_background_network', 'false');
    }
    if (!this.getSetting('third_party_favicon_lookup')) {
      this.setSetting('third_party_favicon_lookup', 'false');
    }
    if (!this.getSetting('background_health_audit')) {
      this.setSetting('background_health_audit', 'false');
    }
  }

  // ── Settings ───────────────────────────────────────────────────────────────

  getSetting(key, fallback = null) {
    const row = this._one('SELECT value FROM settings WHERE key = ?', key);
    return row ? row.value : fallback;
  }

  setSetting(key, value) {
    this._run(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      key,
      String(value)
    );
  }

  getAllSettings() {
    const rows = this._all('SELECT key, value FROM settings');
    const out = {};
    for (const r of rows) out[r.key] = r.value;
    return out;
  }

  regeneratePairingToken() {
    const token = generateToken();
    this.setSetting('pairing_token', token);
    return token;
  }

  getBridgePort() {
    const n = Number(this.getSetting('bridge_port', String(DEFAULT_BRIDGE_PORT)));
    return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : DEFAULT_BRIDGE_PORT;
  }

  // ── Folders ────────────────────────────────────────────────────────────────

  listFolders(space = null) {
    if (space) {
      return this._all(
        'SELECT * FROM folders WHERE space = ? ORDER BY sort_order ASC, name COLLATE NOCASE ASC',
        space
      );
    }
    return this._all('SELECT * FROM folders ORDER BY space ASC, sort_order ASC, name COLLATE NOCASE ASC');
  }

  getFolder(id) {
    return this._one('SELECT * FROM folders WHERE id = ?', id);
  }

  getFolderByChromeId(chromeBookmarkId) {
    return this._one('SELECT * FROM folders WHERE chrome_bookmark_id = ?', String(chromeBookmarkId));
  }

  createFolder({ space = 'inbox', name, parentId = null, chromeBookmarkId = null, sortOrder = 0 }) {
    const cleanName = String(name || '').trim();
    if (!cleanName) throw new Error('Folder name is required');
    const now = Date.now();
    const id = newId('fld');
    this._run(
      `INSERT INTO folders (id, space, chrome_bookmark_id, parent_id, name, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      space,
      chromeBookmarkId ? String(chromeBookmarkId) : null,
      parentId || null,
      cleanName,
      sortOrder,
      now,
      now
    );
    return this.getFolder(id);
  }

  renameFolder(id, name) {
    const cleanName = String(name || '').trim();
    if (!cleanName) throw new Error('Folder name is required');
    this._run('UPDATE folders SET name = ?, updated_at = ? WHERE id = ?', cleanName, Date.now(), id);
    return this.getFolder(id);
  }

  moveFolder(id, parentId = null) {
    if (id === parentId) throw new Error('Cannot move a folder into itself');
    // Prevent circular hierarchy
    let cursor = parentId;
    while (cursor) {
      if (cursor === id) throw new Error('Cannot move a folder into its own descendant');
      const f = this.getFolder(cursor);
      cursor = f?.parent_id || null;
    }
    this._run('UPDATE folders SET parent_id = ?, updated_at = ? WHERE id = ?', parentId || null, Date.now(), id);
    return this.getFolder(id);
  }

  deleteFolder(id) {
    return this._tx(() => {
      // Collect descendant folders so deleting a category tree cleans up nested children cleanly.
      const toDelete = new Set([id]);
      const allFolders = this._all('SELECT id, parent_id, chrome_bookmark_id FROM folders');
      let added = true;
      while (added) {
        added = false;
        for (const f of allFolders) {
          if (f.parent_id && toDelete.has(f.parent_id) && !toDelete.has(f.id)) {
            toDelete.add(f.id);
            added = true;
          }
        }
      }
      const target = this.getFolder(id);
      const removedLocalIds = [...toDelete];
      for (const fid of toDelete) {
        if (target?.space === 'bookmark') {
          const childItems = this._all('SELECT id FROM items WHERE folder_id = ?', fid);
          for (const ci of childItems) {
            removedLocalIds.push(ci.id);
            this._run('DELETE FROM sync_queue WHERE local_id = ?', ci.id);
          }
          this._run('DELETE FROM items WHERE folder_id = ?', fid);
        } else {
          this._run('UPDATE items SET folder_id = NULL, updated_at = ? WHERE folder_id = ?', Date.now(), fid);
        }
        this._run('DELETE FROM sync_queue WHERE local_id = ?', fid);
        this._run('DELETE FROM folders WHERE id = ?', fid);
      }
      return { removedLocalIds };
    });
  }

  // ── Tags ───────────────────────────────────────────────────────────────────

  listTags() {
    return this._all(`
      SELECT t.*, COUNT(it.item_id) AS item_count
      FROM tags t
      LEFT JOIN item_tags it ON it.tag_id = t.id
      GROUP BY t.id
      ORDER BY t.name COLLATE NOCASE ASC
    `);
  }

  ensureTag(name, color = 'primary') {
    const clean = String(name || '').trim().toLowerCase().replace(/^#/, '');
    if (!clean) throw new Error('Tag name is required');
    const existing = this._one('SELECT * FROM tags WHERE name = ?', clean);
    if (existing) return existing;
    const id = newId('tag');
    this._run('INSERT INTO tags (id, name, color) VALUES (?, ?, ?)', id, clean, color);
    return this._one('SELECT * FROM tags WHERE id = ?', id);
  }

  deleteTag(id) {
    this._run('DELETE FROM tags WHERE id = ?', id);
  }

  setItemTags(itemId, tagNames) {
    const uniqueNames = [...new Set((tagNames || []).map((t) => String(t).trim().toLowerCase().replace(/^#/, '')).filter(Boolean))];
    this._tx(() => {
      this._run('DELETE FROM item_tags WHERE item_id = ?', itemId);
      for (const name of uniqueNames) {
        const tag = this.ensureTag(name);
        this._run('INSERT OR IGNORE INTO item_tags (item_id, tag_id) VALUES (?, ?)', itemId, tag.id);
      }
    });
    return this.getItem(itemId);
  }

  // ── Items (Tab Inbox & Bookmark Mirror) ────────────────────────────────────

  _attachTags(items) {
    if (!items || items.length === 0) return [];
    const tagLinks = this._all(`
      SELECT it.item_id, t.id, t.name, t.color
      FROM item_tags it
      JOIN tags t ON t.id = it.tag_id
      ORDER BY t.name COLLATE NOCASE ASC
    `);
    const byItem = new Map();
    for (const row of tagLinks) {
      let arr = byItem.get(row.item_id);
      if (!arr) {
        arr = [];
        byItem.set(row.item_id, arr);
      }
      arr.push({ id: row.id, name: row.name, color: row.color });
    }
    return items.map((item) => ({
      ...item,
      tags: byItem.get(item.id) || [],
    }));
  }

  getItem(id) {
    const row = this._one('SELECT * FROM items WHERE id = ?', id);
    if (!row) return null;
    return this._attachTags([row])[0];
  }

  getItemByChromeId(chromeBookmarkId) {
    const row = this._one('SELECT * FROM items WHERE chrome_bookmark_id = ?', String(chromeBookmarkId));
    if (!row) return null;
    return this._attachTags([row])[0];
  }

  listItems({ space = null, search = '', folderId = null, tag = null } = {}) {
    const where = [];
    const params = [];
    if (space) {
      where.push('i.space = ?');
      params.push(space);
    }
    if (folderId === '__unfiled__') {
      where.push('i.folder_id IS NULL');
    } else if (folderId) {
      where.push('i.folder_id = ?');
      params.push(folderId);
    }
    if (search && search.trim()) {
      const q = `%${search.trim().toLowerCase()}%`;
      where.push('(LOWER(i.title) LIKE ? OR LOWER(i.url) LIKE ? OR LOWER(i.domain) LIKE ? OR LOWER(i.note) LIKE ? OR LOWER(i.highlight_text) LIKE ? OR LOWER(i.summary) LIKE ?)');
      params.push(q, q, q, q, q, q);
    }
    let join = '';
    if (tag) {
      join = 'JOIN item_tags itf ON itf.item_id = i.id JOIN tags tf ON tf.id = itf.tag_id';
      where.push('tf.name = ?');
      params.push(tag.toLowerCase());
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const orderSql = 'ORDER BY i.title COLLATE NOCASE ASC, i.url COLLATE NOCASE ASC';
    const rows = this._all(`SELECT DISTINCT i.* FROM items i ${join} ${whereSql} ${orderSql}`, ...params);
    return this._attachTags(rows);
  }

  getOperationReceipt(opId) {
    if (!opId) return null;
    const row = this._one('SELECT result_json FROM operation_receipts WHERE op_id = ?', String(opId));
    if (!row) return null;
    try {
      return JSON.parse(row.result_json);
    } catch {
      return null;
    }
  }

  _saveOperationReceipt(opId, kind, result) {
    if (!opId) return;
    this._run(
      'INSERT OR REPLACE INTO operation_receipts (op_id, kind, result_json, created_at) VALUES (?, ?, ?, ?)',
      String(opId),
      String(kind || 'op'),
      JSON.stringify(result),
      Date.now()
    );
    const old = this._all(
      'SELECT op_id FROM operation_receipts ORDER BY created_at DESC LIMIT -1 OFFSET ?',
      MAX_OPERATION_RECEIPTS
    );
    for (const r of old) {
      this._run('DELETE FROM operation_receipts WHERE op_id = ?', r.op_id);
    }
  }

  stashTab({
    url,
    title,
    favIconUrl = '',
    folderId = null,
    note = '',
    highlightText = '',
    summary = '',
    tags = [],
    snoozeUntil = null,
    mergeExact = false,
  }) {
    const rawUrl = String(url || '').trim();
    const canonical = canonicalizeUrl(rawUrl);
    if (!rawUrl || !canonical || !isStorableUrl(rawUrl)) throw new Error('Valid storable URL is required');
    const domain = extractDomain(rawUrl);
    const cleanTitle = String(title || domain || rawUrl).trim();
    const cleanSummary = String(summary || '').trim();
    const now = Date.now();

    // Non-destructive similarity hint via canonical_url (never overwrites distinct URLs or multiplicity!).
    const similarRow = this._one(
      "SELECT COUNT(*) AS cnt FROM items WHERE space = 'inbox' AND canonical_url = ?",
      canonical
    );
    const similarExistingCount = Number(similarRow?.cnt || 0);

    // Only merge if caller explicitly requested mergeExact AND the exact raw URL matches.
    const existing = mergeExact
      ? this._one("SELECT * FROM items WHERE space = 'inbox' AND url = ? LIMIT 1", rawUrl)
      : null;

    let itemId;
    let deduplicated = false;
    if (existing) {
      deduplicated = true;
      itemId = existing.id;
      const mergedNote = note && note.trim()
        ? (existing.note && existing.note !== note.trim() ? `${existing.note}\n${note.trim()}` : note.trim())
        : existing.note;
      const mergedHighlight = highlightText && highlightText.trim()
        ? highlightText.trim()
        : existing.highlight_text;
      const mergedSummary = cleanSummary || existing.summary || '';
      this._run(
        `UPDATE items
         SET title = ?, url = ?, fav_icon_url = COALESCE(NULLIF(?, ''), fav_icon_url),
             folder_id = COALESCE(?, folder_id), note = ?, highlight_text = ?, summary = ?,
             snooze_until = COALESCE(?, snooze_until), updated_at = ?
         WHERE id = ?`,
        cleanTitle,
        rawUrl,
        favIconUrl || '',
        folderId || null,
        mergedNote || '',
        mergedHighlight || '',
        mergedSummary,
        snoozeUntil || null,
        now,
        itemId
      );
    } else {
      itemId = newId('itm');
      this._run(
        `INSERT INTO items (
           id, space, chrome_bookmark_id, url, canonical_url, title, domain,
           fav_icon_url, folder_id, note, highlight_text, summary, snooze_until,
           watch_status, sort_order, created_at, updated_at
         ) VALUES (?, 'inbox', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', 0, ?, ?)`,
        itemId,
        rawUrl,
        canonical,
        cleanTitle,
        domain,
        favIconUrl || '',
        folderId || null,
        (note || '').trim(),
        (highlightText || '').trim(),
        cleanSummary,
        snoozeUntil || null,
        now,
        now
      );
    }

    if (Array.isArray(tags) && tags.length > 0) {
      const existingTags = this.getItem(itemId)?.tags.map((t) => t.name) || [];
      this.setItemTags(itemId, [...existingTags, ...tags]);
    }

    return { item: this.getItem(itemId), deduplicated, similarExistingCount };
  }

  stashTabsWithReceipt({
    opId = null,
    tabs = [],
    folderId = null,
    note = '',
    highlightText = '',
    summary = '',
    tags = [],
  }) {
    const receiptId = opId ? String(opId) : newId('op');
    return this._tx(() => {
      if (opId) {
        const prior = this.getOperationReceipt(receiptId);
        if (prior) return { ...prior, replayedReceipt: true };
      }

      const savedItems = [];
      const acceptedTabIds = [];
      const rejectedTabIds = [];
      let deduplicatedCount = 0;

      for (const t of tabs || []) {
        const tid = t?.tabId ?? t?.id ?? null;
        if (!t || !isStorableUrl(t.url)) {
          if (tid != null) rejectedTabIds.push(tid);
          continue;
        }
        const res = this.stashTab({
          url: t.url,
          title: t.title,
          favIconUrl: t.favIconUrl || '',
          folderId: t.folderId ?? folderId ?? null,
          note: t.note ?? note ?? '',
          highlightText: t.highlightText ?? highlightText ?? '',
          summary: t.summary ?? summary ?? '',
          tags: t.tags ?? tags ?? [],
        });
        savedItems.push(res.item);
        if (tid != null) acceptedTabIds.push(tid);
        if (res.deduplicated) deduplicatedCount++;
      }

      if (savedItems.length === 0) {
        return {
          opId: receiptId,
          committed: false,
          count: 0,
          deduplicatedCount: 0,
          acceptedTabIds: [],
          rejectedTabIds,
          items: [],
        };
      }

      const result = {
        opId: receiptId,
        committed: true,
        count: savedItems.length,
        deduplicatedCount,
        acceptedTabIds,
        rejectedTabIds,
        itemIds: savedItems.map((i) => i.id),
      };
      this._saveOperationReceipt(receiptId, 'stash', result);
      return { ...result, items: savedItems };
    });
  }

  updateItem(id, patch = {}) {
    const current = this.getItem(id);
    if (!current) throw new Error('Item not found');
    const url = patch.url !== undefined ? String(patch.url).trim() : current.url;
    const canonical = canonicalizeUrl(url);
    const domain = extractDomain(url);
    const title = patch.title !== undefined ? String(patch.title).trim() || domain || url : current.title;
    const folderId = patch.folderId !== undefined ? (patch.folderId || null) : current.folder_id;
    const note = patch.note !== undefined ? String(patch.note) : current.note;
    const highlightText = patch.highlightText !== undefined ? String(patch.highlightText) : current.highlight_text;
    const summary = patch.summary !== undefined ? String(patch.summary).trim() : (current.summary || '');
    const snoozeUntil = patch.snoozeUntil !== undefined ? (patch.snoozeUntil || null) : current.snooze_until;
    const now = Date.now();
    const urlChanged = url !== current.url;

    this._tx(() => {
      this._run(
        `UPDATE items
         SET url = ?, canonical_url = ?, domain = ?, title = ?, folder_id = ?,
             note = ?, highlight_text = ?, summary = ?, snooze_until = ?, updated_at = ?
         WHERE id = ?`,
        url,
        canonical,
        domain,
        title,
        folderId,
        note,
        highlightText,
        summary,
        snoozeUntil,
        now,
        id
      );
      if (urlChanged) {
        // Reset only this item's watch baseline when its URL changes (R06)
        this._run('DELETE FROM watch_baselines WHERE item_id = ?', id);
      }
      if (Array.isArray(patch.tags)) {
        const uniqueNames = [...new Set(patch.tags.map((t) => String(t).trim().toLowerCase().replace(/^#/, '')).filter(Boolean))];
        this._run('DELETE FROM item_tags WHERE item_id = ?', id);
        for (const name of uniqueNames) {
          const tag = this.ensureTag(name);
          this._run('INSERT OR IGNORE INTO item_tags (item_id, tag_id) VALUES (?, ?)', id, tag.id);
        }
      }
    });

    return this.getItem(id);
  }

  setItemSummary(itemId, summary) {
    const clean = String(summary || '').trim();
    this._run('UPDATE items SET summary = ?, updated_at = ? WHERE id = ?', clean, Date.now(), itemId);
    return this.getItem(itemId);
  }

  deleteItem(id) {
    this._tx(() => {
      this._run('DELETE FROM sync_queue WHERE local_id = ?', id);
      this._run('DELETE FROM items WHERE id = ?', id);
    });
  }

  moveBookmarkItem(id, { folderId = null, beforeItemId = null, afterItemId = null } = {}) {
    const current = this.getItem(id);
    if (!current) throw new Error('Bookmark not found');
    const now = Date.now();
    this._tx(() => {
      const targetFolderId = folderId || null;
      this._run('UPDATE items SET folder_id = ?, updated_at = ? WHERE id = ?', targetFolderId, now, id);

      const siblings = targetFolderId
        ? this._all("SELECT id FROM items WHERE space = 'bookmark' AND folder_id = ? ORDER BY sort_order ASC, created_at DESC", targetFolderId)
        : this._all("SELECT id FROM items WHERE space = 'bookmark' AND folder_id IS NULL ORDER BY sort_order ASC, created_at DESC");

      const ordered = siblings.map((r) => r.id).filter((sid) => sid !== id);
      let insertAt = ordered.length;
      if (beforeItemId) {
        const idx = ordered.indexOf(beforeItemId);
        if (idx >= 0) insertAt = idx;
      } else if (afterItemId) {
        const idx = ordered.indexOf(afterItemId);
        if (idx >= 0) insertAt = idx + 1;
      }
      ordered.splice(insertAt, 0, id);

      ordered.forEach((sid, idx) => {
        this._run('UPDATE items SET sort_order = ? WHERE id = ?', idx, sid);
      });
    });
    return this.getItem(id);
  }

  promoteInboxToBookmark(itemId, { folderId = null, chromeBookmarkId = null } = {}) {
    const item = this.getItem(itemId);
    if (!item) throw new Error('Item not found');
    const now = Date.now();
    this._run(
      `UPDATE items
       SET space = 'bookmark', folder_id = ?, chrome_bookmark_id = ?, updated_at = ?
       WHERE id = ?`,
      folderId || null,
      chromeBookmarkId ? String(chromeBookmarkId) : null,
      now,
      itemId
    );
    return this.getItem(itemId);
  }

  createBookmarkItem({ url, title, folderId = null, chromeBookmarkId = null, note = '', sortOrder = 0 }) {
    const canonical = canonicalizeUrl(url);
    if (!canonical) throw new Error('Valid URL is required');
    const domain = extractDomain(url);
    const cleanTitle = String(title || domain || url).trim();
    const now = Date.now();
    const id = newId('bmk');
    this._run(
      `INSERT INTO items (
         id, space, chrome_bookmark_id, url, canonical_url, title, domain,
         fav_icon_url, folder_id, note, highlight_text, summary, snooze_until,
         watch_status, sort_order, created_at, updated_at
       ) VALUES (?, 'bookmark', ?, ?, ?, ?, ?, '', ?, ?, '', '', NULL, 'idle', ?, ?, ?)`,
      id,
      chromeBookmarkId ? String(chromeBookmarkId) : null,
      url.trim(),
      canonical,
      cleanTitle,
      domain,
      folderId || null,
      (note || '').trim(),
      sortOrder,
      now,
      now
    );
    return this.getItem(id);
  }

  // ── Chrome Bookmark Tree Authoritative Reconciliation (R02 + R03) ──────────

  syncChromeBookmarkTree(treeNodes, { allowLargeRemoval = false } = {}) {
    if (!Array.isArray(treeNodes) || treeNodes.length === 0) {
      return {
        ok: false,
        rejected: true,
        reason: 'Empty bookmark tree rejected to prevent data loss',
        folders: 0,
        bookmarks: 0,
      };
    }

    // Validate root presence, shape, and Chrome ID uniqueness BEFORE writing or pruning.
    const seenIds = new Set();
    let hasStandardRoot = false;
    let folderNodeCount = 0;
    let itemNodeCount = 0;

    const validate = (node) => {
      if (!node || typeof node !== 'object' || node.id === undefined || node.id === null) {
        return 'Malformed bookmark node missing id';
      }
      const cid = String(node.id);
      if (!cid) return 'Empty Chrome bookmark id';
      if (seenIds.has(cid)) return `Duplicate Chrome bookmark id in tree: ${cid}`;
      seenIds.add(cid);
      if (cid === '0' || cid === '1' || cid === '2') hasStandardRoot = true;

      if (node.url) {
        if (typeof node.url !== 'string') return `Invalid bookmark URL on id ${cid}`;
        itemNodeCount++;
      } else {
        if (cid !== '0') folderNodeCount++;
        if (node.children !== undefined && !Array.isArray(node.children)) {
          return `Invalid children array on folder ${cid}`;
        }
        for (const ch of node.children || []) {
          const err = validate(ch);
          if (err) return err;
        }
      }
      return null;
    };

    for (const root of treeNodes) {
      const err = validate(root);
      if (err) {
        return { ok: false, rejected: true, reason: err, folders: 0, bookmarks: 0 };
      }
    }
    if (!hasStandardRoot) {
      return {
        ok: false,
        rejected: true,
        reason: 'Bookmark tree missing Chrome root folders (0/1/2)',
        folders: 0,
        bookmarks: 0,
      };
    }

    const now = Date.now();
    return this._tx(() => {
      // Match strictly by chrome_bookmark_id (never infer identity from URL alone — R03).
      const existingItems = this._all("SELECT * FROM items WHERE space = 'bookmark'");
      const itemByChromeId = new Map();
      let mirroredItemCount = 0;
      for (const it of existingItems) {
        if (it.chrome_bookmark_id) {
          itemByChromeId.set(it.chrome_bookmark_id, it);
          mirroredItemCount++;
        }
      }

      const existingFolders = this._all("SELECT * FROM folders WHERE space = 'bookmark'");
      const folderByChromeId = new Map();
      for (const f of existingFolders) {
        if (f.chrome_bookmark_id) folderByChromeId.set(f.chrome_bookmark_id, f);
      }

      // Quarantine unexpected large removals (e.g. accidental profile switch / corrupt snapshot) unless confirmed (R02).
      let wouldDeleteItems = 0;
      for (const it of existingItems) {
        if (it.chrome_bookmark_id && !seenIds.has(it.chrome_bookmark_id)) {
          wouldDeleteItems++;
        }
      }
      if (
        !allowLargeRemoval &&
        mirroredItemCount >= 10 &&
        wouldDeleteItems >= 5 &&
        wouldDeleteItems / mirroredItemCount > 0.5
      ) {
        const quarantine = {
          at: now,
          existingCount: mirroredItemCount,
          wouldDeleteCount: wouldDeleteItems,
          incomingCount: itemNodeCount,
        };
        this.setSetting('bookmark_quarantine_json', JSON.stringify(quarantine));
        return {
          ok: false,
          quarantined: true,
          reason: `Quarantined unexpected large bookmark removal (${wouldDeleteItems} of ${mirroredItemCount} bookmarks missing in incoming tree)`,
          ...quarantine,
          folders: 0,
          bookmarks: 0,
        };
      }

      const seenFolderChromeIds = new Set();
      const seenItemChromeIds = new Set();

      const walk = (node, parentFolderId) => {
        if (!node) return;
        const chromeId = String(node.id);
        const isRoot = chromeId === '0';
        const isFolder = !node.url;

        if (isFolder) {
          let localFolderId = parentFolderId;
          if (!isRoot) {
            seenFolderChromeIds.add(chromeId);
            const existing = folderByChromeId.get(chromeId);
            const folderName = node.title || (chromeId === '1' ? 'Bookmarks Bar' : chromeId === '2' ? 'Other Bookmarks' : 'Untitled Folder');
            const sortOrder = typeof node.index === 'number' ? node.index : 0;
            if (existing) {
              localFolderId = existing.id;
              this._run(
                'UPDATE folders SET name = ?, parent_id = ?, sort_order = ?, updated_at = ? WHERE id = ?',
                folderName,
                parentFolderId,
                sortOrder,
                now,
                existing.id
              );
            } else {
              localFolderId = newId('bfld');
              this._run(
                `INSERT INTO folders (id, space, chrome_bookmark_id, parent_id, name, sort_order, created_at, updated_at)
                 VALUES (?, 'bookmark', ?, ?, ?, ?, ?, ?)`,
                localFolderId,
                chromeId,
                parentFolderId,
                folderName,
                sortOrder,
                node.dateAdded || now,
                now
              );
            }
          }
          if (Array.isArray(node.children)) {
            for (const child of node.children) {
              walk(child, localFolderId);
            }
          }
        } else {
          seenItemChromeIds.add(chromeId);
          const canonical = canonicalizeUrl(node.url);
          const domain = extractDomain(node.url);
          const title = (node.title || domain || node.url).trim();
          const sortOrder = typeof node.index === 'number' ? node.index : 0;
          const matched = itemByChromeId.get(chromeId) || null;

          if (matched) {
            const urlChanged = matched.url !== node.url;
            this._run(
              `UPDATE items
               SET url = ?, canonical_url = ?, domain = ?, title = ?, folder_id = ?, sort_order = ?, updated_at = ?
               WHERE id = ?`,
              node.url,
              canonical,
              domain,
              title,
              parentFolderId,
              sortOrder,
              now,
              matched.id
            );
            if (urlChanged) {
              this._run('DELETE FROM watch_baselines WHERE item_id = ?', matched.id);
            }
          } else {
            const id = newId('bmk');
            this._run(
              `INSERT INTO items (
                 id, space, chrome_bookmark_id, url, canonical_url, title, domain,
                 fav_icon_url, folder_id, note, highlight_text, summary, snooze_until,
                 watch_status, sort_order, created_at, updated_at
               ) VALUES (?, 'bookmark', ?, ?, ?, ?, ?, '', ?, '', '', '', NULL, 'idle', ?, ?, ?)`,
              id,
              chromeId,
              node.url,
              canonical,
              title,
              domain,
              parentFolderId,
              sortOrder,
              node.dateAdded || now,
              now
            );
          }
        }
      };

      for (const root of treeNodes) {
        walk(root, null);
      }

      // Prune ONLY mirrored rows (chrome_bookmark_id IS NOT NULL) absent from the verified tree.
      // Pending local creates (chrome_bookmark_id IS NULL) are preserved untouched!
      for (const it of existingItems) {
        if (it.chrome_bookmark_id && !seenItemChromeIds.has(it.chrome_bookmark_id)) {
          this._run('DELETE FROM items WHERE id = ?', it.id);
        }
      }
      for (const f of existingFolders) {
        if (f.chrome_bookmark_id && !seenFolderChromeIds.has(f.chrome_bookmark_id)) {
          this._run('DELETE FROM folders WHERE id = ?', f.id);
        }
      }

      this.setSetting('bookmark_quarantine_json', '');
      return {
        ok: true,
        folders: seenFolderChromeIds.size,
        bookmarks: seenItemChromeIds.size,
      };
    });
  }

  // ── Atomic Offline Chrome Bookmark Sync Queue (R03 + R04) ──────────────────

  enqueueSyncOp(op, payload, { entityType = '', localId = '', localParentId = '', status = 'pending' } = {}) {
    const now = Date.now();
    this._run(
      `INSERT INTO sync_queue (op, payload_json, entity_type, local_id, local_parent_id, status, attempts, last_error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, '', ?, ?)`,
      op,
      JSON.stringify(payload || {}),
      String(entityType || ''),
      String(localId || ''),
      String(localParentId || ''),
      String(status || 'pending'),
      now,
      now
    );
  }

  createBookmarkFolderAtomic({ name, parentId = null, chromeBookmarkId = null, enqueue = false }) {
    return this._tx(() => {
      const folder = this.createFolder({ space: 'bookmark', name, parentId, chromeBookmarkId });
      if (enqueue && !chromeBookmarkId) {
        this.enqueueSyncOp(
          'bookmarks.create',
          { title: folder.name },
          { entityType: 'folder', localId: folder.id, localParentId: parentId || '' }
        );
      }
      return folder;
    });
  }

  createBookmarkItemAtomic({ url, title, folderId = null, note = '', chromeBookmarkId = null, enqueue = false }) {
    return this._tx(() => {
      const item = this.createBookmarkItem({ url, title, folderId, chromeBookmarkId, note });
      if (enqueue && !chromeBookmarkId) {
        this.enqueueSyncOp(
          'bookmarks.create',
          { title: item.title, url: item.url },
          { entityType: 'item', localId: item.id, localParentId: folderId || '' }
        );
      }
      return item;
    });
  }

  promoteInboxToBookmarkAtomic({ itemId, folderId = null, chromeBookmarkId = null, enqueue = false }) {
    return this._tx(() => {
      const promoted = this.promoteInboxToBookmark(itemId, { folderId, chromeBookmarkId });
      if (enqueue && !chromeBookmarkId) {
        this.enqueueSyncOp(
          'bookmarks.create',
          { title: promoted.title, url: promoted.url },
          { entityType: 'item', localId: promoted.id, localParentId: folderId || '' }
        );
      }
      return promoted;
    });
  }

  bindChromeIdAndDeleteSyncOp({ syncOpId, entityType, localId, chromeBookmarkId }) {
    const cid = String(chromeBookmarkId);
    const now = Date.now();
    return this._tx(() => {
      if (entityType === 'folder' && localId) {
        this._run('UPDATE folders SET chrome_bookmark_id = ?, updated_at = ? WHERE id = ?', cid, now, localId);
      } else if (entityType === 'item' && localId) {
        this._run('UPDATE items SET chrome_bookmark_id = ?, updated_at = ? WHERE id = ?', cid, now, localId);
      }
      if (syncOpId != null) {
        this._run('DELETE FROM sync_queue WHERE id = ?', syncOpId);
      }
    });
  }

  coalescePendingCreate({ entityType, localId, title, url, localParentId }) {
    if (!localId) return false;
    const row = this._one(
      "SELECT * FROM sync_queue WHERE op = 'bookmarks.create' AND entity_type = ? AND local_id = ? AND status = 'pending' ORDER BY id ASC LIMIT 1",
      entityType,
      localId
    );
    if (!row) return false;
    const payload = JSON.parse(row.payload_json || '{}');
    if (title !== undefined) payload.title = title;
    if (url !== undefined) payload.url = url;
    const nextParent = localParentId !== undefined ? String(localParentId || '') : row.local_parent_id;
    this._run(
      'UPDATE sync_queue SET payload_json = ?, local_parent_id = ?, updated_at = ? WHERE id = ?',
      JSON.stringify(payload),
      nextParent,
      Date.now(),
      row.id
    );
    return true;
  }

  listSyncOps({ includeFailed = false } = {}) {
    const sql = includeFailed
      ? 'SELECT * FROM sync_queue ORDER BY id ASC'
      : "SELECT * FROM sync_queue WHERE status != 'failed' ORDER BY id ASC";
    return this._all(sql).map((r) => ({
      id: r.id,
      op: r.op,
      payload: JSON.parse(r.payload_json),
      entityType: r.entity_type || '',
      localId: r.local_id || '',
      localParentId: r.local_parent_id || '',
      status: r.status || 'pending',
      attempts: Number(r.attempts || 0),
      lastError: r.last_error || '',
      createdAt: r.created_at,
      updatedAt: r.updated_at || r.created_at,
    }));
  }

  countSyncOps() {
    const pending = Number(this._one("SELECT COUNT(*) AS c FROM sync_queue WHERE status != 'failed'")?.c || 0);
    const failed = Number(this._one("SELECT COUNT(*) AS c FROM sync_queue WHERE status = 'failed'")?.c || 0);
    return { pending, failed, total: pending + failed };
  }

  markSyncOpStatus(id, { status = 'pending', lastError = '', incrementAttempt = true } = {}) {
    this._run(
      `UPDATE sync_queue
       SET status = ?,
           last_error = ?,
           attempts = attempts + ?,
           updated_at = ?
       WHERE id = ?`,
      String(status),
      String(lastError || '').slice(0, 500),
      incrementAttempt ? 1 : 0,
      Date.now(),
      id
    );
  }

  retryFailedSyncOps() {
    this._run("UPDATE sync_queue SET status = 'pending', last_error = '', updated_at = ? WHERE status IN ('failed', 'uncertain')", Date.now());
  }

  deleteSyncOp(id) {
    this._run('DELETE FROM sync_queue WHERE id = ?', id);
  }

  // ── Sessions & Rolling Crash-Recovery Snapshots (R01 + R11 + R16) ──────────

  createSession({ name, tabs = [], isAutoRecovery = false }) {
    if (!Array.isArray(tabs) || tabs.length === 0) return null;
    // Sign exact ordered sequence of windows, exact URLs, pin flags, and group membership (R11).
    const signature = tabs
      .map(
        (t, idx) =>
          `${idx}|${t.windowKey || 'w0'}|${String(t.url || '')}|${t.pinned ? 1 : 0}|${t.groupKey || ''}|${t.groupTitle || ''}|${t.groupColor || ''}`
      )
      .join('\n');

    if (isAutoRecovery) {
      const latest = this._one(
        'SELECT id, signature FROM sessions WHERE is_auto_recovery = 1 ORDER BY created_at DESC LIMIT 1'
      );
      if (latest && latest.signature === signature) {
        return null; // Exact unchanged repeat — suppress duplicate recovery snapshot.
      }
    }

    const now = Date.now();
    const id = newId(isAutoRecovery ? 'rec' : 'ses');
    const windows = new Set(tabs.map((t) => String(t.windowKey || 'w0')));

    this._tx(() => {
      this._run(
        `INSERT INTO sessions (id, name, is_auto_recovery, signature, window_count, tab_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id,
        String(name || (isAutoRecovery ? 'Auto Snapshot' : 'Saved Session')).trim(),
        isAutoRecovery ? 1 : 0,
        signature,
        windows.size,
        tabs.length,
        now
      );

      tabs.forEach((t, idx) => {
        this._run(
          `INSERT INTO session_tabs (
             id, session_id, window_key, group_key, group_title, group_color, tab_index,
             url, title, fav_icon_url, pinned
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          newId('stab'),
          id,
          String(t.windowKey || 'w0'),
          String(t.groupKey || ''),
          t.groupTitle || '',
          t.groupColor || '',
          typeof t.index === 'number' ? t.index : idx,
          String(t.url),
          t.title || extractDomain(t.url) || t.url,
          t.favIconUrl || '',
          t.pinned ? 1 : 0
        );
      });

      if (isAutoRecovery) {
        const oldRows = this._all(
          'SELECT id FROM sessions WHERE is_auto_recovery = 1 ORDER BY created_at DESC LIMIT -1 OFFSET ?',
          MAX_AUTO_RECOVERY_SESSIONS
        );
        for (const r of oldRows) {
          this._run('DELETE FROM sessions WHERE id = ?', r.id);
        }
      }
    });

    return this.getSession(id);
  }

  createSessionWithReceipt({ opId = null, name = 'Saved Session', tabs = [], isAutoRecovery = false }) {
    const receiptId = opId ? String(opId) : newId('op');
    return this._tx(() => {
      if (opId) {
        const prior = this.getOperationReceipt(receiptId);
        if (prior) return { ...prior, replayedReceipt: true };
      }

      const accepted = [];
      const acceptedTabIds = [];
      const rejectedTabIds = [];

      for (const t of tabs || []) {
        const tid = t?.tabId ?? t?.id ?? null;
        if (!t || !isStorableUrl(t.url)) {
          if (tid != null) rejectedTabIds.push(tid);
          continue;
        }
        accepted.push(t);
        if (tid != null) acceptedTabIds.push(tid);
      }

      if (accepted.length === 0) {
        return {
          opId: receiptId,
          committed: false,
          session: null,
          acceptedTabIds: [],
          rejectedTabIds,
        };
      }

      // Insert session inline inside this same transaction
      const now = Date.now();
      const id = newId(isAutoRecovery ? 'rec' : 'ses');
      const windows = new Set(accepted.map((t) => String(t.windowKey || 'w0')));
      const signature = accepted
        .map(
          (t, idx) =>
            `${idx}|${t.windowKey || 'w0'}|${String(t.url || '')}|${t.pinned ? 1 : 0}|${t.groupKey || ''}|${t.groupTitle || ''}|${t.groupColor || ''}`
        )
        .join('\n');

      this._run(
        `INSERT INTO sessions (id, name, is_auto_recovery, signature, window_count, tab_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id,
        String(name || 'Saved Session').trim(),
        isAutoRecovery ? 1 : 0,
        signature,
        windows.size,
        accepted.length,
        now
      );

      accepted.forEach((t, idx) => {
        this._run(
          `INSERT INTO session_tabs (
             id, session_id, window_key, group_key, group_title, group_color, tab_index,
             url, title, fav_icon_url, pinned
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          newId('stab'),
          id,
          String(t.windowKey || 'w0'),
          String(t.groupKey || ''),
          t.groupTitle || '',
          t.groupColor || '',
          typeof t.index === 'number' ? t.index : idx,
          String(t.url),
          t.title || extractDomain(t.url) || t.url,
          t.favIconUrl || '',
          t.pinned ? 1 : 0
        );
      });

      const session = this.getSession(id);
      const result = {
        opId: receiptId,
        committed: true,
        sessionId: id,
        count: accepted.length,
        acceptedTabIds,
        rejectedTabIds,
      };
      this._saveOperationReceipt(receiptId, 'session', result);
      return { ...result, session };
    });
  }

  getSession(id) {
    const s = this._one('SELECT * FROM sessions WHERE id = ?', id);
    if (!s) return null;
    const tabs = this._all(
      'SELECT * FROM session_tabs WHERE session_id = ? ORDER BY window_key ASC, tab_index ASC',
      id
    );
    return { ...s, isAutoRecovery: !!s.is_auto_recovery, tabs };
  }

  // Lightweight session headers (reads ZERO session_tabs rows — R16).
  listSessionSummaries() {
    const sessions = this._all('SELECT * FROM sessions ORDER BY is_auto_recovery ASC, created_at DESC');
    return sessions.map((s) => ({
      ...s,
      isAutoRecovery: !!s.is_auto_recovery,
      tabsLoaded: false,
      tabs: null,
    }));
  }

  listSessions() {
    const sessions = this._all('SELECT * FROM sessions ORDER BY is_auto_recovery ASC, created_at DESC');
    const allTabs = this._all('SELECT * FROM session_tabs ORDER BY window_key ASC, tab_index ASC');
    const bySession = new Map();
    for (const t of allTabs) {
      let arr = bySession.get(t.session_id);
      if (!arr) {
        arr = [];
        bySession.set(t.session_id, arr);
      }
      arr.push(t);
    }
    return sessions.map((s) => ({
      ...s,
      isAutoRecovery: !!s.is_auto_recovery,
      tabsLoaded: true,
      tabs: bySession.get(s.id) || [],
    }));
  }

  renameSession(id, name) {
    const clean = String(name || '').trim();
    if (!clean) throw new Error('Session name is required');
    this._run('UPDATE sessions SET name = ?, is_auto_recovery = 0 WHERE id = ?', clean, id);
    return this.getSession(id);
  }

  deleteSession(id) {
    this._run('DELETE FROM sessions WHERE id = ?', id);
  }

  // ── Scanner Watch Configs & Snapshots ──────────────────────────────────────

  getWatchConfig(itemId) {
    return this._one('SELECT * FROM watch_configs WHERE item_id = ?', itemId);
  }

  upsertWatchConfig(itemId, cfg = {}) {
    const item = this.getItem(itemId);
    if (!item) throw new Error('Item not found');
    const prev = this.getWatchConfig(itemId);
    const enabled = cfg.enabled !== undefined ? (cfg.enabled ? 1 : 0) : (prev ? prev.enabled : 1);
    const intervalMin = Math.max(5, Number(cfg.intervalMin ?? prev?.interval_min ?? 60) || 60);
    const fetchMode = cfg.fetchMode ?? prev?.fetch_mode ?? 'auto';
    const feedUrl = cfg.feedUrl !== undefined ? String(cfg.feedUrl || '') : (prev?.feed_url || '');
    const cssSelector = cfg.cssSelector !== undefined ? String(cfg.cssSelector || '').trim() : (prev?.css_selector || '');
    const conditionType = cfg.conditionType ?? prev?.condition_type ?? 'any';
    const conditionValue = cfg.conditionValue !== undefined ? String(cfg.conditionValue || '').trim() : (prev?.condition_value || '');
    const soundEnabled = cfg.soundEnabled !== undefined ? (cfg.soundEnabled ? 1 : 0) : (prev ? prev.sound_enabled : 0);
    const soundName = cfg.soundName ?? prev?.sound_name ?? 'chime';
    const toastEnabled = cfg.toastEnabled !== undefined ? (cfg.toastEnabled ? 1 : 0) : (prev ? prev.toast_enabled : 1);
    const autoOpenChrome = cfg.autoOpenChrome !== undefined ? (cfg.autoOpenChrome ? 1 : 0) : (prev ? prev.auto_open_chrome : 0);
    const cooldownMin = Math.max(5, Number(cfg.cooldownMin ?? prev?.cooldown_min ?? 60) || 60);

    const extractionChanged =
      !!prev &&
      (prev.fetch_mode !== fetchMode ||
        (prev.css_selector || '') !== cssSelector ||
        (prev.feed_url || '') !== feedUrl ||
        ((prev.condition_type === 'ignore' ? prev.condition_value || '' : '') !==
          (conditionType === 'ignore' ? conditionValue : '')));

    this._tx(() => {
      this._run(
        `INSERT INTO watch_configs (
           item_id, enabled, interval_min, fetch_mode, feed_url, css_selector,
           condition_type, condition_value, sound_enabled, sound_name,
           toast_enabled, auto_open_chrome, cooldown_min
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(item_id) DO UPDATE SET
           enabled = excluded.enabled,
           interval_min = excluded.interval_min,
           fetch_mode = excluded.fetch_mode,
           feed_url = excluded.feed_url,
           css_selector = excluded.css_selector,
           condition_type = excluded.condition_type,
           condition_value = excluded.condition_value,
           sound_enabled = excluded.sound_enabled,
           sound_name = excluded.sound_name,
           toast_enabled = excluded.toast_enabled,
           auto_open_chrome = excluded.auto_open_chrome,
           cooldown_min = excluded.cooldown_min`,
        itemId,
        enabled,
        intervalMin,
        fetchMode,
        feedUrl,
        cssSelector,
        conditionType,
        conditionValue,
        soundEnabled,
        soundName,
        toastEnabled,
        autoOpenChrome,
        cooldownMin
      );

      if (extractionChanged) {
        // Reset only this item's watch baseline when extraction config changes (R06)
        this._run('DELETE FROM watch_baselines WHERE item_id = ?', itemId);
      }

      // Update item watch_status unless it's currently 'updated' or 'error'
      const nextStatus = enabled ? (item.watch_status === 'updated' ? 'updated' : 'watching') : 'idle';
      this._run('UPDATE items SET watch_status = ?, updated_at = ? WHERE id = ?', nextStatus, Date.now(), itemId);
    });

    return this.getWatchEntry(itemId);
  }

  removeWatchConfig(itemId) {
    this._tx(() => {
      this._run('DELETE FROM watch_baselines WHERE item_id = ?', itemId);
      this._run('DELETE FROM watch_configs WHERE item_id = ?', itemId);
      this._run("UPDATE items SET watch_status = 'idle', updated_at = ? WHERE id = ?", Date.now(), itemId);
    });
  }

  // Independent watch baseline storage (completely decoupled from Reader snapshots — R06)
  getWatchBaseline(itemId) {
    return this._one('SELECT * FROM watch_baselines WHERE item_id = ?', itemId);
  }

  resetWatchBaseline(itemId) {
    this._run('DELETE FROM watch_baselines WHERE item_id = ?', itemId);
  }

  commitWatchScanResult(
    itemId,
    {
      configKey,
      contentHash,
      extractedText,
      httpStatus = null,
      healthDetail = '',
      feedUrl = null,
      changed = false,
      diffOld = null,
      diffNew = null,
      autoOpened = false,
      nextWatchStatus = null,
    }
  ) {
    const now = Date.now();
    this._tx(() => {
      if (configKey && contentHash !== undefined && extractedText !== undefined) {
        this._run(
          `INSERT INTO watch_baselines (item_id, config_key, content_hash, extracted_text, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(item_id) DO UPDATE SET
             config_key = excluded.config_key,
             content_hash = excluded.content_hash,
             extracted_text = excluded.extracted_text,
             updated_at = excluded.updated_at`,
          itemId,
          String(configKey),
          String(contentHash),
          String(extractedText),
          now
        );
      }

      const existing = this.getWatchConfig(itemId);
      if (!existing) {
        this._run(
          `INSERT INTO watch_configs (item_id, enabled, http_status, health_detail, last_checked_at)
           VALUES (?, 0, ?, ?, ?)
           ON CONFLICT(item_id) DO UPDATE SET
             http_status = excluded.http_status,
             health_detail = excluded.health_detail,
             last_checked_at = excluded.last_checked_at`,
          itemId,
          httpStatus,
          healthDetail || '',
          now
        );
      } else {
        this._run(
          `UPDATE watch_configs
           SET last_checked_at = ?,
               http_status = COALESCE(?, http_status),
               health_detail = ?,
               feed_url = COALESCE(?, feed_url),
               last_changed_at = CASE WHEN ? = 1 THEN ? ELSE last_changed_at END,
               last_diff_old = CASE WHEN ? = 1 THEN ? ELSE last_diff_old END,
               last_diff_new = CASE WHEN ? = 1 THEN ? ELSE last_diff_new END,
               last_auto_opened_at = CASE WHEN ? = 1 THEN ? ELSE last_auto_opened_at END
           WHERE item_id = ?`,
          now,
          httpStatus,
          healthDetail || '',
          feedUrl,
          changed ? 1 : 0,
          now,
          changed ? 1 : 0,
          diffOld ?? '',
          changed ? 1 : 0,
          diffNew ?? '',
          autoOpened ? 1 : 0,
          now,
          itemId
        );
      }

      if (nextWatchStatus) {
        this._run('UPDATE items SET watch_status = ?, updated_at = ? WHERE id = ?', nextWatchStatus, now, itemId);
      }
    });
  }

  // Independent Link-Health persistence (never alters watch_configs.last_checked_at or watch_status — R07)
  recordHealthCheck(itemId, { status = 'ok', httpStatus = null, detail = '', checkedAt = Date.now() } = {}) {
    this._run(
      `UPDATE items
       SET last_health_check = ?,
           health_status = ?,
           health_http_status = ?,
           health_detail = ?
       WHERE id = ?`,
      checkedAt,
      String(status || 'ok'),
      httpStatus,
      String(detail || '').slice(0, 240),
      itemId
    );
  }

  setItemWatchStatus(itemId, status) {
    this._run('UPDATE items SET watch_status = ?, updated_at = ? WHERE id = ?', status, Date.now(), itemId);
  }

  recordWatchCheck(itemId, { httpStatus = null, healthDetail = '', feedUrl = null, changed = false, diffOld = null, diffNew = null, autoOpened = false } = {}) {
    const now = Date.now();
    this._tx(() => {
      const existing = this.getWatchConfig(itemId);
      if (!existing) {
        // Health-only check on an unwatched item that errored — store health record disabled so it surfaces in Broken
        this._run(
          `INSERT INTO watch_configs (item_id, enabled, http_status, health_detail, last_checked_at)
           VALUES (?, 0, ?, ?, ?)
           ON CONFLICT(item_id) DO UPDATE SET
             http_status = excluded.http_status,
             health_detail = excluded.health_detail,
             last_checked_at = excluded.last_checked_at`,
          itemId,
          httpStatus,
          healthDetail || '',
          now
        );
      } else {
        this._run(
          `UPDATE watch_configs
           SET last_checked_at = ?,
               http_status = COALESCE(?, http_status),
               health_detail = ?,
               feed_url = COALESCE(?, feed_url),
               last_changed_at = CASE WHEN ? = 1 THEN ? ELSE last_changed_at END,
               last_diff_old = CASE WHEN ? = 1 THEN ? ELSE last_diff_old END,
               last_diff_new = CASE WHEN ? = 1 THEN ? ELSE last_diff_new END,
               last_auto_opened_at = CASE WHEN ? = 1 THEN ? ELSE last_auto_opened_at END
           WHERE item_id = ?`,
          now,
          httpStatus,
          healthDetail || '',
          feedUrl,
          changed ? 1 : 0,
          now,
          changed ? 1 : 0,
          diffOld ?? '',
          changed ? 1 : 0,
          diffNew ?? '',
          autoOpened ? 1 : 0,
          now,
          itemId
        );
      }
    });
  }

  saveSnapshot(itemId, { contentHash, extractedText }) {
    const id = newId('snp');
    const now = Date.now();
    this._tx(() => {
      this._run(
        'INSERT INTO snapshots (id, item_id, content_hash, extracted_text, created_at) VALUES (?, ?, ?, ?, ?)',
        id,
        itemId,
        contentHash,
        extractedText,
        now
      );
      // Keep last 5 snapshots per item so SQLite stays super compact
      const old = this._all(
        'SELECT id FROM snapshots WHERE item_id = ? ORDER BY created_at DESC LIMIT -1 OFFSET 5',
        itemId
      );
      for (const r of old) {
        this._run('DELETE FROM snapshots WHERE id = ?', r.id);
      }
    });
    return id;
  }

  getLatestSnapshot(itemId) {
    return this._one(
      'SELECT * FROM snapshots WHERE item_id = ? ORDER BY created_at DESC LIMIT 1',
      itemId
    );
  }

  listSnapshots(itemId, limit = 5) {
    return this._all(
      'SELECT * FROM snapshots WHERE item_id = ? ORDER BY created_at DESC LIMIT ?',
      itemId,
      limit
    );
  }

  // ── SQLite Storage Hygiene & Compaction ────────────────────────────────────

  getStorageStats() {
    const pageCount = this._one('PRAGMA page_count')?.page_count || 0;
    const pageSize = this._one('PRAGMA page_size')?.page_size || 4096;
    const freePages = this._one('PRAGMA freelist_count')?.freelist_count || 0;
    const itemCount = this._one('SELECT COUNT(*) AS c FROM items')?.c || 0;
    const snapshotCount = this._one('SELECT COUNT(*) AS c FROM snapshots')?.c || 0;
    const sessionCount = this._one('SELECT COUNT(*) AS c FROM sessions')?.c || 0;
    return {
      dbBytes: pageCount * pageSize,
      reclaimableBytes: freePages * pageSize,
      itemCount,
      snapshotCount,
      sessionCount,
    };
  }

  runLightMaintenance() {
    try {
      this.db.exec('PRAGMA wal_checkpoint(PASSIVE);');
      this.db.exec('PRAGMA incremental_vacuum(64);');
    } catch {
      // non-fatal
    }
  }

  compactAndPrune({ maxSnapshotsPerItem = 3, maxAgeDays = 30 } = {}) {
    const before = this.getStorageStats();
    const cutoffMs = Date.now() - Math.max(1, Number(maxAgeDays) || 30) * 86400000;
    const cap = Math.max(1, Math.min(10, Number(maxSnapshotsPerItem) || 3));
    let prunedSnapshots = 0;

    this._tx(() => {
      // Keep the newest `cap` snapshots per item; prune excess & non-latest snapshots older than maxAgeDays
      const itemIds = this._all('SELECT DISTINCT item_id FROM snapshots').map((r) => r.item_id);
      for (const itemId of itemIds) {
        const snaps = this._all('SELECT id, created_at FROM snapshots WHERE item_id = ? ORDER BY created_at DESC', itemId);
        snaps.forEach((s, idx) => {
          // Always keep idx === 0 (latest snapshot) for offline link-rot protection!
          if (idx >= cap || (idx > 0 && s.created_at < cutoffMs)) {
            this._run('DELETE FROM snapshots WHERE id = ?', s.id);
            prunedSnapshots++;
          }
        });
      }
    });

    // Truncate WAL and physically reclaim free pages on disk
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    this.db.exec('VACUUM;');
    const after = this.getStorageStats();
    return {
      prunedSnapshots,
      beforeBytes: before.dbBytes,
      afterBytes: after.dbBytes,
      stats: after,
    };
  }

  getWatchEntry(itemId) {
    return this._one(
      `SELECT i.id, i.space, i.url, i.title, i.domain, i.fav_icon_url, i.watch_status,
              w.enabled, w.interval_min, w.fetch_mode, w.feed_url, w.css_selector,
              w.condition_type, w.condition_value, w.sound_enabled, w.sound_name,
              w.toast_enabled, w.auto_open_chrome, w.cooldown_min,
              w.last_checked_at, w.last_changed_at, w.last_auto_opened_at,
              w.http_status, w.health_detail, w.last_diff_old, w.last_diff_new
       FROM items i
       LEFT JOIN watch_configs w ON w.item_id = i.id
       WHERE i.id = ?`,
      itemId
    );
  }

  listScannerEntries() {
    return this._all(
      `SELECT i.id, i.space, i.url, i.title, i.domain, i.fav_icon_url, i.watch_status,
              i.snooze_until, i.snooze_auto_open,
              i.health_status, i.health_http_status, i.health_detail AS link_health_detail, i.last_health_check,
              COALESCE(w.enabled, 0) AS enabled,
              w.interval_min, w.fetch_mode, w.feed_url, w.css_selector,
              w.condition_type, w.condition_value, w.sound_enabled, w.sound_name,
              w.toast_enabled, w.auto_open_chrome, w.cooldown_min,
              w.last_checked_at, w.last_changed_at, w.last_auto_opened_at,
              w.http_status,
              COALESCE(NULLIF(w.health_detail, ''), i.health_detail) AS health_detail,
              w.last_diff_old, w.last_diff_new
       FROM items i
       LEFT JOIN watch_configs w ON w.item_id = i.id
       WHERE COALESCE(w.enabled, 0) = 1
          OR i.watch_status IN ('updated', 'error', 'snoozed')
          OR i.health_status = 'error'
          OR i.snooze_until IS NOT NULL
       ORDER BY
         CASE WHEN i.watch_status = 'updated' THEN 0 WHEN i.watch_status = 'snoozed' THEN 1 WHEN i.watch_status = 'error' OR i.health_status = 'error' THEN 2 WHEN i.watch_status = 'watching' THEN 3 ELSE 4 END,
         COALESCE(i.snooze_until, 9999999999999) ASC,
         i.title COLLATE NOCASE ASC`
    );
  }

  // ── Snooze / Resurface Later Timers ────────────────────────────────────────

  setItemSnooze(itemId, { snoozeUntil, autoOpen = false }) {
    const item = this.getItem(itemId);
    if (!item) throw new Error('Item not found');
    const ts = Number(snoozeUntil);
    if (!Number.isFinite(ts) || ts <= 0) throw new Error('Valid snooze timestamp is required');
    this._run(
      `UPDATE items
       SET snooze_until = ?, snooze_auto_open = ?, watch_status = 'snoozed', updated_at = ?
       WHERE id = ?`,
      Math.round(ts),
      autoOpen ? 1 : 0,
      Date.now(),
      itemId
    );
    return this.getItem(itemId);
  }

  clearItemSnooze(itemId) {
    const cfg = this.getWatchConfig(itemId);
    const nextStatus = cfg?.enabled ? 'watching' : 'idle';
    this._run(
      `UPDATE items
       SET snooze_until = NULL, snooze_auto_open = 0, watch_status = ?, updated_at = ?
       WHERE id = ?`,
      nextStatus,
      Date.now(),
      itemId
    );
    return this.getItem(itemId);
  }

  listDueSnoozes(nowMs = Date.now()) {
    return this._all(
      'SELECT * FROM items WHERE snooze_until IS NOT NULL AND snooze_until <= ? ORDER BY snooze_until ASC',
      nowMs
    );
  }

  listDueWatches(nowMs = Date.now(), limit = 60) {
    const cap = Math.max(1, Math.min(200, Number(limit) || 60));
    return this._all(
      `SELECT i.id, i.url, i.title, i.watch_status, w.*
       FROM watch_configs w
       JOIN items i ON i.id = w.item_id
       WHERE w.enabled = 1
         AND (w.last_checked_at IS NULL OR (? - w.last_checked_at) >= (w.interval_min * 60000))
       ORDER BY
         CASE WHEN w.last_checked_at IS NULL THEN 0 ELSE (w.last_checked_at + (w.interval_min * 60000)) END ASC,
         w.item_id ASC
       LIMIT ?`,
      nowMs,
      cap
    );
  }

  getWatchBacklogStats(nowMs = Date.now()) {
    const rows = this._all(
      `SELECT w.item_id, w.last_checked_at, w.interval_min
       FROM watch_configs w
       WHERE w.enabled = 1
         AND (w.last_checked_at IS NULL OR (? - w.last_checked_at) >= (w.interval_min * 60000))`,
      nowMs
    );
    let maxLatenessMs = 0;
    for (const r of rows) {
      if (r.last_checked_at != null) {
        const lateness = Math.max(0, nowMs - (r.last_checked_at + r.interval_min * 60000));
        if (lateness > maxLatenessMs) maxLatenessMs = lateness;
      }
    }
    return { overdueCount: rows.length, maxLatenessMs };
  }

  listItemsForHealthAudit(limit = 5) {
    return this._all(
      `SELECT i.id, i.url, i.title, i.watch_status, i.last_health_check, i.health_status
       FROM items i
       WHERE i.url LIKE 'http://%' OR i.url LIKE 'https://%'
       ORDER BY COALESCE(i.last_health_check, 0) ASC, i.id ASC
       LIMIT ?`,
      limit
    );
  }

  // ── Phase 3.2: Local Semantic Vector Embeddings (384-dim Float32 BLOB) ────

  upsertEmbeddingsBatch(entries) {
    if (!Array.isArray(entries) || entries.length === 0) return 0;
    const now = Date.now();
    let count = 0;
    this._tx(() => {
      for (const e of entries) {
        if (!e?.itemId || !e?.vectorBytes) continue;
        // Verify item still exists to avoid FK errors on concurrent deletes
        const exists = this._one('SELECT id FROM items WHERE id = ?', e.itemId);
        if (!exists) continue;
        this._run(
          `INSERT INTO embeddings (item_id, model, text_hash, vector, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(item_id) DO UPDATE SET
             model = excluded.model,
             text_hash = excluded.text_hash,
             vector = excluded.vector,
             updated_at = excluded.updated_at`,
          String(e.itemId),
          String(e.model || 'Xenova/bge-small-en-v1.5'),
          String(e.textHash || ''),
          e.vectorBytes,
          now
        );
        count++;
      }
    });
    return count;
  }

  listEmbeddings(model = null) {
    if (model) {
      return this._all(
        'SELECT item_id, model, text_hash, vector, updated_at FROM embeddings WHERE model = ?',
        String(model)
      );
    }
    return this._all('SELECT item_id, model, text_hash, vector, updated_at FROM embeddings');
  }

  getEmbeddingStats() {
    const row = this._one('SELECT COUNT(*) AS cnt, COALESCE(SUM(LENGTH(vector)), 0) AS bytes FROM embeddings');
    return {
      count: Number(row?.cnt || 0),
      bytes: Number(row?.bytes || 0),
    };
  }

  clearEmbeddings() {
    this._run('DELETE FROM embeddings');
  }

  listItemsForEmbedding() {
    return this._all(
      `SELECT i.id, i.space, i.folder_id, i.title, i.domain, i.url, i.note, i.highlight_text, i.summary,
              COALESCE(
                (SELECT SUBSTR(s.extracted_text, 1, 1000)
                 FROM snapshots s
                 WHERE s.item_id = i.id
                 ORDER BY s.created_at DESC
                 LIMIT 1),
                ''
              ) AS snapshot_excerpt
       FROM items i`
    );
  }
}
