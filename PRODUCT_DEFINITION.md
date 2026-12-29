# Chrome-Band — Product Definition

> **Tagline:** Offload Chrome tabs, master your bookmarks, and watch the web for updates—from a lightweight, portable desktop band docked beside your browser.

---

## 1. Problem & Vision

### The Problem
Keeping dozens or hundreds of Google Chrome tabs open consumes massive amounts of RAM and creates visual clutter. People keep tabs open not because they want to burn memory, but because:
1. Bookmarks feel like a passive black hole where saved links are forgotten.
2. Tabs act as active working memory and session context.
3. Many tabs stay open solely to check whether a page has changed.

### The Solution
**Chrome-Band** pairs a thin **Chrome Extension (Manifest V3)** with a lightweight (~5 MB) **TinyJS (`v0.86.0`) portable Windows desktop app**. It gives you a dedicated, ultra-low-RAM workspace that can lock to the left or right edge of your desktop, offload and organize Chrome tabs, perform live CRUD on Chrome Bookmarks, preview pages without cluttering Chrome, and proactively scan watched URLs so pages tap *you* on the shoulder when they update.

### Target Audience & Design Principles
- **Primary Target:** Personal daily driver first—optimized for speed, zero bloat, and keyboard-friendly ergonomics, built cleanly enough to share or open-source later.
- **100% Portable & Local-First:** All data (SQLite database, snapshots, cached favicons, AI models, custom alert sounds, config) lives inside the portable folder beside the executable. Zero Windows Registry edits required.
- **Anti-Bloat:** Built on TinyJS (`txiki.js` + native WebView2) specifically to avoid shipping another heavy Chromium/Electron runtime just to save Chrome RAM.

---

## 2. System Architecture

```mermaid
flowchart LR
    subgraph Chrome["Google Chrome"]
        EXT["Chrome-Band MV3 Extension\n(chrome.tabs + chrome.bookmarks\n+ @web-ai-sdk/summarizer\n+ Quick Capture + Auth Fetch Fallback)"]
    end

    subgraph Bridge["Local Portable Bridge"]
        WS["127.0.0.1 WebSocket + HTTP API\n(Shared Pairing Token, Zero Registry)"]
    end

    subgraph App["Chrome-Band Desktop App (TinyJS v0.86.0 Portable)"]
        BE["txiki.js Backend\n• SQLite DB & Portable FS\n• URL Scanner & RSS Poller\n• Link-Health Checker\n• Windows AppBar FFI\n• System Tray & Toast Alerts"]
        FE["WebView2 Frontend (Band UI)\n• Tab Inbox / Live Tabs / Bookmarks\n• Cached Reader & Diff Pane\n• Web Audio Alert Chimes\n• bge-small-en-v1.5 Embedder\n• Pluggable Offline Fallback (t5-small)"]
        PREV["Child WebView2 Window\n(On-Demand Live Site Preview)"]
    end

    subgraph Data["Portable Data Folder (./data/)"]
        DB["chrome-band.sqlite\n+ Snapshots + Models + Sounds"]
    end

    EXT <--> WS
    WS <--> BE
    BE <--> FE
    BE <--> DB
    FE -. "tiny.win.open()" .-> PREV
```

### Runtime & Stack
- **Desktop Shell:** TinyJS `v0.86.0` in **Portable Mode** (`tinyjs.json` configured with local portable data directory and side-by-side `app-files/`).
- **Backend (`txiki.js`):** Built-in SQLite, native `fetch`, local TCP/WebSocket/HTTP server, filesystem access, and Windows FFI (`shell32.dll` / `user32.dll`) for desktop AppBar docking.
- **Frontend (WebView2):** Lightweight HTML/CSS/JS UI with Web Audio API sound alerts and WebGPU/WASM support for local AI inference.
- **Chrome Extension (Manifest V3):** Uses `chrome.tabs`, `chrome.tabGroups`, `chrome.bookmarks`, `chrome.alarms`, and `chrome.commands` (hotkeys). Connects automatically to `127.0.0.1` using a user-paired token stored in `chrome.storage.local`.

---

## 3. Core Features & Workflows

