# Changelog

All notable changes to **Chrome-Band** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.8.8] - 2026-12-28

### Fixed & Hardened (Desktop-Only Extension Pairing Continuity & TinyJS `v0.86.0` Runtime Safety)
- **Seamless Reinstalled / Web Store Extension Pairing Continuity (`app/src/backend/db.js`, `app/src/backend/bridge.js`)**:
  - Fixed a pairing rejection (`4009 Profile mismatch`) that occurred when the Chrome MV3 extension was reinstalled, reloaded, or installed from the Chrome Web Store in the **same Chrome profile** (generating a fresh `cb_profile_id` in `chrome.storage.local` while `chrome-band.sqlite` held the prior `paired_profile_id`) — with **zero Chrome extension modifications required**.
  - When the previously paired extension socket is offline and an authenticated socket connects with a new `profileId`, `ExtensionBridge` keeps the socket unverified and runs a bounded pre-activation read-only `bookmarks.getTree` verification (`verifySameChromeProfileByBookmarks`).
  - When the Chrome bookmark tree proves the same Chrome profile (`>=80%` exact `(chrome_bookmark_id, canonical_url)` overlap), `rebindPairedProfileIdAtomic` atomically rebinds `paired_profile_id` and `owner_profile_id` across mirrored bookmarks, folders, and queued sync ops while preserving 100% of local bookmark notes, tags, watches, and snapshots and logging a `rebound_same_profile` audit entry.
  - Genuinely different Chrome profiles continue to reject with `4009` (`PROFILE_MISMATCH`) with zero tab/bookmark leakage, and now surface a prominent 1-click **Switch Profile** banner directly below the sub-toolbar (`app/src/frontend/index.html`, `app/src/frontend/app.js`).
- **TinyJS `v0.86.0` Background Rejection Guard & Desktop-Only Build Flag (`app/src/backend/main.js`, `scripts/build.ps1`)**:
  - Installed an early `unhandledrejection` guard in `app/src/backend/main.js` that logs non-fatal background promise rejections to `./data/logs/errors.log` instead of triggering TinyJS's fatal `onError` process exit, and normalized synchronous `setHideOnClose` return values.
  - Added `-SkipExtension` to `scripts/build.ps1` for desktop-only portable updates that leave `./extension` completely untouched, plus regression test #62 in `scripts/test-review-fixes.mjs`.

## [0.8.7] - 2026-12-28

### Upgraded & Added (TinyJS `v0.85.0` → `v0.86.0` Adoption)
- **Upgraded TinyJS Runtime & Packaging to `v0.86.0` (`app/tinyjs.json`, `scripts/build.ps1`, `scripts/package-portable.ps1`)**:
  - Raised `minTinyjsVersion` to `"0.86.0"` and updated `scripts/build.ps1`'s journaled atomic swap to validate and publish the new side-by-side **`app-files/`** directory (`#135`) alongside `chrome-band.exe`, `launcher.exe`, `resources/`, and `extension/` — eliminating `~/.tjs/tpk_cache` self-unpacking in the user's home directory on startup.
  - Added `scripts/package-portable.ps1` (`pnpm run package:portable`) to bundle `app-files/` automatically into `Chrome-Band-vX.Y.Z-windows-portable.zip` (with zero user data), plus `pnpm run clean:cache` (`tinyjs clean-cache`) to purge any legacy `<=0.85` `~/.tjs` copies.
  - Inherited TinyJS `v0.86.0` per-app portable isolation for backend `localStorage` and `fetch` cookies (`$TJS_HOME` anchored directly inside `./data/` instead of shared `~/.tjs`) and non-ASCII resource filename packaging fixes on Windows.
- **Upgraded TinyJS `v0.85.0` APIs & Definitions (`app/types/tiny.d.ts`, `app/types/chromeband-api.d.ts`)**:
  - Raised `minTinyjsVersion` to `"0.85.0"`, refreshed `app/types/tiny.d.ts` via `tinyjs update-project`, and inherited `v0.83.2`–`v0.85.0` runtime improvements: linear-time O(N) large `tiny.api.call` framing (replacing quadratic chunk joining on embeddings & snapshots), WebView2 dropped-file/dragged-link navigation protection (`#133`), `curl.exe` stdin `--config -` header isolation & automatic child cleanup (`v0.84.1`), and native WebView2 DLL installation detection on Windows (`v0.84.2`).
  - Added typed `TinyApiRegistry` and `TinyEventRegistry` ambient declarations (`app/types/chromeband-api.d.ts`) covering all 82 backend RPC methods and 8 push events.
