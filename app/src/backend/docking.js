// Desktop Banding controller for Chrome-Band (txiki.js + TinyJS v0.83.1+).
// Supports:
//   - 'normal'       : standard movable/resizable window
//   - 'float-left'   : always-on-top edge-snapped left column
//   - 'float-right'  : always-on-top edge-snapped right column
//   - 'appbar-left'  : true Windows Desktop AppBar (reserves left screen column via SHAppBarMessage)
//   - 'appbar-right' : true Windows Desktop AppBar (reserves right screen column via SHAppBarMessage)

import { dlopen, defineStruct } from 'tjs:ffi';

const ABM_NEW = 0x00000000;
const ABM_REMOVE = 0x00000001;
const ABM_QUERYPOS = 0x00000002;
const ABM_SETPOS = 0x00000003;

const ABE_LEFT = 0;
const ABE_RIGHT = 2;

const MONITOR_DEFAULTTONEAREST = 2;
const APPBAR_CALLBACK_MSG = 0x0400 + 207; // WM_USER + 207
const TH32CS_SNAPPROCESS = 0x00000002;
const SIZEOF_PROCESSENTRY32 = 304;
const OFFSET_PE32_PID = 8;
const OFFSET_PE32_PPID = 32; // x64 PROCESSENTRY32.th32ParentProcessID offset (after 8-byte ULONG_PTR th32DefaultHeapID)

const MIN_BAND_WIDTH = 340;
const MAX_BAND_WIDTH = 680;
const DEFAULT_BAND_WIDTH = 380;
const DEFAULT_BAND_HEIGHT = 760;

const AppBarDataStruct = defineStruct([
  ['cbSize', 'u32'],
  ['hWnd', 'pointer'],
  ['uCallbackMessage', 'u32'],
  ['uEdge', 'u32'],
  ['left', 'i32'],
  ['top', 'i32'],
  ['right', 'i32'],
  ['bottom', 'i32'],
  ['lParam', 'i64'],
]);

const MonitorInfoStruct = defineStruct([
  ['cbSize', 'u32'],
  ['monLeft', 'i32'],
  ['monTop', 'i32'],
  ['monRight', 'i32'],
  ['monBottom', 'i32'],
  ['workLeft', 'i32'],
  ['workTop', 'i32'],
  ['workRight', 'i32'],
  ['workBottom', 'i32'],
  ['dwFlags', 'u32'],
]);

export function clampBandWidth(w) {
  const n = Math.round(Number(w) || DEFAULT_BAND_WIDTH);
  return Math.max(MIN_BAND_WIDTH, Math.min(MAX_BAND_WIDTH, n));
}

function isNonNullPointer(ptr) {
  if (ptr === null || ptr === undefined || ptr === 0 || ptr === 0n) return false;
  const s = String(ptr).trim().toLowerCase();
  return s !== '' && s !== '0' && s !== '0x0' && s !== '-1' && s !== '0xffffffffffffffff' && s !== '18446744073709551615';
}

function decodeUtf16LeZ(bytes, maxChars) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const limit = Math.min(maxChars, Math.floor(bytes.byteLength / 2));
  let out = '';
  for (let i = 0; i < limit; i++) {
    const code = dv.getUint16(i * 2, true);
    if (code === 0) break;
    out += String.fromCharCode(code);
  }
  return out;
}

export function matchesMainBandTitle(winTitle, titlePrefix = 'Chrome-Band') {
  const t = String(winTitle || '').trim();
  if (!t || t.startsWith(`${titlePrefix} Preview`)) return false;
  return (
    t === titlePrefix ||
    t.startsWith(`${titlePrefix} `) ||
    t.startsWith(`${titlePrefix}—`) ||
    t.startsWith(`${titlePrefix}-`)
  );
}

export function isExcludedBrowserClass(className) {
  const c = String(className || '').trim();
  // Never match a full Chrome/Edge/Firefox browser window whose active tab happens to mention Chrome-Band!
  return c === 'Chrome_WidgetWin_1' || c === 'Chrome_WidgetWin_0' || c === 'MozillaWindowClass';
}

