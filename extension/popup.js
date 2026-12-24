// Chrome-Band Extension Popup Controller (Vanilla ES Module)

import { checkSummarizerAvailability, summarizeLocalText } from './summarizer.js';

const $ = (id) => document.getElementById(id);

let currentTab = null;
let capturedHighlight = '';
let lastDebugSnapshot = null;
let aiAvailability = { status: 'unavailable', detail: '' };
let pendingStashOp = null;
let pendingSessionOp = null;
let feedbackTimer = null;

function generatePopupOpId(prefix = 'op') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function showFeedback(message, isError = false) {
  const el = $('feedback');
  if (feedbackTimer) {
    clearTimeout(feedbackTimer);
    feedbackTimer = null;
  }
  el.textContent = message;
  el.classList.remove('hidden', 'alert-success', 'alert-error');
  el.classList.add(isError ? 'alert-error' : 'alert-success');
  feedbackTimer = setTimeout(() => {
    feedbackTimer = null;
    el.classList.add('hidden');
  }, 3000);
}

function setConnectionUI({ connected, port, token, hasToken }) {
  const badge = $('statusBadge');
  const statusText = $('statusText');
  $('portInput').value = port || 47821;
  if (token && !$('tokenInput').value) {
    $('tokenInput').value = token;
  }

  if (connected) {
    badge.textContent = 'Connected';
    badge.className = 'badge badge-xs badge-success';
    badge.title = 'Live WebSocket connected (token remembered for auto-pairing)';
    statusText.textContent = `Bridge 127.0.0.1:${port}`;
  } else if (hasToken) {
    badge.textContent = 'App Closed';
    badge.className = 'badge badge-xs badge-warning';
    badge.title = 'Token remembered — will auto-pair as soon as Chrome-Band starts';
    statusText.textContent = `Auto-pairs when Chrome-Band runs (:${port})`;
  } else {
    badge.textContent = 'Unpaired';
    badge.className = 'badge badge-xs badge-error';
    badge.title = 'Paste your Pairing Token once to enable automatic pairing';
    statusText.textContent = 'Pair once with Chrome-Band app';
    $('pairSection').classList.remove('hidden');
  }
}

function renderDebugInfo(debug) {
  lastDebugSnapshot = debug || null;
  const sec = $('debugSection');
  if (!debug || debug.connected) {
    sec.classList.add('hidden');
    return;
  }

  sec.classList.remove('hidden');
  $('debugSummary').textContent =
    debug.lastError ||
    `Disconnected (phase: ${debug.phase}, socket: ${debug.wsReadyState})`;
  $('dbgEndpoint').textContent = debug.endpoint || '';
  $('dbgEndpoint').title = debug.endpoint || '';

  const h = debug.healthProbe;
  $('dbgHealth').textContent = h ? (h.ok ? `OK (${h.status})` : `FAIL${h.status ? ` (${h.status})` : ''}`) : 'Not run';
  $('dbgHealth').title = h?.detail || '';

  const a = debug.authProbe;
  $('dbgAuth').textContent = a ? (a.ok ? 'OK (200)' : `FAIL${a.status ? ` (${a.status})` : ''}`) : 'Skipped';
  $('dbgAuth').title = a?.detail || '';

  const closePart = debug.lastCloseCode != null ? ` / code ${debug.lastCloseCode}` : '';
  $('dbgSocket').textContent = `${debug.wsReadyState || 'NONE'}${closePart}`;
  $('dbgSocket').title = debug.lastCloseReason || $('dbgSocket').textContent;

  $('dbgToken').textContent = debug.tokenPreview || '(none)';
  $('dbgToken').title = debug.tokenPreview || '';

  const logLines = (debug.logs || [])
    .slice(-12)
    .map((l) => `[${l.ts}] ${l.level.toUpperCase()}: ${l.message}`)
    .join('\n');
  $('dbgLogs').textContent = logLines || '(no events logged yet)';
}

async function loadPopup() {
  const res = await chrome.runtime.sendMessage({ type: 'popup.getStatus' });
  if (!res?.ok) {
    showFeedback(res?.error || 'Could not inspect active tab', true);
    return;
  }

  setConnectionUI(res);
  renderDebugInfo(res.debug);
  currentTab = res.activeTab;
  capturedHighlight = res.highlightText || '';

  if (currentTab) {
    $('tabTitle').textContent = currentTab.title || 'Untitled';
    $('tabUrl').textContent = currentTab.url || '';
    const iconEl = $('tabIcon');
    if (iconEl) {
      iconEl.onerror = () => {
        iconEl.onerror = null;
        iconEl.src = 'icons/icon32.png';
      };
      if (currentTab.favIconUrl && /^https?:|^data:image\//i.test(currentTab.favIconUrl)) {
        iconEl.src = currentTab.favIconUrl;
      }
    }
    if (currentTab.groupId >= 0) {
      const grpBtn = $('saveGroupBtn');
      grpBtn.textContent = `Save Group "${currentTab.groupTitle || 'Tab Group'}"`;
      grpBtn.classList.remove('hidden');
    }
  } else {
    $('tabTitle').textContent = 'No active tab';
    $('stashCloseBtn').disabled = true;
    $('stashKeepBtn').disabled = true;
  }

  if (capturedHighlight) {
    $('highlightPreview').textContent = `"${capturedHighlight}"`;
    $('highlightBox').classList.remove('hidden');
  }

  await loadAiStatusAndPrefs();
}

