// Chrome-Band Standalone Offline Reader / Diff Window Controller (Vanilla ES Module)
// Supports resizing up to 100% larger (2x default 460x580 -> 920x1160) via the lower-right window grip.

import { installZoomLock } from './zoom-lock.js';

const $ = (id) => document.getElementById(id);

const BASE_W = 460;
const BASE_H = 580;
const MIN_W = 360;
const MIN_H = 420;
const MAX_W = BASE_W * 2; // 100% larger (920px)
const MAX_H = BASE_H * 2; // 100% larger (1160px)

let activeData = null;
let activeTab = 'reader';
let fontPx = 13;
let aiPrefs = { provider: 'online', autoFallback: true, summaryType: 'tldr', summaryLength: 'medium' };
let lastProviderLabel = '';
let summarizing = false;
let diffSummary = '';
let diffSummarizing = false;
let loadGen = 0; // Monotonic generation counter prevents stale async overwrites (R14)

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(message, variant = 'success') {
  const stack = $('toastStack');
  if (!stack) return;
  const el = document.createElement('div');
  const cls = variant === 'error' ? 'alert-error' : variant === 'warning' ? 'alert-warning' : 'alert-success';
  el.className = `alert ${cls} py-1.5 px-3 text-xs shadow-md pointer-events-auto`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => el.remove(), 2800);
}

