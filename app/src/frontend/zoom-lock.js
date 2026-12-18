// Shared screen-zoom lock installer for Chrome-Band windows (v4 L01).
// Guarantees consistent viewport zoom policy across the main band and Offline Reader windows,
// while keeping normal scrolling, OS DPI scaling, and Reader's explicit A-/A+ text-size controls usable.

export const ZOOM_POLICIES = Object.freeze({
  main: Object.freeze({
    windowKind: 'main',
    lockPageZoom: true,
    lockVisualViewport: true,
    allowTextScaleButtons: false,
  }),
  reader: Object.freeze({
    windowKind: 'reader',
    lockPageZoom: true,
    lockVisualViewport: true,
    allowTextScaleButtons: true,
  }),
});

export function isZoomShortcutEvent(ev) {
  if (!ev || !(ev.ctrlKey || ev.metaKey)) return false;
  const k = ev.key;
  const c = ev.code;
  return (
    k === '+' ||
    k === '=' ||
    k === '-' ||
    k === '_' ||
    k === '0' ||
    c === 'Equal' ||
    c === 'Minus' ||
    c === 'Digit0' ||
    c === 'NumpadAdd' ||
    c === 'NumpadSubtract' ||
    c === 'Numpad0'
  );
}

export function installZoomLock({
  windowKind = 'main',
  targetWindow = typeof window !== 'undefined' ? window : null,
  nativeWin = typeof globalThis !== 'undefined' ? globalThis.tiny?.win : null,
  onNativeZoomError = null,
} = {}) {
  const policy = ZOOM_POLICIES[windowKind] || ZOOM_POLICIES.main;
  if (!policy.lockPageZoom || !targetWindow) {
    return { policy, dispose() {} };
  }

  let reportedNativeErr = false;
  const reportNativeError = (err) => {
    if (reportedNativeErr) return;
    reportedNativeErr = true;
    if (typeof onNativeZoomError === 'function') {
      try { onNativeZoomError(err, policy); } catch {}
    } else if (typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn(`[zoom-lock:${policy.windowKind}] setZoom(1) unavailable:`, err?.message || err);
    }
  };

  const resetNativeZoom = () => {
    try {
      const maybePromise = nativeWin?.setZoom?.(1);
      if (maybePromise && typeof maybePromise.catch === 'function') {
        maybePromise.catch(reportNativeError);
      }
    } catch (err) {
      reportNativeError(err);
    }
  };

  resetNativeZoom();

  const onWheel = (ev) => {
    if (ev.ctrlKey || ev.metaKey) {
      ev.preventDefault();
      resetNativeZoom();
    }
  };

  const onKeyDown = (ev) => {
    if (!isZoomShortcutEvent(ev)) return;
    ev.preventDefault();
    ev.stopPropagation();
    resetNativeZoom();
  };

  const onGesture = (ev) => {
    ev.preventDefault();
    resetNativeZoom();
  };

  const onViewportResize = () => {
    const vv = targetWindow.visualViewport;
    if (vv && typeof vv.scale === 'number' && Math.abs(vv.scale - 1) > 0.01) {
      resetNativeZoom();
    }
  };

  targetWindow.addEventListener('wheel', onWheel, { passive: false, capture: true });
  targetWindow.addEventListener('keydown', onKeyDown, { capture: true });
  for (const evtName of ['gesturestart', 'gesturechange', 'gestureend']) {
    targetWindow.addEventListener(evtName, onGesture, { passive: false });
  }
  if (policy.lockVisualViewport) {
    targetWindow.visualViewport?.addEventListener?.('resize', onViewportResize);
  }

  return {
    policy,
    resetNativeZoom,
    dispose() {
      targetWindow.removeEventListener('wheel', onWheel, { capture: true });
      targetWindow.removeEventListener('keydown', onKeyDown, { capture: true });
      for (const evtName of ['gesturestart', 'gesturechange', 'gestureend']) {
        targetWindow.removeEventListener(evtName, onGesture);
      }
      if (policy.lockVisualViewport) {
        targetWindow.visualViewport?.removeEventListener?.('resize', onViewportResize);
      }
    },
  };
}