- **Second-Launch Handoff, CLI URL Quick-Stash & Docked AppBar Resume (`onSecondLaunch` in `app/src/backend/main.js`)**:
  - Adopted TinyJS `v0.85.0`'s `onSecondLaunch({ args, cwd }, app)` hook: passing `http(s)` URLs on a second launch (`chrome-band.exe https://...`) stashes them straight into Tab Inbox; passing `--background` / `--minimized` / `--silent` keeps Chrome-Band quietly in the system tray (`return false`); and normal second launches automatically resume any suspended Windows AppBar reservation (`docking.resumeIfNeeded()`).
- **Self-Contained Portable Error Logging & Fatal Crash Safety (`onError` in `app/src/backend/main.js`)**:
  - Adopted TinyJS `v0.85.0`'s `onError(err, app)` hook to record uncaught frontend page errors (`source: 'page'`), WebView2 renderer crashes (`source: 'crash'`), and backend errors (`source: 'backend'`) into `./data/logs/errors.log` (strictly self-contained with zero `AppData` writes, auto-rotated to `errors.1.log` at 256 KB).
  - On fatal backend errors (`err.fatal === true`), releases any active Windows AppBar reservation (`docking.cleanup()`) and truncates the SQLite WAL (`db.checkpointWal('TRUNCATE')`) before exit.