export class WindowsAppBarFFI {
  constructor() {
    this.available = false;
    this.kernel32 = null;
    this.user32 = null;
    this.shell32 = null;
    this.registeredHwnd = null;
    this.cachedMainHwnd = null;

    const isWin =
      (typeof tjs !== 'undefined' && (tjs.env?.OS === 'Windows_NT' || /^win/i.test(String(tjs.platform || '')))) ||
      (typeof navigator !== 'undefined' && /win/i.test(String(navigator.platform || '')));
    if (!isWin) return;

    try {
      this.kernel32 = dlopen('kernel32.dll', {
        GetCurrentProcessId: { args: [], returns: 'u32' },
        CreateToolhelp32Snapshot: { args: ['u32', 'u32'], returns: 'pointer' },
        Process32First: { args: ['pointer', 'buffer'], returns: 'i32' },
        Process32Next: { args: ['pointer', 'buffer'], returns: 'i32' },
        CloseHandle: { args: ['pointer'], returns: 'i32' },
      });
      this.user32 = dlopen('user32.dll', {
        FindWindowExW: { args: ['pointer', 'pointer', 'pointer', 'pointer'], returns: 'pointer' },
        GetWindowThreadProcessId: { args: ['pointer', 'buffer'], returns: 'u32' },
        IsWindow: { args: ['pointer'], returns: 'i32' },
        IsWindowVisible: { args: ['pointer'], returns: 'i32' },
        GetWindowTextW: { args: ['pointer', 'buffer', 'i32'], returns: 'i32' },
        GetClassNameW: { args: ['pointer', 'buffer', 'i32'], returns: 'i32' },
        GetWindowRect: { args: ['pointer', 'buffer'], returns: 'i32' },
        MonitorFromWindow: { args: ['pointer', 'u32'], returns: 'pointer' },
        GetMonitorInfoA: { args: ['pointer', 'buffer'], returns: 'i32' },
        MoveWindow: { args: ['pointer', 'i32', 'i32', 'i32', 'i32', 'i32'], returns: 'i32' },
        GetDpiForWindow: { args: ['pointer'], returns: 'u32' },
      });
      this.shell32 = dlopen('shell32.dll', {
        SHAppBarMessage: { args: ['u32', 'buffer'], returns: 'u64' },
      });
      this.available = true;
    } catch {
      this.available = false;
    }
  }

  // In TinyJS v0.83.1, the backend runs in `chrome-band.exe` while the Win32 WebView2 HWND
  // is owned by the parent `launcher.exe` process (or in dev mode, a child `launcher` process).
  // Collect our own PID, parent PID, and direct child PIDs so we recognize our launcher HWND reliably.
  _getProcessFamilyPids() {
    const family = new Set();
    const k32 = this.kernel32?.symbols;
    if (!k32?.GetCurrentProcessId) return family;
    const myPid = k32.GetCurrentProcessId();
    if (!myPid) return family;
    family.add(myPid);

    if (!k32.CreateToolhelp32Snapshot) return family;
    let hSnap = null;
    try {
      hSnap = k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
      if (!isNonNullPointer(hSnap)) return family;
      const entryBuf = new Uint8Array(SIZEOF_PROCESSENTRY32);
      const dv = new DataView(entryBuf.buffer);
      dv.setUint32(0, SIZEOF_PROCESSENTRY32, true);
      let ok = k32.Process32First(hSnap, entryBuf);
      while (ok) {
        const pid = dv.getUint32(OFFSET_PE32_PID, true);
        const ppid = dv.getUint32(OFFSET_PE32_PPID, true);
        if (pid === myPid && ppid > 0) {
          family.add(ppid);
        } else if (ppid === myPid && pid > 0) {
          family.add(pid);
        }
        dv.setUint32(0, SIZEOF_PROCESSENTRY32, true);
        ok = k32.Process32Next(hSnap, entryBuf);
      }
    } catch {
      // ignore snapshot failure
    } finally {
      if (isNonNullPointer(hSnap)) {
        try { k32.CloseHandle(hSnap); } catch {}
      }
    }
    return family;
  }

  _readWindowTitleW(hwnd) {
    const u32 = this.user32?.symbols;
    if (!u32?.GetWindowTextW || !isNonNullPointer(hwnd)) return '';
    const buf = new Uint8Array(520);
    const len = u32.GetWindowTextW(hwnd, buf, 256);
    if (len <= 0) return '';
    return decodeUtf16LeZ(buf, len);
  }

  _readWindowClassW(hwnd) {
    const u32 = this.user32?.symbols;
    if (!u32?.GetClassNameW || !isNonNullPointer(hwnd)) return '';
    const buf = new Uint8Array(260);
    const len = u32.GetClassNameW(hwnd, buf, 128);
    if (len <= 0) return '';
    return decodeUtf16LeZ(buf, len);
  }

