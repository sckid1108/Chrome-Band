# Changelog

All notable changes to **Chrome-Band** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.8.0] - 2026-12-16

### Added
- **Portable Desktop App (TinyJS + SQLite + daisyUI)**:
  - Lightweight Windows desktop companion (`chrome-band.exe`) storing all state in portable `./data/chrome-band.sqlite` with zero Registry writes.
  - Left/Right Windows AppBar desktop docking and Floating Edge-Snap modes, lower-right resize grip (`340×480` minimum size), system tray minimization, light/dark daisyUI themes (defaulting to `chromeband-light`), tooltips on every control, and Buy Me a Coffee sponsorship link.
- **Chrome MV3 Extension & Local Bridge (`127.0.0.1:47821`)**:
  - Permanent auto-pairing token with 250 ms keep-alive, connection diagnostics panel, and disconnected `!` badge.
  - Live Tabs view with one-click Focus, Freeze/Discard (RAM savings), Stash & Close, Duplicate Tab cleanup, and Right-Click **Add to Inbox Folder…** / **Smart Sort to Inbox…**.
  - Guided portable extension installer helper (**Open Extension Folder** in Settings opens `chrome://extensions` and Explorer to `./extension`).
- **Two-Way Chrome Bookmarks & Hierarchical Tab Inbox**:
  - Folder tree browser for both **Inbox** (with protected `Unsorted` root) and **Marks** (live two-way sync with Google Chrome Bookmarks), drag-and-drop reordering/moving, automatic alphabetical link sorting, persistent folder collapse/expand state across restarts, and right-click context menus with theme-matched daisyUI modals.
- **Sessions & Rolling Crash Recovery**:
  - Save full Windows or Chrome Tab Groups as named Sessions, automatic rolling 5-minute crash-recovery snapshots (preserving pins and distinct unnamed same-color Tab Groups), and one-click restore in Chrome.
- **URL Update Scanner, Link-Health Auditor & Snooze**:
  - 3-tier change detection pipeline (RSS/Atom auto-discovery, Readability text extraction, and Chrome-assisted CSS selector / auth-walled fetching via the Visual Element Picker).
  - Per-row notification dots (`idle` / `watching` / `updated` / `snoozed` / `error`), built-in chimes & custom `./data/sounds/` alerts, Quiet Hours, Windows Toast notifications, cooldown-protected Auto-Open in Chrome, 1-click Snooze reminders, and Auto-Sweep for stale tabs.
- **Offline Cached Reader, Before/After Diff & Child WebView2 Live Preview**:
  - Standalone resizable Offline Reader & Diff window (`reader.html`, resizable up to 200%) protecting saved links against link rot, plus lightweight child WebView2 Live Preview (`tiny.win.open`) that frees RAM on close.
- **100% Local On-Device AI (Zero Cloud API Keys)**:
  - **Chrome Built-in Summarizer (Gemini Nano)** with configurable TL;DR / Key Points and 1–10 sentence lengths, plus packaged offline **`Xenova/flan-t5-small`** fallback (auto-unloads after 2 minutes idle).
  - **Offline Semantic Search & Smart Sort** powered by packaged **`Xenova/bge-small-en-v1.5`** ONNX embeddings stored as compact 384-dim `Float32Array` BLOBs in SQLite, hybrid keyword + vector search (`Ctrl+K`), folder/tag suggestion chips, and subfolder-aware Smart Sort confirmation popup.
- **Repository & Documentation**:
  - Apache 2.0 `LICENSE`, GitHub Sponsors funding configuration (`.github/FUNDING.yml`), screenshots, and comprehensive `README.md`.

### Security & Reliability Hardening (Reviews v1 & v2)
- **Single-Profile Ownership & Cross-Profile Isolation (`C01`, `R02`)**:
  - Rejected anonymous Chrome extension `hello` handshakes missing a non-empty `profileId` (`4008`) and cleared active profile state on disconnect/shutdown.
  - Scoped `sync_queue`, mirrored bookmarks, and bookmark folders by `owner_profile_id`, refusing profile switches when unresolved sync work remains unless explicitly forced, and archiving/restoring per-profile mirrors (`profile_archives`) so switching profiles never replays queued mutations or leaks notes across profiles.