- **Native UI Snapshot Diagnostics & Windows 11 Taskbar Unread Badge (`app.win.snapshot()`, `app.badge()`)**:
  - Added **📸 Snapshot** (`captureDiagnosticSnapshot` using `v0.85.0`'s `app.win.snapshot()`) and **📋 Logs** (`openDiagnosticLogs`) buttons in **Settings → Portable Storage & DB Hygiene**, saving up to 5 recent PNG snapshots inside `./data/logs/` and revealing them in Windows Explorer.
  - Wired native Windows taskbar overlay badges (`app.badge`) to display unread URL Update Scanner counts (`1`–`99`) and clear automatically when marked seen.
- **End-to-End Live WebView2 Test Suite (`app/test/smoke.test.js`, `pnpm run test:e2e`)**:
  - Added a real WebView2 + `txiki.js` E2E integration test for `tinyjs test` (`v0.85.0`), isolating `TINYJS_TEST_DATA` strictly to dev `tjs` runs while keeping packaged `chrome-band.exe` locked against `AppData` overrides.

### Fixed
- **Titlebar Minimize / Taskbar Restore AppBar Sync (`onWindowState` in `app/src/backend/main.js`)**:
  - Updated `onWindowState(info)` to consume TinyJS's `TinyWindowStateEvent` (`{ win, minimized, focused, fullscreen, maximized, screenId }`), ignoring child `reader` / `preview` window state events while suspending Windows AppBar docking on main-window minimize and resuming it on restore.

## [0.8.6] - 2026-12-25

### Added
- **Multi-Link Selection + 1-Click & Right-Click Batch Stash (`app/src/frontend/ui.js`, `app/src/frontend/app.js`, `app/src/backend/main.js`)**:
  - Added per-row selection checkboxes, per-window select-all checkboxes (with partial `indeterminate` state), `Ctrl+Click` toggle, `Shift+Click` range selection, and a `Select All` toggle on the **Live** tab.
  - Added a 1-click **`📥 Stash (N)`** button and **`📁 Folder…`** batch-stash button directly on the Live sub-toolbar whenever one or more links are selected.
  - Added **`📥 Stash`** / **`📥 Stash (N)`** at the top of the Live right-click context menu alongside `📥 Stash & Keep Open`, `📁 Stash (N) to Folder…`, `Zzz Freeze Selected (N)`, and `✕ Close Selected (N)…`, backed by a single atomic SQLite transaction (`stashLiveTabsBatch`) and a single batched `tabs.close` extension RPC.
- **Zero Duplicate Links in Tab Inbox (`app/src/backend/db.js`, `app/src/backend/url.js`, `app/src/backend/scanner.js`)**:
  - Prevented duplicate Inbox rows whenever stashing tabs (single, batch, extension popup, Auto-Sweep, or `+ Add`) or editing an Inbox item's URL — matching existing Inbox items by exact or canonical URL (stripping marketing tracking params and scoping `si` stripping to YouTube/Spotify so distinct site parameters like `?si=1` vs `?si=2` and paths `/a` vs `/a/` never collide).
  - Non-destructively merges multiple saved highlights, distinct notes, tags, earliest snooze reminders, current-revision snapshots (keeping prior-URL snapshots at revision `0`), and active Scanner watches, while recording a reversible JSON backup in `bookmark_prune_backups`.
  - Runs startup Inbox deduplication once per database (`inbox_deduped_v1`) so read queries (`listItems`) remain strictly read-only, and keeps already-organized links in their current folder with untouched notes during Auto-Sweep (`keepFiled` — `M05`).

### Fixed (Software Review v5 — C01–C02, H01–H11, M01–M13, L01–L04, P1–P8)
- **C01 · TinyJS Origin API Gate (`app/tinyjs.json`)**: Added `"api": { "disable": ["*"], "origins": { "file://*": "all" } }` so remote pages opened in Live Preview have zero access to `tiny.api` or backend events while local `file://` windows keep full access.
- **C02 · Verified Bookmark Folder Deletion (`app/src/backend/db.js`, `app/src/backend/bridge.js`)**: Recorded recursive `knownIds` at folder-delete time and verified `bookmarks.getSubTree` before `bookmarks.removeTree`, pausing to `review` whenever unseen items exist in Chrome or the subtree cannot be read.
- **H01, M02, H02, H03, M03 & H05 · Sync Queue Resilience & Recovery**:
  - Tagged extension `rpc.result` errors with `{ fromExtension: true }` so definitive Chrome rejections mark only that item `failed` without blocking subsequent operations (`H01`), while `bookmarks.remove` / `removeTree` on already-deleted Chrome nodes complete as idempotent success (`M02`).
  - Coalesced user title/URL/folder edits into `failed` and `review` creates (`H02`), added explicit **"Create in Chrome"** re-send (`requeueReviewedCreate`) for unfound timed-out creates (`H03`), surfaced real folder `childCount` and `flush` counts (`M03`), and fixed **"Claim Bookmarks"** (`paired_profile_id`) to preserve live notes, highlights, tags, watches, baselines, and snapshots (`H05`).
- **H04 · x64 Docking HWND Resolution (`app/src/backend/docking.js`)**: Fixed x64 `PROCESSENTRY32.th32ParentProcessID` offset (`24 → 32`), excluded `Chrome-Band Preview` child windows, and removed title-only HWND fallbacks so Explorer windows are never matched.
- **H08, H09, H10 & L03 · Scanner Accuracy & Unread Persistence**:
  - Restricted regex selector fallback to lone `#id` / `.class` / `tag` / `tag.class` selectors and parsed chained CSS selectors for closed pages via `DOMParser` in the Chrome Offscreen Document (`H08`), while blocking public pages from redirecting auto-discovered RSS feeds to private-network hosts (`L03`).
  - Keyed `watch_baselines` by `(item_id, config_key)` with automatic SQLite table migration so temporary feed/source fallbacks never swallow updates (`H09`).
  - Decoupled `snooze_until` from `watch_status` and made unread `'updated'` status sticky across transient HTTP errors and snoozes until explicitly marked seen (`H10`), surfacing HTTP/health errors independently via `isScannerEntryBroken`.
- **H11, M01, M04, M06–M13, L01–L04 & P1–P8 · Chrome Compatibility, Privacy, Performance & Lean Cleanup**:
  - Added Chrome 134+ `folderType` (`bookmarks-bar` / `other` + `syncing`) root discovery (`H11`), fixed initial `bootstrap` vs. scoped-refresh race (`M01`), avoided persisting fallback ports on transient `EADDRINUSE` (`M04`), and skipped unchanged SQLite writes during bookmark tree sync (`M06`).
  - Routed all non-`data:` favicons exclusively through the local `/favicon` cache without wildcard CORS and gated by known saved/live domains (`M07`, `L02`), added `"incognito": "not_allowed"` to the extension manifest (`M08`), and aligned `docs/privacypolicy.html` with local stash snapshot/favicon caching (`M12`).
  - Added incremental semantic index sync with attached item tags (`M09`), 120 ms debounced search with a 300-row render cap (`M10`), truthful tab-close outcome toasts (`M11`), keyboard-focusable `<button>` link rows + `Shift+F10` context menus (`L01`), manifest version consistency enforcement + release test gate + Windows CI workflow (`L04`, `M13`), and removed ~440 lines of dead helpers and duplicate assets (`P1`–`P8`).

### Fixed
- **Windows Desktop Docking (`app/src/backend/docking.js`)**:
  - Fixed Windows AppBar `HWND` discovery under TinyJS `v0.83.1` where `launcher.exe` (parent PID) owns the Win32 WebView2 window while `chrome-band.exe` runs the backend: `WindowsAppBarFFI.findMainHwnd()` now collects the process-family PIDs via `CreateToolhelp32Snapshot`, reads UTF-16LE window titles via `FindWindowExW` / `GetWindowTextW` (preserving Unicode `—` and `·` telemetry titles), and excludes `Chrome_WidgetWin_*` / `MozillaWindowClass` browser windows and child `Offline Reader` windows.
  - Fixed Floating Edge-Snap (`float-left` / `float-right`) and AppBar fallback on TinyJS `v0.83.1` by querying `app.screens()` / `app.screenAt(x, y)` directly on the backend `TinyApp` instance (with legacy `app.system.screens()` fallback) and adding safe `380 × 760` center restoration when undocking without prior saved bounds.

## [0.8.5] - 2026-12-24

### Changed
- **Live Chrome RAM + CPU % + System RAM in Native Windows Title Bar**:
  - Moved memory telemetry out of the Live tab body into the native Windows OS title bar (`Chrome-Band — Chr 1.84 GB · CPU 7% · RAM 14.2/32 GB`), updated live across all tabs whenever the window is visible.
  - Extended `ChromeMemoryMonitor` (`app/src/backend/chrome-memory.js`) with `GetSystemTimes` CPU utilization % and `GlobalMemoryStatusEx` used/available physical RAM (`usedSystemGiB` / `totalSystemGiB`).
  - Relocated the 1-click `Zzz Discard (N)` inactive-tab button onto the Live sub-toolbar beside `Dedupe` and `🧹 Stale`.

### Fixed (Full Codebase & Chrome Extension Audit)
- **Desktop AppBar Docking with Dynamic Window Titles (`app/src/backend/docking.js`)**: `WindowsAppBarFFI.findMainHwnd()` now resolves the main window by matching `GetCurrentProcessId()` + visible top-level `Chrome-Band` title prefix instead of exact `FindWindowA(null, 'Chrome-Band')`, so live title-bar telemetry never breaks Windows AppBar docking or matches child Reader windows.
- **Settings Sync Safety UI (`app/src/frontend/app.js`, `app/src/frontend/index.html`, `app/src/backend/main.js`)**: Wired actionable `Link #ID` association buttons (`confirmUncertainCreateAssociation`) on reviewed `bookmarks.create` queue entries and a `Claim into Current Profile` banner (`claimLegacyBookmarkArchive`) for isolated pre-profile legacy bookmark archives; removed ~280 lines of dead legacy `#readerModal` / `#diffModal` DOM and JS superseded by the standalone Reader window.
- **Chrome Extension v0.8.5 (`extension/background.js`, `extension/popup.js`, `extension/manifest.json`)**:
  - Eliminated redundant full `pushBookmarkTree()` round-trips after desktop-originated `bookmarks.create` RPCs by tracking in-flight `onCreated` IDs (`createdIdsDuringRpc`) while preserving concurrent user bookmark edits in Chrome.
  - Added automatic TTL & count pruning (`pruneRestoreOpStorage`) for `cb_restore_op_*` session-restore checkpoints in `chrome.storage.session` / `chrome.storage.local`.
  - Added `audible` and `favIconUrl` change detection in `chrome.tabs.onUpdated` so `Zzz Discard` and Auto-Sweep audio guards stay live immediately when tabs start or stop playing audio.
  - Hardened Element Picker banner DOM creation (eliminated `innerHTML` and added `pagehide` cleanup), aligned `scanner.fetchPage` multi-pass script/entity stripping with the desktop scanner, and fixed popup toast timer cancellation and broken-favicon fallback.

## [0.8.4] - 2026-12-17

### Upgraded
- **TinyJS Runtime Upgraded to `v0.83.1` (`txiki.js 26.11.0`)**:
  - Updated `app/tinyjs.json` (`minTinyjsVersion: "0.83.1"`) and refreshed `app/types/tiny.d.ts`, bringing native WebView2 `ProcessFailed` / `BrowserProcessExited` handling and clean `CoreWebView2Controller` teardown in `launcher.exe`.

### Fixed (Software Review v4 — All 11 Findings C01–C02, H01–H04, M01–M04, L01)
- **C01 · Empty-Folder-Only Compensating Deletion**: Compensating folder deletion now exclusively uses Chrome's empty-folder-only `bookmarks.remove` (never `bookmarks.removeTree`), requires a verified empty `children` array from `bookmarks.getSubTree`, downgrades any legacy persisted compensating `removeTree` rows, and routes timeouts, incomplete/non-empty responses, or failed removals to `review`.
- **C02 · Zero Speculative Binding on Uncertain Creates**: Timed-out `bookmarks.create` operations never auto-bind a permanent `chrome_bookmark_id` from title/parent/URL equality. Candidate matches are stored separately on the `review` sync record (`candidateMatches`), leaving local entities safely unbound until explicit user association (`confirmUncertainCreateAssociation`, with duplicate-mirror absorption & audit logging).
- **H01 · Legacy Ownerless Bookmark Mirror Isolation**: First-time profile pairing isolates legacy ownerless mirrored bookmarks/folders (`chrome_bookmark_id IS NOT NULL`) into a separate `__legacy_unassigned__` archive instead of adopting them into a newly paired Chrome profile, preventing cross-profile note/tag/snapshot leakage on colliding Chrome IDs while preserving full recovery via `claimLegacyBookmarkArchive`.
- **H02 · Mid-Batch Offline Enforcement & Background Cancellation**: `UrlScanner` now carries foreground vs. background intent into `scanItem`, `_runBoundedWatchQueue`, and `runHealthAuditBatch`, checking `offline_no_background_network` before every outbound request (including Chrome-assisted fetches, feeds, RSS discovery, and HEAD→GET health fallbacks), stopping dequeue immediately on toggle, and aborting cancellable background fetches via `abortBackgroundWork()` without advancing due clocks or marking skipped items broken.
- **H03 · Exception-Safe SQLite Transaction Entry & Contention Handling**: `ChromeBandDB._tx()` now acquires `BEGIN IMMEDIATE` / `SAVEPOINT` before incrementing `_txDepth`, restores exact prior depth in `finally`, checkpoints only on successful outermost commit, surfaces checkpoint failures via `getLastCheckpointStatus()` without throwing after committed writes, and safely closes SQLite handles even if final checkpoint fails.
- **H04 · Single Canonical Packaged Portable Data Root**: `resolveSelfContainedDataDir()` now enforces one canonical absolute root beside `chrome-band.exe` for all implicit candidates, resolves relative `appPathsData` against the executable directory (never an arbitrary shortcut working directory), normalizes dot segments, and explicitly refuses Windows `AppData` and UNC paths while keeping `CHROME_BAND_DATA_DIR` as an explicit override.
- **M01 · Revision-Scoped Semantic Indexing**: Constrained `listItemsForEmbedding()` snapshot excerpts by both `item_id` and `url_revision` with deterministic `ORDER BY created_at DESC, rowid DESC`, invalidated embeddings on local and Chrome-originated URL changes, and added `url_revision` staleness rejection in `upsertEmbeddingsBatch()` and `SemanticEngine`.
- **M02 · Build Publication Journal & Portable Marker Safety**: `scripts/build.ps1` now refuses publication under `.build.lock` if an unresolved `.swap-journal.json` already exists, validates every swap path inside the publication root, prepares and verifies `data/.portable` before Phase B activation, and retains backups and the journal until all postconditions pass.
- **M03 · Truthful Bookmark Quarantine Approval**: `confirmLargeBookmarkRemoval` requires the exact displayed `approvalToken` (never substituting the stored hash on empty input) and returns explicit `ok` / `disconnected` / `quarantined` / `rejected` outcomes; the UI only closes the modal and emits a success toast when `res?.ok === true`.
- **M04 · Atomic Single-Flight Startup Initialization**: Refactored `ensureInitialized()` in `app/src/backend/main.js` onto `createSingleFlightInitializer()` so resources are constructed in a temporary context, cleaned up completely on partial startup failure, published only after required steps succeed, and retriable on transient errors while concurrent callers share one in-flight startup.
- **L01 · Shared Screen Zoom Lock Policy**: Extracted `app/src/frontend/zoom-lock.js` (`installZoomLock`, `ZOOM_POLICIES`, `isZoomShortcutEvent`) shared across both the main band and Offline Reader windows with consistent wheel, keyboard, gesture, and `visualViewport` zoom locking, surfaced native `setZoom(1)` errors, and retained normal scrolling, OS DPI scaling, and Reader `A-` / `A+` text-size controls.
- **Regression Suite**: Expanded `pnpm test` from 37 to **48 passing tests** (including real two-connection SQLite contention, live `scripts/build.ps1` fault-injection tests, and full Review v4 Appendix A probe verification).

## [0.8.3] - 2026-12-16

### Fixed
- **Strict 100% Self-Contained Portable Storage (Zero `AppData\Roaming` / `AppData\Local` Writes)**:
  - Fixed `scripts/build.ps1` and the portable release ZIP to ship the freshly built `launcher.exe` alongside `chrome-band.exe` AND pre-create `data/.portable` so TinyJS v0.82.0's `"portable": true` activates immediately on first launch from any extracted folder (keeping `store.json`, `WebView2/`, `Cache/`, `Logs/`, `chrome-band.sqlite`, `pairing.token`, `favicons/`, and `sounds/` strictly inside `<AppDir>/data/`).
  - Added `resolveSelfContainedDataDir` (`app/src/backend/portable.js`) in `app/src/backend/main.js` to refuse any Windows `AppData\Roaming` or `AppData\Local` fallback path and always anchor application data beside `chrome-band.exe`.
  - Expanded `pnpm test` to **37 passing tests** with portable data isolation checks.

## [0.8.2] - 2026-12-16

### Added
- **Inbox Right-Click `Move to…` Folder Picker**:
  - Added `📁 Move to…` directly above `🧠 Smart Sort to Folder…` in the Inbox link context menu so links (in Unsorted or any folder) can be moved cleanly via the hierarchical Inbox folder/subfolder tree modal — with `+ New Folder`, `current` folder badge, double-click to move, and an Undo toast.
- **Automatic SQLite WAL Checkpointing & Inbox CRUD Regression Test**:
  - Added `checkpointWal(mode)` (`PRAGMA wal_autocheckpoint = 100`, automatic `PASSIVE` checkpoint after every committed write, and `TRUNCATE` on `db.close()` / main window close) so edits, moves, and deletes flush immediately into `chrome-band.sqlite`.
  - Expanded `pnpm test` to **36 passing tests** with a dedicated on-disk Inbox folder/item CRUD, cascade-delete, and raw-`.sqlite` WAL durability test.

### Improved
- **Vertical Spacing & Readability Across All Popups**:
  - Restored `.form-control` (`flex-col`) and `.label-text` (`block`) vertical rhythm for daisyUI v5 across both the desktop app and Chrome extension CSS bundles.
  - Widened the right-click context menu (`w-52`, scrollable up to `85vh`) with comfortable row padding and section dividers, and added consistent clearance + scroll caps (`max-h-[88vh]`) across all modals.
- **WebView2 Shutdown & Crash Recovery**:
  - Exported `onQuit(app)` for idempotent teardown on every exit path (closes child Reader/Live Preview WebView2 windows, unregisters Windows AppBar docking, stops scanner/bridge, and truncates SQLite WAL).
  - Exported `onNavigate(info, app)` to automatically recover from TinyJS-forwarded WebView2 `ProcessFailed` (`crash`) events after Evergreen runtime updates (rate-limited to 2 recoveries/min per window), plus 1-retry handling for transient `RPC_E_DISCONNECTED` window operations.

## [0.8.1] - 2026-12-16

### Added
- **Live Chrome RAM Telemetry Card (Option A + RAM Chip SVG)**:
  - Native Windows `kernel32.dll` FFI telemetry (`app/src/backend/chrome-memory.js`) showing total Chrome Private Commit and Working Set in binary **GiB** (`x.xx GiB`) with a color-coded RAM stick SVG icon, physical RAM bar, process/discarded counts, neutral delta-vs-peak badge, and 1-click **Zzz Discard** button — zero child process spawns and zero new Chrome extension permissions.
- **Settings → Bookmark Sync Queue & Review UI (`H03`)**:
  - Separate `Review`, `Failed`, `Uncertain`, and `Pending` count badges, per-item queue inspection list (owner, op, target, error), scoped **Dismiss** with SQLite audit logging (`sync_resolution_log`), and truthful retry reporting.
- **Chrome Web Store Privacy Policy**:
  - Added `docs/privacypolicy.html` (and footer link in `docs/index.html`) documenting zero data collection/transmission, local `127.0.0.1` loopback processing, every extension permission, and Chrome Web Store Limited Use compliance.

### Security & Reliability Hardening (Software Review v3)
- **No Guessed Compensating Deletion (`C01`)**: Separated confirmed create IDs from reconciled name/URL matches so a local delete during an uncertain create never issues `bookmarks.remove`/`bookmarks.removeTree`; confirmed folder deletes now re-read via `bookmarks.getSubTree` and refuse automatic `removeTree` if the folder acquired children.
- **Ownerless Legacy Mutation Quarantine (`C02`)**: Quarantined ownerless remote-ID mutations (`remove`, `removeTree`, `update`, `move`) to `'review'` and made initial pairing + local-only create adoption one atomic transaction (`pairInitialProfileAtomic`).
- **Shared Pre-Reconciliation Tree Validator (`H01`)**: Extracted `validateAndIndexChromeBookmarkTree` (`app/src/backend/bookmark-tree.js`) with single-pass `O(N)` indexing run before both reconciliation and import so partial/malformed trees never trigger duplicate creates.
- **Lossless Transactional Profile Archive (`H02`)**: Archived and restored all irreplaceable child tables (`snapshots` across all URL revisions, `watch_baselines`, full `watch_configs`, tags, snooze/health metadata, and topological folders) inside a single atomic `switchPairedProfileAtomic` transaction.
- **Conditional Scanner Completion (`M01`)**: Guarded every scanner success, HTTP error, exception, selector-miss, and health-check write against `url_revision`, `url`, and `watch_configs.enabled` in SQLite.
- **Live Re-Verified Bulk Tab Discard (`M02`)**: Sent `expectedTabs` in bounded batches of 25; Chrome re-checks pinned, active, audible, discarded, and navigating state immediately before every `tabs.discard`.
- **Honest Telemetry Accounting (`M03`)**: Invalid snapshot handles return `available: false` (`snapshot-failed`) rather than `0 GiB`; `privateBytes` and `workingSetBytes` remain strictly separate, partial samples are excluded from peak tracking, and units are labeled in binary GiB.
- **Isolated Concurrent Session Restore Checkpoints (`M04`)**: Stored each restore under its own `cb_restore_op_${opId}` key with a `tabDigest` and `resumePersisted` status so concurrent restores never overwrite each other.
- **Manifest-Driven Packaging & Verified Rollback (`M05`, `M06`)**: Validated all 16 AI runtime files (including FLAN encoder + decoder and ORT WASM), copied only the 13 declared extension runtime files (excluding stray `.zip` / `.input.css` files), and added a pre-swap SHA-256 `.swap-journal.json` with error-capturing verified rollback.
- **Automated Regression Suite (`H04`)**: Expanded `pnpm test` to **35 passing tests**, including relative-import resolution checks and all Review v3 Appendix A probes.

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

[Unreleased]: https://github.com/sckid1108/Chrome-Band/compare/v0.8.1...HEAD
[0.8.1]: https://github.com/sckid1108/Chrome-Band/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/sckid1108/Chrome-Band/releases/tag/v0.8.0