function computeSimpleDiff(oldText, newText) {
  const oldLines = String(oldText || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const newLines = String(newText || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const oldSet = new Set(oldLines);
  const newSet = new Set(newLines);
  return {
    removed: oldLines.filter((l) => !newSet.has(l)).slice(0, 25).join('\n'),
    added: newLines.filter((l) => !oldSet.has(l)).slice(0, 25).join('\n'),
  };
}

function renderAiCard(item) {
  if (aiPrefs.provider === 'off') return '';
  const hasSummary = !!(item.summary && item.summary.trim());
  const btnLabel = summarizing ? 'Summarizing…' : hasSummary ? 'Re-summarize' : 'Summarize';
  const modeHint =
    lastProviderLabel ||
    (aiPrefs.provider === 'offline' ? 'Offline flan-t5-small' : 'Chrome Gemini Nano');

  return `
    <div class="rounded-box bg-primary/10 border border-primary/25 p-3 space-y-2">
      <div class="flex items-center justify-between gap-1.5 flex-wrap">
        <div class="flex items-center gap-1.5">
          <span class="text-xs font-semibold text-primary">Local AI Summary</span>
          <span class="badge badge-ghost badge-xs text-[10px] opacity-75" title="Active summarizer provider (configurable in Settings → Local AI)">${esc(modeHint)}</span>
        </div>
        <div class="flex items-center gap-1">
          <select id="readerAiType" class="select select-xs select-bordered h-6 min-h-0 w-28 text-[11px]" title="Summary style — TL;DR: concise paragraph overview of the main takeaway; Key Points: bulleted list of the main facts &amp; highlights">
            <option value="tldr" title="TL;DR (Too Long; Didn't Read): concise paragraph overview of the main takeaway" ${aiPrefs.summaryType === 'tldr' ? 'selected' : ''}>TL;DR</option>
            <option value="key-points" title="Key Points: scannable bulleted list of the main facts &amp; highlights" ${aiPrefs.summaryType === 'key-points' ? 'selected' : ''}>Key Points</option>
          </select>
          <select id="readerAiLen" class="select select-xs select-bordered h-6 min-h-0 w-16 text-[11px]" title="Summary length (1 to 10 sentences)">
            <option value="short" ${aiPrefs.summaryLength === 'short' ? 'selected' : ''}>1–3</option>
            <option value="medium" ${aiPrefs.summaryLength === 'medium' ? 'selected' : ''}>4–6</option>
            <option value="long" ${aiPrefs.summaryLength === 'long' ? 'selected' : ''}>7–10</option>
          </select>
          <button type="button" data-reader-action="summarize" class="btn btn-primary btn-xs h-6 min-h-0 px-2" ${summarizing ? 'disabled' : ''} title="Generate or refresh a local 1–10 sentence summary">${btnLabel}</button>
        </div>
      </div>
      ${
        summarizing
          ? `<div class="text-xs opacity-75 italic">✨ Generating local summary (${esc(aiPrefs.provider === 'offline' ? 'Offline flan-t5-small' : 'Chrome Nano / auto-fallback')})…</div>`
          : hasSummary
            ? `<div class="text-xs leading-relaxed whitespace-pre-line selectable">${esc(item.summary)}</div>`
            : `<div class="text-[11px] opacity-65">Click <strong>✨ Summarize</strong> to generate a local 1–10 sentence summary on-device.</div>`
      }
    </div>`;
}

function renderBody() {
  if (!activeData) return;
  const { item, snapshots } = activeData;
  const body = $('readerBody');

  $('tabReadBtn').className = `btn btn-xs join-item ${activeTab === 'reader' ? 'btn-primary' : 'btn-ghost'}`;
  $('tabDiffBtn').className = `btn btn-xs join-item ${activeTab === 'diff' ? 'btn-primary' : 'btn-ghost'}`;
  $('tabDiffBtn').textContent = `Diff (${snapshots.length})`;
  $('markSeenBtn').classList.toggle('hidden', item.watch_status !== 'updated');

  if (activeTab === 'reader') {
    const aiCard = renderAiCard(item);
    if (!snapshots || snapshots.length === 0) {
      body.innerHTML = `
        ${aiCard}
        <div class="p-5 rounded-box bg-base-100 border border-base-300 text-center space-y-2 text-xs">
          <div class="font-medium">No offline snapshot cached yet</div>
          <p class="text-[11px] opacity-70">Click <strong>↻</strong> above to fetch &amp; archive a clean offline readable copy right now.</p>
        </div>`;
      return;
    }

    const latest = snapshots[0];
    const isBroken = item.watch_status === 'error';
    const banner = isBroken
      ? `<div class="px-3 py-1.5 rounded-box bg-warning/15 border border-warning/30 text-[11px]">Live site reported an error — reading your local offline archive (${esc(new Date(latest.created_at).toLocaleString())})</div>`
      : `<div class="px-3 py-1.5 rounded-box bg-base-100 border border-base-300 text-[11px] opacity-75">Offline snapshot saved ${esc(new Date(latest.created_at).toLocaleString())}</div>`;

    body.innerHTML = `
      ${aiCard}
      ${banner}
      <article style="font-size:${fontPx}px" class="bg-base-100 border border-base-300 rounded-box p-3.5 whitespace-pre-line leading-relaxed selectable text-base-content/90">${esc(latest.extracted_text)}</article>
    `;
    return;
  }

  // Diff tab
  const diffAiBlock =
    aiPrefs.provider === 'off'
      ? ''
      : `
    <div class="flex items-center justify-between gap-2">
      <span class="text-xs opacity-70 font-medium">Before / After Diff</span>
      <button type="button" data-reader-action="summarize-diff" class="btn btn-primary btn-soft btn-xs h-6 min-h-0 px-2" ${diffSummarizing ? 'disabled' : ''} title="Distill these changed lines into a 1–3 sentence plain-English summary">${diffSummarizing ? 'Summarizing…' : '✨ Summarize What Changed'}</button>
    </div>
    ${
      diffSummary
        ? `<div class="rounded-box bg-primary/10 border border-primary/30 p-3 space-y-1 text-xs">
             <div class="text-[10px] font-semibold text-primary">✨ Local Change Summary</div>
             <div class="leading-relaxed whitespace-pre-line selectable">${esc(diffSummary)}</div>
           </div>`
        : ''
    }`;

  if (!snapshots || snapshots.length < 2) {
    if (item.last_diff_old || item.last_diff_new) {
      body.innerHTML = `
        ${diffAiBlock}
        <div class="p-3 rounded-box bg-error/10 border border-error/25 space-y-1">
          <div class="font-semibold text-error text-[11px]">− Previous</div>
          <pre class="font-mono text-xs whitespace-pre-wrap break-words selectable">${esc(item.last_diff_old || '(none)')}</pre>
        </div>
        <div class="p-3 rounded-box bg-success/10 border border-success/25 space-y-1">
          <div class="font-semibold text-success text-[11px]">+ Updated</div>
          <pre class="font-mono text-xs whitespace-pre-wrap break-words selectable">${esc(item.last_diff_new || '(none)')}</pre>
        </div>`;
    } else {
      body.innerHTML = `
        <div class="p-5 rounded-box bg-base-100 border border-base-300 text-center text-xs opacity-70">
          Need at least 2 snapshots to compare changes. Click <strong>↻</strong> later or watch this link in Scanner.
        </div>`;
    }
    return;
  }

  const newest = snapshots[0];
  const prev = snapshots[1];
  const diff = computeSimpleDiff(prev.extracted_text, newest.extracted_text);
  body.innerHTML = `
    ${diffAiBlock}
    <div class="text-[11px] opacity-70">Comparing <strong>${esc(new Date(newest.created_at).toLocaleString())}</strong> vs <strong>${esc(new Date(prev.created_at).toLocaleString())}</strong></div>
    <div class="p-3 rounded-box bg-error/10 border border-error/25 space-y-1">
      <div class="font-semibold text-error text-[11px]">− Removed Lines</div>
      <pre class="font-mono text-xs whitespace-pre-wrap break-words selectable">${esc(diff.removed || '(no removed lines)')}</pre>
    </div>
    <div class="p-3 rounded-box bg-success/10 border border-success/25 space-y-1">
      <div class="font-semibold text-success text-[11px]">+ Added Lines</div>
      <pre class="font-mono text-xs whitespace-pre-wrap break-words selectable">${esc(diff.added || '(no added lines)')}</pre>
    </div>
  `;
}

async function runSummarize(expectedGen = loadGen) {
  if (!activeData?.item?.id || summarizing) return;
  const targetItemId = activeData.item.id;
  summarizing = true;
  const type = $('readerAiType')?.value || aiPrefs.summaryType || 'tldr';
  const length = $('readerAiLen')?.value || aiPrefs.summaryLength || 'medium';
  aiPrefs = { ...aiPrefs, summaryType: type, summaryLength: length };
  renderBody();
  try {
    const res = await tiny.api.call('summarizeItem', {
      itemId: targetItemId,
      type,
      length,
    });
    if (expectedGen !== loadGen || activeData?.item?.id !== targetItemId) return;
    activeData.item.summary = res.summary || '';
    lastProviderLabel =
      res.provider === 'offline-flan-t5-small'
        ? res.fallbackUsed
          ? 'Auto-Fallback · flan-t5-small'
          : 'Offline · flan-t5-small'
        : 'Chrome Gemini Nano';
    showToast(res.fallbackUsed ? 'Summarized via Offline flan-t5-small (auto-fallback)!' : 'Local AI summary saved!');
  } catch (err) {
    if (expectedGen !== loadGen || activeData?.item?.id !== targetItemId) return;
    showToast(String(err?.message || err), 'error');
  } finally {
    if (expectedGen === loadGen && activeData?.item?.id === targetItemId) {
      summarizing = false;
      renderBody();
    }
  }
}

async function runDiffSummarize(expectedGen = loadGen) {
  if (!activeData?.item?.id || diffSummarizing) return;
  const { item, snapshots } = activeData;
  const targetItemId = item.id;
  let oldText = item.last_diff_old || '';
  let newText = item.last_diff_new || '';
  if (snapshots && snapshots.length >= 2) {
    const diff = computeSimpleDiff(snapshots[1].extracted_text, snapshots[0].extracted_text);
    oldText = diff.removed || snapshots[1].extracted_text.slice(0, 3000);
    newText = diff.added || snapshots[0].extracted_text.slice(0, 3000);
  }
  diffSummarizing = true;
  renderBody();
  try {
    const res = await tiny.api.call('summarizeDiff', {
      itemId: targetItemId,
      oldText,
      newText,
    });
    if (expectedGen !== loadGen || activeData?.item?.id !== targetItemId) return;
    diffSummary = res.summary || '';
  } catch (err) {
    if (expectedGen !== loadGen || activeData?.item?.id !== targetItemId) return;
    showToast(String(err?.message || err), 'error');
  } finally {
    if (expectedGen === loadGen && activeData?.item?.id === targetItemId) {
      diffSummarizing = false;
      renderBody();
    }
  }
}

async function loadItem({ itemId, tab = 'reader', autoSummarize = false }) {
  if (!itemId) return;
  const myGen = ++loadGen;
  activeData = null;
  lastProviderLabel = '';
  summarizing = false;
  diffSummary = '';
  diffSummarizing = false;
  activeTab = tab || 'reader';
  $('readerBody').innerHTML = `<div class="p-5 text-center text-xs opacity-70">Loading offline archive…</div>`;

  try {
    const data = await tiny.api.call('getItemReaderData', { itemId });
    if (myGen !== loadGen || !data?.item || data.item.id !== itemId) return;

    activeData = data;
    $('readerTitle').textContent = data.item.title || 'Offline Reader';
    $('readerMeta').textContent = `${data.item.domain || data.item.url} · ${data.snapshots.length} snapshot(s)`;
    tiny.win.setTitle(`Offline Reader — ${data.item.title || data.item.domain || ''}`);
    renderBody();

    if (data.snapshots.length === 0 && /^https?:\/\//i.test(data.item.url)) {
      $('readerBody').innerHTML = `<div class="p-5 text-center text-xs opacity-70">Capturing offline readable snapshot…</div>`;
      try {
        const cap = await tiny.api.call('captureItemSnapshot', { itemId, background: true });
        if (myGen !== loadGen || activeData?.item?.id !== itemId) return;
        activeData.snapshots = cap.snapshots || [];
        $('readerMeta').textContent = `${data.item.domain || data.item.url} · ${activeData.snapshots.length} snapshot(s)`;
        renderBody();
        if (cap?.skippedOffline && activeData.snapshots.length === 0) {
          showToast('Offline Mode active — click ↻ to capture when ready', 'warning');
        }
      } catch (err) {
        if (myGen !== loadGen || activeData?.item?.id !== itemId) return;
        $('readerBody').innerHTML = `<div class="p-3.5 rounded-box bg-error/10 text-error text-xs">Could not fetch live page (${esc(err?.message || err)}).</div>`;
        return;
      }
    }

    if (autoSummarize && myGen === loadGen && activeData?.item?.id === itemId) {
      await runSummarize(myGen);
    }
  } catch (err) {
    if (myGen !== loadGen) return;
    showToast(String(err?.message || err), 'error');
  }
}

// ── Size Clamping (up to 100% larger = 200%) + Lower-Right Resize Grip ──────

let clampTimer = null;
let saveSizeTimer = null;

function updateSizeBadge(w, h) {
  const badge = $('sizePctBadge');
  if (!badge) return;
  const pct = Math.min(200, Math.max(75, Math.round(Math.max(w / BASE_W, h / BASE_H) * 100)));
  badge.textContent = `${pct}%`;
  badge.title = `${w} × ${h}px (${pct}% of default ${BASE_W}×${BASE_H}, max ${MAX_W}×${MAX_H} / 200%)`;
}

function handleWindowResize() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  updateSizeBadge(w, h);

  if (clampTimer) clearTimeout(clampTimer);
  clampTimer = setTimeout(async () => {
    clampTimer = null;
    try {
      const st = await tiny.win.getState();
      if (!st) return;
      const maxScreenW = st.screen?.width ? Math.min(MAX_W, st.screen.width - 40) : MAX_W;
      const maxScreenH = st.screen?.height ? Math.min(MAX_H, st.screen.height - 60) : MAX_H;
      const clampedW = Math.max(MIN_W, Math.min(maxScreenW, st.width));
      const clampedH = Math.max(MIN_H, Math.min(maxScreenH, st.height));
      if (clampedW !== st.width || clampedH !== st.height) {
        await tiny.win.setSize(clampedW, clampedH);
      }
      updateSizeBadge(clampedW, clampedH);

      if (saveSizeTimer) clearTimeout(saveSizeTimer);
      saveSizeTimer = setTimeout(() => {
        saveSizeTimer = null;
        tiny.api.call('saveReaderWindowSize', { width: clampedW, height: clampedH }).catch(() => {});
      }, 300);
    } catch {
      // ignore if window closing
    }
  }, 80);
}

window.addEventListener('resize', handleWindowResize);

$('readerResizeGrip')?.addEventListener('pointerdown', (ev) => {
  if (ev.button !== 0) return;
  ev.preventDefault();
  tiny.win.startResize('se');
});

$('readerResizeGrip')?.addEventListener('dblclick', async () => {
  try {
    await tiny.win.setSize(BASE_W, BASE_H);
    updateSizeBadge(BASE_W, BASE_H);
    await tiny.api.call('saveReaderWindowSize', { width: BASE_W, height: BASE_H });
    showToast('Reset window size to 100%');
  } catch {
    // ignore
  }
});

// ── Controls ─────────────────────────────────────────────────────────────────

$('readerCloseBtn')?.addEventListener('click', () => tiny.win.close());
$('tabReadBtn')?.addEventListener('click', () => { activeTab = 'reader'; renderBody(); });
$('tabDiffBtn')?.addEventListener('click', () => { activeTab = 'diff'; renderBody(); });
$('fontDecBtn')?.addEventListener('click', () => { fontPx = Math.max(11, fontPx - 1); renderBody(); });
$('fontIncBtn')?.addEventListener('click', () => { fontPx = Math.min(20, fontPx + 1); renderBody(); });

$('readerBody')?.addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-reader-action]');
  if (!btn) return;
  if (btn.dataset.readerAction === 'summarize') runSummarize();
  else if (btn.dataset.readerAction === 'summarize-diff') runDiffSummarize();
});

