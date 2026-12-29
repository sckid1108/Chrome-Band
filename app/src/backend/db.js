// Synchronous SQLite persistence layer using txiki.js's built-in `tjs:sqlite`.
// Note: In tjs:sqlite, statements are fully sync with .run(), .all(), .finalize() only (no .get()).

import { Database } from 'tjs:sqlite';
import { canonicalizeUrl, extractDomain, isStorableUrl } from './url.js';
import { validateAndIndexChromeBookmarkTree } from './bookmark-tree.js';
export { validateAndIndexChromeBookmarkTree };

const MAX_AUTO_RECOVERY_SESSIONS = 15;
const MAX_OPERATION_RECEIPTS = 200;
const DEFAULT_BRIDGE_PORT = 47821;
const LEGACY_UNASSIGNED_PROFILE_ID = '__legacy_unassigned__';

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

function stableDigest(value) {
  const str = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function mergeDistinctNotes(...notes) {
  const seen = new Set();
  const lines = [];
  for (const raw of notes) {
    const text = String(raw || '').trim();
    if (!text) continue;
    for (const line of text.split(/\r?\n/)) {
      const clean = line.trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      lines.push(clean);
    }
  }
  return lines.join('\n');
}

function isGenericUrlOrDomainTitle(title, domain, rawUrl) {
  const t = String(title || '').trim().toLowerCase();
  if (!t || t === 'untitled') return true;
  const d = String(domain || '').trim().toLowerCase();
  const u = String(rawUrl || '').trim().toLowerCase();
  return t === d || t === u || (d !== '' && t === `www.${d}`);
}

export class ChromeBandDB {
  constructor(dbPath, { initialPairingToken = '' } = {}) {
    this.dbPath = dbPath;
    this.db = new Database(dbPath);
    this.db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA wal_autocheckpoint = 100;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this._txDepth = 0;
    this._dedupingInbox = false;
    this.lastCheckpointStatus = null;
    this._migrate();
    this._ensureDefaults(initialPairingToken);
    // D5: Run Inbox duplicate cleanup once per database at startup (reads never write!).
    if (this.getSetting('inbox_deduped_v1', '') !== 'true') {
      this.dedupeInboxItems();
      this.setSetting('inbox_deduped_v1', 'true');
    }
    this.checkpointWal('PASSIVE');
  }

  getLastCheckpointStatus() {
    return this.lastCheckpointStatus;
  }

  checkpointWal(mode = 'PASSIVE') {
    if (!this.db || this.dbPath === ':memory:' || Number(this._txDepth || 0) > 0) {
      const skipped = { ok: true, mode: String(mode || 'PASSIVE').toUpperCase(), busy: 0, log: 0, checkpointed: 0, skipped: true, error: '', at: Date.now() };
      return skipped;
    }
    const safeMode = ['PASSIVE', 'FULL', 'RESTART', 'TRUNCATE'].includes(String(mode || '').toUpperCase())
      ? String(mode).toUpperCase()
      : 'PASSIVE';
    try {
      const row = this._one(`PRAGMA wal_checkpoint(${safeMode})`);
      const res = {
        ok: Number(row?.busy || 0) === 0,
        mode: safeMode,
        busy: Number(row?.busy || 0),
        log: Number(row?.log || 0),
        checkpointed: Number(row?.checkpointed || 0),
        skipped: false,
        error: '',
        at: Date.now(),
      };
      this.lastCheckpointStatus = res;
      return res;
    } catch (err) {
      const res = {
        ok: false,
        mode: safeMode,
        busy: 1,
        log: 0,
        checkpointed: 0,
        skipped: false,
        error: String(err?.message || err),
        at: Date.now(),
      };
      this.lastCheckpointStatus = res;
      return res;
    }
  }

  _checkpointAfterWrite() {
    if (Number(this._txDepth || 0) === 0) {
      try {
        this.checkpointWal('PASSIVE');
      } catch (err) {
        this.lastCheckpointStatus = {
          ok: false,
          mode: 'PASSIVE',
          busy: 1,
          log: 0,
          checkpointed: 0,
          skipped: false,
          error: String(err?.message || err),
          at: Date.now(),
        };
      }
    }
  }

  close() {
    if (this.db) {
      try {
        this.checkpointWal('TRUNCATE');
      } catch {
        // Best-effort final checkpoint; always close the SQLite handle cleanly
      }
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

  // H03 (Review v4): Acquire BEGIN/SAVEPOINT BEFORE mutating _txDepth; restore exact prevDepth in finally;
  // checkpoint ONLY after successful outermost COMMIT without letting checkpoint failure masquerade as commit failure.
  _tx(fn) {
    const prevDepth = Number(this._txDepth || 0);
    if (prevDepth === 0) {
      this.db.exec('BEGIN IMMEDIATE;');
      this._txDepth = 1;
      let committed = false;
      try {
        const result = fn();
        this.db.exec('COMMIT;');
        committed = true;
        return result;
      } catch (err) {
        if (!committed) {
          try {
            this.db.exec('ROLLBACK;');
          } catch {
            // ignore rollback error
          }
        }
        throw err;
      } finally {
        this._txDepth = prevDepth;
        if (committed) {
          this._checkpointAfterWrite();
        }
      }
    }
    const sp = `cb_sp_${prevDepth}`;
    this.db.exec(`SAVEPOINT ${sp};`);
    this._txDepth = prevDepth + 1;
    let released = false;
    try {
      const result = fn();
      this.db.exec(`RELEASE SAVEPOINT ${sp};`);
      released = true;
      return result;
    } catch (err) {
      if (!released) {
        try {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp};`);
          this.db.exec(`RELEASE SAVEPOINT ${sp};`);
        } catch {
          // ignore rollback error
        }
      }
      throw err;
    } finally {
      this._txDepth = prevDepth;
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
        item_id TEXT NOT NULL,
        config_key TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        extracted_text TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (item_id, config_key),
        FOREIGN KEY (item_id) REFERENCES items(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS bookmark_prune_backups (
        id TEXT PRIMARY KEY,
        owner_profile_id TEXT NOT NULL DEFAULT '',
        deletion_hash TEXT NOT NULL,
        backup_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS profile_archives (
        profile_id TEXT PRIMARY KEY,
        snapshot_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sync_resolution_log (
        id TEXT PRIMARY KEY,
        sync_op_id INTEGER,
        owner_profile_id TEXT NOT NULL DEFAULT '',
        op TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        prior_status TEXT NOT NULL DEFAULT '',
        action TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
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
    if (!itemCols.includes('owner_profile_id')) {
      this.db.exec("ALTER TABLE items ADD COLUMN owner_profile_id TEXT NOT NULL DEFAULT '';");
    }
    if (!itemCols.includes('url_revision')) {
      this.db.exec('ALTER TABLE items ADD COLUMN url_revision INTEGER NOT NULL DEFAULT 1;');
    }

    const folderCols = this._all('PRAGMA table_info(folders)').map((c) => c.name);
    if (!folderCols.includes('owner_profile_id')) {
      this.db.exec("ALTER TABLE folders ADD COLUMN owner_profile_id TEXT NOT NULL DEFAULT '';");
    }

    const snapCols = this._all('PRAGMA table_info(snapshots)').map((c) => c.name);
    if (!snapCols.includes('url')) {
      this.db.exec("ALTER TABLE snapshots ADD COLUMN url TEXT NOT NULL DEFAULT '';");
    }
    if (!snapCols.includes('url_revision')) {
      this.db.exec('ALTER TABLE snapshots ADD COLUMN url_revision INTEGER NOT NULL DEFAULT 1;');
    }

    const wcCols = this._all('PRAGMA table_info(watch_configs)').map((c) => c.name);
    if (!wcCols.includes('feed_manual')) {
      this.db.exec('ALTER TABLE watch_configs ADD COLUMN feed_manual INTEGER NOT NULL DEFAULT 0;');
    }

    const recCols = this._all('PRAGMA table_info(operation_receipts)').map((c) => c.name);
    if (!recCols.includes('payload_hash')) {
      this.db.exec("ALTER TABLE operation_receipts ADD COLUMN payload_hash TEXT NOT NULL DEFAULT '';");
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
    if (!sqCols.includes('owner_profile_id')) {
      this.db.exec("ALTER TABLE sync_queue ADD COLUMN owner_profile_id TEXT NOT NULL DEFAULT '';");
    }
    if (!sqCols.includes('revision')) {
      this.db.exec('ALTER TABLE sync_queue ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;');
    }
    if (!sqCols.includes('in_flight')) {
      this.db.exec('ALTER TABLE sync_queue ADD COLUMN in_flight INTEGER NOT NULL DEFAULT 0;');
    }
    if (!sqCols.includes('deleted_locally')) {
      this.db.exec('ALTER TABLE sync_queue ADD COLUMN deleted_locally INTEGER NOT NULL DEFAULT 0;');
    }

    const embCols = this._all('PRAGMA table_info(embeddings)').map((c) => c.name);
    if (!embCols.includes('url_revision')) {
      this.db.exec('ALTER TABLE embeddings ADD COLUMN url_revision INTEGER NOT NULL DEFAULT 1;');
    }

    // H09 (Review v5): Rebuild watch_baselines if legacy schema keyed by item_id alone instead of (item_id, config_key)
    const wbInfo = this._all('PRAGMA table_info(watch_baselines)');
    const wbConfigCol = wbInfo.find((c) => c.name === 'config_key');
    if (wbConfigCol && Number(wbConfigCol.pk || 0) === 0) {
      this._tx(() => {
        this.db.exec(`
          CREATE TABLE watch_baselines_v2 (
            item_id TEXT NOT NULL,
            config_key TEXT NOT NULL,
            content_hash TEXT NOT NULL,
            extracted_text TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (item_id, config_key),
            FOREIGN KEY (item_id) REFERENCES items(id) ON DELETE CASCADE
          );
          INSERT OR REPLACE INTO watch_baselines_v2 (item_id, config_key, content_hash, extracted_text, updated_at)
            SELECT item_id, config_key, content_hash, extracted_text, updated_at FROM watch_baselines;
          DROP TABLE watch_baselines;
          ALTER TABLE watch_baselines_v2 RENAME TO watch_baselines;
        `);
      });
    }

    // H10 (Review v5): Remove 'snoozed' from watch_status (snooze_until holds that state independently)
    this._run(
      `UPDATE items
       SET watch_status = CASE
         WHEN EXISTS (SELECT 1 FROM watch_configs w WHERE w.item_id = items.id AND w.enabled = 1) THEN 'watching'
         ELSE 'idle'
       END
       WHERE watch_status = 'snoozed'`
    );

    // M07 & crash recovery: quarantine legacy unbound creates and recover interrupted in-flight ops
    this._quarantineLegacyAndInterruptedSyncOps();
  }

  _quarantineLegacyAndInterruptedSyncOps() {
    const now = Date.now();
    // C01 (Review v4): Downgrade any persisted compensating removeTree rows to empty-folder-only bookmarks.remove!
    this._run(
      `UPDATE sync_queue
       SET op = 'bookmarks.remove',
           updated_at = ?
       WHERE op = 'bookmarks.removeTree'
         AND payload_json LIKE '%"compensating":true%'`,
      now
    );
    // M07: Legacy schema creates lacking local_id -> move to explicit review state instead of replaying blindly
    this._run(
      `UPDATE sync_queue
       SET status = 'review',
           last_error = COALESCE(NULLIF(last_error, ''), 'Legacy unbound create requires manual review'),
           updated_at = ?
       WHERE op = 'bookmarks.create' AND COALESCE(local_id, '') = '' AND status = 'pending'`,
      now
    );
    // C02 (Review v3): Ownerless remote-ID mutations (remove, removeTree, update, move) have no proven profile ownership!
    // Quarantine them to 'review' so first pairing can NEVER replay legacy destructive work onto another profile.
    this._run(
      `UPDATE sync_queue
       SET status = 'review',
           last_error = COALESCE(NULLIF(last_error, ''), 'Legacy remote operation has no verified profile owner — manual review required'),
           updated_at = ?
       WHERE COALESCE(owner_profile_id, '') = '' AND op != 'bookmarks.create' AND status IN ('pending', 'uncertain')`,
      now
    );
    // Recover any interrupted in-flight creates as uncertain (never blindly re-run without reconciling)
    this._run(
      `UPDATE sync_queue
       SET in_flight = 0,
           status = CASE WHEN op = 'bookmarks.create' THEN 'uncertain' ELSE status END,
           updated_at = ?
       WHERE in_flight = 1`,
      now
    );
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
    this._checkpointAfterWrite();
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

  getProtectedChromeRootIds() {
    const raw = this.getSetting('bookmark_root_ids_json', '');
    if (raw) {
      try {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr) && arr.length > 0) {
          return new Set(['0', ...arr.map(String)]);
        }
      } catch {
        // fall back to legacy root IDs
      }
    }
    return new Set(['0', '1', '2', '3']);
  }

  getDefaultChromeRootId() {
    const saved = String(this.getSetting('bookmark_default_root_id', '') || '').trim();
    return saved || '1';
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

  createFolder({ space = 'inbox', name, parentId = null, chromeBookmarkId = null, sortOrder = 0, ownerProfileId = null }) {
    const cleanName = String(name || '').trim();
    if (!cleanName) throw new Error('Folder name is required');
    const now = Date.now();
    const id = newId('fld');
    const owner =
      ownerProfileId !== null && ownerProfileId !== undefined
        ? String(ownerProfileId)
        : space === 'bookmark'
          ? String(this.getSetting('paired_profile_id', '') || '')
          : '';
    this._run(
      `INSERT INTO folders (id, space, chrome_bookmark_id, owner_profile_id, parent_id, name, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      space,
      chromeBookmarkId ? String(chromeBookmarkId) : null,
      owner,
      parentId || null,
      cleanName,
      sortOrder,
      now,
      now
    );
    this._checkpointAfterWrite();
    return this.getFolder(id);
  }

  renameFolder(id, name) {
    const cleanName = String(name || '').trim();
    if (!cleanName) throw new Error('Folder name is required');
    this._run('UPDATE folders SET name = ?, updated_at = ? WHERE id = ?', cleanName, Date.now(), id);
    this._checkpointAfterWrite();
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
    this._checkpointAfterWrite();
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
      const now = Date.now();
      for (const fid of toDelete) {
        if (target?.space === 'bookmark') {
          const childItems = this._all('SELECT id FROM items WHERE folder_id = ?', fid);
          for (const ci of childItems) {
            removedLocalIds.push(ci.id);
            // Delete non-in-flight ops; mark in-flight creates as deleted_locally for compensating remove (H03)
            this._run('DELETE FROM sync_queue WHERE local_id = ? AND in_flight = 0', ci.id);
            this._run(
              'UPDATE sync_queue SET deleted_locally = 1, revision = revision + 1, updated_at = ? WHERE local_id = ? AND in_flight = 1',
              now,
              ci.id
            );
          }
          this._run('DELETE FROM items WHERE folder_id = ?', fid);
        } else {
          this._run('UPDATE items SET folder_id = NULL, updated_at = ? WHERE folder_id = ?', now, fid);
        }
        this._run('DELETE FROM sync_queue WHERE local_id = ? AND in_flight = 0', fid);
        this._run(
          'UPDATE sync_queue SET deleted_locally = 1, revision = revision + 1, updated_at = ? WHERE local_id = ? AND in_flight = 1',
          now,
          fid
        );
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
    this._checkpointAfterWrite();
    return this._one('SELECT * FROM tags WHERE id = ?', id);
  }

  deleteTag(id) {
    this._run('DELETE FROM tags WHERE id = ?', id);
    this._checkpointAfterWrite();
  }

  setItemTags(itemId, tagNames) {
    const uniqueNames = [...new Set((tagNames || []).map((t) => String(t).trim().toLowerCase().replace(/^#/, '')).filter(Boolean))];
    this._tx(() => {
      this._run('DELETE FROM item_tags WHERE item_id = ?', itemId);
      for (const name of uniqueNames) {
        const tag = this.ensureTag(name);
        this._run('INSERT OR IGNORE INTO item_tags (item_id, tag_id) VALUES (?, ?)', itemId, tag.id);
      }
      // M09 (Review v5): Touch items.updated_at so incremental semantic indexing picks up standalone tag edits!
      this._run('UPDATE items SET updated_at = ? WHERE id = ?', Date.now(), itemId);
    });
    return this.getItem(itemId);
  }

  // ── Items (Tab Inbox & Bookmark Mirror) ────────────────────────────────────

  _attachTags(items) {
    if (!items || items.length === 0) return [];
    const single = items.length === 1;
    const tagLinks = this._all(
      `SELECT it.item_id, t.id, t.name, t.color
       FROM item_tags it
       JOIN tags t ON t.id = it.tag_id
       ${single ? 'WHERE it.item_id = ?' : ''}
       ORDER BY t.name COLLATE NOCASE ASC`,
      ...(single ? [items[0].id] : [])
    );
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

  getOperationReceipt(opId, expectedKind = null, expectedPayloadHash = null) {
    if (!opId) return null;
    const row = this._one('SELECT kind, payload_hash, result_json FROM operation_receipts WHERE op_id = ?', String(opId));
    if (!row) return null;
    if (expectedKind && row.kind !== expectedKind) {
      throw new Error(`Operation ID "${opId}" was already used for "${row.kind}" (cannot reuse for "${expectedKind}")`);
    }
    if (expectedPayloadHash && row.payload_hash && row.payload_hash !== expectedPayloadHash) {
      throw new Error(`Operation ID "${opId}" was reused with different payload inputs`);
    }
    try {
      return JSON.parse(row.result_json);
    } catch {
      return null;
    }
  }

  _saveOperationReceipt(opId, kind, result, payloadHash = '') {
    if (!opId) return;
    this._run(
      'INSERT OR REPLACE INTO operation_receipts (op_id, kind, payload_hash, result_json, created_at) VALUES (?, ?, ?, ?, ?)',
      String(opId),
      String(kind || 'op'),
      String(payloadHash || ''),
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

  _mergeDuplicateInboxGroup(rows, { preferredKeeperId = null } = {}) {
    if (!Array.isArray(rows) || rows.length <= 1) {
      return { keeperId: rows?.[0]?.id || null, removedIds: [] };
    }
    return this._tx(() => {
      const validFolders = new Set(
        this._all("SELECT id FROM folders WHERE space = 'inbox'").map((f) => f.id)
      );
      const watchRankById = new Map();
      for (const r of rows) {
        const wc = this._one('SELECT enabled FROM watch_configs WHERE item_id = ?', r.id);
        watchRankById.set(r.id, wc ? (Number(wc.enabled) === 1 ? 2 : 1) : 0);
      }

      const sorted = [...rows].sort((a, b) => {
        if (preferredKeeperId) {
          if (a.id === preferredKeeperId && b.id !== preferredKeeperId) return -1;
          if (b.id === preferredKeeperId && a.id !== preferredKeeperId) return 1;
        }
        const aFiled = a.folder_id && validFolders.has(a.folder_id) ? 1 : 0;
        const bFiled = b.folder_id && validFolders.has(b.folder_id) ? 1 : 0;
        if (bFiled !== aFiled) return bFiled - aFiled;

        const aWatch = watchRankById.get(a.id) || 0;
        const bWatch = watchRankById.get(b.id) || 0;
        if (bWatch !== aWatch) return bWatch - aWatch;

        const aRich = (a.summary ? 1 : 0) + (a.note ? 1 : 0) + (a.highlight_text ? 1 : 0);
        const bRich = (b.summary ? 1 : 0) + (b.note ? 1 : 0) + (b.highlight_text ? 1 : 0);
        if (bRich !== aRich) return bRich - aRich;

        const timeDiff = (Number(a.created_at) || 0) - (Number(b.created_at) || 0);
        if (timeDiff !== 0) return timeDiff;
        return String(a.id).localeCompare(String(b.id));
      });

      const keeper = sorted[0];
      const dups = sorted.slice(1);
      const canonical = canonicalizeUrl(keeper.url) || keeper.canonical_url || String(keeper.url || '').trim();
      const cleanUrlRow = sorted.find((r) => String(r.url || '').trim() === canonical);
      const mergedUrl = cleanUrlRow ? String(cleanUrlRow.url).trim() : String(keeper.url || '').trim();
      const domain = extractDomain(mergedUrl);

      let mergedFolderId = keeper.folder_id && validFolders.has(keeper.folder_id) ? keeper.folder_id : null;
      if (!mergedFolderId) {
        const filedRow = dups.find((r) => r.folder_id && validFolders.has(r.folder_id));
        if (filedRow) mergedFolderId = filedRow.folder_id;
      }

      let mergedTitle = String(keeper.title || '').trim();
      for (const d of dups) {
        if (
          isGenericUrlOrDomainTitle(mergedTitle, domain, mergedUrl) &&
          !isGenericUrlOrDomainTitle(d.title, extractDomain(d.url), d.url)
        ) {
          mergedTitle = String(d.title).trim();
          break;
        }
      }
      if (!mergedTitle) mergedTitle = domain || mergedUrl;

      const mergedFavIcon =
        sorted.map((r) => String(r.fav_icon_url || '').trim()).find(Boolean) || '';
      const mergedNote = mergeDistinctNotes(...sorted.map((r) => r.note));
      const mergedHighlight = mergeDistinctNotes(...sorted.map((r) => r.highlight_text));
      const mergedSummary =
        sorted.map((r) => String(r.summary || '').trim()).find(Boolean) || '';

      const snoozeRows = sorted.filter((r) => Number(r.snooze_until) > 0);
      const mergedSnoozeUntil =
        snoozeRows.length > 0 ? Math.min(...snoozeRows.map((r) => Number(r.snooze_until))) : null;
      const mergedSnoozeAutoOpen = snoozeRows.some((r) => Number(r.snooze_auto_open) === 1) ? 1 : 0;

      const statusRank = { updated: 4, error: 3, watching: 1, idle: 0 };
      let mergedWatchStatus = keeper.watch_status === 'snoozed' ? 'idle' : (keeper.watch_status || 'idle');
      for (const r of dups) {
        const st = r.watch_status === 'snoozed' ? 'idle' : (r.watch_status || 'idle');
        if ((statusRank[st] || 0) > (statusRank[mergedWatchStatus] || 0)) {
          mergedWatchStatus = st;
        }
      }

      // H06 (Review v5): Save a reversible backup of duplicate rows before deleting them!
      const dupSnapshotsForBackup = this._attachTags(dups);
      this._run(
        'INSERT INTO bookmark_prune_backups (id, owner_profile_id, deletion_hash, backup_json, created_at) VALUES (?, ?, ?, ?, ?)',
        newId('bkp'),
        '__inbox_dedupe__',
        stableDigest(dups.map((d) => d.id).sort()),
        JSON.stringify({ keeperId: keeper.id, mergedDuplicates: dupSnapshotsForBackup }),
        Date.now()
      );

      const keeperRev = Number(keeper.url_revision || 1);
      const kwRow = this._one('SELECT enabled FROM watch_configs WHERE item_id = ?', keeper.id);
      let keeperWatchState = kwRow ? (Number(kwRow.enabled) === 1 ? 2 : 1) : 0;
      let keeperHasEmb = !!this._one('SELECT item_id FROM embeddings WHERE item_id = ?', keeper.id);

      const removedIds = [];
      for (const dup of dups) {
        this._run(
          'INSERT OR IGNORE INTO item_tags (item_id, tag_id) SELECT ?, tag_id FROM item_tags WHERE item_id = ?',
          keeper.id,
          dup.id
        );
        // H07 (Review v5): Only give current-revision snapshots the keeper's revision; mark older revisions 0!
        this._run(
          'UPDATE snapshots SET item_id = ?, url_revision = CASE WHEN url_revision = ? THEN ? ELSE 0 END WHERE item_id = ?',
          keeper.id,
          Number(dup.url_revision || 1),
          keeperRev,
          dup.id
        );
        const dwRow = this._one('SELECT enabled FROM watch_configs WHERE item_id = ?', dup.id);
        const dupWatchState = dwRow ? (Number(dwRow.enabled) === 1 ? 2 : 1) : 0;
        if (dupWatchState > keeperWatchState) {
          if (keeperWatchState > 0) {
            this._run('DELETE FROM watch_configs WHERE item_id = ?', keeper.id);
          }
          this._run('UPDATE watch_configs SET item_id = ? WHERE item_id = ?', keeper.id, dup.id);
          keeperWatchState = dupWatchState;
          if (mergedWatchStatus === 'idle' && dupWatchState === 2) {
            mergedWatchStatus = 'watching';
          }
        }
        this._run(
          `INSERT OR IGNORE INTO watch_baselines (item_id, config_key, content_hash, extracted_text, updated_at)
           SELECT ?, config_key, content_hash, extracted_text, updated_at FROM watch_baselines WHERE item_id = ?`,
          keeper.id,
          dup.id
        );
        if (!keeperHasEmb && this._one('SELECT item_id FROM embeddings WHERE item_id = ? AND url_revision = ?', dup.id, Number(dup.url_revision || 1))) {
          this._run('UPDATE embeddings SET item_id = ?, url_revision = ? WHERE item_id = ?', keeper.id, keeperRev, dup.id);
          keeperHasEmb = true;
        }
        this.deleteItem(dup.id);
        removedIds.push(dup.id);
      }

      // Deduplicate identical-hash snapshots & cap at 5 newest on the merged keeper
      const allSnaps = this._all(
        'SELECT id, content_hash FROM snapshots WHERE item_id = ? ORDER BY created_at DESC, rowid DESC',
        keeper.id
      );
      const seenHashes = new Set();
      let keptSnaps = 0;
      for (const s of allSnaps) {
        const key = s.content_hash || s.id;
        if (seenHashes.has(key) || keptSnaps >= 5) {
          this._run('DELETE FROM snapshots WHERE id = ?', s.id);
        } else {
          seenHashes.add(key);
          keptSnaps++;
        }
      }

      this._run(
        `UPDATE items
         SET url = ?, canonical_url = ?, domain = ?, title = ?, fav_icon_url = ?,
             folder_id = ?, note = ?, highlight_text = ?, summary = ?,
             snooze_until = ?, snooze_auto_open = ?, watch_status = ?, updated_at = ?
         WHERE id = ?`,
        mergedUrl,
        canonical,
        domain,
        mergedTitle,
        mergedFavIcon,
        mergedFolderId,
        mergedNote,
        mergedHighlight,
        mergedSummary,
        mergedSnoozeUntil,
        mergedSnoozeAutoOpen,
        mergedWatchStatus,
        Date.now(),
        keeper.id
      );

      return { keeperId: keeper.id, removedIds };
    });
  }

  // Ensures Tab Inbox never contains duplicate links (by exact URL or canonical URL).
  // Fast zero-write read path when Inbox is already clean; atomic non-destructive merge when duplicates exist.
  dedupeInboxItems() {
    if (this._dedupingInbox) {
      return { mergedGroups: 0, removedCount: 0, removedIds: [] };
    }
    const liteRows = this._all("SELECT id, url, canonical_url FROM items WHERE space = 'inbox'");
    if (liteRows.length <= 1) {
      if (liteRows.length === 1) {
        const only = liteRows[0];
        const expectedCanon = canonicalizeUrl(only.url) || String(only.url || '').trim();
        if (only.canonical_url !== expectedCanon) {
          this._run('UPDATE items SET canonical_url = ? WHERE id = ?', expectedCanon, only.id);
          this._checkpointAfterWrite();
        }
      }
      return { mergedGroups: 0, removedCount: 0, removedIds: [] };
    }

    const groups = new Map();
    const staleCanonUpdates = [];
    for (const r of liteRows) {
      const expectedCanon = canonicalizeUrl(r.url) || String(r.url || '').trim();
      if (r.canonical_url !== expectedCanon) {
        staleCanonUpdates.push([expectedCanon, r.id]);
      }
      let bucket = groups.get(expectedCanon);
      if (!bucket) {
        bucket = [];
        groups.set(expectedCanon, bucket);
      }
      bucket.push(r.id);
    }

    const dupBuckets = [...groups.values()].filter((ids) => ids.length > 1);
    if (staleCanonUpdates.length === 0 && dupBuckets.length === 0) {
      return { mergedGroups: 0, removedCount: 0, removedIds: [] };
    }

    this._dedupingInbox = true;
    try {
      return this._tx(() => {
        for (const [canon, id] of staleCanonUpdates) {
          this._run('UPDATE items SET canonical_url = ? WHERE id = ?', canon, id);
        }
        const removedIds = [];
        let mergedGroups = 0;
        for (const ids of dupBuckets) {
          const placeholders = ids.map(() => '?').join(', ');
          const fullRows = this._all(
            `SELECT * FROM items WHERE space = 'inbox' AND id IN (${placeholders})`,
            ...ids
          );
          if (fullRows.length > 1) {
            const res = this._mergeDuplicateInboxGroup(fullRows);
            if (res.removedIds.length > 0) {
              mergedGroups++;
              removedIds.push(...res.removedIds);
            }
          }
        }
        return { mergedGroups, removedCount: removedIds.length, removedIds };
      });
    } finally {
      this._dedupingInbox = false;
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
    keepFiled = false,
  }) {
    const rawUrl = String(url || '').trim();
    const canonical = canonicalizeUrl(rawUrl);
    if (!rawUrl || !canonical || !isStorableUrl(rawUrl)) throw new Error('Valid storable URL is required');
    const domain = extractDomain(rawUrl);
    const cleanTitle = String(title || domain || rawUrl).trim();
    const cleanSummary = String(summary || '').trim();
    const now = Date.now();

    return this._tx(() => {
      const matches = this._all(
        "SELECT * FROM items WHERE space = 'inbox' AND (url = ? OR canonical_url = ?)",
        rawUrl,
        canonical
      );
      const similarExistingCount = matches.length;

      let existing = null;
      if (matches.length > 1) {
        const merged = this._mergeDuplicateInboxGroup(matches);
        existing = this._one('SELECT * FROM items WHERE id = ?', merged.keeperId);
      } else if (matches.length === 1) {
        existing = matches[0];
      }

      let itemId;
      let deduplicated = false;
      if (existing) {
        deduplicated = true;
        itemId = existing.id;
        const nextTitle = !isGenericUrlOrDomainTitle(cleanTitle, domain, rawUrl)
          ? cleanTitle
          : (existing.title || cleanTitle);
        const nextUrl =
          String(existing.url || '').trim() === canonical
            ? existing.url
            : rawUrl === canonical
              ? rawUrl
              : existing.url || rawUrl;
        const mergedNote = keepFiled ? (existing.note || '') : mergeDistinctNotes(existing.note, note);
        const mergedHighlight = mergeDistinctNotes(existing.highlight_text, highlightText);
        const mergedSummary = cleanSummary || existing.summary || '';
        const nextFolderId = keepFiled && existing.folder_id
          ? existing.folder_id
          : (folderId || existing.folder_id || null);
        const nextSnooze =
          Number(existing.snooze_until) > 0 && Number(snoozeUntil) > 0
            ? Math.min(Number(existing.snooze_until), Number(snoozeUntil))
            : (snoozeUntil || existing.snooze_until || null);
        this._run(
          `UPDATE items
           SET title = ?, url = ?, canonical_url = ?, domain = ?,
               fav_icon_url = COALESCE(NULLIF(?, ''), fav_icon_url),
               folder_id = ?, note = ?, highlight_text = ?, summary = ?,
               snooze_until = ?, updated_at = ?
           WHERE id = ?`,
          nextTitle,
          nextUrl,
          canonical,
          extractDomain(nextUrl),
          favIconUrl || '',
          nextFolderId,
          mergedNote,
          mergedHighlight,
          mergedSummary,
          nextSnooze,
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
    });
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
    const storableForDigest = (tabs || []).filter((t) => t && isStorableUrl(t.url));
    const payloadHash = stableDigest({
      folderId: folderId || null,
      note: String(note || ''),
      highlightText: String(highlightText || ''),
      summary: String(summary || ''),
      tags: Array.isArray(tags) ? tags : [],
      tabs: storableForDigest.map((t) => ({
        tabId: t?.tabId ?? t?.id ?? null,
        url: String(t?.url || '').trim(),
        title: String(t?.title || ''),
        note: String(t?.note ?? ''),
        folderId: t?.folderId ?? null,
      })),
    });
    return this._tx(() => {
      if (opId) {
        const prior = this.getOperationReceipt(receiptId, 'stash', payloadHash);
        if (prior) return { ...prior, replayedReceipt: true };
      }

      const savedById = new Map();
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
        savedById.set(res.item.id, res.item);
        if (tid != null) acceptedTabIds.push(tid);
        if (res.deduplicated) deduplicatedCount++;
      }

      const savedItems = [...savedById.values()];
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
      this._saveOperationReceipt(receiptId, 'stash', result, payloadHash);
      return { ...result, items: savedItems };
    });
  }

  updateItem(id, patch = {}) {
    const current = this.getItem(id);
    if (!current) throw new Error('Item not found');
    const url = patch.url !== undefined ? String(patch.url).trim() : current.url;
    const urlChanged = url !== current.url;
    const canonical = canonicalizeUrl(url);
    const domain = extractDomain(url);
    const title = patch.title !== undefined ? String(patch.title).trim() || domain || url : current.title;
    const folderId = patch.folderId !== undefined ? (patch.folderId || null) : current.folder_id;
    const note = patch.note !== undefined ? String(patch.note) : current.note;
    const highlightText = patch.highlightText !== undefined ? String(patch.highlightText) : current.highlight_text;
    // H05: Invalidate derived summary when URL changes unless caller explicitly passed a new summary
    const summary =
      patch.summary !== undefined
        ? String(patch.summary).trim()
        : urlChanged
          ? ''
          : (current.summary || '');
    const snoozeUntil = patch.snoozeUntil !== undefined ? (patch.snoozeUntil || null) : current.snooze_until;
    const nextUrlRev = urlChanged ? Number(current.url_revision || 1) + 1 : Number(current.url_revision || 1);
    const now = Date.now();

    this._tx(() => {
      this._run(
        `UPDATE items
         SET url = ?, canonical_url = ?, domain = ?, title = ?, folder_id = ?,
             note = ?, highlight_text = ?, summary = ?, snooze_until = ?, url_revision = ?, updated_at = ?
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
        nextUrlRev,
        now,
        id
      );
      if (urlChanged) {
        // H05 + M01 (Review v4): Reset watch baseline, invalidate stale embedding vectors,
        // clear auto-discovered feed_url (preserving manual feeds), and keep prior snapshots under old url_revision.
        this._run('DELETE FROM watch_baselines WHERE item_id = ?', id);
        this._run('DELETE FROM embeddings WHERE item_id = ?', id);
        this._run("UPDATE watch_configs SET feed_url = '' WHERE item_id = ? AND COALESCE(feed_manual, 0) = 0", id);
        this._run("UPDATE items SET watch_status = CASE WHEN watch_status = 'updated' THEN 'watching' ELSE watch_status END WHERE id = ?", id);
      }
      if (Array.isArray(patch.tags)) {
        const uniqueNames = [...new Set(patch.tags.map((t) => String(t).trim().toLowerCase().replace(/^#/, '')).filter(Boolean))];
        this._run('DELETE FROM item_tags WHERE item_id = ?', id);
        for (const name of uniqueNames) {
          const tag = this.ensureTag(name);
          this._run('INSERT OR IGNORE INTO item_tags (item_id, tag_id) VALUES (?, ?)', id, tag.id);
        }
      }
      // If editing an Inbox link's URL collides with another Inbox link, merge into `id` so Inbox stays duplicate-free!
      if (current.space === 'inbox' && urlChanged) {
        const collisions = this._all(
          "SELECT * FROM items WHERE space = 'inbox' AND (url = ? OR canonical_url = ?)",
          url,
          canonical
        );
        if (collisions.length > 1) {
          this._mergeDuplicateInboxGroup(collisions, { preferredKeeperId: id });
        }
      }
    });

    return this.getItem(id);
  }

  setItemSummary(itemId, summary, { expectedUrlRevision = null } = {}) {
    if (expectedUrlRevision != null) {
      const cur = this._one('SELECT url_revision FROM items WHERE id = ?', itemId);
      if (!cur || Number(cur.url_revision || 1) !== Number(expectedUrlRevision)) {
        return null;
      }
    }
    const clean = String(summary || '').trim();
    this._run('UPDATE items SET summary = ?, updated_at = ? WHERE id = ?', clean, Date.now(), itemId);
    this._checkpointAfterWrite();
    return this.getItem(itemId);
  }

  deleteItem(id) {
    const now = Date.now();
    this._tx(() => {
      // H03: Delete unsent ops; mark in-flight creates as deleted_locally so completion triggers compensating remove!
      this._run('DELETE FROM sync_queue WHERE local_id = ? AND in_flight = 0', id);
      this._run(
        'UPDATE sync_queue SET deleted_locally = 1, revision = revision + 1, updated_at = ? WHERE local_id = ? AND in_flight = 1',
        now,
        id
      );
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

  promoteInboxToBookmark(itemId, { folderId = null, chromeBookmarkId = null, ownerProfileId = null } = {}) {
    const item = this.getItem(itemId);
    if (!item) throw new Error('Item not found');
    const now = Date.now();
    const owner =
      ownerProfileId !== null && ownerProfileId !== undefined
        ? String(ownerProfileId)
        : String(this.getSetting('paired_profile_id', '') || '');
    this._run(
      `UPDATE items
       SET space = 'bookmark', folder_id = ?, chrome_bookmark_id = ?, owner_profile_id = ?, updated_at = ?
       WHERE id = ?`,
      folderId || null,
      chromeBookmarkId ? String(chromeBookmarkId) : null,
      owner,
      now,
      itemId
    );
    this._checkpointAfterWrite();
    return this.getItem(itemId);
  }

  createBookmarkItem({ url, title, folderId = null, chromeBookmarkId = null, note = '', sortOrder = 0, ownerProfileId = null }) {
    const canonical = canonicalizeUrl(url);
    if (!canonical) throw new Error('Valid URL is required');
    const domain = extractDomain(url);
    const cleanTitle = String(title || domain || url).trim();
    const now = Date.now();
    const id = newId('bmk');
    const owner =
      ownerProfileId !== null && ownerProfileId !== undefined
        ? String(ownerProfileId)
        : String(this.getSetting('paired_profile_id', '') || '');
    this._run(
      `INSERT INTO items (
         id, space, chrome_bookmark_id, owner_profile_id, url, canonical_url, title, domain,
         fav_icon_url, folder_id, note, highlight_text, summary, snooze_until,
         watch_status, sort_order, url_revision, created_at, updated_at
       ) VALUES (?, 'bookmark', ?, ?, ?, ?, ?, ?, '', ?, ?, '', '', NULL, 'idle', ?, 1, ?, ?)`,
      id,
      chromeBookmarkId ? String(chromeBookmarkId) : null,
      owner,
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
    this._checkpointAfterWrite();
    return this.getItem(id);
  }

  // ── Profile Mirror Archiving (C01 + C02 + H01 v4 + H02) ────────────────────

  // H01 (Review v4): Isolate any legacy ownerless mirrored remote-ID rows under '__legacy_unassigned__'
  // so first pairing NEVER inherits another profile's notes, tags, watches, or snapshots on colliding Chrome IDs!
  archiveLegacyUnownedMirroredBookmarks() {
    return this._tx(() => {
      const legacyFolders = this._all(
        "SELECT * FROM folders WHERE space = 'bookmark' AND COALESCE(owner_profile_id, '') = '' AND chrome_bookmark_id IS NOT NULL"
      );
      const legacyItems = this._attachTags(
        this._all(
          "SELECT * FROM items WHERE space = 'bookmark' AND COALESCE(owner_profile_id, '') = '' AND chrome_bookmark_id IS NOT NULL"
        )
      );
      if (legacyFolders.length === 0 && legacyItems.length === 0) {
        return { archivedItems: 0, archivedFolders: 0, archivedSnapshots: 0, archivedBaselines: 0 };
      }

      const watches = [];
      const snapshots = [];
      const baselines = [];
      for (const it of legacyItems) {
        const wc = this.getWatchConfig(it.id);
        if (wc) watches.push(wc);
        const itemSnaps = this._all('SELECT * FROM snapshots WHERE item_id = ? ORDER BY created_at ASC, rowid ASC', it.id);
        for (const s of itemSnaps) snapshots.push(s);
        const itemBases = this._all('SELECT * FROM watch_baselines WHERE item_id = ?', it.id);
        for (const bl of itemBases) baselines.push(bl);
      }

      // Merge idempotently with any existing __legacy_unassigned__ archive
      const prevRow = this._one('SELECT snapshot_json FROM profile_archives WHERE profile_id = ?', LEGACY_UNASSIGNED_PROFILE_ID);
      let merged = { version: 2, folders: [], items: [], watches: [], snapshots: [], baselines: [] };
      if (prevRow?.snapshot_json) {
        try {
          const parsed = JSON.parse(prevRow.snapshot_json);
          if (parsed && typeof parsed === 'object') {
            merged = {
              version: 2,
              folders: Array.isArray(parsed.folders) ? parsed.folders : [],
              items: Array.isArray(parsed.items) ? parsed.items : [],
              watches: Array.isArray(parsed.watches) ? parsed.watches : [],
              snapshots: Array.isArray(parsed.snapshots) ? parsed.snapshots : [],
              baselines: Array.isArray(parsed.baselines) ? parsed.baselines : [],
            };
          }
        } catch {
          // start clean if malformed
        }
      }

      const mergeByKey = (base, incoming, keyFn) => {
        const map = new Map();
        for (const x of base) map.set(keyFn(x), x);
        for (const x of incoming) map.set(keyFn(x), x);
        return [...map.values()];
      };
      merged.folders = mergeByKey(merged.folders, legacyFolders, (f) => f.id);
      merged.items = mergeByKey(merged.items, legacyItems, (i) => i.id);
      merged.watches = mergeByKey(merged.watches, watches, (w) => w.item_id);
      merged.snapshots = mergeByKey(merged.snapshots, snapshots, (s) => s.id);
      merged.baselines = mergeByKey(merged.baselines, baselines, (b) => `${b.item_id}|${b.config_key}`);

      this._run(
        'INSERT OR REPLACE INTO profile_archives (profile_id, snapshot_json, updated_at) VALUES (?, ?, ?)',
        LEGACY_UNASSIGNED_PROFILE_ID,
        JSON.stringify(merged),
        Date.now()
      );
      for (const it of legacyItems) {
        this._run('DELETE FROM items WHERE id = ?', it.id);
      }
      // If a genuinely local pending create referenced a legacy Chrome root folder,
      // preserve its Chrome root parentId and clear local_parent_id before archiving the legacy root row.
      const universalChromeRoots = this.getProtectedChromeRootIds();
      for (const f of legacyFolders) {
        if (f.chrome_bookmark_id && universalChromeRoots.has(String(f.chrome_bookmark_id))) {
          const ops = this._all(
            "SELECT id, payload_json FROM sync_queue WHERE op = 'bookmarks.create' AND local_parent_id = ? AND status IN ('pending', 'uncertain')",
            f.id
          );
          for (const op of ops) {
            let payload = {};
            try { payload = JSON.parse(op.payload_json || '{}'); } catch {}
            payload.parentId = String(f.chrome_bookmark_id);
            this._run(
              'UPDATE sync_queue SET payload_json = ?, local_parent_id = ?, updated_at = ? WHERE id = ?',
              JSON.stringify(payload),
              '',
              Date.now(),
              op.id
            );
          }
        }
        this._run('DELETE FROM folders WHERE id = ?', f.id);
      }
      return {
        archivedItems: legacyItems.length,
        archivedFolders: legacyFolders.length,
        archivedSnapshots: snapshots.length,
        archivedBaselines: baselines.length,
      };
    });
  }

  hasLegacyUnassignedArchive() {
    const row = this._one('SELECT snapshot_json FROM profile_archives WHERE profile_id = ?', LEGACY_UNASSIGNED_PROFILE_ID);
    if (!row?.snapshot_json) return { exists: false, items: 0, folders: 0 };
    try {
      const p = JSON.parse(row.snapshot_json);
      return {
        exists: true,
        items: Array.isArray(p.items) ? p.items.length : 0,
        folders: Array.isArray(p.folders) ? p.folders.length : 0,
      };
    } catch {
      return { exists: false, items: 0, folders: 0 };
    }
  }

  // H01 (Review v4) + H05 (Review v5): Explicitly associate the quarantined legacy archive with its paired Chrome profile,
  // preserving notes, highlights, summaries, tags, watches, baselines, and snapshots created since isolation!
  claimLegacyBookmarkArchive(targetProfileId) {
    const target = String(targetProfileId || '').trim();
    if (!target) throw new Error('Target profile ID is required');
    const activeProfile = String(this.getSetting('paired_profile_id', '') || '');
    if (!activeProfile || activeProfile !== target) {
      throw new Error('Legacy bookmarks can only be claimed into the currently paired Chrome profile');
    }
    const row = this._one('SELECT snapshot_json FROM profile_archives WHERE profile_id = ?', LEGACY_UNASSIGNED_PROFILE_ID);
    if (!row?.snapshot_json) {
      return { claimed: false, restoredItems: 0, restoredFolders: 0 };
    }
    let parsed;
    try {
      parsed = JSON.parse(row.snapshot_json);
    } catch {
      throw new Error('Legacy bookmark archive is corrupted');
    }
    return this._tx(() => {
      const stamped = {
        ...parsed,
        folders: (parsed.folders || []).map((f) => ({ ...f, owner_profile_id: target })),
        items: (parsed.items || []).map((it) => ({ ...it, owner_profile_id: target })),
        watches: [...(parsed.watches || [])],
        snapshots: [...(parsed.snapshots || [])],
        baselines: [...(parsed.baselines || [])],
      };

      const watchByItemId = new Map(stamped.watches.map((w) => [w.item_id, w]));

      // Merge any annotations, watches, baselines, and snapshots added on live duplicate Chrome-ID rows before replacing them!
      for (const it of stamped.items) {
        if (!it.chrome_bookmark_id) continue;
        const cur = this._one(
          "SELECT * FROM items WHERE space = 'bookmark' AND owner_profile_id = ? AND chrome_bookmark_id = ? AND id != ?",
          target,
          String(it.chrome_bookmark_id),
          it.id
        );
        if (cur) {
          it.note = mergeDistinctNotes(it.note, cur.note);
          it.highlight_text = mergeDistinctNotes(it.highlight_text, cur.highlight_text);
          it.summary = cur.summary || it.summary || '';
          const curTags = this._attachTags([cur])[0].tags || [];
          const seenTagNames = new Set((it.tags || []).map((t) => t.name));
          it.tags = [...(it.tags || []), ...curTags.filter((t) => !seenTagNames.has(t.name))];
          if ((!it.watch_status || it.watch_status === 'idle') && cur.watch_status && cur.watch_status !== 'idle') {
            it.watch_status = cur.watch_status;
          }

          const curWatch = this.getWatchConfig(cur.id);
          const archWatch = watchByItemId.get(it.id);
          if (curWatch && (!archWatch || (!archWatch.enabled && curWatch.enabled))) {
            watchByItemId.set(it.id, { ...curWatch, item_id: it.id });
          }

          const existingBaseKeys = new Set(
            stamped.baselines.filter((b) => b.item_id === it.id).map((b) => String(b.config_key || ''))
          );
          const curBases = this._all('SELECT * FROM watch_baselines WHERE item_id = ?', cur.id);
          for (const b of curBases) {
            const k = String(b.config_key || '');
            if (!existingBaseKeys.has(k)) {
              existingBaseKeys.add(k);
              stamped.baselines.push({ ...b, item_id: it.id });
            }
          }

          const curSnaps = this._all('SELECT * FROM snapshots WHERE item_id = ? ORDER BY created_at ASC', cur.id);
          if (curSnaps.length > 0) {
            const targetRev = Number(it.url_revision || 1);
            const curRev = Number(cur.url_revision || 1);
            const otherSnaps = stamped.snapshots.filter((s) => s.item_id !== it.id);
            const combinedItemSnaps = [
              ...stamped.snapshots.filter((s) => s.item_id === it.id),
              ...curSnaps.map((s) => ({
                ...s,
                item_id: it.id,
                url_revision: Number(s.url_revision || 1) === curRev ? targetRev : 0,
              })),
            ].sort((a, b) => (Number(b.created_at) || 0) - (Number(a.created_at) || 0));
            const seenSnapHashes = new Set();
            const keptItemSnaps = [];
            for (const s of combinedItemSnaps) {
              const hk = s.content_hash || s.id;
              if (seenSnapHashes.has(hk) || keptItemSnaps.length >= 5) continue;
              seenSnapHashes.add(hk);
              keptItemSnaps.push(s);
            }
            keptItemSnaps.reverse();
            stamped.snapshots = [...otherSnaps, ...keptItemSnaps];
          }

          this._run('DELETE FROM items WHERE id = ?', cur.id);
        }
      }
      stamped.watches = [...watchByItemId.values()];

      for (const f of stamped.folders) {
        if (!f.chrome_bookmark_id) continue;
        const cur = this._one(
          "SELECT id FROM folders WHERE space = 'bookmark' AND owner_profile_id = ? AND chrome_bookmark_id = ? AND id != ?",
          target,
          String(f.chrome_bookmark_id),
          f.id
        );
        if (cur) {
          this._run('UPDATE items SET folder_id = ? WHERE folder_id = ?', f.id, cur.id);
          this._run('UPDATE folders SET parent_id = ? WHERE parent_id = ?', f.id, cur.id);
          this._run('DELETE FROM folders WHERE id = ?', cur.id);
        }
      }

      this._run(
        'INSERT OR REPLACE INTO profile_archives (profile_id, snapshot_json, updated_at) VALUES (?, ?, ?)',
        target,
        JSON.stringify(stamped),
        Date.now()
      );
      const restored = this.restoreProfileMirror(target);
      this._run('DELETE FROM profile_archives WHERE profile_id = ?', LEGACY_UNASSIGNED_PROFILE_ID);
      return { claimed: true, restoredLive: true, ...restored };
    });
  }

  // C02 (Review v3) + H01 (Review v4): Record initial profile + adopt ONLY genuinely local, never-mirrored records!
  // Any legacy ownerless remote-ID bookmarks/folders are archived under '__legacy_unassigned__' until explicitly claimed.
  pairInitialProfileAtomic(profileId) {
    const pid = String(profileId || '').trim();
    if (!pid) throw new Error('Profile ID is required');
    const now = Date.now();
    return this._tx(() => {
      this._quarantineLegacyAndInterruptedSyncOps();
      const archivedLegacy = this.archiveLegacyUnownedMirroredBookmarks();
      this.setSetting('paired_profile_id', pid);
      // Adopt ONLY local-only pending/uncertain creates bound to a real local_id
      this._run(
        `UPDATE sync_queue
         SET owner_profile_id = ?, updated_at = ?
         WHERE COALESCE(owner_profile_id, '') = ''
           AND op = 'bookmarks.create'
           AND COALESCE(local_id, '') != ''
           AND status IN ('pending', 'uncertain')`,
        pid,
        now
      );
      // Adopt ONLY genuinely local, never-mirrored (chrome_bookmark_id IS NULL) rows!
      this._run(
        "UPDATE items SET owner_profile_id = ? WHERE space = 'bookmark' AND COALESCE(owner_profile_id, '') = '' AND chrome_bookmark_id IS NULL",
        pid
      );
      this._run(
        "UPDATE folders SET owner_profile_id = ? WHERE space = 'bookmark' AND COALESCE(owner_profile_id, '') = '' AND chrome_bookmark_id IS NULL",
        pid
      );
      return { pairedProfileId: pid, archivedLegacy };
    });
  }

  // H02 (Review v3): Archive ALL irreplaceable child tables (folders, items, tags, watch_configs, snapshots, watch_baselines)
  archiveProfileMirror(profileId) {
    const owner = String(profileId || '').trim();
    if (!owner) return { archivedItems: 0, archivedFolders: 0, archivedSnapshots: 0, archivedBaselines: 0 };
    return this._tx(() => {
      const folders = this._all("SELECT * FROM folders WHERE space = 'bookmark' AND owner_profile_id = ?", owner);
      const items = this._attachTags(
        this._all("SELECT * FROM items WHERE space = 'bookmark' AND owner_profile_id = ?", owner)
      );
      const watches = [];
      const snapshots = [];
      const baselines = [];
      for (const it of items) {
        const wc = this.getWatchConfig(it.id);
        if (wc) watches.push(wc);
        const itemSnaps = this._all('SELECT * FROM snapshots WHERE item_id = ? ORDER BY created_at ASC', it.id);
        for (const s of itemSnaps) snapshots.push(s);
        const itemBases = this._all('SELECT * FROM watch_baselines WHERE item_id = ?', it.id);
        for (const bl of itemBases) baselines.push(bl);
      }
      this._run(
        'INSERT OR REPLACE INTO profile_archives (profile_id, snapshot_json, updated_at) VALUES (?, ?, ?)',
        owner,
        JSON.stringify({ version: 2, folders, items, watches, snapshots, baselines }),
        Date.now()
      );
      for (const it of items) {
        this._run('DELETE FROM items WHERE id = ?', it.id);
      }
      for (const f of folders) {
        this._run('DELETE FROM folders WHERE id = ?', f.id);
      }
      this.setSetting('bookmark_quarantine_json', '');
      return {
        archivedItems: items.length,
        archivedFolders: folders.length,
        archivedSnapshots: snapshots.length,
        archivedBaselines: baselines.length,
      };
    });
  }

  restoreProfileMirror(profileId) {
    const owner = String(profileId || '').trim();
    if (!owner) return { restoredItems: 0, restoredFolders: 0, restoredSnapshots: 0, restoredBaselines: 0 };
    const row = this._one('SELECT snapshot_json FROM profile_archives WHERE profile_id = ?', owner);
    if (!row) return { restoredItems: 0, restoredFolders: 0, restoredSnapshots: 0, restoredBaselines: 0 };
    let data;
    try {
      data = JSON.parse(row.snapshot_json);
    } catch (err) {
      throw new Error(`Corrupt profile archive for "${owner}": ${err?.message || err}`);
    }
    return this._tx(() => {
      const expectedFolders = Array.isArray(data.folders) ? data.folders : [];
      const expectedItems = Array.isArray(data.items) ? data.items : [];
      const expectedWatches = Array.isArray(data.watches) ? data.watches : [];
      const expectedSnapshots = Array.isArray(data.snapshots) ? data.snapshots : [];
      const expectedBaselines = Array.isArray(data.baselines) ? data.baselines : [];

      // Restore folders in topological parent-first order to preserve FK integrity
      const folderById = new Map(expectedFolders.map((f) => [f.id, f]));
      const insertedFolderIds = new Set();
      const insertFolderRecursive = (f) => {
        if (!f || insertedFolderIds.has(f.id)) return;
        if (f.parent_id && folderById.has(f.parent_id) && !insertedFolderIds.has(f.parent_id)) {
          insertFolderRecursive(folderById.get(f.parent_id));
        }
        this._run(
          `INSERT INTO folders (id, space, chrome_bookmark_id, owner_profile_id, parent_id, name, sort_order, created_at, updated_at)
           VALUES (?, 'bookmark', ?, ?, ?, ?, ?, ?, ?)`,
          f.id,
          f.chrome_bookmark_id || null,
          owner,
          f.parent_id || null,
          f.name,
          f.sort_order || 0,
          f.created_at || Date.now(),
          f.updated_at || Date.now()
        );
        insertedFolderIds.add(f.id);
      };
      for (const f of expectedFolders) insertFolderRecursive(f);

      for (const it of expectedItems) {
        this._run(
          `INSERT INTO items (
             id, space, chrome_bookmark_id, owner_profile_id, url, canonical_url, title, domain,
             fav_icon_url, folder_id, note, highlight_text, summary, snooze_until, snooze_auto_open,
             watch_status, last_health_check, health_status, health_http_status, health_detail,
             sort_order, url_revision, created_at, updated_at
           ) VALUES (?, 'bookmark', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          it.id,
          it.chrome_bookmark_id || null,
          owner,
          it.url,
          it.canonical_url,
          it.title,
          it.domain || '',
          it.fav_icon_url || '',
          it.folder_id || null,
          it.note || '',
          it.highlight_text || '',
          it.summary || '',
          it.snooze_until ?? null,
          it.snooze_auto_open ?? 0,
          it.watch_status || 'idle',
          it.last_health_check ?? null,
          it.health_status || 'unknown',
          it.health_http_status ?? null,
          it.health_detail || '',
          it.sort_order || 0,
          it.url_revision || 1,
          it.created_at || Date.now(),
          it.updated_at || Date.now()
        );
        if (Array.isArray(it.tags) && it.tags.length > 0) {
          for (const t of it.tags) {
            const tag = this.ensureTag(t.name || t);
            this._run('INSERT OR IGNORE INTO item_tags (item_id, tag_id) VALUES (?, ?)', it.id, tag.id);
          }
        }
      }

      for (const wc of expectedWatches) {
        this._run(
          `INSERT INTO watch_configs (
             item_id, enabled, interval_min, fetch_mode, feed_url, feed_manual, css_selector,
             condition_type, condition_value, sound_enabled, sound_name,
             toast_enabled, auto_open_chrome, cooldown_min,
             last_checked_at, last_changed_at, last_auto_opened_at,
             http_status, health_detail, last_diff_old, last_diff_new
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          wc.item_id,
          wc.enabled ?? 1,
          wc.interval_min ?? 60,
          wc.fetch_mode || 'auto',
          wc.feed_url || '',
          wc.feed_manual ?? 0,
          wc.css_selector || '',
          wc.condition_type || 'any',
          wc.condition_value || '',
          wc.sound_enabled ?? 0,
          wc.sound_name || 'chime',
          wc.toast_enabled ?? 1,
          wc.auto_open_chrome ?? 0,
          wc.cooldown_min ?? 60,
          wc.last_checked_at ?? null,
          wc.last_changed_at ?? null,
          wc.last_auto_opened_at ?? null,
          wc.http_status ?? null,
          wc.health_detail || '',
          wc.last_diff_old || '',
          wc.last_diff_new || ''
        );
      }

      for (const s of expectedSnapshots) {
        this._run(
          `INSERT INTO snapshots (id, item_id, url, url_revision, content_hash, extracted_text, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          s.id,
          s.item_id,
          s.url || '',
          s.url_revision || 1,
          s.content_hash,
          s.extracted_text,
          s.created_at || Date.now()
        );
      }

      for (const bl of expectedBaselines) {
        this._run(
          `INSERT OR REPLACE INTO watch_baselines (item_id, config_key, content_hash, extracted_text, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
          bl.item_id,
          bl.config_key,
          bl.content_hash,
          bl.extracted_text,
          bl.updated_at || Date.now()
        );
      }

      // Verify exact counts before removing the archive entry!
      const verifyItems = Number(this._one("SELECT COUNT(*) AS c FROM items WHERE space = 'bookmark' AND owner_profile_id = ?", owner)?.c || 0);
      if (verifyItems < expectedItems.length) {
        throw new Error(`Profile restore verification failed (${verifyItems}/${expectedItems.length} items)`);
      }
      this._run('DELETE FROM profile_archives WHERE profile_id = ?', owner);
      return {
        restoredItems: expectedItems.length,
        restoredFolders: expectedFolders.length,
        restoredSnapshots: expectedSnapshots.length,
        restoredBaselines: expectedBaselines.length,
      };
    });
  }

  // H02 (Review v3): Atomic profile switch — archive old, activate new, restore target in ONE transaction!
  switchPairedProfileAtomic(prevProfile, nextProfile, { onBeforeActivate = null } = {}) {
    const prev = String(prevProfile || '').trim();
    const next = String(nextProfile || '').trim();
    if (!next) throw new Error('Target profile ID is required');
    return this._tx(() => {
      if (prev && prev !== next) {
        this.archiveProfileMirror(prev);
      }
      if (typeof onBeforeActivate === 'function') {
        onBeforeActivate();
      }
      this.setSetting('paired_profile_id', next);
      const restored = this.restoreProfileMirror(next);
      return { pairedProfileId: next, restored };
    });
  }

  countMirroredBookmarksForProfile(profileId) {
    const owner = String(profileId || '').trim();
    if (!owner) return 0;
    const row = this._one(
      "SELECT COUNT(*) AS c FROM items WHERE space = 'bookmark' AND owner_profile_id = ? AND chrome_bookmark_id IS NOT NULL",
      owner
    );
    return Number(row?.c || 0);
  }

  // Desktop-side extension reinstall / Web Store migration check:
  // Verifies whether an incoming Chrome bookmark tree belongs to the exact same Chrome profile
  // whose extension storage regenerated a new random `cb_profile_id` (requires high exact Chrome ID + canonical URL overlap).
  verifySameChromeProfileByBookmarks(pairedProfileId, incomingTreeNodes) {
    const owner = String(pairedProfileId || '').trim();
    if (!owner) return { match: false, reason: 'missing-owner' };
    const validated = validateAndIndexChromeBookmarkTree(incomingTreeNodes);
    if (!validated.ok) {
      return { match: false, reason: validated.reason || 'invalid-tree' };
    }

    const mirroredRows = this._all(
      "SELECT chrome_bookmark_id, url, canonical_url FROM items WHERE space = 'bookmark' AND owner_profile_id = ? AND chrome_bookmark_id IS NOT NULL",
      owner
    );
    const existingCount = mirroredRows.length;
    if (existingCount === 0) {
      return { match: false, reason: 'no-mirrored-bookmarks', existingCount: 0, incomingCount: 0, exactMatches: 0 };
    }

    const liveCanonicalById = new Map();
    const walk = (nodes) => {
      for (const n of nodes || []) {
        if (!n || typeof n !== 'object') continue;
        if (n.id != null && typeof n.url === 'string' && n.url.trim()) {
          const rawUrl = n.url.trim();
          liveCanonicalById.set(String(n.id), canonicalizeUrl(rawUrl) || rawUrl);
        }
        if (Array.isArray(n.children)) walk(n.children);
      }
    };
    walk(incomingTreeNodes);

    const incomingCount = liveCanonicalById.size;
    if (incomingCount === 0) {
      return { match: false, reason: 'incoming-empty', existingCount, incomingCount: 0, exactMatches: 0 };
    }

    let exactMatches = 0;
    for (const row of mirroredRows) {
      const id = String(row.chrome_bookmark_id || '');
      if (!id || !liveCanonicalById.has(id)) continue;
      const expectedCanon = row.canonical_url || canonicalizeUrl(row.url) || String(row.url || '').trim();
      if (liveCanonicalById.get(id) === expectedCanon) {
        exactMatches++;
      }
    }

    const existingRatio = exactMatches / existingCount;
    const incomingRatio = exactMatches / incomingCount;
    const isSame =
      existingCount < 3
        ? incomingCount === existingCount && exactMatches === existingCount
        : exactMatches >= 3 && existingRatio >= 0.8 && incomingRatio >= 0.5;

    return {
      match: isSame,
      reason: isSame ? 'verified-same-bookmark-tree' : 'bookmark-tree-mismatch',
      existingCount,
      incomingCount,
      exactMatches,
      existingRatio,
      incomingRatio,
    };
  }

  // Atomically updates `paired_profile_id` and rebinds `owner_profile_id` across bookmark items, folders,
  // and queued sync operations when a reinstalled extension in the verified same Chrome profile connects.
  rebindPairedProfileIdAtomic(prevProfileId, nextProfileId, { matchStats = null } = {}) {
    const prev = String(prevProfileId || '').trim();
    const next = String(nextProfileId || '').trim();
    if (!prev || !next) throw new Error('Both previous and next profile IDs are required');
    if (prev === next) return { rebound: false, pairedProfileId: next };
    const now = Date.now();
    return this._tx(() => {
      this.setSetting('paired_profile_id', next);
      this._run("UPDATE items SET owner_profile_id = ? WHERE space = 'bookmark' AND owner_profile_id = ?", next, prev);
      this._run("UPDATE folders SET owner_profile_id = ? WHERE space = 'bookmark' AND owner_profile_id = ?", next, prev);
      this._run('UPDATE sync_queue SET owner_profile_id = ?, updated_at = ? WHERE owner_profile_id = ?', next, now, prev);
      this.setSetting('bookmark_quarantine_json', '');
      const detail = matchStats
        ? `Rebound reinstalled extension profile ${prev} -> ${next} (${matchStats.exactMatches}/${matchStats.existingCount} exact ID+URL matches)`
        : `Rebound reinstalled extension profile ${prev} -> ${next}`;
      this._run(
        `INSERT INTO sync_resolution_log (id, sync_op_id, owner_profile_id, op, payload_json, prior_status, action, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'rebound_same_profile', ?, ?)`,
        newId('sres'),
        0,
        next,
        'profile.rebind',
        JSON.stringify({ previousProfileId: prev, nextProfileId: next, ...(matchStats || {}) }),
        'paired',
        detail.slice(0, 300),
        now
      );
      return { rebound: true, previousProfileId: prev, pairedProfileId: next };
    });
  }

  // ── Chrome Bookmark Tree Authoritative Reconciliation (C01 + H01 + H02) ────

  syncChromeBookmarkTree(
    treeNodes,
    { allowLargeRemoval = false, approvalToken = null, ownerProfileId = null } = {}
  ) {
    const validated = validateAndIndexChromeBookmarkTree(treeNodes);
    if (!validated.ok) {
      return {
        ok: false,
        rejected: true,
        reason: validated.reason,
        folders: 0,
        bookmarks: 0,
      };
    }
    const { incomingFolderIds, incomingItemIds, rootIds, defaultRootId } = validated;

    const activeOwner =
      ownerProfileId !== null && ownerProfileId !== undefined
        ? String(ownerProfileId)
        : String(this.getSetting('paired_profile_id', '') || '');

    const now = Date.now();
    return this._tx(() => {
      // H01 (Review v4): Isolate any lingering legacy ownerless mirrored rows before importing activeOwner's tree!
      if (activeOwner) {
        this.archiveLegacyUnownedMirroredBookmarks();
      }

      // H11 (Review v5): Persist discovered Chrome root folder IDs & default bookmarks-bar root ID (only when changed — M06!)
      const sortedRootsJson = JSON.stringify([...rootIds].sort());
      if (this.getSetting('bookmark_root_ids_json', '') !== sortedRootsJson) {
        this.setSetting('bookmark_root_ids_json', sortedRootsJson);
      }
      if (this.getSetting('bookmark_default_root_id', '') !== defaultRootId) {
        this.setSetting('bookmark_default_root_id', defaultRootId);
      }
      const protectedRoots = new Set([...this.getProtectedChromeRootIds(), ...rootIds]);

      // C01 + H01: Scope matching & pruning strictly to activeOwner's mirrored rows (NEVER owner_profile_id = ''!)
      const existingItems = this._all("SELECT * FROM items WHERE space = 'bookmark'");
      const ownedItems = existingItems.filter((it) => (!activeOwner ? true : it.owner_profile_id === activeOwner));
      const itemByChromeId = new Map();
      const mirroredItems = [];
      for (const it of ownedItems) {
        if (it.chrome_bookmark_id) {
          itemByChromeId.set(it.chrome_bookmark_id, it);
          mirroredItems.push(it);
        }
      }

      const existingFolders = this._all("SELECT * FROM folders WHERE space = 'bookmark'");
      const ownedFolders = existingFolders.filter((f) => (!activeOwner ? true : f.owner_profile_id === activeOwner));
      const folderByChromeId = new Map();
      const mirroredUserFolders = [];
      for (const f of ownedFolders) {
        if (f.chrome_bookmark_id) {
          folderByChromeId.set(f.chrome_bookmark_id, f);
          if (!protectedRoots.has(String(f.chrome_bookmark_id))) {
            mirroredUserFolders.push(f);
          }
        }
      }

      // H01: Typed deletion sets (items and folders checked separately — never mixed!)
      const missingItems = mirroredItems.filter((it) => !incomingItemIds.has(it.chrome_bookmark_id));
      const missingFolders = mirroredUserFolders.filter((f) => !incomingFolderIds.has(f.chrome_bookmark_id));

      const deletionHash = stableDigest({
        owner: activeOwner,
        items: missingItems.map((i) => i.chrome_bookmark_id).sort(),
        folders: missingFolders.map((f) => f.chrome_bookmark_id).sort(),
      });

      const wipesAllItems = mirroredItems.length > 0 && incomingItemIds.size === 0;
      const bulkItemLoss =
        mirroredItems.length >= 2 && missingItems.length / mirroredItems.length >= 0.5 && missingItems.length >= 2;
      const bulkFolderLoss =
        mirroredUserFolders.length >= 2 && missingFolders.length / mirroredUserFolders.length >= 0.5;

      const needsApproval = wipesAllItems || bulkItemLoss || bulkFolderLoss;
      const approved =
        (approvalToken && approvalToken === deletionHash) ||
        (allowLargeRemoval === true && !approvalToken);

      if (needsApproval && !approved) {
        const quarantine = {
          at: now,
          ownerProfileId: activeOwner,
          deletionHash,
          existingCount: mirroredItems.length,
          wouldDeleteCount: missingItems.length,
          existingFolderCount: mirroredUserFolders.length,
          wouldDeleteFolderCount: missingFolders.length,
          incomingCount: incomingItemIds.size,
        };
        this.setSetting('bookmark_quarantine_json', JSON.stringify(quarantine));
        return {
          ok: false,
          quarantined: true,
          reason: `Quarantined bulk bookmark removal (${missingItems.length}/${mirroredItems.length} items, ${missingFolders.length}/${mirroredUserFolders.length} folders missing)`,
          ...quarantine,
          folders: 0,
          bookmarks: 0,
        };
      }

      // H01: Save a reversible backup of local annotations before executing an approved bulk prune!
      if (needsApproval && approved && missingItems.length > 0) {
        const annotated = this._attachTags(missingItems).filter(
          (i) => i.note || i.highlight_text || i.summary || (i.tags && i.tags.length > 0)
        );
        if (annotated.length > 0) {
          this._run(
            'INSERT INTO bookmark_prune_backups (id, owner_profile_id, deletion_hash, backup_json, created_at) VALUES (?, ?, ?, ?, ?)',
            newId('bkp'),
            activeOwner,
            deletionHash,
            JSON.stringify(annotated),
            now
          );
        }
      }

      // H02: Collect unresolved uncertain creates so we never import them as duplicate rows before reconciliation!
      const uncertainCreates = this._all(
        "SELECT * FROM sync_queue WHERE op = 'bookmarks.create' AND status = 'uncertain'"
      ).map((r) => ({ ...r, payload: JSON.parse(r.payload_json || '{}') }));
      const matchesUnresolvedUncertain = (isFolder, parentChromeId, title, url) => {
        for (const u of uncertainCreates) {
          const uIsFolder = u.entity_type === 'folder' || !u.payload?.url;
          if (uIsFolder !== isFolder) continue;
          if (String(u.payload?.title || '').trim() !== String(title || '').trim()) continue;
          if (!isFolder && String(u.payload?.url || '').trim() !== String(url || '').trim()) continue;
          let expParent = String(u.payload?.parentId || defaultRootId);
          if (u.local_parent_id) {
            const pf = this.getFolder(u.local_parent_id);
            if (pf?.chrome_bookmark_id) expParent = pf.chrome_bookmark_id;
          }
          if (expParent === String(parentChromeId)) return true;
        }
        return false;
      };

      const seenFolderChromeIds = new Set();
      const seenItemChromeIds = new Set();

      const walk = (node, parentFolderId, parentChromeId) => {
        if (!node) return;
        const chromeId = String(node.id);
        const isRoot = chromeId === '0';
        const isFolder = !node.url;

        if (isFolder) {
          let localFolderId = parentFolderId;
          if (!isRoot) {
            if (!folderByChromeId.has(chromeId) && matchesUnresolvedUncertain(true, parentChromeId, node.title, '')) {
              return;
            }
            seenFolderChromeIds.add(chromeId);
            const existing = folderByChromeId.get(chromeId);
            const folderName =
              node.title ||
              (node.folderType === 'bookmarks-bar' || chromeId === '1'
                ? 'Bookmarks Bar'
                : node.folderType === 'other' || chromeId === '2'
                  ? 'Other Bookmarks'
                  : 'Untitled Folder');
            const sortOrder = typeof node.index === 'number' ? node.index : 0;
            if (existing) {
              localFolderId = existing.id;
              const nextOwner = activeOwner || existing.owner_profile_id || '';
              // M06 (Review v5): Skip SQLite write when folder metadata is unchanged!
              if (
                existing.name !== folderName ||
                existing.parent_id !== parentFolderId ||
                existing.sort_order !== sortOrder ||
                existing.owner_profile_id !== nextOwner
              ) {
                this._run(
                  'UPDATE folders SET name = ?, parent_id = ?, owner_profile_id = ?, sort_order = ?, updated_at = ? WHERE id = ?',
                  folderName,
                  parentFolderId,
                  nextOwner,
                  sortOrder,
                  now,
                  existing.id
                );
              }
            } else {
              localFolderId = newId('bfld');
              this._run(
                `INSERT INTO folders (id, space, chrome_bookmark_id, owner_profile_id, parent_id, name, sort_order, created_at, updated_at)
                 VALUES (?, 'bookmark', ?, ?, ?, ?, ?, ?, ?)`,
                localFolderId,
                chromeId,
                activeOwner,
                parentFolderId,
                folderName,
                sortOrder,
                node.dateAdded || now,
                now
              );
            }
          }
          for (const child of node.children || []) {
            walk(child, localFolderId, chromeId);
          }
        } else {
          if (!itemByChromeId.has(chromeId) && matchesUnresolvedUncertain(false, parentChromeId, node.title, node.url)) {
            return;
          }
          seenItemChromeIds.add(chromeId);
          const canonical = canonicalizeUrl(node.url);
          const domain = extractDomain(node.url);
          const title = (node.title || domain || node.url).trim();
          const sortOrder = typeof node.index === 'number' ? node.index : 0;
          const matched = itemByChromeId.get(chromeId) || null;

          if (matched) {
            const urlChanged = matched.url !== node.url;
            const nextUrlRev = urlChanged ? Number(matched.url_revision || 1) + 1 : Number(matched.url_revision || 1);
            const nextOwner = activeOwner || matched.owner_profile_id || '';
            // M06 (Review v5): Skip SQLite write when bookmark metadata is unchanged!
            if (
              urlChanged ||
              matched.title !== title ||
              matched.folder_id !== parentFolderId ||
              matched.sort_order !== sortOrder ||
              matched.owner_profile_id !== nextOwner
            ) {
              this._run(
                `UPDATE items
                 SET url = ?, canonical_url = ?, domain = ?, title = ?, folder_id = ?,
                     owner_profile_id = ?, sort_order = ?, url_revision = ?,
                     summary = CASE WHEN ? = 1 THEN '' ELSE summary END,
                     updated_at = ?
                 WHERE id = ?`,
                node.url,
                canonical,
                domain,
                title,
                parentFolderId,
                nextOwner,
                sortOrder,
                nextUrlRev,
                urlChanged ? 1 : 0,
                now,
                matched.id
              );
            }
            if (urlChanged) {
              this._run('DELETE FROM watch_baselines WHERE item_id = ?', matched.id);
              this._run('DELETE FROM embeddings WHERE item_id = ?', matched.id);
              this._run("UPDATE watch_configs SET feed_url = '' WHERE item_id = ? AND COALESCE(feed_manual, 0) = 0", matched.id);
            }
          } else {
            const id = newId('bmk');
            this._run(
              `INSERT INTO items (
                 id, space, chrome_bookmark_id, owner_profile_id, url, canonical_url, title, domain,
                 fav_icon_url, folder_id, note, highlight_text, summary, snooze_until,
                 watch_status, sort_order, url_revision, created_at, updated_at
               ) VALUES (?, 'bookmark', ?, ?, ?, ?, ?, ?, '', ?, '', '', '', NULL, 'idle', ?, 1, ?, ?)`,
              id,
              chromeId,
              activeOwner,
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
        walk(root, null, null);
      }

      for (const it of missingItems) {
        this._run('DELETE FROM items WHERE id = ?', it.id);
      }
      for (const f of missingFolders) {
        this._run('DELETE FROM folders WHERE id = ?', f.id);
      }

      this.setSetting('bookmark_quarantine_json', '');
      return {
        ok: true,
        folders: seenFolderChromeIds.size,
        bookmarks: seenItemChromeIds.size,
        deletionHash,
      };
    });
  }

  // ── Atomic Offline Chrome Bookmark Sync Queue (C01 + H02 + H03 + M07) ──────

  enqueueSyncOp(
    op,
    payload,
    { entityType = '', localId = '', localParentId = '', status = 'pending', ownerProfileId = null } = {}
  ) {
    const now = Date.now();
    const owner =
      ownerProfileId !== null && ownerProfileId !== undefined
        ? String(ownerProfileId)
        : String(this.getSetting('paired_profile_id', '') || '');
    this._run(
      `INSERT INTO sync_queue (
         op, payload_json, entity_type, local_id, local_parent_id,
         owner_profile_id, status, revision, in_flight, deleted_locally,
         attempts, last_error, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, 0, 0, '', ?, ?)`,
      op,
      JSON.stringify(payload || {}),
      String(entityType || ''),
      String(localId || ''),
      String(localParentId || ''),
      owner,
      String(status || 'pending'),
      now,
      now
    );
  }

  createBookmarkFolderAtomic({ name, parentId = null, chromeBookmarkId = null, enqueue = false, ownerProfileId = null }) {
    return this._tx(() => {
      const owner =
        ownerProfileId !== null && ownerProfileId !== undefined
          ? String(ownerProfileId)
          : String(this.getSetting('paired_profile_id', '') || '');
      const folder = this.createFolder({ space: 'bookmark', name, parentId, chromeBookmarkId, ownerProfileId: owner });
      if (enqueue && !chromeBookmarkId) {
        this.enqueueSyncOp(
          'bookmarks.create',
          { title: folder.name },
          { entityType: 'folder', localId: folder.id, localParentId: parentId || '', ownerProfileId: owner }
        );
      }
      return folder;
    });
  }

  createBookmarkItemAtomic({ url, title, folderId = null, note = '', chromeBookmarkId = null, enqueue = false, ownerProfileId = null }) {
    return this._tx(() => {
      const owner =
        ownerProfileId !== null && ownerProfileId !== undefined
          ? String(ownerProfileId)
          : String(this.getSetting('paired_profile_id', '') || '');
      const item = this.createBookmarkItem({ url, title, folderId, chromeBookmarkId, note, ownerProfileId: owner });
      if (enqueue && !chromeBookmarkId) {
        this.enqueueSyncOp(
          'bookmarks.create',
          { title: item.title, url: item.url },
          { entityType: 'item', localId: item.id, localParentId: folderId || '', ownerProfileId: owner }
        );
      }
      return item;
    });
  }

  promoteInboxToBookmarkAtomic({ itemId, folderId = null, chromeBookmarkId = null, enqueue = false, ownerProfileId = null }) {
    return this._tx(() => {
      const owner =
        ownerProfileId !== null && ownerProfileId !== undefined
          ? String(ownerProfileId)
          : String(this.getSetting('paired_profile_id', '') || '');
      const promoted = this.promoteInboxToBookmark(itemId, { folderId, chromeBookmarkId, ownerProfileId: owner });
      if (enqueue && !chromeBookmarkId) {
        this.enqueueSyncOp(
          'bookmarks.create',
          { title: promoted.title, url: promoted.url },
          { entityType: 'item', localId: promoted.id, localParentId: folderId || '', ownerProfileId: owner }
        );
      }
      return promoted;
    });
  }

  updateBookmarkAtomicWithSync(id, patch = {}) {
    return this._tx(() => {
      const existing = this.getItem(id);
      if (!existing) throw new Error('Item not found');
      const updated = this.updateItem(id, patch);
      if (updated.space !== 'bookmark') return updated;
      const owner = existing.owner_profile_id || this.getSetting('paired_profile_id', '') || '';

      if (!updated.chrome_bookmark_id) {
        this.coalescePendingCreate({
          entityType: 'item',
          localId: updated.id,
          title: updated.title,
          url: updated.url,
          localParentId: updated.folder_id || '',
        });
      } else {
        if (existing.title !== updated.title || existing.url !== updated.url) {
          this.enqueueSyncOp(
            'bookmarks.update',
            { id: updated.chrome_bookmark_id, title: updated.title, url: updated.url },
            { entityType: 'item', localId: updated.id, ownerProfileId: owner }
          );
        }
        if (existing.folder_id !== updated.folder_id) {
          this.enqueueSyncOp(
            'bookmarks.move',
            { id: updated.chrome_bookmark_id },
            { entityType: 'item', localId: updated.id, localParentId: updated.folder_id || '', ownerProfileId: owner }
          );
        }
      }
      return updated;
    });
  }

  renameBookmarkFolderAtomicWithSync(id, name) {
    return this._tx(() => {
      const existing = this.getFolder(id);
      if (!existing) throw new Error('Folder not found');
      const updated = this.renameFolder(id, name);
      if (existing.space !== 'bookmark') return updated;
      const owner = existing.owner_profile_id || this.getSetting('paired_profile_id', '') || '';
      if (!existing.chrome_bookmark_id) {
        this.coalescePendingCreate({ entityType: 'folder', localId: id, title: updated.name });
      } else {
        this.enqueueSyncOp(
          'bookmarks.update',
          { id: existing.chrome_bookmark_id, title: updated.name },
          { entityType: 'folder', localId: id, ownerProfileId: owner }
        );
      }
      return updated;
    });
  }

  moveBookmarkFolderAtomicWithSync(id, parentId = null) {
    return this._tx(() => {
      const existing = this.getFolder(id);
      if (!existing) throw new Error('Folder not found');
      const updated = this.moveFolder(id, parentId);
      if (existing.space !== 'bookmark') return updated;
      const owner = existing.owner_profile_id || this.getSetting('paired_profile_id', '') || '';
      if (!existing.chrome_bookmark_id) {
        this.coalescePendingCreate({ entityType: 'folder', localId: id, localParentId: parentId || '' });
      } else {
        this.enqueueSyncOp(
          'bookmarks.move',
          { id: existing.chrome_bookmark_id },
          { entityType: 'folder', localId: id, localParentId: parentId || '', ownerProfileId: owner }
        );
      }
      return updated;
    });
  }

  moveBookmarkItemAtomicWithSync(id, { folderId = null, beforeItemId = null, afterItemId = null } = {}) {
    return this._tx(() => {
      const existing = this.getItem(id);
      if (!existing) throw new Error('Bookmark not found');
      const beforeItem = beforeItemId ? this.getItem(beforeItemId) : null;
      const afterItem = afterItemId ? this.getItem(afterItemId) : null;
      const targetFolderId = folderId || beforeItem?.folder_id || afterItem?.folder_id || null;
      const updated = this.moveBookmarkItem(id, { folderId: targetFolderId, beforeItemId, afterItemId });
      if (updated.space !== 'bookmark') return updated;
      const owner = existing.owner_profile_id || this.getSetting('paired_profile_id', '') || '';
      if (!updated.chrome_bookmark_id) {
        this.coalescePendingCreate({ entityType: 'item', localId: id, localParentId: targetFolderId || '' });
      } else {
        this.enqueueSyncOp(
          'bookmarks.move',
          {
            id: updated.chrome_bookmark_id,
            beforeChromeId: beforeItem?.chrome_bookmark_id || null,
            afterChromeId: afterItem?.chrome_bookmark_id || null,
          },
          { entityType: 'item', localId: id, localParentId: targetFolderId || '', ownerProfileId: owner }
        );
      }
      return updated;
    });
  }

  deleteItemAtomicWithSync(id) {
    return this._tx(() => {
      const existing = this.getItem(id);
      if (!existing) return { deleted: false };
      const owner = existing.owner_profile_id || this.getSetting('paired_profile_id', '') || '';
      this.deleteItem(id);
      if (existing.space === 'bookmark' && existing.chrome_bookmark_id) {
        this.enqueueSyncOp(
          'bookmarks.remove',
          { id: existing.chrome_bookmark_id },
          { entityType: 'item', localId: id, ownerProfileId: owner }
        );
      }
      return { deleted: true, existing };
    });
  }

  deleteFolderAtomicWithSync(id) {
    return this._tx(() => {
      const existing = this.getFolder(id);
      if (!existing) return { deleted: false };
      const owner = existing.owner_profile_id || this.getSetting('paired_profile_id', '') || '';
      const knownIds =
        existing.space === 'bookmark' && existing.chrome_bookmark_id
          ? this._all(
              `WITH RECURSIVE t(id) AS (
                 SELECT ?
                 UNION
                 SELECT f.id FROM folders f JOIN t ON f.parent_id = t.id
               )
               SELECT chrome_bookmark_id AS c FROM folders WHERE id IN t AND chrome_bookmark_id IS NOT NULL
               UNION
               SELECT chrome_bookmark_id FROM items WHERE folder_id IN t AND chrome_bookmark_id IS NOT NULL`,
              id
            ).map((r) => String(r.c))
          : [];
      this.deleteFolder(id);
      if (existing.space === 'bookmark' && existing.chrome_bookmark_id) {
        this.enqueueSyncOp(
          'bookmarks.removeTree',
          { id: existing.chrome_bookmark_id, knownIds },
          { entityType: 'folder', localId: id, ownerProfileId: owner }
        );
      }
      return { deleted: true, existing };
    });
  }

  markSyncOpInFlight(id, inFlight) {
    const now = Date.now();
    this._run('UPDATE sync_queue SET in_flight = ?, updated_at = ? WHERE id = ?', inFlight ? 1 : 0, now, id);
    const row = this._one('SELECT * FROM sync_queue WHERE id = ?', id);
    if (!row) return null;
    return {
      id: row.id,
      op: row.op,
      payload: JSON.parse(row.payload_json || '{}'),
      entityType: row.entity_type || '',
      localId: row.local_id || '',
      localParentId: row.local_parent_id || '',
      ownerProfileId: row.owner_profile_id || '',
      status: row.status || 'pending',
      revision: Number(row.revision || 1),
      inFlight: !!row.in_flight,
      deletedLocally: !!row.deleted_locally,
    };
  }

  bindChromeIdAndDeleteSyncOp({ syncOpId, entityType, localId, chromeBookmarkId, expectedRevision = null, confirmedCreation = false }) {
    const cid = String(chromeBookmarkId);
    const now = Date.now();
    return this._tx(() => {
      const opRow = syncOpId != null ? this._one('SELECT * FROM sync_queue WHERE id = ?', syncOpId) : null;
      const owner = opRow?.owner_profile_id || this.getSetting('paired_profile_id', '') || '';
      const entity = localId
        ? entityType === 'folder'
          ? this.getFolder(localId)
          : this.getItem(localId)
        : null;

      // C01 (Review v3): NEVER issue compensating deletion from a guessed/reconciled name/URL match!
      // Only a directly acknowledged Chrome create ID (confirmedCreation === true) may emit a compensating delete.
      if (!entity || opRow?.deleted_locally) {
        if (!confirmedCreation) {
          if (syncOpId != null) {
            this._run(
              `UPDATE sync_queue
               SET status = 'review',
                   in_flight = 0,
                   last_error = ?,
                   updated_at = ?
               WHERE id = ?`,
              `Local ${entityType || 'bookmark'} was deleted during an unconfirmed create; matched Chrome ID ${cid} requires manual review (auto-delete blocked)`,
              now,
              syncOpId
            );
          }
          return { bound: false, compensatedRemove: false, reviewRequired: true, chromeBookmarkId: cid };
        }
        if (syncOpId != null) this._run('DELETE FROM sync_queue WHERE id = ?', syncOpId);
        // C01 (Review v4): ALWAYS use Chrome's empty-folder-only bookmarks.remove for compensation — NEVER bookmarks.removeTree!
        this.enqueueSyncOp(
          'bookmarks.remove',
          { id: cid, compensating: true, checkEmptyFolder: entityType === 'folder' },
          { entityType, localId: localId || '', ownerProfileId: owner }
        );
        return { bound: false, compensatedRemove: true, chromeBookmarkId: cid };
      }

      if (entityType === 'folder') {
        this._run('UPDATE folders SET chrome_bookmark_id = ?, owner_profile_id = ?, updated_at = ? WHERE id = ?', cid, owner, now, localId);
      } else {
        this._run('UPDATE items SET chrome_bookmark_id = ?, owner_profile_id = ?, updated_at = ? WHERE id = ?', cid, owner, now, localId);
      }

      if (syncOpId != null) {
        this._run('DELETE FROM sync_queue WHERE id = ?', syncOpId);
      }

      if (opRow && expectedRevision != null && Number(opRow.revision || 1) !== Number(expectedRevision)) {
        const origPayload = JSON.parse(opRow.payload_json || '{}');
        if (entityType === 'folder') {
          if (entity.name !== origPayload.title) {
            this.enqueueSyncOp('bookmarks.update', { id: cid, title: entity.name }, { entityType: 'folder', localId, ownerProfileId: owner });
          }
          if (String(entity.parent_id || '') !== String(opRow.local_parent_id || '')) {
            this.enqueueSyncOp('bookmarks.move', { id: cid }, { entityType: 'folder', localId, localParentId: entity.parent_id || '', ownerProfileId: owner });
          }
        } else {
          if (entity.title !== origPayload.title || entity.url !== origPayload.url) {
            this.enqueueSyncOp('bookmarks.update', { id: cid, title: entity.title, url: entity.url }, { entityType: 'item', localId, ownerProfileId: owner });
          }
          if (String(entity.folder_id || '') !== String(opRow.local_parent_id || '')) {
            this.enqueueSyncOp('bookmarks.move', { id: cid }, { entityType: 'item', localId, localParentId: entity.folder_id || '', ownerProfileId: owner });
          }
        }
        return { bound: true, followUpEnqueued: true, chromeBookmarkId: cid };
      }

      return { bound: true, compensatedRemove: false, chromeBookmarkId: cid };
    });
  }

  // C02 (Review v4): Persist unresolved candidate matches separately on the review record without installing a writable Chrome ID!
  markUncertainCreateForReview(syncOpId, { candidates = [], reason = '' } = {}) {
    return this._tx(() => {
      const row = this._one('SELECT * FROM sync_queue WHERE id = ?', syncOpId);
      if (!row) return null;
      let payload = {};
      try {
        payload = JSON.parse(row.payload_json || '{}');
      } catch {
        payload = {};
      }
      payload.candidateMatches = Array.isArray(candidates) ? candidates : [];
      this._run(
        `UPDATE sync_queue
         SET status = 'review',
             in_flight = 0,
             payload_json = ?,
             last_error = ?,
             updated_at = ?
         WHERE id = ?`,
        JSON.stringify(payload),
        String(reason || 'Timed-out create requires explicit user association before binding a remote Chrome ID'),
        Date.now(),
        syncOpId
      );
      return this._one('SELECT * FROM sync_queue WHERE id = ?', syncOpId);
    });
  }

  // C02 (Review v4): Explicit user-authorized association of a reviewed uncertain create with a chosen Chrome ID.
  confirmUncertainCreateAssociation(syncOpId, chromeBookmarkId, { reason = 'Explicitly associated by user' } = {}) {
    const cid = String(chromeBookmarkId || '').trim();
    if (!cid) throw new Error('Chrome bookmark ID is required');
    return this._tx(() => {
      const row = this._one('SELECT * FROM sync_queue WHERE id = ?', syncOpId);
      if (!row) throw new Error('Sync operation not found');
      if (row.in_flight) throw new Error('Cannot associate while operation is in flight');
      if (row.op !== 'bookmarks.create' || !row.local_id) {
        throw new Error('Only local bookmark/folder create operations can be associated');
      }
      const entity =
        row.entity_type === 'folder'
          ? this.getFolder(row.local_id)
          : this.getItem(row.local_id);
      if (!entity) throw new Error('Local bookmark/folder no longer exists');

      // If a subsequent Chrome tree sync already mirrored chromeBookmarkId under a separate duplicate row,
      // absorb its children/links cleanly into the user's original local entity before binding the unique chrome_bookmark_id!
      const now = Date.now();
      if (row.entity_type === 'folder') {
        const dup = this._one(
          'SELECT id FROM folders WHERE chrome_bookmark_id = ? AND id != ?',
          cid,
          row.local_id
        );
        if (dup) {
          this._run('UPDATE folders SET parent_id = ?, updated_at = ? WHERE parent_id = ?', row.local_id, now, dup.id);
          this._run('UPDATE items SET folder_id = ?, updated_at = ? WHERE folder_id = ?', row.local_id, now, dup.id);
          this._run('DELETE FROM folders WHERE id = ?', dup.id);
        }
      } else {
        const dup = this._one(
          'SELECT id FROM items WHERE chrome_bookmark_id = ? AND id != ?',
          cid,
          row.local_id
        );
        if (dup) {
          this._run('DELETE FROM items WHERE id = ?', dup.id);
        }
      }

      const bindRes = this.bindChromeIdAndDeleteSyncOp({
        syncOpId: row.id,
        entityType: row.entity_type,
        localId: row.local_id,
        chromeBookmarkId: cid,
        expectedRevision: row.revision,
        confirmedCreation: false,
      });
      this._run(
        `INSERT INTO sync_resolution_log (id, sync_op_id, owner_profile_id, op, payload_json, prior_status, action, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'associated', ?, ?)`,
        newId('sres'),
        row.id,
        row.owner_profile_id || '',
        row.op,
        row.payload_json || '{}',
        row.status || '',
        `${reason} (Chrome ID ${cid})`,
        Date.now()
      );
      return { associated: true, ...bindRes };
    });
  }

  coalescePendingCreate({ entityType, localId, title, url, localParentId }) {
    if (!localId) return false;
    const row = this._one(
      "SELECT * FROM sync_queue WHERE op = 'bookmarks.create' AND entity_type = ? AND local_id = ? ORDER BY id ASC LIMIT 1",
      entityType,
      localId
    );
    if (!row) return false;
    // H03: If this create is already in flight, DO NOT overwrite its in-flight payload/parent;
    // bump revision so bindChromeIdAndDeleteSyncOp detects the concurrent edit and emits a follow-up update/move!
    if (row.in_flight) {
      this._run(
        'UPDATE sync_queue SET revision = revision + 1, updated_at = ? WHERE id = ?',
        Date.now(),
        row.id
      );
      return true;
    }
    const payload = JSON.parse(row.payload_json || '{}');
    if (title !== undefined) payload.title = title;
    if (url !== undefined) payload.url = url;
    const nextParent = localParentId !== undefined ? String(localParentId || '') : row.local_parent_id;
    this._run(
      'UPDATE sync_queue SET payload_json = ?, local_parent_id = ?, revision = revision + 1, updated_at = ? WHERE id = ?',
      JSON.stringify(payload),
      nextParent,
      Date.now(),
      row.id
    );
    return true;
  }

  listSyncOps({ includeFailed = false, ownerProfileId = null } = {}) {
    const clauses = [];
    const params = [];
    if (!includeFailed) {
      clauses.push("status IN ('pending', 'uncertain')");
    }
    if (ownerProfileId !== null && ownerProfileId !== undefined) {
      clauses.push('owner_profile_id = ?');
      params.push(String(ownerProfileId));
    }
    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return this._all(`SELECT * FROM sync_queue ${whereSql} ORDER BY id ASC`, ...params).map((r) => {
      const localId = r.local_id || '';
      const entityType = r.entity_type || '';
      let localEntityExists = false;
      if (localId && r.op === 'bookmarks.create') {
        const ent =
          entityType === 'folder'
            ? this._one('SELECT id, chrome_bookmark_id FROM folders WHERE id = ?', localId)
            : this._one('SELECT id, chrome_bookmark_id FROM items WHERE id = ?', localId);
        localEntityExists = Boolean(ent && !ent.chrome_bookmark_id);
      }
      return {
        id: r.id,
        op: r.op,
        payload: JSON.parse(r.payload_json),
        entityType,
        localId,
        localEntityExists,
        localParentId: r.local_parent_id || '',
        ownerProfileId: r.owner_profile_id || '',
        status: r.status || 'pending',
        revision: Number(r.revision || 1),
        inFlight: !!r.in_flight,
        deletedLocally: !!r.deleted_locally,
        attempts: Number(r.attempts || 0),
        lastError: r.last_error || '',
        createdAt: r.created_at,
        updatedAt: r.updated_at || r.created_at,
      };
    });
  }

  countSyncOps(ownerProfileId = null) {
    const filter = ownerProfileId !== null && ownerProfileId !== undefined ? ' AND owner_profile_id = ?' : '';
    const args = ownerProfileId !== null && ownerProfileId !== undefined ? [String(ownerProfileId)] : [];
    const pendingOnly = Number(this._one(`SELECT COUNT(*) AS c FROM sync_queue WHERE status = 'pending'${filter}`, ...args)?.c || 0);
    const uncertain = Number(this._one(`SELECT COUNT(*) AS c FROM sync_queue WHERE status = 'uncertain'${filter}`, ...args)?.c || 0);
    const failed = Number(this._one(`SELECT COUNT(*) AS c FROM sync_queue WHERE status = 'failed'${filter}`, ...args)?.c || 0);
    const review = Number(this._one(`SELECT COUNT(*) AS c FROM sync_queue WHERE status = 'review'${filter}`, ...args)?.c || 0);
    const unresolved = pendingOnly + uncertain + failed + review;
    return {
      pending: pendingOnly + uncertain,
      pendingOnly,
      uncertain,
      failed,
      review,
      unresolved,
      total: unresolved,
    };
  }

  dismissSyncOp(id, { reason = 'User dismissed in Settings' } = {}) {
    return this._tx(() => {
      const row = this._one('SELECT * FROM sync_queue WHERE id = ?', id);
      if (!row) throw new Error('Sync operation not found');
      if (row.in_flight) {
        throw new Error('Cannot dismiss a sync operation while it is actively in flight');
      }
      this._run(
        `INSERT INTO sync_resolution_log (id, sync_op_id, owner_profile_id, op, payload_json, prior_status, action, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'dismissed', ?, ?)`,
        newId('sres'),
        row.id,
        row.owner_profile_id || '',
        row.op,
        row.payload_json || '{}',
        row.status || '',
        String(reason || '').slice(0, 300),
        Date.now()
      );
      this._run('DELETE FROM sync_queue WHERE id = ?', id);
      return { dismissed: true, id: row.id, op: row.op, priorStatus: row.status };
    });
  }

  listSyncResolutions(limit = 30) {
    return this._all('SELECT * FROM sync_resolution_log ORDER BY created_at DESC LIMIT ?', limit);
  }

  markSyncOpStatus(id, { status = 'pending', lastError = '', incrementAttempt = true } = {}) {
    this._run(
      `UPDATE sync_queue
       SET status = ?,
           in_flight = 0,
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

  // H03 (Review v5): Explicit user-authorized re-send of a reviewed create that had no candidate matches in Chrome.
  requeueReviewedCreate(id, { reason = 'User clicked Create in Chrome in Settings' } = {}) {
    return this._tx(() => {
      const row = this._one('SELECT * FROM sync_queue WHERE id = ?', id);
      if (!row) throw new Error('Sync operation not found');
      if (row.in_flight) throw new Error('Cannot re-send while operation is actively in flight');
      if (row.status !== 'review' || row.op !== 'bookmarks.create') {
        throw new Error('Only reviewed bookmark/folder create operations can be re-sent');
      }
      if (!row.local_id || row.deleted_locally) {
        throw new Error('Local bookmark/folder was deleted and cannot be created');
      }
      let payload = {};
      try {
        payload = JSON.parse(row.payload_json || '{}');
      } catch {
        payload = {};
      }
      if (Array.isArray(payload.candidateMatches) && payload.candidateMatches.length > 0) {
        throw new Error('This create has candidate Chrome matches — link one or dismiss first');
      }
      const entity =
        row.entity_type === 'folder'
          ? this.getFolder(row.local_id)
          : this.getItem(row.local_id);
      if (!entity) throw new Error('Local bookmark/folder no longer exists');
      if (entity.chrome_bookmark_id) {
        throw new Error('Local bookmark/folder is already linked to Chrome');
      }
      delete payload.candidateMatches;
      if (row.entity_type === 'folder') {
        payload.title = entity.name;
      } else {
        payload.title = entity.title;
        payload.url = entity.url;
      }
      const nextLocalParent =
        row.entity_type === 'folder'
          ? String(entity.parent_id || '')
          : String(entity.folder_id || '');
      const now = Date.now();
      this._run(
        `INSERT INTO sync_resolution_log (id, sync_op_id, owner_profile_id, op, payload_json, prior_status, action, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'requeued_create', ?, ?)`,
        newId('sres'),
        row.id,
        row.owner_profile_id || '',
        row.op,
        row.payload_json || '{}',
        row.status || '',
        String(reason || '').slice(0, 300),
        now
      );
      this._run(
        `UPDATE sync_queue
         SET status = 'pending',
             last_error = '',
             payload_json = ?,
             local_parent_id = ?,
             updated_at = ?
         WHERE id = ?`,
        JSON.stringify(payload),
        nextLocalParent,
        now,
        row.id
      );
      return { requeued: true, id: row.id, localId: row.local_id };
    });
  }

  // H02: Retry ONLY 'failed' ops — NEVER reset 'uncertain' back to 'pending' (must reconcile first!)
  retryFailedSyncOps() {
    this._run("UPDATE sync_queue SET status = 'pending', last_error = '', updated_at = ? WHERE status = 'failed'", Date.now());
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
    const storableForDigest = (tabs || []).filter((t) => t && isStorableUrl(t.url));
    const payloadHash = stableDigest({
      name: String(name || 'Saved Session'),
      isAutoRecovery: !!isAutoRecovery,
      tabs: storableForDigest.map((t) => ({
        tabId: t?.tabId ?? t?.id ?? null,
        url: String(t?.url || '').trim(),
        pinned: !!t?.pinned,
        windowKey: String(t?.windowKey || 'w0'),
        groupKey: String(t?.groupKey || ''),
      })),
    });
    return this._tx(() => {
      if (opId) {
        const prior = this.getOperationReceipt(receiptId, 'session', payloadHash);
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

      // P6: Delegate row insertion, signature computation, and auto-recovery cap to createSession
      const session = this.createSession({
        name: String(name || 'Saved Session').trim(),
        tabs: accepted,
        isAutoRecovery: !!isAutoRecovery,
      });
      if (!session) {
        return {
          opId: receiptId,
          committed: false,
          session: null,
          acceptedTabIds: [],
          rejectedTabIds,
        };
      }
      const result = {
        opId: receiptId,
        committed: true,
        sessionId: session.id,
        count: accepted.length,
        acceptedTabIds,
        rejectedTabIds,
      };
      this._saveOperationReceipt(receiptId, 'session', result, payloadHash);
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

  renameSession(id, name) {
    const clean = String(name || '').trim();
    if (!clean) throw new Error('Session name is required');
    this._run('UPDATE sessions SET name = ?, is_auto_recovery = 0 WHERE id = ?', clean, id);
    this._checkpointAfterWrite();
    return this.getSession(id);
  }

  deleteSession(id) {
    this._run('DELETE FROM sessions WHERE id = ?', id);
    this._checkpointAfterWrite();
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
    const feedManual = prev ? Number(prev.feed_manual || 0) : 0;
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
           item_id, enabled, interval_min, fetch_mode, feed_url, feed_manual, css_selector,
           condition_type, condition_value, sound_enabled, sound_name,
           toast_enabled, auto_open_chrome, cooldown_min
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(item_id) DO UPDATE SET
           enabled = excluded.enabled,
           interval_min = excluded.interval_min,
           fetch_mode = excluded.fetch_mode,
           feed_url = excluded.feed_url,
           feed_manual = excluded.feed_manual,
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
        feedManual,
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

  // Independent watch baseline storage keyed by (item_id, config_key) (R06 + H09)
  getWatchBaseline(itemId, configKey = null) {
    if (configKey !== null && configKey !== undefined) {
      return this._one(
        'SELECT * FROM watch_baselines WHERE item_id = ? AND config_key = ?',
        itemId,
        String(configKey)
      );
    }
    return this._one(
      'SELECT * FROM watch_baselines WHERE item_id = ? ORDER BY updated_at DESC LIMIT 1',
      itemId
    );
  }

  _isWatchCompletionCurrent(itemId, { expectedUrlRevision = null, expectedUrl = null, expectedWatchEnabled = null } = {}) {
    const item = this._one('SELECT url, url_revision FROM items WHERE id = ?', itemId);
    if (!item) return false;
    if (expectedUrlRevision != null && Number(item.url_revision || 1) !== Number(expectedUrlRevision)) {
      return false;
    }
    if (expectedUrl != null && String(item.url || '').trim() !== String(expectedUrl).trim()) {
      return false;
    }
    if (expectedWatchEnabled !== null && expectedWatchEnabled !== undefined) {
      const wc = this._one('SELECT enabled FROM watch_configs WHERE item_id = ?', itemId);
      if (expectedWatchEnabled && (!wc || !wc.enabled)) return false;
    }
    return true;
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
      expectedUrlRevision = null,
      expectedUrl = null,
      expectedWatchEnabled = null,
    }
  ) {
    const now = Date.now();
    return this._tx(() => {
      if (
        (expectedUrlRevision != null || expectedUrl != null || expectedWatchEnabled !== null) &&
        !this._isWatchCompletionCurrent(itemId, { expectedUrlRevision, expectedUrl, expectedWatchEnabled })
      ) {
        return { committed: false, staleUrlRevision: true };
      }
      if (configKey && contentHash !== undefined && extractedText !== undefined) {
        this._run(
          `INSERT INTO watch_baselines (item_id, config_key, content_hash, extracted_text, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(item_id, config_key) DO UPDATE SET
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
        // H10 (Review v5): Never overwrite unread 'updated' with another scan status!
        this._run(
          `UPDATE items
           SET watch_status = CASE
             WHEN ? = 'updated' THEN 'updated'
             WHEN watch_status = 'updated' THEN 'updated'
             ELSE ?
           END,
           updated_at = ?
           WHERE id = ?`,
          nextWatchStatus,
          nextWatchStatus,
          now,
          itemId
        );
      }
      return { committed: true };
    });
  }

  // Independent Link-Health persistence (never alters watch_configs.last_checked_at or watch_status — R07 + M01)
  recordHealthCheck(
    itemId,
    { status = 'ok', httpStatus = null, detail = '', checkedAt = Date.now(), expectedUrlRevision = null, expectedUrl = null } = {}
  ) {
    return this._tx(() => {
      if (
        (expectedUrlRevision != null || expectedUrl != null) &&
        !this._isWatchCompletionCurrent(itemId, { expectedUrlRevision, expectedUrl })
      ) {
        return { committed: false, stale: true };
      }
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
      return { committed: true };
    });
  }

  setItemWatchStatus(itemId, status) {
    this._run('UPDATE items SET watch_status = ?, updated_at = ? WHERE id = ?', status, Date.now(), itemId);
  }

  // P5: Consolidate recordWatchCheck onto commitWatchScanResult without a baseline write
  recordWatchCheck(itemId, opts = {}) {
    return this.commitWatchScanResult(itemId, opts);
  }

  saveSnapshot(itemId, { contentHash, extractedText, url = null, urlRevision = null }) {
    const item = this._one('SELECT url, url_revision FROM items WHERE id = ?', itemId);
    if (!item) return null;
    const curRev = Number(item.url_revision || 1);
    if (urlRevision != null && Number(urlRevision) !== curRev) {
      return null;
    }
    const id = newId('snp');
    const now = Date.now();
    this._tx(() => {
      this._run(
        'INSERT INTO snapshots (id, item_id, url, url_revision, content_hash, extracted_text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        id,
        itemId,
        String(url || item.url || ''),
        curRev,
        contentHash,
        extractedText,
        now
      );
      const old = this._all(
        'SELECT id FROM snapshots WHERE item_id = ? AND url_revision = ? ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET 5',
        itemId,
        curRev
      );
      for (const r of old) {
        this._run('DELETE FROM snapshots WHERE id = ?', r.id);
      }
    });
    return id;
  }

  getLatestSnapshot(itemId, { allRevisions = false } = {}) {
    if (allRevisions) {
      return this._one('SELECT * FROM snapshots WHERE item_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', itemId);
    }
    const item = this._one('SELECT url_revision FROM items WHERE id = ?', itemId);
    const curRev = Number(item?.url_revision || 1);
    return this._one(
      'SELECT * FROM snapshots WHERE item_id = ? AND url_revision = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
      itemId,
      curRev
    );
  }

  listSnapshots(itemId, limit = 5, { allRevisions = false } = {}) {
    if (allRevisions) {
      return this._all(
        'SELECT * FROM snapshots WHERE item_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
        itemId,
        limit
      );
    }
    const item = this._one('SELECT url_revision FROM items WHERE id = ?', itemId);
    const curRev = Number(item?.url_revision || 1);
    return this._all(
      'SELECT * FROM snapshots WHERE item_id = ? AND url_revision = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
      itemId,
      curRev,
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
      `SELECT i.id, i.space, i.url, i.url_revision, i.title, i.domain, i.fav_icon_url, i.summary, i.watch_status,
              i.health_status, i.health_http_status, i.health_detail AS link_health_detail,
              w.enabled, w.interval_min, w.fetch_mode, w.feed_url, w.feed_manual, w.css_selector,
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
          OR i.watch_status IN ('updated', 'error')
          OR i.health_status = 'error'
          OR i.snooze_until IS NOT NULL
          OR (w.http_status IS NOT NULL AND (w.http_status >= 400 OR w.http_status = 0))
       ORDER BY
         CASE WHEN i.watch_status = 'updated' THEN 0 WHEN i.snooze_until IS NOT NULL THEN 1 WHEN i.watch_status = 'error' OR i.health_status = 'error' OR (w.http_status IS NOT NULL AND (w.http_status >= 400 OR w.http_status = 0)) THEN 2 WHEN i.watch_status = 'watching' THEN 3 ELSE 4 END,
         COALESCE(i.snooze_until, 9999999999999) ASC,
         i.title COLLATE NOCASE ASC`
    );
  }

  // ── Snooze / Resurface Later Timers (H10: independent of watch_status) ─────

  setItemSnooze(itemId, { snoozeUntil, autoOpen = false }) {
    const item = this.getItem(itemId);
    if (!item) throw new Error('Item not found');
    const ts = Number(snoozeUntil);
    if (!Number.isFinite(ts) || ts <= 0) throw new Error('Valid snooze timestamp is required');
    this._run(
      `UPDATE items
       SET snooze_until = ?, snooze_auto_open = ?, updated_at = ?
       WHERE id = ?`,
      Math.round(ts),
      autoOpen ? 1 : 0,
      Date.now(),
      itemId
    );
    return this.getItem(itemId);
  }

  clearItemSnooze(itemId) {
    this._run(
      `UPDATE items
       SET snooze_until = NULL, snooze_auto_open = 0, updated_at = ?
       WHERE id = ?`,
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
        // Verify item still exists and reject stale writes carrying an obsolete url_revision (M01 Review v4)
        const item = this._one('SELECT id, url_revision FROM items WHERE id = ?', e.itemId);
        if (!item) continue;
        const curRev = Number(item.url_revision || 1);
        if (e.urlRevision != null && Number(e.urlRevision) !== curRev) {
          continue;
        }
        this._run(
          `INSERT INTO embeddings (item_id, model, text_hash, url_revision, vector, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(item_id) DO UPDATE SET
             model = excluded.model,
             text_hash = excluded.text_hash,
             url_revision = excluded.url_revision,
             vector = excluded.vector,
             updated_at = excluded.updated_at`,
          String(e.itemId),
          String(e.model || 'Xenova/bge-small-en-v1.5'),
          String(e.textHash || ''),
          curRev,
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
        'SELECT item_id, model, text_hash, url_revision, vector, updated_at FROM embeddings WHERE model = ?',
        String(model)
      );
    }
    return this._all('SELECT item_id, model, text_hash, url_revision, vector, updated_at FROM embeddings');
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

  listAllItemIds() {
    return this._all('SELECT id FROM items').map((r) => r.id);
  }

  listItemsForEmbedding({ sinceUpdatedAt = 0 } = {}) {
    // M01 (Review v4) + M09 (Review v5): Constrain excerpt strictly to current url_revision,
    // support incremental sync by updated_at / snapshot created_at, and attach item tags!
    const since = Number(sinceUpdatedAt) || 0;
    const whereSql =
      since > 0
        ? `WHERE i.updated_at > ?
              OR EXISTS (
                   SELECT 1 FROM snapshots s2
                   WHERE s2.item_id = i.id AND s2.url_revision = i.url_revision AND s2.created_at > ?
                 )`
        : '';
    const args = since > 0 ? [since, since] : [];
    const rows = this._all(
      `SELECT i.id, i.space, i.folder_id, i.title, i.domain, i.url, i.note, i.highlight_text, i.summary,
              i.url_revision, i.updated_at,
              COALESCE(
                (SELECT SUBSTR(s.extracted_text, 1, 1000)
                 FROM snapshots s
                 WHERE s.item_id = i.id AND s.url_revision = i.url_revision
                 ORDER BY s.created_at DESC, s.rowid DESC
                 LIMIT 1),
                ''
              ) AS snapshot_excerpt
       FROM items i
       ${whereSql}`,
      ...args
    );
    return this._attachTags(rows);
  }
}
