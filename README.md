<p align="center">
  <img src="app/src/frontend/assets/logo.png" alt="Chrome-Band Logo" width="84" />
</p>

<h1 align="center">Chrome-Band</h1>

<p align="center">
  <strong>A 100% portable, local-first Windows Desktop Band &amp; Chrome MV3 companion that kills Chrome tab RAM bloat, syncs bookmarks live in both directions, monitors URLs for updates, and runs local AI search &amp; summarization completely offline.</strong>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="License: Apache 2.0" /></a>
  <img src="https://img.shields.io/badge/Platform-Windows_10%2F11_(Portable)-0078D6?logo=windows" alt="Windows Portable" />
  <img src="https://img.shields.io/badge/Chrome-MV3_Extension-4285F4?logo=googlechrome&logoColor=white" alt="Chrome MV3" />
  <img src="https://img.shields.io/badge/AI-100%25_Local_%26_Offline-10b981" alt="100% Local AI" />
  <a href="https://buymeacoffee.com/tenuvahdesigns"><img src="https://img.shields.io/badge/Buy_Me_a_Coffee-tenuvahdesigns-FFDD00?logo=buy-me-a-coffee&logoColor=black" alt="Buy Me a Coffee" /></a>
</p>

---

## Why Chrome-Band?

Keeping dozens or hundreds of Google Chrome tabs open consumes gigabytes of RAM, slows down your system, and turns your browser into a fragile to-do list. Cloud bookmark managers lock your links behind accounts and subscriptions, while browser-only tab extensions vanish if Chrome crashes or stay stuck inside a single Chrome window.