$('markSeenBtn')?.addEventListener('click', async () => {
  if (!activeData?.item?.id) return;
  const myGen = loadGen;
  const targetId = activeData.item.id;
  await tiny.api.call('markWatchSeen', { itemId: targetId });
  if (myGen !== loadGen || activeData?.item?.id !== targetId) return;
  activeData.item.watch_status = 'watching';
  renderBody();
  showToast('Marked as seen');
});

$('refreshSnapBtn')?.addEventListener('click', async () => {
  if (!activeData?.item?.id) return;
  const myGen = loadGen;
  const targetId = activeData.item.id;
  showToast('Refreshing offline snapshot…', 'warning');
  try {
    const cap = await tiny.api.call('captureItemSnapshot', {
      itemId: targetId,
      background: false,
      allowNetworkInOffline: true,
    });
    if (myGen !== loadGen || activeData?.item?.id !== targetId) return;
    activeData.snapshots = cap.snapshots || [];
    $('readerMeta').textContent = `${activeData.item.domain || activeData.item.url} · ${activeData.snapshots.length} snapshot(s)`;
    renderBody();
    if (cap?.skippedOffline) {
      showToast('Offline Mode is enabled — network fetch blocked', 'warning');
    } else {
      showToast(cap.changed ? 'Fresh snapshot archived!' : 'Snapshot already up to date');
    }
  } catch (err) {
    if (myGen !== loadGen || activeData?.item?.id !== targetId) return;
    showToast(`Refresh failed: ${err?.message || err}`, 'error');
  }
});