async function loadAiStatusAndPrefs() {
  try {
    const prefs = await chrome.storage.local.get({ aiSummaryType: 'tldr', aiSummaryLength: 'medium' });
    if ($('summarizeType')) $('summarizeType').value = prefs.aiSummaryType || 'tldr';
    if ($('summarizeLength')) $('summarizeLength').value = prefs.aiSummaryLength || 'medium';
  } catch {
    // ignore storage errors
  }

  aiAvailability = await checkSummarizerAvailability({
    type: $('summarizeType')?.value || 'tldr',
    length: $('summarizeLength')?.value || 'medium',
  });

  const badge = $('aiStatusBadge');
  const toggle = $('summarizeToggle');
  if (!badge) return;

  badge.title = aiAvailability.detail || 'Chrome Built-in Summarizer status';
  if (aiAvailability.status === 'available') {
    badge.textContent = 'Nano Ready';
    badge.className = 'badge badge-xs badge-success text-[10px]';
    if (toggle) toggle.disabled = false;
  } else if (aiAvailability.status === 'downloadable') {
    badge.textContent = '1-Click DL';
    badge.className = 'badge badge-xs badge-info text-[10px]';
    if (toggle) toggle.disabled = false;
  } else if (aiAvailability.status === 'downloading') {
    badge.textContent = 'Downloading';
    badge.className = 'badge badge-xs badge-warning text-[10px]';
    if (toggle) toggle.disabled = false;
  } else {
    badge.textContent = 'Unavailable';
    badge.className = 'badge badge-xs badge-ghost opacity-65 text-[10px]';
    if (toggle) {
      toggle.checked = false;
      toggle.disabled = true;
    }
    $('summarizeOptions')?.classList.add('hidden');
  }
}

$('summarizeToggle')?.addEventListener('change', () => {
  const on = $('summarizeToggle').checked;
  $('summarizeOptions')?.classList.toggle('hidden', !on);
  if (!on) $('summaryProgressBox')?.classList.add('hidden');
});

$('summarizeType')?.addEventListener('change', () => {
  chrome.storage.local.set({ aiSummaryType: $('summarizeType').value }).catch(() => {});
});

$('summarizeLength')?.addEventListener('change', () => {
  chrome.storage.local.set({ aiSummaryLength: $('summarizeLength').value }).catch(() => {});
});

$('togglePairBtn').addEventListener('click', () => {
  $('pairSection').classList.toggle('hidden');
});

$('clearHighlightBtn').addEventListener('click', () => {
  capturedHighlight = '';
  $('highlightBox').classList.add('hidden');
});

$('savePairBtn').addEventListener('click', async () => {
  const port = Number($('portInput').value) || 47821;
  const token = $('tokenInput').value.trim();
  if (!token) {
    showFeedback('Paste the Pairing Token from Chrome-Band Settings', true);
    return;
  }
  $('savePairBtn').disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({ type: 'popup.saveConfig', port, token });
    if (!res?.ok) throw new Error(res?.error || 'Connection failed');
    $('pairSection').classList.add('hidden');
    $('debugSection').classList.add('hidden');
    setConnectionUI({ connected: true, port, token, hasToken: true });
    showFeedback('Paired with Chrome-Band!');
  } catch (err) {
    showFeedback(err.message, true);
    const status = await chrome.runtime.sendMessage({ type: 'popup.getStatus' }).catch(() => null);
    if (status?.debug) renderDebugInfo(status.debug);
  } finally {
    $('savePairBtn').disabled = false;
  }
});

$('retryConnectBtn').addEventListener('click', async () => {
  $('retryConnectBtn').disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({ type: 'popup.retryConnect' });
    if (res?.connected) {
      setConnectionUI({ connected: true, port: res.debug?.port || 47821, hasToken: true });
      renderDebugInfo(res.debug);
      showFeedback('Reconnected to Chrome-Band!');
    } else {
      renderDebugInfo(res?.debug);
      showFeedback(res?.debug?.lastError || 'Still unable to connect', true);
    }
  } finally {
    $('retryConnectBtn').disabled = false;
  }
});

$('copyDebugBtn').addEventListener('click', async () => {
  if (!lastDebugSnapshot) return;
  const text = JSON.stringify(lastDebugSnapshot, null, 2);
  try {
    await navigator.clipboard.writeText(text);
    showFeedback('Diagnostic report copied!');
  } catch {
    showFeedback('Could not access clipboard', true);
  }
});