### 3.1 Dual-Space Organization Model & Bi-Directional Chrome Bookmarks Sync
Chrome-Band keeps temporary tab offloading cleanly separated from permanent bookmarks while making transitions effortless:
- **Tab Inbox:** Ephemeral workspace for stashed tabs, saved Window/Tab-Group **Sessions**, snoozed reminders, and the unread **Updates** queue.
- **Bookmarks (Live 1:1 Bi-Directional Chrome Sync):** Full **Create, Read, Update, Delete, Rename, and Folder Move/Reorder** inside Chrome-Band directly updates **Google Chrome's native Bookmarks** in real time via `chrome.bookmarks` (automatically syncing with Chrome Sync). Changes made inside Chrome's own Bookmark Manager also stream back to Chrome-Band via `chrome.bookmarks.onCreated/onChanged/onMoved/onRemoved`.
- **Move Links into Bookmarks (and Vice Versa):** Drag-and-drop or 1-click **"Move to Bookmarks"** moves any link from Tab Inbox directly into any Chrome Bookmark folder (keeping its summary, notes, tags, and watch config attached in Chrome-Band).
- **Offline Edit Queue:** If you edit, create, move, or delete a bookmark in Chrome-Band while Chrome is closed, changes apply immediately in Chrome-Band and replay automatically to Chrome via a lightweight `sync_queue` the moment Chrome reconnects.

### 3.2 Tab Capture, Live Chrome Control & Crash Recovery
- **Quick-Send & Close + Highlight/Note Capture:** Send the active Chrome tab to Chrome-Band and immediately close it via toolbar click or hotkey. Automatically captures any **currently highlighted text** on the page plus an optional 1-line **"Why I saved this"** note.
- **Snooze / "Resurface Later" Timers:** 1-click snooze on any stashed tab (*Tonight*, *Tomorrow 9 AM*, *Next Monday*, or custom time) so links resurface with a notification icon (or optional auto-open in Chrome) instead of turning into a forgotten tab graveyard.
- **Named Sessions & Rolling Crash Recovery:** Capture an entire Chrome window or Chrome Tab Group as a named Session (preserving group colors/names and tab order) for 1-click restore. In addition, Chrome-Band silently keeps **rolling automatic snapshots of your last ~15 open Chrome window states** in SQLite for instant recovery after a Chrome crash or accidental window close.
- **Live Open-Tabs Dashboard + Freeze in Place:** View all currently open Chrome windows and tabs directly inside Chrome-Band—search, filter, deduplicate, focus, **Freeze / Discard in Place (`chrome.tabs.discard`)** to free RAM while keeping the tab visible in Chrome, close, or stash.
- **Auto-Sweep Rules:** Configurable rules to automatically stash and close tabs untouched for *X* hours/days, always skipping pinned tabs and user-defined domain allowlists.
- **URL Hygiene:** Automatic URL canonicalization (stripping `utm_*` and common tracking query parameters) and duplicate detection on ingest and across open tabs.

### 3.3 Organization, Sorting & Local AI
- **Folders/Collections + Tags:** Hierarchical folders paired with flexible multi-tag filtering across both Tab Inbox and Bookmarks.
- **Smart Views & Sorting:** Filter and sort by domain, date added, last updated, unread updates, watched status, duplicates, or dead/broken links.
- **Offline Embedder (`bge-small-en-v1.5`):**
  - Stored locally inside `./data/models/` (~33 MB quantized ONNX).
  - Generates 384-dim embeddings locally on WebGPU/WASM to power **instant semantic search** across titles and cached text snapshots, plus **automatic folder/tag suggestions** by similarity against existing folders/tags.