**Chrome-Band** solves this with a lightweight, standalone **Windows Desktop Band** (built on [TinyJS](https://github.com/tarwin/tinyjsapp) + WebView2 + SQLite) paired with a **Chrome Manifest V3 extension** over `127.0.0.1` — **100% portable**, **zero Windows Registry edits**, **zero cloud accounts**, and **zero API keys**.

<p align="center">
  <img src="docs/screenshots/desktop-band-overview.png" alt="Chrome-Band Desktop Band Overview — Live Chrome Tabs, Subfolder-Aware Smart Sort, and URL Update Scanner" width="100%" />
</p>

---

## Key Features

### Live Chrome Tab Control & RAM Relief
- **Instant Live Tab Stream:** View every open Chrome window, tab, and Chrome Tab Group in real time inside a slim dockable desktop sidebar (`340×480` minimum).
- **One-Click RAM Offload:** **Freeze/Sleep (`Zzz`)** tabs in place (`chrome.tabs.discard`), **Stash & Close** (`Alt+Shift+S` or button) after verified SQLite commit, or **Sweep** an entire window/group into a restorable session.
- **Safe Deduplication & Auto-Sweep:** Preview exact-URL duplicates (protecting pinned & active tabs and re-verifying live URLs before closing) and configure optional Auto-Sweep rules for stale untouched tabs with domain allowlists.
- **Rolling Crash Recovery:** Automatically captures up to 15 rolling recovery snapshots preserving exact URLs, pinned flags, windows, and distinct Chrome Tab Groups.

### Inbox Tree, Live Bi-Directional Bookmarks & Subfolder-Aware Smart Sort
- **Tab Inbox Tree:** Organize stashed tabs into nested folders with a protected **`📥 Unsorted`** inbox, pointer-based drag-and-drop, right-click menus, A→Z auto-sorting, notes, highlights, and tags.
- **Live 1:1 Chrome Bookmarks CRUD:** Create, rename, drag-move, and delete bookmarks and nested folders inside Chrome-Band and watch Chrome update immediately (and vice versa), with an atomic offline sync queue and large-removal safety quarantine.
- **Subfolder-Aware AI Smart Sort:** Right-click any Live tab or Unsorted link → **🧠 Smart Sort** to see the top 1–3 matching Inbox folders **and nested subfolders** (e.g. `📂 Hardware / Power Electronics`), then choose **Move (OK)**, **+ New Folder** (with suggested short name & parent folder picker), or **Cancel**.

### URL Update Scanner, Offline Reader & Child WebView2 Live Preview
- **3-Tier URL Update Scanner:** Monitor any stashed link or bookmark for updates via **RSS/Atom auto-discovery**, **Readability text extraction**, **CSS Visual Element Picker** (`🎯 Pick in Chrome`), or **Chrome Session (Auth)** mode.
- **Smart Alerts & Snooze:** Trigger on any change, text match, numeric price drop, or ignore-regex filter; notify via built-in or custom `./data/sounds/*.wav|.mp3` chimes, Windows Toasts, Quiet Hours, cooldown-protected Auto-Open, and 1-click **Snooze / Resurface Later** timers.
- **Independent Link-Health Checker:** Fair round-robin broken-link (404) auditing decoupled from watch baselines and schedules.
- **Offline Reader & Before/After Diff Window:** Resizable standalone reader (up to 200% via lower-right grip) archiving clean readable snapshots against link rot, plus a **🌐 Live Preview** child WebView2 window that bypasses `X-Frame-Options` and frees RAM on close.

<p align="center">
  <img src="docs/screenshots/offline-reader-and-settings.png" alt="Chrome-Band Offline Reader with Local AI Summary and Portable Settings with Open Extension Folder Helper" width="100%" />
</p>

### 100% Local & Offline AI (Zero Cloud, Zero Downloads)
- **Pluggable Local Summarizer (1–10 sentences, TL;DR or Key Points):**
  - **Primary (Online — Chrome Built-in Gemini Nano):** Uses 0 MB inside Chrome-Band when Chrome is connected.
  - **Packaged Offline Fallback (`Xenova/flan-t5-small` ONNX):** Pre-packaged inside `./resources/ai/` (never downloads at runtime), works offline with Chrome closed, and **automatically unloads from RAM after 2 minutes idle**.
  - **Off:** Pure zero-AI mode.
- **Packaged Offline Semantic Search (`Xenova/bge-small-en-v1.5` ONNX):**
  - Pre-packaged locally and stays **unloaded (0 MB RAM)** until toggled ON in Settings.
  - Powers **Hybrid `Ctrl+K` Search** and 1-click folder/tag suggestion chips across Live tabs, Inbox, and Bookmarks using compact SQLite `Float32Array` BLOB embeddings.

### Windows Desktop Band Docking & Privacy-First Design
- **True Windows AppBar Docking:** Dock Chrome-Band to the **Left** or **Right** desktop edge (`SHAppBarMessage`) so maximized Chrome windows never overlap it, or choose **Floating Edge-Snap** or **Normal Window** mode. Automatically releases screen space when minimized to the System Tray.
- **Local-First Privacy Controls:** Zero external requests for private/local hostnames, opt-in Google favicon fallback (off by default), optional strict **Offline / No Background Network** toggle, and single-profile ownership protection.

<p align="center">
  <img src="docs/screenshots/extension-popup.png" alt="Chrome-Band Chrome MV3 Extension Popup with Highlight Capture and Optional Gemini Nano Summarizer" width="380" />
</p>

---

## Installation Guide (100% Portable — No Chrome Web Store Required)

### Prerequisites (Building from Source)
- **Windows 10 / 11** (WebView2 Runtime is built into Windows)
- **Google Chrome** (for the companion MV3 extension)
- **Node.js 22+** & **pnpm**
- **[TinyJS CLI v0.86.0+](https://github.com/tarwin/tinyjsapp/releases)** installed on your `PATH`

### 1. Clone & Build Portable Release

```bash
git clone https://github.com/sckid1108/Chrome-Band.git
cd Chrome-Band
pnpm install
pnpm run build:release
```

This compiles both CSS bundles and builds a clean, self-contained portable folder at `app/dist/`:

```text
app/dist/
├── chrome-band.exe      # Portable desktop executable (no installer, no ~/.tjs unpacking, no registry edits)
├── launcher.exe         # Native WebView2 window launcher
├── app-files/           # Plain app JS & HTML files beside the exe (TinyJS v0.86.0+ — required)
├── extension/           # Portable Chrome MV3 extension ready to drag-and-drop
├── resources/           # Tray icon & packaged offline AI ONNX runtimes/models
└── data/                # Self-contained portable data (SQLite DB, isolated localStorage/cookies, favicons, logs, sounds)
```

### 2. Launch Chrome-Band & Install the Extension (Guided 1-Click Helper)

1. Launch **`app/dist/chrome-band.exe`**.
2. Click the **⚙ Settings** button in the top-right corner of Chrome-Band.
3. Click **📂 Open Extension Folder** inside the **Chrome Extension Bridge** card:
   - Chrome-Band automatically opens **`chrome://extensions`** in Google Chrome **and** opens Windows Explorer right to `./extension`.
4. Turn on **Developer mode** (toggle in the top-right corner of `chrome://extensions`).
5. **Drag and drop** the `extension` folder from Explorer into Chrome (or click **Load unpacked** and select `extension`).
6. Click **Copy** next to the **Pairing Token** in Chrome-Band Settings, open the Chrome-Band extension icon in Chrome, paste the token, and click **Test & Connect**.

Your token is saved permanently on both sides so Chrome-Band **auto-pairs automatically on every startup** (unless you explicitly click **New Token**).

---

## Development & Testing

```bash
# Run the full automated regression suite (61 tests)
pnpm test

# Run the live WebView2 + txiki.js end-to-end desktop test suite (TinyJS v0.85.0)
pnpm run test:e2e

# Rebuild Tailwind CSS v4 + daisyUI v5 bundles (app + extension)
pnpm run css:all

# Build development binary (DevTools enabled) without touching app/dist/data/
pnpm run build:app

# Build production release binary (DevTools disabled) in isolated staging
pnpm run build:release

# Package verified portable release archive (includes app-files/, zero user data)
pnpm run package:portable

# Clean any legacy ~/.tjs unpacked copies from older TinyJS (<=0.85) builds
pnpm run clean:cache
```

### Project Structure

```text
Chrome-Band/
├── app/
│   ├── src/
│   │   ├── backend/         # TinyJS / txiki.js backend (SQLite DB, bridge, scanner, docking, favicons, sounds)
│   │   └── frontend/        # Vanilla ES Modules + Tailwind v4 + daisyUI v5 (Band UI, Offline Reader, AI Web Worker)
│   ├── assets/              # App icon (icon.ico)
│   ├── resources/           # Packaged tray icon & offline ONNX models (bge-small-en-v1.5, flan-t5-small)
│   └── tinyjs.json          # Portable TinyJS app manifest
├── extension/               # Chrome Manifest V3 extension (service worker, popup, offscreen Gemini Nano worker)
├── scripts/
│   ├── build.ps1            # Isolated staged portable build & publish pipeline
│   └── test-review-fixes.mjs # Automated regression test suite
├── docs/screenshots/        # README UI screenshots
├── PRODUCT_DEFINITION.md    # Full product specification & architecture
├── LICENSE                  # Apache License 2.0
└── .github/FUNDING.yml      # GitHub Sponsorship configuration
```

---

## Support Chrome-Band

If Chrome-Band saves you RAM, time, or lost tabs, you can support ongoing development by Tenuvah Designs:

<a href="https://buymeacoffee.com/tenuvahdesigns">
  <img src="https://img.shields.io/badge/Buy_Me_a_Coffee-Support_Tenuvah_Designs-FFDD00?style=for-the-badge&logo=buy-me-a-coffee&logoColor=black" alt="Buy Me a Coffee — tenuvahdesigns" />
</a>

---

## License

Licensed under the **Apache License, Version 2.0**. See [LICENSE](LICENSE) for full details.