async function handleStash(closeTab) {
  $('stashCloseBtn').disabled = true;
  $('stashKeepBtn').disabled = true;
  let generatedSummary = '';

  try {
    if ($('summarizeToggle')?.checked) {
      const box = $('summaryProgressBox');
      const pTitle = $('summaryProgressTitle');
      const pText = $('summaryProgressText');
      box?.classList.remove('hidden');
      if (pTitle) pTitle.textContent = '✨ Reading page text…';
      if (pText) pText.textContent = '';

      const extracted = await chrome.runtime.sendMessage({ type: 'popup.extractActiveTabText' });
      const sourceText = extracted?.ok ? extracted.text : '';
      if (!sourceText || sourceText.length < 40) {
        throw new Error('Could not read enough article text from this tab to summarize (uncheck Summarize before stashing to stash instantly).');
      }

      if (pTitle) pTitle.textContent = '✨ Summarizing locally with Gemini Nano…';
      const sumRes = await summarizeLocalText({
        text: sourceText,
        type: $('summarizeType')?.value || 'tldr',
        length: $('summarizeLength')?.value || 'medium',
        context: currentTab?.title ? `Webpage titled: ${currentTab.title}` : '',
        onProgress: (pct) => {
          if (pTitle) pTitle.textContent = `⬇ Downloading Gemini Nano (${pct}%)…`;
        },
        onChunk: (partial) => {
          if (pTitle) pTitle.textContent = '✨ Summarizing locally with Gemini Nano…';
          if (pText) pText.textContent = partial;
        },
      });
      generatedSummary = sumRes.summary || '';
      if (pTitle) pTitle.textContent = '✓ Local summary ready';
      if (pText) pText.textContent = generatedSummary;
    }

    const note = $('noteInput').value.trim();
    const tags = $('tagsInput').value.trim();
    const opKey = JSON.stringify([currentTab?.id ?? '', currentTab?.url ?? '', note, tags, capturedHighlight, generatedSummary]);
    if (!pendingStashOp || pendingStashOp.key !== opKey) {
      pendingStashOp = { key: opKey, opId: generatePopupOpId('stash') };
    }
    const res = await chrome.runtime.sendMessage({
      type: 'popup.stashActiveTab',
      opId: pendingStashOp.opId,
      closeTab,
      note,
      tags,
      highlightText: capturedHighlight,
      summary: generatedSummary,
    });
    if (!res?.ok) throw new Error(res?.error || 'Could not stash tab');
    pendingStashOp = null;

    const skippedCount = res.closeResult?.skippedTabs?.length || 0;
    const failedCount = res.closeResult?.failedTabIds?.length || 0;
    if (closeTab && skippedCount === 0 && failedCount === 0) {
      window.close();
    } else if (closeTab && (skippedCount > 0 || failedCount > 0)) {
      const reasons = (res.closeResult?.skippedTabs || []).map((s) => s.reason).filter(Boolean).join(', ');
      showFeedback(`Saved to Inbox, but tab stayed open${reasons ? ` (${reasons})` : ''}.`, false);
    } else {
      showFeedback(generatedSummary ? 'Saved with local AI summary!' : 'Saved to Chrome-Band Tab Inbox!');
    }
  } catch (err) {
    showFeedback(err.message, true);
  } finally {
    $('stashCloseBtn').disabled = false;
    $('stashKeepBtn').disabled = false;
  }
}

$('stashCloseBtn').addEventListener('click', () => handleStash(true));
$('stashKeepBtn').addEventListener('click', () => handleStash(false));

async function handleSaveSession({ closeTabs = false, onlyGroupId = null }) {
  const opKey = `${currentTab?.windowId ?? ''}:${onlyGroupId ?? 'win'}`;
  if (!pendingSessionOp || pendingSessionOp.key !== opKey) {
    const defaultName =
      onlyGroupId != null
        ? currentTab?.groupTitle || 'Tab Group Session'
        : `Window ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    pendingSessionOp = { key: opKey, opId: generatePopupOpId('sess'), name: defaultName };
  }
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'popup.saveWindowSession',
      opId: pendingSessionOp.opId,
      name: pendingSessionOp.name,
      closeTabs,
      onlyGroupId,
    });
    if (!res?.ok) throw new Error(res?.error || 'Could not save session');
    pendingSessionOp = null;
    const closedCount = res.closeResult?.closed || 0;
    const skippedCount = res.closeResult?.skippedTabs?.length || 0;
    const failedCount = res.closeResult?.failedTabIds?.length || 0;
    if (closeTabs && (skippedCount > 0 || failedCount > 0)) {
      showFeedback(`Saved ${res.count} tabs (closed ${closedCount}, kept ${skippedCount + failedCount}).`);
    } else {
      showFeedback(`Saved ${res.count} tabs to Sessions!`);
      if (closeTabs) setTimeout(() => window.close(), 500);
    }
  } catch (err) {
    showFeedback(err.message, true);
  }
}

$('saveWindowBtn').addEventListener('click', () => handleSaveSession({ closeTabs: false }));
$('saveWindowCloseBtn').addEventListener('click', () => handleSaveSession({ closeTabs: true }));
$('saveGroupBtn').addEventListener('click', () =>
  handleSaveSession({ closeTabs: false, onlyGroupId: currentTab?.groupId ?? -1 })
);

loadPopup();