  _readWindowRectPx(hwnd) {
    const u32 = this.user32?.symbols;
    if (!u32?.GetWindowRect || !isNonNullPointer(hwnd)) return null;
    const buf = new Uint8Array(16);
    if (!u32.GetWindowRect(hwnd, buf)) return null;
    const dv = new DataView(buf.buffer);
    return {
      left: dv.getInt32(0, true),
      top: dv.getInt32(4, true),
      right: dv.getInt32(8, true),
      bottom: dv.getInt32(12, true),
    };
  }

  findMainHwnd(titlePrefix = 'Chrome-Band', winState = null) {
    if (!this.available) return null;
    const u32 = this.user32.symbols;

    // 1. Fast path: reuse cached HWND if it is still valid and titled "Chrome-Band..."
    if (isNonNullPointer(this.cachedMainHwnd) && u32.IsWindow?.(this.cachedMainHwnd)) {
      const cachedTitle = this._readWindowTitleW(this.cachedMainHwnd);
      if (matchesMainBandTitle(cachedTitle, titlePrefix)) {
        return this.cachedMainHwnd;
      }
    }

    // 2. Enumerate visible top-level HWNDs using UTF-16LE GetWindowTextW (handles Unicode em-dash telemetry titles)
    try {
      const familyPids = this._getProcessFamilyPids();
      const pidBuf = new Uint8Array(4);
      const pidView = new DataView(pidBuf.buffer);
      let coordCandidate = null;

      let cur = null;
      for (let guard = 0; guard < 4096; guard++) {
        cur = u32.FindWindowExW(null, cur, null, null);
        if (!isNonNullPointer(cur)) break;
        if (!u32.IsWindowVisible(cur)) continue;

        const winTitle = this._readWindowTitleW(cur);
        if (!matchesMainBandTitle(winTitle, titlePrefix)) continue;

        const clsName = this._readWindowClassW(cur);
        if (isExcludedBrowserClass(clsName)) continue;

        pidView.setUint32(0, 0, true);
        u32.GetWindowThreadProcessId(cur, pidBuf);
        const winPid = pidView.getUint32(0, true);

        // Exact match on our backend/launcher process family!
        if (winPid > 0 && familyPids.has(winPid)) {
          this.cachedMainHwnd = cur;
          return cur;
        }

        // Secondary match: screen coordinates align with TinyJS app.win.getState()
        if (!coordCandidate && winState && Number.isFinite(winState.x) && Number.isFinite(winState.y)) {
          const rect = this._readWindowRectPx(cur);
          const dpi = u32.GetDpiForWindow?.(cur) || 96;
          const scale = dpi / 96;
          if (rect) {
            const dxLogical = Math.abs(rect.left - winState.x);
            const dyLogical = Math.abs(rect.top - winState.y);
            const dxScaled = Math.abs(rect.left - Math.round(winState.x * scale));
            const dyScaled = Math.abs(rect.top - Math.round(winState.y * scale));
            if ((dxLogical <= 48 && dyLogical <= 48) || (dxScaled <= 48 && dyScaled <= 48)) {
              coordCandidate = cur;
            }
          }
        }
      }

      if (isNonNullPointer(coordCandidate)) {
        this.cachedMainHwnd = coordCandidate;
        return coordCandidate;
      }
    } catch {
      // If neither process family nor window coordinates matched, fall back cleanly to Floating Edge-Snap
    }
    return null;
  }

  getMonitorWorkRectPx(hwnd) {
    if (!this.available || !isNonNullPointer(hwnd)) return null;
    const hMon = this.user32.symbols.MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
    if (!isNonNullPointer(hMon)) return null;
    const buf = MonitorInfoStruct.pack({
      cbSize: MonitorInfoStruct.size,
      monLeft: 0,
      monTop: 0,
      monRight: 0,
      monBottom: 0,
      workLeft: 0,
      workTop: 0,
      workRight: 0,
      workBottom: 0,
      dwFlags: 0,
    });
    const ok = this.user32.symbols.GetMonitorInfoA(hMon, buf);
    if (!ok) return null;
    const info = MonitorInfoStruct.unpack(buf);
    const dpi = this.user32.symbols.GetDpiForWindow(hwnd) || 96;
    return {
      monitor: {
        left: info.monLeft,
        top: info.monTop,
        right: info.monRight,
        bottom: info.monBottom,
      },
      work: {
        left: info.workLeft,
        top: info.workTop,
        right: info.workRight,
        bottom: info.workBottom,
      },
      scale: dpi / 96,
    };
  }

