// Desktop Banding controller for Chrome-Band (txiki.js + TinyJS).
// Supports:
//   - 'normal'       : standard movable/resizable window
//   - 'float-left'   : frameless/always-on-top edge-snapped left column
//   - 'float-right'  : frameless/always-on-top edge-snapped right column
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

const MIN_BAND_WIDTH = 340;
const MAX_BAND_WIDTH = 680;
const DEFAULT_BAND_WIDTH = 380;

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

function clampBandWidth(w) {
  const n = Math.round(Number(w) || DEFAULT_BAND_WIDTH);
  return Math.max(MIN_BAND_WIDTH, Math.min(MAX_BAND_WIDTH, n));
}

class WindowsAppBarFFI {
  constructor() {
    this.available = false;
    this.kernel32 = null;
    this.user32 = null;
    this.shell32 = null;
    this.registeredHwnd = null;

    const isWin =
      (typeof tjs !== 'undefined' && (tjs.env?.OS === 'Windows_NT' || /^win/i.test(String(tjs.platform || '')))) ||
      (typeof navigator !== 'undefined' && /win/i.test(String(navigator.platform || '')));
    if (!isWin) return;

    try {
      this.kernel32 = dlopen('kernel32.dll', {
        GetCurrentProcessId: { args: [], returns: 'u32' },
      });
      this.user32 = dlopen('user32.dll', {
        FindWindowA: { args: ['pointer', 'string'], returns: 'pointer' },
        FindWindowExA: { args: ['pointer', 'pointer', 'pointer', 'pointer'], returns: 'pointer' },
        GetWindowThreadProcessId: { args: ['pointer', 'buffer'], returns: 'u32' },
        IsWindowVisible: { args: ['pointer'], returns: 'i32' },
        GetWindowTextA: { args: ['pointer', 'buffer', 'i32'], returns: 'i32' },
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

  // Locate our own process's main visible top-level window by PID + title prefix ("Chrome-Band"),
  // so dynamic live CPU/RAM telemetry in the title bar never breaks Windows AppBar docking
  // and never matches child windows ("Offline Reader — ...") or external processes.
  findMainHwnd(titlePrefix = 'Chrome-Band') {
    if (!this.available) return null;
    try {
      const myPid = this.kernel32?.symbols?.GetCurrentProcessId?.() || 0;
      const u32 = this.user32.symbols;
      if (myPid && u32.FindWindowExA && u32.GetWindowThreadProcessId && u32.GetWindowTextA) {
        const pidBuf = new Uint8Array(4);
        const pidView = new DataView(pidBuf.buffer);
        const titleBuf = new Uint8Array(260);
        let cur = null;
        for (let guard = 0; guard < 2048; guard++) {
          cur = u32.FindWindowExA(null, cur, null, null);
          if (!cur || String(cur) === '0') break;
          pidView.setUint32(0, 0, true);
          u32.GetWindowThreadProcessId(cur, pidBuf);
          if (pidView.getUint32(0, true) !== myPid) continue;
          if (!u32.IsWindowVisible(cur)) continue;
          titleBuf.fill(0);
          const len = u32.GetWindowTextA(cur, titleBuf, 256);
          if (len <= 0) continue;
          let winTitle = '';
          for (let i = 0; i < len && titleBuf[i] !== 0; i++) {
            winTitle += String.fromCharCode(titleBuf[i]);
          }
          if (winTitle === titlePrefix || winTitle.startsWith(`${titlePrefix} `)) {
            return cur;
          }
        }
      }
    } catch {
      // Fall back to exact FindWindowA below
    }
    const hwnd = this.user32.symbols.FindWindowA(null, titlePrefix);
    return hwnd && String(hwnd) !== '0' ? hwnd : null;
  }

  getMonitorWorkRectPx(hwnd) {
    if (!this.available || !hwnd) return null;
    const hMon = this.user32.symbols.MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
    if (!hMon) return null;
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
    if (!this.available || !this.registeredHwnd) return false;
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

  registerAndPosition({ title = 'Chrome-Band', side = 'right', logicalWidth = DEFAULT_BAND_WIDTH }) {
    if (!this.available) return { ok: false, reason: 'Windows FFI unavailable' };
    const hwnd = this.findMainHwnd(title);
    if (!hwnd) return { ok: false, reason: 'Could not locate Chrome-Band window handle' };

    // Remove previous AppBar reservation first so GetMonitorInfo returns the full un-shrunk work area!
    if (this.registeredHwnd) {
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

  async _getActiveScreen() {
    const screens = await this.app.system.screens();
    if (!screens || screens.length === 0) return null;
    const st = await this.app.win.getState().catch(() => null);
    if (st) {
      const cx = st.x + Math.round((st.outerWidth || st.width || 380) / 2);
      const cy = st.y + Math.round((st.outerHeight || st.height || 600) / 2);
      const hit = await this.app.system.screenAt(cx, cy).catch(() => null);
      if (hit) return hit;
    }
    return screens.find((s) => s.primary) || screens[0];
  }

  async _saveNormalBoundsIfCurrentlyNormal() {
    if (this.currentMode !== 'normal') return;
    const st = await this.app.win.getState().catch(() => null);
    if (st && st.width >= 340 && st.height >= 480) {
      this.db.setSetting(
        'normal_bounds',
        JSON.stringify({ x: st.x, y: st.y, width: st.width, height: st.height })
      );
    }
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

    this.app.win.setAlwaysOnTop(true);
    this.app.win.setSize(pageW, pageH);
    this.app.win.setPosition(x, y);
  }

  async setMode(mode, { width = null, persist = true } = {}) {
    const valid = new Set(['normal', 'float-left', 'float-right', 'appbar-left', 'appbar-right']);
    if (!valid.has(mode)) throw new Error(`Unsupported dock mode: ${mode}`);

    if (width != null) {
      this.bandWidth = clampBandWidth(width);
      if (persist) this.db.setSetting('dock_width', String(this.bandWidth));
    }

    await this._saveNormalBoundsIfCurrentlyNormal();

    let effectiveMode = mode;
    let note = '';
    let fallbackReason = '';

    if (mode === 'normal') {
      this.appBar.unregister();
      this.activeAppBarMode = null;
      this.app.win.setAlwaysOnTop(false);

      const savedRaw = this.db.getSetting('normal_bounds', '');
      if (savedRaw) {
        try {
          const b = JSON.parse(savedRaw);
          if (b.width >= 340 && b.height >= 480) {
            this.app.win.setSize(b.width, b.height);
            this.app.win.setPosition(b.x, b.y);
          }
        } catch {
          // ignore corrupt saved bounds
        }
      }
      this.app.win.ensureOnScreen();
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
      });
      if (res.ok) {
        this.activeAppBarMode = mode;
        this.app.win.setAlwaysOnTop(true);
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
      // Tiny delay so the native Win32 HWND is fully created and titled before FindWindowA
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