- **Primary Summarizer — Chrome Built-in Summarizer API (`@web-ai-sdk/summarizer`):**
  - Runs natively inside the **Chrome-Band MV3 Extension** using Chrome's on-device **Gemini Nano** (Chrome 138+), requiring **zero bundled LLM weights** inside the portable Chrome-Band folder (~40–50 MB total footprint with `bge-small-en-v1.5`).
  - Targeted at crisp **1 to 10 sentence summaries** (`tl-dr` / `key-points` modes, configurable length, streaming output).
  - **Capture-time summarization:** Opt-in **`✨ Summarize` checkbox** inside the extension popup (off by default so quick stashes remain instant; satisfies Chrome's transient user-activation requirement when checked) — streams a 1–10 sentence summary and sends it alongside readable text to Chrome-Band.
  - **Update-diff summarization:** Chrome-Band sends diff hunks over the `127.0.0.1` WebSocket to the extension when Chrome is connected; if Chrome is closed, Chrome-Band saves the clean before/after diff immediately and queues or falls back cleanly.
- **Future / Offline Summarizer Fallback (`SummarizerProvider` interface):**
  - Abstracted behind a pluggable `SummarizerProvider` so an offline CPU/WASM fallback can run inside TinyJS even when Chrome is closed or unsupported.
  - Candidate ultra-tiny fallback models via Transformers.js ONNX: **`google-t5/t5-small`** (~60M params, ~60–75 MB quantized) or instruction-tuned **`google/flan-t5-small`** (~80M params; better quality on arbitrary diffs/web text, chunked for its 512-token input window), plus optional external LLM hooks (Ollama / LM Studio / WebLLM) later.

### 3.4 URL Update Scanner & Link-Health Monitor
- **Opt-In Update Watching:** Toggle **Watch** on any individual URL or whole Folder with a configurable schedule (`hourly`, `daily`, `weekly`, custom interval) plus a manual **Scan Now** action.
- **Background Link-Health Audit:** Gentle, low-rate background pass across the library that flags `404` / dead pages, timeouts, and permanent redirects without spamming sites.
- **3-Tier Smart Fetching Pipeline:**
  1. **RSS / Atom Auto-Discovery:** Automatically detects and polls syndication feeds when available (fastest, cleanest signal).
  2. **Lightweight Fetch + Readability / Element Diff (`txiki.js`):** Fetches HTML, strips boilerplate/ads/nav/timestamps via main-content extraction—or targets a specific region via a **Point-and-Click Visual Element Picker (CSS selector)** from the Chrome extension—and triggers only on meaningful changes.
  3. **Fallback for JS-Heavy or Auth-Walled Pages:** Optional per-URL fallback that routes checks through the Chrome Extension (using the active Chrome session) or a transient hidden WebView2 render when plain `fetch()` returns a login wall or empty SPA shell.
- **Alert Trigger Conditions:** Optional per-watch rules such as *text contains / does not contain keyword*, *ignore lines matching regex*, or *numeric threshold* (e.g., price drops below *X*) to eliminate false positives.

### 3.5 Per-Page Status, Alerts & Actions
Every item row displays:
- **Page Favicon** (cached locally)
- **Notification / Status Icon** (Unwatched, Watching, Updated badge, Dead/Error indicator)

Per-URL (or folder-inherited) update actions:
- **Updates Feed & Badge** *(default)* — Marks the item unread with a clean before/after diff.
- **Optional Sound Alert** — Built-in subtle Web Audio chimes or user-supplied `.wav`/`.mp3` files from `./data/sounds/`, with global Mute and Quiet Hours support.
- **Optional Native Windows Toast Notification** — Clicking jumps straight to the diff or opens the URL.
- **Optional Auto-Open in Chrome** — Automatically opens high-priority updated URLs in Chrome, protected by a configurable per-URL cooldown so noisy pages cannot trigger tab storms.

### 3.6 Site Inspection & Previews
- **Cached Reader & Diff Pane:** Selecting any saved tab or bookmark opens a fast, offline-capable readable text snapshot and before/after update diff (also protecting saved content against link rot).
- **Live WebView2 Preview:** Clicking **Live Preview** spawns a dedicated lightweight **TinyJS child WebView2 window (`tiny.win.open`)**. Because it is a real top-level WebView2 navigation rather than an `<iframe>`, it bypasses `X-Frame-Options` restrictions, keeps Chrome completely clean, and releases memory as soon as the preview window closes.

### 3.7 Windowing & Desktop Band Modes (Windows)
Chrome-Band supports switching modes seamlessly from the header bar or Settings:
1. **True Windows AppBar Dock (Left or Right Column):** Registers a desktop AppBar via `SHAppBarMessage` (`txiki.js` FFI) so Windows reserves a dedicated column and maximized windows (including Chrome) automatically fit alongside Chrome-Band without overlap.
2. **Floating Edge-Snap Mode (Left or Right):** Frameless `alwaysOnTop` strip snapped to the monitor edge, with optional collapse/expand handle.
3. **Normal Desktop Window:** Standard movable, resizable window.
4. **Minimize to Taskbar & System Tray:** Minimizes cleanly to the Windows taskbar; closing/hiding sends Chrome-Band to the System Tray so the Chrome bridge, auto-sweep rules, and background URL scanner remain active.

---

## 4. Local Data Model (SQLite — `./data/chrome-band.sqlite`)

| Table | Purpose |
| :--- | :--- |
| `items` | Core records for stashed tabs and bookmark mirrors (`id`, `space` [`inbox`\|`bookmark`], `chrome_bookmark_id`, `url`, `canonical_url`, `title`, `favicon_path`, `folder_id`, `note`, `highlight_text`, `summary`, `snooze_until`, `status`, `created_at`, `last_opened_at`) |
| `folders` | User folders/collections + mirrored Chrome Bookmark folder hierarchy |
| `tags` / `item_tags` | Multi-tag taxonomy and item-to-tag associations |
| `sessions` / `session_tabs` | Named Chrome windows/Tab Groups + rolling auto-saved crash-recovery snapshots (`is_auto_recovery`) |
| `watch_configs` | Per-item/folder scanner rules (`enabled`, `interval_min`, `fetch_mode` [`auto`\|`rss`\|`fetch`\|`extension`], `feed_url`, `css_selector`, `condition_json`, `sound_file`, `toast_enabled`, `auto_open_chrome`, `cooldown_min`, `last_checked_at`, `last_changed_at`, `http_status`) |
| `snapshots` | Cached readable text/Markdown captures, content hashes, and diff history |
| `embeddings` | 384-dim `bge-small-en-v1.5` vectors stored for semantic search & auto-categorization |
| `sweep_rules` | Auto-sweep inactivity thresholds, domain allowlists, pinned-tab exclusions |
| `sync_queue` | Queued Chrome Bookmark CRUD mutations made while Chrome is closed (flushed on reconnect) |
| `settings` | Window/dock mode, pairing token, port, AI toggle/model paths, mute/quiet hours |

---

## 5. Phased Implementation Roadmap

### Phase 1 — Core Foundation (MVP)
- Scaffold TinyJS `v0.83.1` portable app (`tinyjs.json`, SQLite setup, system tray, minimize-to-taskbar).
- Implement `127.0.0.1` WebSocket + HTTP bridge with pairing token authentication.
- Build Chrome-Band MV3 Extension: live open-tabs stream, **Freeze/Discard in place (`chrome.tabs.discard`)**, quick-send & close (with **highlighted text + quick note**), session capture/restore, **rolling crash-recovery snapshots**, and full **bi-directional `chrome.bookmarks` CRUD sync** (including Inbox → Bookmarks move + offline `sync_queue`).
- Build Band UI: **Live Tabs**, **Tab Inbox**, **Bookmarks**, Folders/Tags, URL deduplication, and fast text search.

### Phase 2 — Desktop Band, Scanner & Previews
- Implement Left/Right desktop docking (**Floating Edge-Snap** + **Windows AppBar FFI** `SHAppBarMessage`).
- Build the **URL Update Scanner** (RSS/Atom auto-discovery + Readability diff + **Point-and-Click Visual Element Picker** CSS selectors + **trigger conditions**) and slow **Link-Health Checker**.
- Add **Snooze / "Resurface Later" timers**, per-item **Favicon + Notification Status Icon**, **Sound Alerts**, **Windows Toast Notifications**, and cooldown-protected **Auto-Open in Chrome**.
- Add **Cached Reader / Diff Pane**, **Child WebView2 Live Preview**, and **Auto-Sweep Rules**.

### Phase 3 — Local AI & Polish
- Integrate **`@web-ai-sdk/summarizer`** (Chrome Built-in Summarizer API) in the MV3 extension for 1–10 sentence capture-time page summaries and WebSocket-bridged *"What changed?"* diff summaries.
- Integrate **`bge-small-en-v1.5`** offline embedder in WebView2 (packaged locally inside `./resources/ai/` with zero runtime downloads; loaded into memory only when Semantic Search is enabled) for hybrid semantic search and 1-click folder/tag suggestions across **Live tabs**, **Inbox**, and **Bookmarks**.
- Add pluggable **`SummarizerProvider`** offline fallback (e.g., `google-t5/t5-small` / `flan-t5-small` ONNX via Transformers.js for when Chrome is closed or unsupported).
- Add Chrome-extension fallback for logged-in/JS-heavy URL scans.
- RAM/performance profiling and UI polish.

---

## 6. Future / Post-v1 Backlog (Marked for Later)
- **JSON / API Endpoint Watching & Webhook Alerts:** Monitor raw JSON endpoints via JSONPath and dispatch optional outbound webhooks (Discord, ntfy, Pushover, Slack) for mobile alerts.
- **Automated Rolling DB Backups & Standard Exports:** Auto-rotating daily SQLite backups (`./data/backups/`, keep last 7) plus 1-click export to standard Chrome/Netscape HTML Bookmarks and JSON.
- **Local MCP Server Endpoint:** Optional `127.0.0.1` MCP interface so local AI coding/desktop assistants can query saved tabs, snapshots, and bookmarks directly.

---

## 7. Out of Scope for v1 (Non-Goals)
- Cloud accounts or hosted multi-device sync servers.
- Non-Chromium browser extensions (Firefox/Safari).
- Full-page pixel-by-pixel visual screenshot diffing (text/structural diffing covers 95% of cases at a fraction of storage & RAM cost).