  unregister() {
    if (!this.available || !isNonNullPointer(this.registeredHwnd)) return false;
    try {
      const buf = AppBarDataStruct.pack({
        cbSize: AppBarDataStruct.size,
        hWnd: this.registeredHwnd,
        uCallbackMessage: 0,
        uEdge: 0,
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
        lParam: 0n,
      });
      this.shell32.symbols.SHAppBarMessage(ABM_REMOVE, buf);
    } catch {
      // ignore cleanup error
    }
    this.registeredHwnd = null;
    return true;
  }

  registerAndPosition({ title = 'Chrome-Band', side = 'right', logicalWidth = DEFAULT_BAND_WIDTH, winState = null }) {
    if (!this.available) return { ok: false, reason: 'Windows FFI unavailable' };
    const hwnd = this.findMainHwnd(title, winState);
    if (!isNonNullPointer(hwnd)) return { ok: false, reason: 'Could not locate Chrome-Band window handle' };

    // Remove previous AppBar reservation first so GetMonitorInfo returns the full un-shrunk work area!
    if (isNonNullPointer(this.registeredHwnd)) {
      this.unregister();
    }

    const mon = this.getMonitorWorkRectPx(hwnd);
    if (!mon) return { ok: false, reason: 'Could not query monitor work area' };

    const uEdge = side === 'left' ? ABE_LEFT : ABE_RIGHT;
    const widthPx = Math.round(clampBandWidth(logicalWidth) * (mon.scale || 1));

    // 1. Register the AppBar with Windows Shell
    const newBuf = AppBarDataStruct.pack({
      cbSize: AppBarDataStruct.size,
      hWnd: hwnd,
      uCallbackMessage: APPBAR_CALLBACK_MSG,
      uEdge,
      left: 0,
      top: 0,
      right: 0,
      bottom: 0,
      lParam: 0n,
    });
    const regResult = this.shell32.symbols.SHAppBarMessage(ABM_NEW, newBuf);
    if (!regResult) {
      return { ok: false, reason: 'Windows Shell rejected ABM_NEW' };
    }
    this.registeredHwnd = hwnd;

    // 2. Ask Windows Shell for approved position along left or right edge
    const desiredLeft = side === 'left' ? mon.work.left : mon.work.right - widthPx;
    const desiredRight = side === 'left' ? mon.work.left + widthPx : mon.work.right;

    const queryBuf = AppBarDataStruct.pack({
      cbSize: AppBarDataStruct.size,
      hWnd: hwnd,
      uCallbackMessage: APPBAR_CALLBACK_MSG,
      uEdge,
      left: desiredLeft,
      top: mon.work.top,
      right: desiredRight,
      bottom: mon.work.bottom,
      lParam: 0n,
    });
    this.shell32.symbols.SHAppBarMessage(ABM_QUERYPOS, queryBuf);
    const q = AppBarDataStruct.unpack(queryBuf);

    // Preserve exact desired band width inside Windows's approved bounds
    const finalLeft = side === 'left' ? q.left : q.right - widthPx;
    const finalRight = side === 'left' ? q.left + widthPx : q.right;

    // 3. Commit the reserved AppBar column (Windows shifts maximized windows automatically!)
    const setBuf = AppBarDataStruct.pack({
      cbSize: AppBarDataStruct.size,
      hWnd: hwnd,
      uCallbackMessage: APPBAR_CALLBACK_MSG,
      uEdge,
      left: finalLeft,
      top: q.top,
      right: finalRight,
      bottom: q.bottom,
      lParam: 0n,
    });
    this.shell32.symbols.SHAppBarMessage(ABM_SETPOS, setBuf);
    const finalRect = AppBarDataStruct.unpack(setBuf);

    // 4. Move the actual HWND tightly into the reserved AppBar rectangle and verify success (R15)
    const w = Math.max(300, finalRect.right - finalRect.left);
    const h = Math.max(400, finalRect.bottom - finalRect.top);
    const moved = this.user32.symbols.MoveWindow(hwnd, finalRect.left, finalRect.top, w, h, 1);
    if (!moved) {
      this.unregister();
      return { ok: false, reason: 'Windows MoveWindow failed while positioning AppBar' };
    }

    return {
      ok: true,
      rect: { left: finalRect.left, top: finalRect.top, width: w, height: h },
    };
  }