$('copyBtn')?.addEventListener('click', async () => {
  const txt = activeData?.snapshots?.[0]?.extracted_text;
  if (!txt) {
    showToast('No snapshot text to copy', 'warning');
    return;
  }
  try {
    await navigator.clipboard.writeText(txt);
    showToast('Copied readable snapshot text');
  } catch {
    showToast('Clipboard unavailable', 'error');
  }
});

$('livePreviewBtn')?.addEventListener('click', async () => {
  if (!activeData?.item?.url) return;
  try {
    await tiny.api.call('openLivePreview', {
      url: activeData.item.url,
      title: activeData.item.title,
    });
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
});

$('openChromeBtn')?.addEventListener('click', async () => {
  if (!activeData?.item?.url) return;
  await tiny.api.call('openUrlInChrome', { url: activeData.item.url });
});

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') tiny.win.close();
});

// ── Live Push Subscriptions ──────────────────────────────────────────────────

tiny.api.on('reader-load', (payload) => {
  if (payload?.theme) document.documentElement.setAttribute('data-theme', payload.theme);
  if (payload?.ai) aiPrefs = payload.ai;
  loadItem(payload || {});
});

tiny.api.on('theme-changed', (payload) => {
  if (payload?.theme) document.documentElement.setAttribute('data-theme', payload.theme);
});

tiny.api.on('ai-settings-changed', (nextAi) => {
  if (nextAi) {
    aiPrefs = nextAi;
    renderBody();
  }
});

// ── Boot ─────────────────────────────────────────────────────────────────────

installZoomLock({ windowKind: 'reader' });

(async () => {
  try {
    await tiny.win.setMinSize(MIN_W, MIN_H);
    updateSizeBadge(window.innerWidth, window.innerHeight);
    const boot = await tiny.api.call('getPendingReaderState');
    if (boot?.theme) document.documentElement.setAttribute('data-theme', boot.theme);
    if (boot?.ai) aiPrefs = boot.ai;
    if (boot?.pending?.itemId) {
      await loadItem(boot.pending);
    }
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
})();