- **Strict Bookmark Tree Validation & Hash-Bound Quarantine (`H01`)**:
  - Rejected partial or truncated Chrome bookmark tree fragments (requiring complete root `0`, standard root `'1'`/`'2'`, and explicit `children` arrays on every folder).
  - Quarantined empty wipes and >50% removals across all collection sizes, bound approval to the exact `deletionHash`, and stored reversible annotation backups in `bookmark_prune_backups` before pruning.
- **Reconcile-Before-Import & Retry Integrity (`H02`, `M07`, `R03–R04`)**:
  - Reconciled `'uncertain'` offline creates against the Chrome tree before tree import in a single tree read, quarantined ambiguous (≥2 matches) or legacy unbound creates to `'review'`, and refused silent fallback to Bookmarks Bar `'1'` when a referenced local parent folder was deleted.
  - Updated `retryFailedSyncOps()` to reset only `'failed'` operations while preserving `'uncertain'` rows until reconciled.
- **Atomic Bookmark Mutations & In-Flight Compensating Sync (`H03`)**:
  - Made SQLite `_tx()` re-entrant with `SAVEPOINT`s and unified all bookmark CRUD endpoints through atomic SQLite-first mutations plus a serialized dispatcher.
  - Added `in_flight`, `revision`, and `deleted_locally` tracking to `sync_queue` so in-flight deletes emit compensating `bookmarks.remove` / `bookmarks.removeTree` calls and concurrent edits emit follow-up `bookmarks.update` / `bookmarks.move` calls.
- **Centralized Offline-Mode & Privacy Defaults (`H04`, `R12`, `R13`)**:
  - Enforced `offline_no_background_network` centrally inside `captureOfflineSnapshot`, disabled third-party favicon lookup and background health auditing by default, blocked private-network favicon leaks, and enforced safe URL launch classification.
- **URL Revision Invalidation (`H05`)**:
  - Added `url_revision` on `items` and `(url, url_revision)` on `snapshots` so editing an item's URL increments `url_revision`, clears derived summaries and auto-discovered feeds (while keeping manual feeds), resets watch baselines, hides prior-revision snapshots from current views, and rejects stale async captures/scans/summaries.
- **Confirmed-Candidate Tab Dedupe (`H06`, `R05`)**:
  - Restricted `dedupeLiveTabs` to the confirmed preview candidate intersection validated against `connectionEpoch`, and hardened `safeCloseVerifiedTabs` to check `live.pendingUrl || live.url` and confirm the duplicate's `keeperId` still exists with the expected URL before closing.
- **Exact SPA Hash Routes, Strict CSS Selectors & Bounded Fetches (`H07`, `M05`, `R06–R09`)**:
  - Preserved exact SPA hash fragments (`#/a` vs `#/b`), refused full-page fallback or baseline overwrites when a CSS selector fails to match, decoupled independent watch baselines from Reader snapshots, enforced exact UTF-8 byte limits in `readTextBounded`, and added streaming 2 MB caps + `AbortController` timeouts to extension fetches.
- **Durable Resumable Session Restore & Popup Idempotency (`M01`, `M02`, `R01`, `R10–R11`, `R16`)**:
  - Persisted per-`operationId` restore progress in `chrome.storage.session` and reconstructed Chrome Tab Groups across prior and resumed tabs after MV3 service worker restarts.
  - Retained pending `opId`s across popup retries, validated receipt `kind` and `payload_hash` on replay, and reported skipped/failed close counts cleanly.
- **UI & Atomic Multi-Artifact Packaging (`M03`, `M04`, `M06`, `R08`, `R18`)**:
  - Replaced drop-on-overlap refresh cancellation with a serialized scope-merging queue, unified broken-link counts behind `isScannerEntryBroken(e)`, and upgraded `scripts/build.ps1` with inventory verification, exclusive `.build.lock`, and transactional multi-artifact replacement with full rollback while leaving `./data/` untouched.
- **Automated Regression Suite**:
  - Includes **25 passing automated regression tests** (`pnpm test` / `scripts/test-review-fixes.mjs`) covering R01–R18, C01, H01–H07, M01–M07, Appendix A probes, and a real `extension/background.js` VM harness.

[Unreleased]: https://github.com/sckid1108/Chrome-Band/compare/v0.8.0...HEAD
[0.8.0]: https://github.com/sckid1108/Chrome-Band/releases/tag/v0.8.0