  close() {
    this.unregister();
    try { this.kernel32?.close(); } catch {}
    try { this.user32?.close(); } catch {}
    try { this.shell32?.close(); } catch {}
    this.kernel32 = null;
    this.user32 = null;
    this.shell32 = null;
    this.cachedMainHwnd = null;
    this.available = false;
  }
}

export class DesktopBandController {
  constructor({ db, app }) {
    this.db = db;
    this.app = app;
    this.appBar = new WindowsAppBarFFI();
    this.currentMode = db.getSetting('dock_mode', 'normal');
    this.preferredStyle = db.getSetting('dock_style', 'appbar'); // 'appbar' | 'float'
    this.bandWidth = clampBandWidth(db.getSetting('dock_width', String(DEFAULT_BAND_WIDTH)));
    this.activeAppBarMode = null;
  }

  getState() {
    return {
      mode: this.currentMode,
      style: this.preferredStyle,
      width: this.bandWidth,
      appBarSupported: this.appBar.available,
    };
  }

  // TinyJS v0.83.1 exposes screens() & screenAt() directly on backend `app` (not `app.system`).
  // Support both `app.screens()` and legacy `app.system.screens()` seamlessly.
  async _listScreens() {
    if (typeof this.app?.screens === 'function') {
      return this.app.screens();
    }
    if (typeof this.app?.system?.screens === 'function') {
      return this.app.system.screens();
    }
    return [];
  }

  async _findScreenAt(x, y) {
    if (typeof this.app?.screenAt === 'function') {
      return this.app.screenAt(x, y);
    }
    if (typeof this.app?.system?.screenAt === 'function') {
      return this.app.system.screenAt(x, y);
    }
    return null;
  }

  async _getActiveScreen() {
    const screens = await this._listScreens().catch(() => []);
    if (!screens || screens.length === 0) return null;
    const st = await this.app.win.getState().catch(() => null);
    if (st) {
      const cx = st.x + Math.round((st.outerWidth || st.width || 380) / 2);
      const cy = st.y + Math.round((st.outerHeight || st.height || 600) / 2);
      const hit = await this._findScreenAt(cx, cy).catch(() => null);
      if (hit) return hit;
    }
    return screens.find((s) => s.primary) || screens[0];
  }

  async _saveNormalBoundsIfCurrentlyNormal() {
    if (this.currentMode !== 'normal') return null;
    const st = await this.app.win.getState().catch(() => null);
    if (st && st.width >= 340 && st.height >= 480) {
      this.db.setSetting(
        'normal_bounds',
        JSON.stringify({ x: st.x, y: st.y, width: st.width, height: st.height })
      );
    }
    return st;
  }

  async _applyFloatEdge(side) {
    const screen = await this._getActiveScreen();
    if (!screen) throw new Error('No display found');
    const vis = screen.visible || screen;
    const st = await this.app.win.getState().catch(() => null);

    const decoW = st && st.outerWidth ? Math.max(0, st.outerWidth - st.width) : 0;
    const decoH = st && st.outerHeight ? Math.max(0, st.outerHeight - st.height) : 0;

    const targetOuterW = Math.min(this.bandWidth, Math.floor(vis.width * 0.6));
    const pageW = Math.max(MIN_BAND_WIDTH, targetOuterW - decoW);
    const pageH = Math.max(480, vis.height - decoH);
    const x = side === 'left' ? vis.x : vis.x + vis.width - (pageW + decoW);
    const y = vis.y;

    await Promise.resolve(this.app.win.setAlwaysOnTop(true)).catch(() => {});
    await Promise.resolve(this.app.win.setSize(pageW, pageH)).catch(() => {});
    await Promise.resolve(this.app.win.setPosition(x, y)).catch(() => {});
  }

  async setMode(mode, { width = null, persist = true } = {}) {
    const valid = new Set(['normal', 'float-left', 'float-right', 'appbar-left', 'appbar-right']);
    if (!valid.has(mode)) throw new Error(`Unsupported dock mode: ${mode}`);

    if (width != null) {
      this.bandWidth = clampBandWidth(width);
      if (persist) this.db.setSetting('dock_width', String(this.bandWidth));
    }

    const prevWinState =
      (await this._saveNormalBoundsIfCurrentlyNormal()) ||
      (await this.app.win.getState().catch(() => null));

    let effectiveMode = mode;
    let note = '';
    let fallbackReason = '';

    if (mode === 'normal') {
      this.appBar.unregister();
      this.activeAppBarMode = null;
      await Promise.resolve(this.app.win.setAlwaysOnTop(false)).catch(() => {});

      let restored = false;
      const savedRaw = this.db.getSetting('normal_bounds', '');
      if (savedRaw) {
        try {
          const b = JSON.parse(savedRaw);
          if (b.width >= 340 && b.height >= 480) {
            await Promise.resolve(this.app.win.setSize(b.width, b.height)).catch(() => {});
            await Promise.resolve(this.app.win.setPosition(b.x, b.y)).catch(() => {});
            restored = true;
          }
        } catch {
          // ignore corrupt saved bounds
        }
      }
      if (!restored) {
        await Promise.resolve(this.app.win.setSize(DEFAULT_BAND_WIDTH, DEFAULT_BAND_HEIGHT)).catch(() => {});
        await Promise.resolve(this.app.win.center?.()).catch(() => {});
      }
      await Promise.resolve(this.app.win.ensureOnScreen()).catch(() => {});
    } else if (mode === 'float-left' || mode === 'float-right') {
      this.appBar.unregister();
      this.activeAppBarMode = null;
      await this._applyFloatEdge(mode === 'float-left' ? 'left' : 'right');
    } else if (mode === 'appbar-left' || mode === 'appbar-right') {
      const side = mode === 'appbar-left' ? 'left' : 'right';
      const res = this.appBar.registerAndPosition({
        title: 'Chrome-Band',
        side,
        logicalWidth: this.bandWidth,
        winState: prevWinState,
      });
      if (res.ok) {
        this.activeAppBarMode = mode;
        await Promise.resolve(this.app.win.setAlwaysOnTop(true)).catch(() => {});
      } else {
        // Graceful fallback to Floating Edge-Snap if Windows Shell or MoveWindow fails (R15)
        this.appBar.unregister();
        this.activeAppBarMode = null;
        effectiveMode = side === 'left' ? 'float-left' : 'float-right';
        fallbackReason = res.reason || 'AppBar positioning failed';
        note = `AppBar fallback (${fallbackReason}) — using Floating Edge-Snap`;
        await this._applyFloatEdge(side);
      }
    }

    this.currentMode = effectiveMode;
    if (persist) {
      this.db.setSetting('dock_mode', effectiveMode);
      if (effectiveMode.startsWith('appbar-')) {
        this.preferredStyle = 'appbar';
        this.db.setSetting('dock_style', 'appbar');
      } else if (effectiveMode.startsWith('float-')) {
        this.preferredStyle = 'float';
        this.db.setSetting('dock_style', 'float');
      }
    }

    return { ...this.getState(), note, fallbackReason };
  }

  async setPreferredStyle(style) {
    if (style !== 'appbar' && style !== 'float') throw new Error('Invalid dock style');
    this.preferredStyle = style;
    this.db.setSetting('dock_style', style);

    // If currently docked to left or right, immediately switch to the new style on the same edge!
    if (this.currentMode.endsWith('-left')) {
      return this.setMode(`${style}-left`);
    }
    if (this.currentMode.endsWith('-right')) {
      return this.setMode(`${style}-right`);
    }
    return this.getState();
  }

  async setBandWidth(width) {
    this.bandWidth = clampBandWidth(width);
    this.db.setSetting('dock_width', String(this.bandWidth));
    if (this.currentMode !== 'normal') {
      return this.setMode(this.currentMode, { width: this.bandWidth, persist: true });
    }
    return this.getState();
  }

  // Release Windows AppBar reservation whenever minimized/hidden so Chrome gets full screen back!
  suspendAppBar() {
    if (this.activeAppBarMode) {
      this.appBar.unregister();
      this.activeAppBarMode = null;
    }
  }

  // Re-claim AppBar when restored/shown if docked in AppBar mode
  async resumeIfNeeded() {
    if ((this.currentMode === 'appbar-left' || this.currentMode === 'appbar-right') && !this.activeAppBarMode) {
      await this.setMode(this.currentMode, { persist: false }).catch(() => {});
    }
  }

  async applySavedModeOnStartup() {
    if (this.currentMode && this.currentMode !== 'normal') {
      // Tiny delay so the native Win32 HWND is fully created and titled before FindWindowExW
      setTimeout(() => {
        this.setMode(this.currentMode, { persist: false }).catch(() => {});
      }, 280);
    }
  }

  cleanup() {
    this.appBar.close();
    this.activeAppBarMode = null;
  }
}
